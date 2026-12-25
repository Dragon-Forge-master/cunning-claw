import { fenceUntrusted } from "./browser-ax.js";
import { redact } from "./redact.js";

/**
 * web_search on a key the owner already has.
 *
 * Search used to exist only on the direct Anthropic brain, so the brain this
 * ships with could not look anything up. OpenRouter and Google both search on
 * the same key that thinks; this asks one of them and hands back what it
 * found, with where it found it.
 *
 * What comes back was written by strangers and summarised by a model that read
 * them, so it is fenced here and the tool is in UNTRUSTED_TOOLS. That model is
 * given the question and nothing else: no conversation, no tools of ours.
 *
 * Searching raises no card, even after outside content. The words go to the
 * company already sent the whole conversation, not to an address a page chose,
 * and a card per lookup would teach the operator to press yes. The question is
 * redacted, cut short and stripped of addresses first.
 *
 * Shapes from the providers' docs, read 23 Dec 2026; not yet run on a live key.
 */

export interface SearchSource { title: string; url: string }
export interface SearchAnswer { text: string; sources: SearchSource[]; searched: boolean }
type Env = Record<string, string | undefined>;

export const MAX_QUERY = 300;
const MAX_TEXT = 6000;
const MAX_SOURCES = 8;
const OPENROUTER_MODEL = "google/gemini-3.5-flash-lite";
const GEMINI_MODEL = "gemini-3.5-flash-lite";

export type SearchProvider = "openrouter" | "gemini";

/** OpenRouter first: Google does not offer search on its free plan. */
export function searchProviders(env: Env = process.env): SearchProvider[] {
  const out: SearchProvider[] = [];
  if (env.OPENROUTER_API_KEY?.trim()) out.push("openrouter");
  if (env.GEMINI_API_KEY?.trim()) out.push("gemini");
  return out;
}

export function cleanQuery(raw: unknown): string {
  return redact(String(raw ?? ""))
    // An address in a question can have the engine fetch it, with whatever is
    // in it. A site's bare name can stay ("opening times on gov.uk"); anything
    // after it, where data would ride, cannot.
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ")
    .replace(/\bwww\.\S+/gi, " ")
    .replace(/\b((?:[a-z0-9-]+\.)+[a-z]{2,}|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?[/?#]\S*/gi, "$1 ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_QUERY);
}

const ask = (query: string): string =>
  `Search the web and answer from what you find, in a few short paragraphs. Give dates and figures as the sources give them, ` +
  `and say where sources disagree or say nothing.\n\nQuestion: ${query}`;

export function searchRequest(provider: SearchProvider, query: string, env: Env = process.env): { url: string; init: RequestInit } {
  if (provider === "openrouter") {
    return {
      url: "https://openrouter.ai/api/v1/responses",
      init: {
        method: "POST",
        headers: { Authorization: `Bearer ${env.OPENROUTER_API_KEY?.trim()}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: OPENROUTER_MODEL, input: ask(query),
          tools: [{ type: "openrouter:web_search", parameters: { max_results: 5, max_uses: 2 } }],
        }),
      },
    };
  }
  return {
    url: `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
    init: {
      method: "POST",
      headers: { "x-goog-api-key": String(env.GEMINI_API_KEY?.trim()), "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ parts: [{ text: ask(query) }] }], tools: [{ google_search: {} }] }),
    },
  };
}

export function parseSearch(provider: SearchProvider, body: any): SearchAnswer {
  const sources: SearchSource[] = [];
  const add = (url: unknown, title: unknown) => {
    const u = String(url ?? "");
    if (!/^https?:\/\//i.test(u) || sources.some((s) => s.url === u) || sources.length >= MAX_SOURCES) return;
    sources.push({ url: u.slice(0, 500), title: String(title ?? "").replace(/\s+/g, " ").trim().slice(0, 160) || "(untitled)" });
  };
  let text = "";
  let count: number | undefined;
  if (provider === "openrouter") {
    for (const item of Array.isArray(body?.output) ? body.output : []) {
      for (const c of Array.isArray(item?.content) ? item.content : []) {
        if (c?.type !== "output_text") continue;
        text += `${c.text ?? ""}\n`;
        // Flat in the Responses shape, nested in the chat one; OpenRouter documents both names.
        for (const a of Array.isArray(c.annotations) ? c.annotations : []) add(a?.url ?? a?.url_citation?.url, a?.title ?? a?.url_citation?.title);
      }
    }
    if (!text.trim()) text = String(body?.output_text ?? "");
    count = body?.usage?.server_tool_use_details?.web_search_requests;
  } else {
    const cand = body?.candidates?.[0];
    for (const p of Array.isArray(cand?.content?.parts) ? cand.content.parts : []) if (p?.text && !p.thought) text += p.text;
    const g = cand?.groundingMetadata;
    for (const c of Array.isArray(g?.groundingChunks) ? g.groundingChunks : []) add(c?.web?.uri, c?.web?.title);
    count = Array.isArray(g?.webSearchQueries) ? g.webSearchQueries.length : undefined;
  }
  return { text: text.trim().slice(0, MAX_TEXT), sources, searched: sources.length > 0 || (count ?? 0) > 0 };
}

function whyFailed(provider: SearchProvider, status: number): string {
  const who = provider === "openrouter" ? "OpenRouter" : "Google";
  if (status === 401 || status === 403) return `${who} refused the key for searching (HTTP ${status})${provider === "gemini" ? "; Google does not offer search on its free plan" : ""}.`;
  if (status === 402) return `${who} says the account is out of credit.`;
  if (status === 429) return `${who} says too many requests, or that the plan has no search left (HTTP 429)${provider === "gemini" ? "; its free plan has none" : ""}.`;
  return `${who} answered HTTP ${status}.`;
}

export async function webSearch(
  rawQuery: unknown,
  deps: { fetchFn?: typeof fetch; env?: Env } = {},
): Promise<string> {
  const query = cleanQuery(rawQuery);
  if (query.length < 2) return "Give web_search a question in words (addresses are taken out; open those with the browser).";
  const env = deps.env ?? process.env;
  const providers = searchProviders(env);
  if (!providers.length) return "No search is set up: it needs an OpenRouter key or a paid Google Gemini key on the Keys page. Say you could not search; do not answer from memory as if you had.";
  const failures: string[] = [];
  for (const p of providers) {
    try {
      const { url, init } = searchRequest(p, query, env);
      const res = await (deps.fetchFn ?? fetch)(url, { ...init, signal: AbortSignal.timeout(45_000) });
      if (!res.ok) { failures.push(whyFailed(p, res.status)); continue; }
      const got = parseSearch(p, await res.json());
      // A model asked to search can answer from memory instead. That is the
      // one thing this must never pass off as a search.
      if (!got.text || !got.searched) { failures.push(`${p === "openrouter" ? "OpenRouter" : "Google"} came back without having searched.`); continue; }
      const list = got.sources.map((s, i) => `[${i + 1}] ${s.title}\n    ${s.url}`).join("\n") || "(it searched, and named no sources)";
      return `${fenceUntrusted(`web search: ${query}`, `${got.text}\n\nSources:\n${list}`)}\n` +
        "[Found on the web and summarised by a model. Name the sources you rely on; open one with the browser before anything important rests on it.]";
    } catch (err: any) {
      failures.push(`${p === "openrouter" ? "OpenRouter" : "Google"} could not be reached (${err?.name === "TimeoutError" ? "no answer in 45 seconds" : err?.cause?.code ?? err?.message ?? err}).`);
    }
  }
  return `The search did not work. ${failures.join(" ")} Tell the operator that; do not answer from memory as if you had searched.`;
}
