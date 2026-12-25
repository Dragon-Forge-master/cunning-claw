import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { anthropicClient, thinkingFor } from "./claude-call.js";
import { catalog, priceForModel } from "./brain.js";
import { config } from "./config.js";
import { visionRequest } from "./home-vision.js";

test("a key pasted on the Keys page reaches the very next Anthropic call, and so does a changed one", async () => {
  // The page said "saved — working immediately"; the client had been built at
  // import with no key and kept none, so every turn failed until a restart.
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(String(req.headers.authorization ?? ""));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ id: "m", type: "message", role: "assistant", model: "m", content: [], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const before = { key: process.env.ANTHROPIC_API_KEY, base: process.env.ANTHROPIC_BASE_URL };
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    delete process.env.ANTHROPIC_API_KEY;
    const ask = () => anthropicClient().messages.create({ model: "m", max_tokens: 1, messages: [{ role: "user", content: "x" }] });
    await assert.rejects(async () => ask(), "no key, no call");
    process.env.ANTHROPIC_API_KEY = "synthetic-first";
    await ask();
    process.env.ANTHROPIC_API_KEY = "synthetic-second";
    await ask();
    assert.deepEqual(seen, ["Bearer synthetic-first", "Bearer synthetic-second"]);
    assert.equal(anthropicClient(), anthropicClient(), "one client per key, not one per call");
  } finally {
    for (const [name, was] of [["ANTHROPIC_API_KEY", before.key], ["ANTHROPIC_BASE_URL", before.base]] as const) {
      if (was === undefined) delete process.env[name]; else process.env[name] = was;
    }
    server.close();
  }
});

test("thinking and effort go only to models that take them", () => {
  // Haiku 4.5 refuses both, and the shipped Anthropic brain was Haiku 4.5
  // with neither switched off: an install still naming it must work too.
  for (const old of ["claude-haiku-4-5", "claude-haiku-4-5-20251001", "claude-sonnet-4-5", "claude-sonnet-4-20250514", "claude-opus-4-1-20250805", "claude-3-5-haiku-latest"]) {
    assert.deepEqual(thinkingFor(old, "high"), { params: {}, headers: {} }, old);
  }
  for (const now of ["claude-haiku-5-5", "claude-opus-5-6", "claude-sonnet-5-6", "claude-sonnet-4-6", "claude-opus-4-8", "claude-fable-5-2"]) {
    const { params, headers } = thinkingFor(now, "medium");
    assert.equal(params.thinking?.type, "adaptive", now);
    assert.equal(params.output_config?.effort, "medium", now);
    // The prompt changes every turn and old turns are trimmed, so earlier
    // thinking no longer matches; unasked, that can be a 400 mid-conversation.
    assert.equal(params.thinking?.block_binding?.prefix_mismatch_behavior, "drop_block", now);
    assert.match(headers["anthropic-beta"] ?? "", /thinking-binding-controls/, `${now}: the setting is refused without its header`);
  }
});

test("no shipped brain sits on a model its maker has shut down", () => {
  // Google's deprecations page, read 23 Dec 2026: 2.5 Pro and 2.5 Flash went
  // on 1 December, and OpenRouter lists neither. "Pro" was one of the brains
  // trusted to read email.
  const gone = /gemini-2\.5-(pro|flash)$|gemini-2\.0-|gemini-3-pro-preview$/;
  for (const b of catalog()) assert.doesNotMatch(b.model, gone, `brain ${b.id}`);
  assert.doesNotMatch(config.model, gone, "config.model");
  assert.doesNotMatch(String(config.brain?.openai?.model), gone, "brain.openai.model");
});

test("the current Claude models are priced as themselves, not by an older name they begin with", () => {
  // "claude-opus-5-6" begins with "claude-opus-5", which was down at $15/$75.
  assert.deepEqual(priceForModel("claude-opus-5-6"), { inputPerMillion: 4, outputPerMillion: 20 });
  assert.deepEqual(priceForModel("claude-opus-5"), { inputPerMillion: 5, outputPerMillion: 25 });
  assert.deepEqual(priceForModel("claude-sonnet-5-6"), { inputPerMillion: 2, outputPerMillion: 10 });
  assert.deepEqual(priceForModel("claude-haiku-5-5"), { inputPerMillion: 0.1, outputPerMillion: 0.5 });
});

test("a caption from a Claude model that thinks has room for the words as well", () => {
  const ask = { system: "s", prompt: "p", maxTokens: 80 };
  const body = (model: string) => JSON.parse(String(visionRequest(
    { id: "v", label: "v", provider: "anthropic", model }, Buffer.from("x"), "image/png", ask, { ANTHROPIC_API_KEY: "synthetic" },
  ).init.body));
  assert.ok(body("claude-haiku-5-5").max_tokens >= 1000, "thinking counts towards the cap");
  assert.equal(body("claude-haiku-5-5").output_config.effort, "low");
  assert.equal(body("claude-haiku-4-5").max_tokens, 80, "a model that does not think keeps the short cap");
  assert.equal(body("claude-haiku-4-5").output_config, undefined, "and is not sent a setting it refuses");
});
