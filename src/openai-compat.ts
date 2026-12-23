import type Anthropic from "@anthropic-ai/sdk";
import { completeOllama, isOllama, OllamaError, promptChars, toNativeMessages } from "./ollama-native.js";
import { resolveLocalModel } from "./local-model.js";
import { config } from "./config.js";
import { capName, openAiEndpoint, isLocalEndpoint, type BrainSpec } from "./brain.js";
import { toolDefinitions } from "./tools.js";
import { toolDefinitions as mcpToolDefinitions, jsonSchemaForOpenAi } from "./mcp.js";

export type OpenAiChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: {
    id: string;
    type: "function";
    function: { name: string; arguments: string };
    extra_content?: unknown;
  }[];
  tool_call_id?: string;
};

/**
 * Gemini's thought signatures.
 *
 * Gemini 3 thinks before it calls a tool, and through Google's own
 * OpenAI-compatible endpoint it hands back an opaque signature of that
 * thinking on the call, as `tool_calls[].extra_content.google.thought_signature`.
 * The next request must carry it back on the same call, or Google refuses the
 * whole request: "Function call is missing a thought_signature in functionCall
 * parts" (400). Found on the first real coding job through the Google direct
 * brain — the model called delegate_code, and the very next request died, so
 * every tool-using turn on that brain failed after its first tool call.
 *
 * History is stored Anthropic-shaped and may be sent to Anthropic later, which
 * refuses unknown fields on a tool_use block, so the signature is not written
 * into history. It is kept here, by tool-call id, and added back only for
 * Google's endpoint. A call with no signature — history from before a restart,
 * or a call another brain made — gets the value Google documents for calls it
 * did not generate ("skip_thought_signature_validator", thought-signatures FAQ),
 * on the first call of each step, which is the only one Google checks.
 */
const signatures = new Map<string, unknown>();
const SIGNATURE_CAP = 2000;
export const GEMINI_SKIP_SIGNATURE = "skip_thought_signature_validator";

function rememberSignature(id: string, extra: unknown): void {
  if (!id || !extra || typeof extra !== "object") return;
  signatures.delete(id);
  signatures.set(id, extra);
  // Oldest first out: a long-running claw must not grow this without bound.
  while (signatures.size > SIGNATURE_CAP) signatures.delete(signatures.keys().next().value as string);
}

/** Google's own OpenAI-compatible endpoint, the one that checks signatures. */
export function isGeminiDirect(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname === "generativelanguage.googleapis.com";
  } catch {
    return false;
  }
}

function flattenToolContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return JSON.stringify(content ?? "");
  return content
    .map((block: any) => {
      if (block?.type === "text") return block.text;
      // Images are lifted out of the tool result and sent as a separate user
      // message — see imagesFromToolContent. A `tool` message may only carry
      // text, so this is the note left in its place.
      if (block?.type === "image") return "[screenshot attached below]";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/**
 * Pull image blocks out of a tool result.
 *
 * Gemini Flash, Gemini Pro and gpt-4.1-nano all take image input, but the
 * OpenAI chat schema will not carry an image inside a `tool` message. So the
 * screenshot travels as a `user` message immediately after the tool result,
 * which is where the model expects to find it.
 *
 * This was dropping every screenshot on the floor: the adapter replaced them
 * with a "no vision on this provider" note, which was true of the placeholder
 * and false of the models. Removing Anthropic therefore blinded the assistant,
 * and it noticed before we did.
 */
function imagesFromToolContent(content: unknown): OpenAiChatMessage[] {
  if (!Array.isArray(content)) return [];
  const parts = content
    .filter((b: any) => b?.type === "image" && b?.source?.type === "base64" && b.source.data)
    // The provider hard-fails the WHOLE request over one undecodable image
    // ("Failed to decode image data"), so nothing leaves without a real
    // PNG/JPEG/WebP header and a sane size. A dropped frame costs a retake;
    // a poisoned request costs the turn.
    .filter((b: any) => {
      try {
        const head = Buffer.from(String(b.source.data).slice(0, 32), "base64");
        const png = head.length > 7 && head.readUInt32BE(0) === 0x89504e47;
        const jpg = head.length > 2 && head[0] === 0xff && head[1] === 0xd8;
        const webp = head.length > 11 && head.toString("ascii", 0, 4) === "RIFF" && head.toString("ascii", 8, 12) === "WEBP";
        // No lower bound: a 1x1 PNG is ~100 bytes and perfectly decodable —
        // the magic bytes are the real test. Only the huge get dropped.
        const sane = b.source.data.length < 9_000_000;
        return (png || jpg || webp) && sane;
      } catch {
        return false;
      }
    })
    .map((b: any) => ({
      type: "image_url" as const,
      image_url: { url: `data:${b.source.media_type || "image/png"};base64,${b.source.data}` },
    }));
  if (!parts.length) return [];
  return [{
    role: "user",
    content: [{ type: "text" as const, text: "Screenshot from the tool call above." }, ...parts] as any,
  }];
}

/** Convert stored Anthropic-shaped history into OpenAI chat messages. */
export function toOpenAiMessages(
  system: string,
  history: Anthropic.MessageParam[],
  opts: { gemini?: boolean } = {},
): OpenAiChatMessage[] {
  const out: OpenAiChatMessage[] = [{ role: "system", content: system }];
  for (const m of history) {
    if (m.role === "user" && typeof m.content === "string") {
      out.push({ role: "user", content: m.content });
      continue;
    }
    if (m.role === "user" && Array.isArray(m.content)) {
      for (const block of m.content as any[]) {
        if (block.type === "tool_result") {
          out.push({
            role: "tool",
            tool_call_id: block.tool_use_id,
            content: flattenToolContent(block.content),
          });
          // The image cannot ride inside the tool message, so it follows it.
          out.push(...imagesFromToolContent(block.content));
        }
      }
      continue;
    }
    if (m.role === "assistant" && Array.isArray(m.content)) {
      const text = (m.content as any[])
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("");
      const tool_calls = (m.content as any[])
        .filter((b) => b.type === "tool_use")
        .map((b) => ({
          id: b.id,
          type: "function" as const,
          function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
          ...(opts.gemini && signatures.has(b.id) ? { extra_content: signatures.get(b.id) } : {}),
        }));
      if (opts.gemini && tool_calls.length && !("extra_content" in tool_calls[0])) {
        (tool_calls[0] as any).extra_content = { google: { thought_signature: GEMINI_SKIP_SIGNATURE } };
      }
      out.push({
        role: "assistant",
        // Empty string, never null: OpenRouter tolerates null content on
        // tool-call messages, but Ollama's server rejects it outright —
        // "invalid message content type: <nil>" — killing every Local turn
        // whose history contained a tool call.
        content: text || "",
        ...(tool_calls.length ? { tool_calls } : {}),
      });
    }
  }
  return out;
}

export function openAiToolSchema(includeMcp = true, tools?: Anthropic.Tool[]) {
  // Flash, Pro, nano, DeepSeek and local Ollama all come through here.
  // Anthropic already receives MCP tools via agent.buildTools; this path used
  // to send only built-ins, so the model saw names in mcp_status and guessed.
  // A heartbeat leaves them out (includeMcp false): see agent.callBrain.
  // `tools` is the agent's own list for this call (the tool diet's choice),
  // so both providers are offered exactly the same set.
  const list = tools ?? [...toolDefinitions, ...(includeMcp ? mcpToolDefinitions() : [])];
  return list.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: jsonSchemaForOpenAi(t.input_schema),
    },
  }));
}

export type OpenAiCompletion = {
  text: string;
  blocks: Anthropic.ContentBlock[];
  toolUses: { id: string; name: string; input: unknown }[];
  usage?: { inputTokens: number; outputTokens: number };
  /** Something the operator should be told about this call, in plain words; the agent says it once. */
  note?: string;
};

const NO_TOOLS = /does not support tools|tool.{0,20}not supported/i;
const TOO_LONG = /longer than the context length|context length|context window|exceeds? the (?:available )?context/i;

function noToolsNote(model: string): string {
  return `This offline model (${model}) cannot use tools, so I can talk but not act: no files, no browser, no commands. For an offline brain that can, run \`ollama pull llama3.2\` and pick it.`;
}

/** What to do when a local runtime's context cannot hold the request, with the size it would need. */
function tooLongNote(model: string, chars: number): string {
  const tokens = Math.ceil(chars / 3.3 / 1000) * 1000;
  return `The offline model (${model}) was given too small a memory window for my instructions, which come to about ${tokens.toLocaleString("en-GB")} tokens. ` +
    `In the Ollama app open Settings and move "Context length" to 64k (32k at the very least), then ask me again. In another runtime, raise its context length the same way.`;
}

export async function completeOpenAi(opts: {
  spec: BrainSpec;
  system: string;
  history: Anthropic.MessageParam[];
  onText: (delta: string) => void;
  /** False leaves MCP connector schemas out of the request (heartbeats). */
  mcpTools?: boolean;
  /** The exact tool list to offer; overrides mcpTools when given. */
  tools?: Anthropic.Tool[];
  /** Aborted when the operator says stop, or the watchdog gives up on the turn. */
  signal?: AbortSignal;
}): Promise<OpenAiCompletion> {
  const brain = openAiEndpoint(opts.spec);
  const key = process.env[brain.apiKeyEnv];
  // A local runtime (Ollama, llama.cpp, LM Studio) serves the same API with no
  // auth. Demanding a key there would block offline use for no reason.
  if (!key && !isLocalEndpoint(brain.baseUrl)) {
    throw new Error(`Missing ${brain.apiKeyEnv} for the OpenAI-compatible provider.`);
  }

  // An offline runtime is asked for a model it actually has (src/local-model.ts).
  const model = isLocalEndpoint(brain.baseUrl) ? await resolveLocalModel(brain.baseUrl, brain.model) : brain.model;
  let note: string | undefined;
  if (model !== brain.model) {
    note = `The offline model this install names (${brain.model}) is not on this machine, so I am using ${model}, which is.`;
  }

  let payload: Record<string, unknown> = {
    model,
    // OpenAI's own newer models refuse the old name for this; everyone else only knows the old name.
    [capName(brain.baseUrl)]: opts.spec.maxTokens ?? config.maxTokens,
    // An aside (agent.quickAnswer) offers no tools at all, and several
    // servers reject an empty list outright, so the key is left off instead.
    ...(opts.tools && !opts.tools.length ? {} : { tools: openAiToolSchema(opts.mcpTools !== false, opts.tools) }),
    messages: toOpenAiMessages(opts.system, opts.history, { gemini: isGeminiDirect(brain.baseUrl) }),
  };

  const headers = {
    ...(key ? { Authorization: `Bearer ${key}` } : {}),
    "Content-Type": "application/json",
  };

  // Ollama is spoken to in its own API, because only there can the claw ask
  // for a context big enough to hold its instructions (src/ollama-native.ts).
  if (isLocalEndpoint(brain.baseUrl) && await isOllama(brain.baseUrl)) {
    const run = (tools?: unknown[]) => completeOllama({
      baseUrl: brain.baseUrl, model, messages: payload.messages as any[], tools,
      maxTokens: opts.spec.maxTokens ?? config.maxTokens, onText: opts.onText, signal: opts.signal,
    });
    const offered = "tools" in payload ? (payload.tools as unknown[]) : undefined;
    try {
      let done;
      try {
        done = await run(offered);
      } catch (err) {
        if (!(err instanceof OllamaError) || !offered || !NO_TOOLS.test(err.detail)) throw err;
        note = `${note ? `${note} ` : ""}${noToolsNote(model)}`;
        done = await run(undefined);
      }
      return { ...assemble(done.text, done.calls, done.usage), note };
    } catch (err: any) {
      if (opts.signal?.aborted) throw err;
      if (err instanceof OllamaError) {
        if (TOO_LONG.test(err.detail)) throw new Error(tooLongNote(model, promptChars(toNativeMessages(payload.messages as any[]), payload.tools as unknown[] | undefined)));
        throw err;
      }
      const code = err?.cause?.code ?? err?.code ?? err?.message ?? String(err);
      throw new Error(`Nothing answered at ${brain.baseUrl} (${code}). Start the local runtime — \`ollama serve\` — or pick a cloud brain.`, { cause: err });
    }
  }

  // undici reports every network failure as a bare "fetch failed", which is
  // what the HUD showed when Ollama was not running. Name the endpoint and,
  // for a local runtime, the one command that fixes it. An abort is the
  // operator's own doing and is passed through untouched.
  const post = async (body: unknown): Promise<Response> => {
    try {
      return await fetch(`${brain.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: opts.signal,
      });
    } catch (err: any) {
      if (opts.signal?.aborted) throw err;
      const code = err?.cause?.code ?? err?.message ?? String(err);
      throw new Error(
        isLocalEndpoint(brain.baseUrl)
          ? `Nothing answered at ${brain.baseUrl} (${code}). Start the local runtime — \`ollama serve\` — or pick a cloud brain.`
          : `Could not reach ${brain.baseUrl} (${code}). Check the network connection.`,
        { cause: err },
      );
    }
  };

  let res = await post({ ...payload, stream: true });

  if (!res.ok) {
    let detail = await res.text();
    // Some offline models cannot call tools at all (Ollama: "does not support
    // tools"). Refusing to speak for that reason leaves the operator with a
    // dead brain and an error; he can still talk, so he talks, and says once
    // what he cannot do and which model would fix it.
    if ((res.status === 400 || res.status === 422) && "tools" in payload && NO_TOOLS.test(detail)) {
      const { tools: _dropped, ...bare } = payload;
      payload = bare;
      note = `${note ? `${note} ` : ""}${noToolsNote(model)}`;
      res = await post({ ...payload, stream: true });
      if (!res.ok) detail = await res.text();
    }
    // A local runtime whose context is smaller than the claw's instructions
    // (LM Studio, llama.cpp, or an Ollama reached some other way): said in
    // words the operator can act on, not as the runtime's JSON.
    if (!res.ok && isLocalEndpoint(brain.baseUrl) && TOO_LONG.test(detail)) {
      throw new Error(tooLongNote(model, promptChars(toNativeMessages(payload.messages as any[]), payload.tools as unknown[] | undefined)));
    }
    if (!res.ok) {
      // Some local servers refuse stream+tools. Fall back once, non-streaming.
      if (res.status === 400 || res.status === 422) {
        res = await post({ ...payload, stream: false });
        if (!res.ok) {
          const again = await res.text();
          throw new Error(`OpenAI-compatible API ${res.status}: ${again.slice(0, 400)}`);
        }
        return { ...fromNonStream(await res.json(), opts.onText), note };
      }
      throw new Error(`OpenAI-compatible API ${res.status}: ${detail.slice(0, 400)}`);
    }
  }

  if (!res.body) {
    throw new Error("OpenAI-compatible API returned an empty body.");
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  const calls = new Map<number, { id: string; name: string; arguments: string; extra?: unknown }>();
  let usage: { inputTokens: number; outputTokens: number } | undefined;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const data = trimmed.slice(5).trim();
      if (data === "[DONE]") continue;
      let json: any;
      try {
        json = JSON.parse(data);
      } catch {
        continue;
      }
      const delta = json.choices?.[0]?.delta ?? {};
      if (typeof delta.content === "string" && delta.content) {
        text += delta.content;
        opts.onText(delta.content);
      }
      for (const part of delta.tool_calls ?? []) {
        // OpenAI streams a call in fragments and numbers each with `index`.
        // Google's endpoint sends each call whole, with an id and no index,
        // so `index ?? 0` put two parallel calls in one chunk into the same
        // slot and glued their names and arguments together. Without an
        // index, a new id is a new call; no id continues the last one.
        let idx: number;
        if (typeof part.index === "number") idx = part.index;
        else {
          const known = part.id ? [...calls.entries()].find(([, c]) => c.id === part.id)?.[0] : undefined;
          idx = known ?? (part.id ? calls.size : Math.max(0, calls.size - 1));
        }
        const cur = calls.get(idx) ?? { id: "", name: "", arguments: "" };
        if (part.id) cur.id = part.id;
        if (part.function?.name) cur.name += part.function.name;
        if (part.function?.arguments) cur.arguments += part.function.arguments;
        if (part.extra_content) cur.extra = part.extra_content;
        calls.set(idx, cur);
      }
      if (json.usage) usage = parseUsage(json.usage);
    }
  }

  return { ...assemble(text, [...calls.values()].map((c, i) => ({
    id: c.id || `call_${i}`,
    name: c.name,
    arguments: c.arguments,
    extra: c.extra,
  })), usage), note };
}

function parseToolArgs(raw: string): unknown {
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return { _raw: raw };
  }
}

function parseUsage(raw: any): { inputTokens: number; outputTokens: number } | undefined {
  const input = Number(raw?.prompt_tokens ?? raw?.input_tokens ?? 0);
  const output = Number(raw?.completion_tokens ?? raw?.output_tokens ?? 0);
  if (!input && !output) return undefined;
  return { inputTokens: input, outputTokens: output };
}

function assemble(
  text: string,
  calls: { id: string; name: string; arguments: string; extra?: unknown }[],
  usage?: { inputTokens: number; outputTokens: number },
): OpenAiCompletion {
  const toolUses = calls
    .filter((c) => c.name)
    .map((c, i) => {
      const id = c.id || `call_${i}`;
      rememberSignature(id, c.extra);
      return { id, name: c.name, input: parseToolArgs(c.arguments) };
    });
  const blocks: any[] = [];
  if (text) blocks.push({ type: "text", text });
  for (const tu of toolUses) {
    blocks.push({ type: "tool_use", id: tu.id, name: tu.name, input: tu.input });
  }
  return { text, blocks, toolUses, usage };
}

function fromNonStream(json: any, onText: (delta: string) => void): OpenAiCompletion {
  const msg = json.choices?.[0]?.message ?? {};
  const text = typeof msg.content === "string" ? msg.content : "";
  if (text) onText(text);
  const calls = (msg.tool_calls ?? []).map((c: any, i: number) => ({
    id: c.id || `call_${i}`,
    name: c.function?.name ?? "",
    arguments: c.function?.arguments ?? "",
    extra: c.extra_content,
  }));
  return assemble(text, calls, parseUsage(json.usage));
}
