/**
 * Ollama, spoken to in its own API, so the claw can ask for the memory it needs.
 *
 * The claw's instructions and tool list come to about 25,000 tokens. Ollama
 * gives a model a 4,096-token context on any machine with under 24 GiB of
 * VRAM, and since v0.30.9 it refuses a message that does not fit instead of
 * cutting it. So the offline brain — the one meant to "just work" — failed on
 * the first "hello" of a fresh install (19 Dec, the operator's own new
 * Windows machine: "the prompt is longer than the context length currently
 * available to the model"). The fix a user could apply is a slider in
 * Ollama's settings that nothing told them about.
 *
 * Ollama's OpenAI-compatible endpoint cannot set the context per request
 * ("The OpenAI API does not have a way of setting the context size",
 * docs.ollama.com/api/openai-compatibility, read 19 Dec 2026). Its native
 * POST /api/chat can: options.num_ctx. So when the local runtime is Ollama,
 * the same conversation is sent there, with a context sized to what is being
 * sent, and the operator never meets the slider.
 *
 * A leaf: fetch is a parameter. It returns the raw text and tool calls; the
 * caller (openai-compat.ts) assembles them the way it does for every other
 * OpenAI-shaped brain, so nothing downstream knows which door was used.
 */

import http from "node:http";
import { Readable } from "node:stream";

type FetchLike = (url: string, init?: any) => Promise<Response>;

/**
 * fetch for a model on this machine. Node's own gives up when no reply has
 * begun after 300 seconds, and a PC with no graphics card can take longer than
 * that to load a model and read the claw's instructions; the operator was then
 * told to start a runtime that was already running, and working. This has no
 * clock of its own: STOP and the turn's watchdog end it, through the signal.
 */
export const patientFetch: FetchLike = (url, init = {}) => {
  if (!url.startsWith("http://")) return fetch(url, init);
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: init.method ?? "GET", headers: init.headers, signal: init.signal }, (res) => {
      // Response refuses a body with some statuses (204); a throw here would be nobody's.
      try { resolve(new Response(Readable.toWeb(res) as ReadableStream, { status: res.statusCode ?? 502 })); } catch (err) { res.destroy(); reject(err); }
    });
    req.on("error", reject);
    req.end(init.body);
  });
};

/** Ollama's own slider stops; a context between them is rounded up to one. */
export const CONTEXT_STOPS = [8192, 16384, 32768, 65536, 131072, 262144];

/**
 * The context to ask for: what is being sent, room for the reply, and a
 * margin because the estimate is characters, not the model's own tokens.
 * Never more than the model can hold (`max`), never less than was asked for
 * earlier in this process (`floor`): every change of size makes Ollama load
 * the model again, so it grows by whole stops and does not shrink.
 */
export function contextFor(chars: number, replyTokens: number, max: number | null, floor = 0): number {
  const need = Math.ceil((chars / 3.3 + Math.min(Math.max(replyTokens, 512), 4096)) * 1.15);
  let stop = CONTEXT_STOPS.find((s) => s >= need) ?? CONTEXT_STOPS[CONTEXT_STOPS.length - 1];
  stop = Math.max(stop, floor);
  return max && max > 0 ? Math.min(stop, max) : stop;
}

/** http://localhost:11434/v1 → http://localhost:11434 */
export function ollamaOrigin(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
}

const isOllamaCache = new Map<string, { at: number; yes: boolean }>();
const maxCtxCache = new Map<string, number | null>();
const asked = new Map<string, number>();

/** Is the runtime at this address Ollama? It answers /api/version; nothing else here does. */
export async function isOllama(baseUrl: string, fetchFn: FetchLike = fetch, now: () => number = Date.now): Promise<boolean> {
  const origin = ollamaOrigin(baseUrl);
  const kept = isOllamaCache.get(origin);
  // A "no" is kept only a moment. It is also the answer of an Ollama not yet
  // started, and a minute of it sent the retry through the OpenAI door, where
  // the context cannot be set: the very failure this file exists to end.
  if (kept && now() - kept.at < (kept.yes ? 60_000 : 2_000)) return kept.yes;
  let yes = false;
  try {
    const res = await fetchFn(`${origin}/api/version`, { signal: AbortSignal.timeout(2000) });
    if (res.ok) {
      const j = (await res.json()) as { version?: unknown };
      yes = typeof j?.version === "string" && /^\d+\.\d+/.test(j.version);
    }
  } catch { /* not running, or not Ollama: the OpenAI door is used */ }
  isOllamaCache.set(origin, { at: now(), yes });
  return yes;
}

/** The most context this model can hold, from Ollama's own description of it; null if it will not say. */
export async function modelMaxContext(origin: string, model: string, fetchFn: FetchLike = fetch): Promise<number | null> {
  const key = `${origin}|${model}`;
  if (maxCtxCache.has(key)) return maxCtxCache.get(key)!;
  let max: number | null = null;
  try {
    const res = await fetchFn(`${origin}/api/show`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model }),
      signal: AbortSignal.timeout(4000),
    });
    if (res.ok) {
      const info = ((await res.json()) as { model_info?: Record<string, unknown> })?.model_info ?? {};
      for (const [k, v] of Object.entries(info)) {
        if (k.endsWith(".context_length") && typeof v === "number" && v > 0) max = v;
      }
    }
  } catch { /* unknown: ask for what is needed and let Ollama answer */ }
  maxCtxCache.set(key, max);
  return max;
}

export interface NativeMessage {
  role: string;
  content: string;
  images?: string[];
  tool_calls?: { function: { name: string; arguments: unknown } }[];
  tool_name?: string;
}

function parseArgs(raw: unknown): unknown {
  if (typeof raw !== "string") return raw ?? {};
  try { return raw ? JSON.parse(raw) : {}; } catch { return { _raw: raw }; }
}

/**
 * The conversation as openai-compat.ts shapes it, reshaped for /api/chat:
 * pictures move from data URLs to bare base64, a tool call's arguments from a
 * JSON string to an object, and a tool's result names its tool rather than
 * the call's id.
 */
export function toNativeMessages(messages: any[]): NativeMessage[] {
  const nameOf = new Map<string, string>();
  const out: NativeMessage[] = [];
  for (const m of messages) {
    const msg: NativeMessage = { role: String(m.role), content: "" };
    if (typeof m.content === "string") msg.content = m.content;
    else if (Array.isArray(m.content)) {
      const images: string[] = [];
      const text: string[] = [];
      for (const part of m.content) {
        if (part?.type === "text" && typeof part.text === "string") text.push(part.text);
        else if (part?.type === "image_url") {
          const b64 = /^data:[^;]+;base64,(.+)$/s.exec(String(part.image_url?.url ?? ""))?.[1];
          if (b64) images.push(b64);
        }
      }
      msg.content = text.join("\n");
      if (images.length) msg.images = images;
    }
    if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
      msg.tool_calls = m.tool_calls.map((c: any) => {
        if (c?.id && c?.function?.name) nameOf.set(String(c.id), String(c.function.name));
        return { function: { name: String(c?.function?.name ?? ""), arguments: parseArgs(c?.function?.arguments) } };
      });
    }
    if (m.role === "tool") {
      const name = nameOf.get(String(m.tool_call_id ?? ""));
      if (name) msg.tool_name = name;
    }
    out.push(msg);
  }
  return out;
}

/** What a picture costs in characters of context: about 2,000 tokens, whatever its file size. */
const PICTURE_CHARS = 6_600;

/**
 * How much there is to read. A picture is counted as a picture: its base64
 * was once counted as text, so one screenshot asked for four times the memory
 * and, because the size never shrinks, kept it until the claw was restarted.
 */
export function promptChars(messages: NativeMessage[], tools?: unknown[]): number {
  let pictures = 0;
  const words = messages.map(({ images, ...rest }) => { pictures += images?.length ?? 0; return rest; });
  return JSON.stringify(words).length + pictures * PICTURE_CHARS + (tools ? JSON.stringify(tools).length : 0);
}

export interface NativeResult {
  text: string;
  calls: { id: string; name: string; arguments: string }[];
  usage?: { inputTokens: number; outputTokens: number };
  /** The context that was asked for, for the operator's information and the tests. */
  numCtx: number;
}

/** Thrown with Ollama's own words, so the caller can recognise "does not support tools". */
export class OllamaError extends Error {
  constructor(readonly status: number, readonly detail: string) {
    super(`Ollama ${status}: ${detail.slice(0, 400)}`);
  }
}

export async function completeOllama(
  opts: {
    baseUrl: string;
    model: string;
    /** OpenAI-shaped messages, system first (toOpenAiMessages). */
    messages: any[];
    /** OpenAI-shaped tool list, or undefined for none. */
    tools?: unknown[];
    maxTokens: number;
    onText: (delta: string) => void;
    signal?: AbortSignal;
  },
  fetchFn: FetchLike = patientFetch,
): Promise<NativeResult> {
  const origin = ollamaOrigin(opts.baseUrl);
  const messages = toNativeMessages(opts.messages);
  const chars = promptChars(messages, opts.tools);
  const key = `${origin}|${opts.model}`;
  const numCtx = contextFor(chars, opts.maxTokens, await modelMaxContext(origin, opts.model, fetchFn), asked.get(key) ?? 0);
  asked.set(key, numCtx);

  const res = await fetchFn(`${origin}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: opts.model,
      messages,
      ...(opts.tools?.length ? { tools: opts.tools } : {}),
      stream: true,
      options: { num_ctx: numCtx, num_predict: opts.maxTokens },
    }),
    signal: opts.signal,
  });
  if (!res.ok) {
    let detail = await res.text().catch(() => "");
    try { detail = String(JSON.parse(detail)?.error ?? detail); } catch { /* plain text */ }
    throw new OllamaError(res.status, detail);
  }
  if (!res.body) throw new OllamaError(502, "an empty reply");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  const calls: NativeResult["calls"] = [];
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  let usage: NativeResult["usage"];
  const take = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let j: any;
    try { j = JSON.parse(trimmed); } catch { return; }
    // A fault can arrive mid-stream, as a line of its own.
    if (typeof j?.error === "string") throw new OllamaError(500, j.error);
    const delta = j?.message?.content;
    if (typeof delta === "string" && delta) { text += delta; opts.onText(delta); }
    for (const c of Array.isArray(j?.message?.tool_calls) ? j.message.tool_calls : []) {
      const name = String(c?.function?.name ?? "");
      if (!name) continue;
      const args = c?.function?.arguments;
      calls.push({
        // Ollama does not always number its calls; an id must still be unique
        // across the whole conversation, or a later result answers the wrong call.
        id: typeof c?.id === "string" && c.id ? c.id : `call_${stamp}_${calls.length}`,
        name,
        arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}),
      });
    }
    if (j?.done) {
      const input = Number(j.prompt_eval_count ?? 0), output = Number(j.eval_count ?? 0);
      if (input || output) usage = { inputTokens: input, outputTokens: output };
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) take(line);
  }
  take(buffer);
  return { text, calls, usage, numCtx };
}

export function forgetOllamaForTests(): void {
  isOllamaCache.clear();
  maxCtxCache.clear();
  asked.clear();
}
