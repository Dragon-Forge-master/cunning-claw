import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { completeOllama, contextFor, forgetOllamaForTests, isOllama, OllamaError, ollamaOrigin, patientFetch, promptChars, toNativeMessages } from "./ollama-native.js";
import { completeOpenAi } from "./openai-compat.js";
import { forgetLocalModelsForTests } from "./local-model.js";

/** Ollama's own refusal since v0.30.9, word for word. */
const TOO_LONG = "the prompt is longer than the context length currently available to the model; shorten the prompt, adjust the context length in settings, or use a model with a longer context length";

/**
 * A stand-in Ollama that behaves as the real one does where it matters here:
 * a 4,096-token context unless the request asks for more, and a refusal when
 * the prompt does not fit.
 */
async function standInOllama(opts: { maxContext?: number; tools?: boolean; reply?: (body: any) => any[] } = {}) {
  const chats: any[] = [];
  const openAiCalls: any[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const json = (status: number, body: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
      if (req.url === "/api/version") return json(200, { version: "0.40.24" });
      if (req.url === "/v1/models") return json(200, { data: [{ id: "gemma4:12b" }] });
      if (req.url === "/api/show") return json(200, { model_info: { "general.architecture": "gemma4", "gemma4.context_length": opts.maxContext ?? 262144 }, capabilities: ["completion", "tools"] });
      const body = JSON.parse(raw);
      const promptTokens = Math.ceil(JSON.stringify(body.messages).length / 4);
      if (req.url === "/v1/chat/completions") {
        openAiCalls.push(body);
        // The OpenAI door cannot set the context: it is whatever the machine defaults to.
        return promptTokens > 4096 ? json(400, { error: { message: TOO_LONG, type: "invalid_request_error", param: null, code: null } }) : json(200, { choices: [{ message: { role: "assistant", content: "ok" } }] });
      }
      if (req.url !== "/api/chat") return json(404, { error: "not found" });
      chats.push(body);
      if (body.tools && opts.tools === false) return json(400, { error: `registry.ollama.ai/library/${body.model} does not support tools` });
      if (promptTokens > (body.options?.num_ctx ?? 4096)) return json(400, { error: TOO_LONG });
      const lines = (opts.reply?.(body) ?? [
        { message: { role: "assistant", content: "Hello" } },
        { message: { role: "assistant", content: ", sir." } },
        { message: { role: "assistant", content: "" }, done: true, done_reason: "stop", prompt_eval_count: promptTokens, eval_count: 4 },
      ]).map((l) => JSON.stringify({ model: body.model, ...l }) + "\n").join("");
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      // Cut mid-line, as a network does.
      const cut = Math.floor(lines.length / 2) + 3;
      res.write(lines.slice(0, cut));
      setTimeout(() => res.end(lines.slice(cut)), 10);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return { url, chats, openAiCalls, close: () => server.close() };
}

const fresh = () => { forgetOllamaForTests(); forgetLocalModelsForTests(); };
/** About as much as the claw really sends: ~42,000 characters of instructions. */
const BIG_SYSTEM = "You are Cunning Claw. ".repeat(1900);
const spec = (url: string) => ({ id: "local", label: "Local", provider: "openai", model: "gemma4:12b", baseUrl: url }) as any;

test("the context asked for holds what is sent, is one of Ollama's own stops, and never shrinks", () => {
  assert.equal(contextFor(2000, 8192, null), 8192, "a short chat still gets a sensible window");
  assert.equal(contextFor(94_000, 8192, null), 65536, "the claw's real prompt (~94,000 characters) needs more than 32k once the reply is counted");
  assert.equal(contextFor(94_000, 8192, 40_000), 40_000, "never more than the model can hold");
  assert.equal(contextFor(2000, 8192, null, 65536), 65536, "a smaller message later does not make Ollama load the model again");
  assert.equal(contextFor(5_000_000, 8192, null), 262144, "past the last stop is the last stop");
});

test("the conversation is reshaped for /api/chat: pictures, tool calls and tool results", () => {
  const native = toNativeMessages([
    { role: "system", content: "sys" },
    { role: "user", content: [{ type: "text", text: "what is this?" }, { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } }] },
    { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.txt\"}" } }] },
    { role: "tool", tool_call_id: "call_1", content: "hello" },
  ]);
  assert.deepEqual(native[1], { role: "user", content: "what is this?", images: ["QUJD"] });
  assert.deepEqual(native[2].tool_calls, [{ function: { name: "read_file", arguments: { path: "a.txt" } } }], "arguments as an object, which is what Ollama wants");
  assert.deepEqual(native[3], { role: "tool", content: "hello", tool_name: "read_file" });
});

test("the offline brain works on a fresh Ollama: the claw asks for the context its instructions need", async () => {
  // Found 19 Dec on a fresh Windows install: "hello" failed twice with
  // Ollama's context refusal, because /v1/chat/completions cannot set the
  // context and the machine's default is 4,096. With the native route taken
  // out this test fails with that same refusal.
  fresh();
  const srv = await standInOllama();
  try {
    let streamed = "";
    const done = await completeOpenAi({ spec: spec(srv.url), system: BIG_SYSTEM, history: [{ role: "user", content: "hello" }], onText: (d) => { streamed += d; } });
    assert.equal(done.text, "Hello, sir.");
    assert.equal(streamed, "Hello, sir.", "streamed as it arrived, across a line cut in two");
    assert.equal(srv.openAiCalls.length, 0, "the OpenAI door was not used");
    const sent = srv.chats.at(-1);
    assert.ok(sent.options.num_ctx >= 32768, `asked for ${sent.options.num_ctx}`);
    assert.ok(Array.isArray(sent.tools) && sent.tools.length > 0, "his tools went with it");
    assert.ok(done.usage!.inputTokens > 4096);
  } finally {
    srv.close();
  }
});

test("a tool call comes back as a call the claw can run, with an id of its own", async () => {
  fresh();
  const srv = await standInOllama({ reply: () => [
    { message: { role: "assistant", content: "", tool_calls: [{ function: { index: 0, name: "system_status", arguments: {} } }, { function: { index: 1, name: "read_file", arguments: { path: "notes.txt" } } }] } },
    { message: { role: "assistant", content: "" }, done: true, prompt_eval_count: 10, eval_count: 5 },
  ] });
  try {
    const done = await completeOpenAi({ spec: spec(srv.url), system: "s", history: [{ role: "user", content: "read my notes" }], onText: () => {} });
    assert.deepEqual(done.toolUses.map((t) => [t.name, t.input]), [["system_status", {}], ["read_file", { path: "notes.txt" }]]);
    assert.equal(new Set(done.toolUses.map((t) => t.id)).size, 2);
    const again = await completeOpenAi({ spec: spec(srv.url), system: "s", history: [{ role: "user", content: "and again" }], onText: () => {} });
    assert.notEqual(again.toolUses[0].id, done.toolUses[0].id, "ids do not repeat between replies, or a result would answer the wrong call");
  } finally {
    srv.close();
  }
});

test("a model that cannot use tools still talks through Ollama's own API, and says what it cannot do", async () => {
  fresh();
  const srv = await standInOllama({ tools: false });
  try {
    const done = await completeOpenAi({ spec: spec(srv.url), system: "s", history: [{ role: "user", content: "hello" }], onText: () => {} });
    assert.equal(done.text, "Hello, sir.");
    assert.equal("tools" in srv.chats.at(-1), false);
    assert.match(done.note ?? "", /cannot use tools/);
  } finally {
    srv.close();
  }
});

test("a model too small for the claw's instructions is said in words, with the fix", async () => {
  fresh();
  const srv = await standInOllama({ maxContext: 8192 });
  try {
    await assert.rejects(
      completeOpenAi({ spec: spec(srv.url), system: BIG_SYSTEM, history: [{ role: "user", content: "hello" }], onText: () => {} }),
      (err: Error) => /too small a memory window/.test(err.message) && /Context length/.test(err.message) && !/invalid_request_error/.test(err.message),
    );
  } finally {
    srv.close();
  }
});

test("only Ollama is spoken to natively; any other local runtime keeps the OpenAI door", async () => {
  fresh();
  assert.equal(ollamaOrigin("http://localhost:11434/v1/"), "http://localhost:11434");
  assert.equal(await isOllama("http://127.0.0.1:1/v1", (async () => new Response(JSON.stringify({ version: "0.40.24" }))) as any), true);
  assert.equal(await isOllama("http://127.0.0.1:2/v1", (async () => new Response(JSON.stringify({ data: [] }))) as any), false, "LM Studio and llama.cpp have no /api/version");
  assert.equal(await isOllama("http://127.0.0.1:3/v1", (async () => { throw new Error("ECONNREFUSED"); }) as any), false);
});

test("Ollama's refusal keeps its own words for the caller to read", async () => {
  fresh();
  const srv = await standInOllama({ tools: false });
  try {
    await assert.rejects(
      completeOllama({ baseUrl: srv.url, model: "gemma4:12b", messages: [{ role: "user", content: "hi" }], tools: [{ type: "function", function: { name: "x" } }], maxTokens: 100, onText: () => {} }),
      (err: unknown) => err instanceof OllamaError && err.status === 400 && /does not support tools/.test(err.detail),
    );
  } finally {
    srv.close();
  }
});

test("a screenshot is weighed as a picture, not as half a megabyte of text", async () => {
  // Found 22 Dec 2026: one 600 KB PNG asked for 131,072 tokens of context, and
  // since the size never shrinks, so did every message after it.
  fresh();
  const o = await standInOllama();
  try {
    const run = (messages: any[]) => completeOllama({ baseUrl: o.url, model: "gemma4:12b", messages, maxTokens: 1024, onText: () => {} }).catch(() => null);
    const system = { role: "system", content: BIG_SYSTEM };
    await run([system, { role: "user", content: "hi" }]);
    await run([system, { role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(800_000)}` } }] }]);
    await run([system, { role: "user", content: "hi" }]);
    const asked = o.chats.map((c) => c.options.num_ctx);
    // Room for a picture may take it up one stop, never to the 131,072 it asked for.
    assert.ok(asked[1] <= 32_768, `asked for ${asked[1]}`);
    assert.equal(asked[2], asked[1]);
    assert.equal(o.chats[1].messages[1].images[0].length, 800_000, "the picture itself is still sent whole");
    assert.ok(promptChars([{ role: "user", content: "", images: ["A".repeat(800_000)] }]) > 5000, "and it is not counted as nothing");
  } finally { o.close(); }
});

test("an Ollama started a moment after the first try is spoken to natively on the next", async () => {
  fresh();
  let up = false, clock = 1000;
  const f = (async () => { if (!up) throw new Error("ECONNREFUSED"); return new Response('{"version":"0.40.24"}'); }) as any;
  assert.equal(await isOllama("http://127.0.0.1:4/v1", f, () => clock), false);
  up = true; clock += 3000;
  assert.equal(await isOllama("http://127.0.0.1:4/v1", f, () => clock), true);
});

test("the local request has no five-minute clock of its own, and STOP still ends it", async () => {
  // Node's fetch gives up when no reply has begun after 300 s. Waiting that
  // out in a test is no use, so this pins what is used, and that it stops.
  const src = (await import("node:fs")).readFileSync(new URL("./ollama-native.ts", import.meta.url), "utf-8");
  assert.match(src.slice(src.indexOf("export async function completeOllama")), /fetchFn: FetchLike = patientFetch/);
  const server = http.createServer((req, res) => {
    if (req.url === "/silent") return;
    res.writeHead(200); res.write("one\n");
    if (req.url === "/ok") res.end("two");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.equal(await (await patientFetch(`${at}/ok`)).text(), "one\ntwo");
    const before = new AbortController();
    const silent = patientFetch(`${at}/silent`, { signal: before.signal });
    setTimeout(() => before.abort(), 20);
    await assert.rejects(silent);
    const during = new AbortController();
    const res = await patientFetch(`${at}/half`, { signal: during.signal });
    setTimeout(() => during.abort(), 20);
    await assert.rejects(res.text());
  } finally { server.closeAllConnections(); server.close(); }
});
