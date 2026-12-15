import assert from "node:assert/strict";
import { config } from "./config.js";
import test, { after, before } from "node:test";
import {
  applyBrainCommand,
  bannerBrain,
  bootBrainLines,
  brainChain,
  catalog,
  defaultBrainId,
  formatCost,
  heartbeatBrainId,
  isGoogleAllowanceSpent,
  isFailoverError,
  lastTurnCost,
  pickBrain,
  pinBrain,
  pinnedBrainId,
  priceForModel,
  recordUsage,
  resetSpendForTests,
  sessionSpend,
} from "./brain.js";
import { isImageRejected } from "./brain.js";

before(() => { pinBrain(null); });
after(() => { pinBrain(null); });

test("the roster spans a real price ladder", () => {
  // Which brains exist is config and will change. What must hold is that there
  // is a ladder to choose from, that every rung is priced so the picker can
  // show what a choice costs, and that a frontier brain exists for the turns
  // the guard will insist on.
  const all = catalog();
  assert.ok(all.length >= 3, "a picker needs something to pick between");

  for (const b of all) {
    assert.ok(b.price, `${b.id} must carry a price for the picker`);
    assert.equal(typeof b.price!.in, "number");
    assert.equal(typeof b.price!.out, "number");
  }

  const cheapest = Math.min(...all.map((b) => b.price!.in));
  const dearest = Math.max(...all.map((b) => b.price!.in));
  assert.ok(dearest > cheapest, "a ladder, not a single rung");

  // Which provider sits at the top is the operator's choice. What must hold is
  // that the brains cleared to handle untrusted content are not the cheapest
  // thing on the shelf.
  const trusted = all.filter((b) => (config.routing?.trustedBrains ?? []).includes(b.id));
  assert.ok(trusted.length > 0, "at least one brain must be cleared for untrusted content");
  assert.ok(
    Math.max(...trusted.map((b) => b.price!.in)) > cheapest,
    "the trusted brain must not be the cheapest rung",
  );
});

test("the default is a working brain, and the heartbeat is not the dear one", () => {
  const all = catalog();
  const def = all.find((b) => b.id === defaultBrainId());
  const hb = all.find((b) => b.id === heartbeatBrainId());
  assert.ok(def, "the default must name a brain that exists");
  assert.ok(hb, "the heartbeat must name a brain that exists");
  // A quiet tick every 30 minutes should not cost what hard reasoning costs.
  assert.ok(hb!.price!.in <= def!.price!.in, "heartbeat must not be dearer than the default");
});

test("a pin never drags the heartbeat with it", () => {
  try {
    const target = catalog().find((b) => b.id !== heartbeatBrainId())!;
    const msg = pinBrain(target.id);
    assert.match(msg, new RegExp(target.label, "i"));
    assert.equal(pinnedBrainId(), target.id);
    assert.equal(pickBrain("user").id, target.id);
    assert.equal(pickBrain("heartbeat").id, heartbeatBrainId(),
      "the heartbeat keeps its own brain regardless of the pin");
    assert.equal(brainChain("user").length, 1, "a pin is strict — no fallbacks");
    assert.ok(brainChain("heartbeat").map((b) => b.id).includes(heartbeatBrainId()));
  } finally {
    pinBrain(null);
  }
});

test("a pin in force is named at boot, and the banner names the brain turns really use", () => {
  // 9 to 25 Sept: every boot said "brain flash · <Lite's model>" and nothing
  // said a pin was in force. Fails with the PIN line or the banner fix removed.
  try {
    pinBrain(null);
    assert.equal(bootBrainLines().some((l) => /PIN in force/.test(l)), false);
    assert.doesNotMatch(bannerBrain(), /PINNED/);
    const target = catalog().find((b) => b.id !== defaultBrainId())!;
    pinBrain(target.id);
    const lines = bootBrainLines();
    assert.match(lines[0], new RegExp(`PIN in force: every turn uses ${target.id}`));
    assert.ok(lines.some((l) => l.startsWith(`  Brain ${target.id}:`) && /PINNED/.test(l)));
    assert.equal(bannerBrain(), `${target.id} · ${target.model} (PINNED)`);
  } finally {
    pinBrain(null);
  }
});

test("/brain commands pin, list, and clear without a model call", () => {
  try {
    const some = catalog()[0];
    assert.match(applyBrainCommand("/brain") ?? "", new RegExp(some.id + ":"));
    assert.equal(applyBrainCommand("hello"), null);
    assert.match(applyBrainCommand(`/brain ${some.id}`) ?? "", new RegExp(`Pinned to ${some.label}`, "i"));
    assert.equal(pinnedBrainId(), some.id);
    assert.match(applyBrainCommand("/brain auto") ?? "", /automatic/);
    assert.equal(pinnedBrainId(), null);
    assert.match(applyBrainCommand("/brain no-such") ?? "", /No brain named/);
  } finally {
    pinBrain(null);
  }
});

test("unpinned conversation walks default then fallbacks", () => {
  pinBrain(null);
  const chain = brainChain("user").map((b) => b.id);
  // Which brains are in the chain is config; the shape is not. The default
  // leads, the chain has somewhere to fall back to, and nothing repeats.
  assert.equal(chain[0], defaultBrainId(), "the default must lead");
  assert.ok(chain.length > 1, "a chain of one is not a fallback chain");
  assert.equal(new Set(chain).size, chain.length, "no brain appears twice");
  assert.equal(brainChain("heartbeat")[0].id, heartbeatBrainId());
});

test("failover classifier catches outages and rate limits, not refusals", () => {
  assert.equal(isFailoverError(new Error("OpenAI-compatible API 429: slow down")), true);
  assert.equal(isFailoverError(new Error("OpenAI-compatible API 503: overloaded")), true);
  assert.equal(isFailoverError(new Error("fetch failed")), true);
  assert.equal(isFailoverError(new Error("Missing OPENAI_API_KEY for the OpenAI-compatible provider.")), true);
  assert.equal(isFailoverError(new Error("I'm afraid I must decline that one, sir.")), false);
  assert.equal(isFailoverError(new Error("tool failed: no such file")), false);
});

test("pricing table covers the shipped brains and prefix-matches dated ids", () => {
  for (const id of ["claude-opus-5", "claude-haiku-4-5", "gpt-4o-mini"]) {
    assert.ok(priceForModel(id), `pricing.models must include ${id}`);
  }
  const dated = priceForModel("claude-haiku-4-5-20251001");
  assert.ok(dated);
  assert.equal(dated!.inputPerMillion, priceForModel("claude-haiku-4-5")!.inputPerMillion);
  assert.equal(priceForModel("totally-unknown-model-xyz"), null);
});

test("recordUsage prices a turn from the config table and other modules can read it", () => {
  resetSpendForTests();
  // Whichever brains are in the roster, the dearest must price higher than the
  // cheapest for identical tokens.
  const priced = catalog().filter((b) => b.price && b.price.in > 0)
    .sort((a, b) => a.price!.in - b.price!.in);
  assert.ok(priced.length >= 2, "need two priced brains to compare");
  const cheapest = priced[0], dearest = priced[priced.length - 1];
  const tokens = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
  const expensive = recordUsage(dearest, tokens);
  const cheap = recordUsage(cheapest, tokens);
  assert.equal(expensive.unpriced, false);
  assert.equal(cheap.unpriced, false);
  assert.ok(expensive.usd > cheap.usd, `${dearest.id} should cost more than ${cheapest.id}`);
  assert.equal(lastTurnCost()?.brainId, cheapest.id, "the last recorded turn is the one just recorded");
  assert.equal(sessionSpend().turns, 2);
  assert.equal(sessionSpend().inputTokens, 2_000_000);
  assert.match(formatCost(expensive), /\$/);
  const local = catalog().find((b) => b.id === "local");
  if (local) {
    const free = recordUsage(local, tokens);
    assert.equal(free.usd, 0);
  }
});

test("an unknown model records tokens but does not invent a price", () => {
  resetSpendForTests();
  const cost = recordUsage(
    { id: "mystery", label: "Mystery", provider: "openai", model: "mystery-model-9" },
    { inputTokens: 100, outputTokens: 20 },
  );
  assert.equal(cost.unpriced, true);
  assert.equal(cost.usd, 0);
  assert.match(formatCost(cost), /unpriced/);
});

test("a brain the router chose hands over on a refused request; a pinned or default one does not", async () => {
  // Making jobs now route to a model this code had never called live. If it
  // answered 400 or 404, the turn used to die — the very turns that matter
  // most. A routed brain is the router's choice, so its refusal is absorbed;
  // a brain the operator chose keeps the old rule, so a real bug is still seen.
  const { shouldFailOver } = await import("./brain.js");
  const refused = new Error('OpenAI-compatible API 400: {"error":{"message":"tool_choice not supported"}}');
  const missing = new Error('OpenAI-compatible API 404: {"error":{"message":"No endpoints found"}}');
  assert.equal(shouldFailOver(refused, true), true, "routed + 400 hands over");
  assert.equal(shouldFailOver(missing, true), true, "routed + 404 hands over");
  assert.equal(shouldFailOver(refused, false), false, "a default or pinned brain's 400 is a bug to see");
  assert.equal(shouldFailOver(new Error("OpenAI-compatible API 429: slow down"), false), true, "rate limits still fail over for everyone");
  assert.equal(shouldFailOver(new Error("OpenAI-compatible API 4001: odd"), true), false, "status codes match whole");
});

test("the shipped defaults keep the everyday brain on Gemini and nothing dearer chosen automatically", async () => {
  // The operator's call: Gemini for the work, nothing that costs more unless
  // they pin it. Inclusion, not an exact roster — the roster grows.
  const { catalog, defaultBrainId } = await import("./brain.js");
  const { config } = await import("./config.js");
  const byId = new Map(catalog().map((b) => [b.id, b]));
  assert.match(byId.get(defaultBrainId())?.model ?? "", /^google\/gemini/, "the default brain is Gemini");
  // Cheap by default, capable when it matters: the everyday brain must cost
  // less than the brain making jobs route to, or the routing buys nothing.
  const def = byId.get(defaultBrainId());
  const capable = byId.get(config.routing?.capableBrain ?? "");
  if (config.routing?.capableWhenMaking && def?.price && capable?.price) {
    assert.ok(def.price.out < capable.price.out, "the default is the cheaper of the two");
  }
});

test("Google's free-plan 429 is recognised as a spent allowance, and only for Google", () => {
  const google = { baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/" };
  const openrouter = { baseUrl: "https://openrouter.ai/api/v1" };
  const spent = new Error('OpenAI-compatible API 429: [{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}]');
  assert.equal(isGoogleAllowanceSpent(spent, google), true);
  assert.equal(isGoogleAllowanceSpent(spent, openrouter), false);
  assert.equal(isGoogleAllowanceSpent(new Error("OpenAI-compatible API 500: oops"), google), false);
  assert.equal(isGoogleAllowanceSpent(spent, undefined), false);
});

test("the Google direct brain is on a model Google still serves", () => {
  // gemini-2.5-flash is deprecated with a shutdown date of 1 December 2026
  // (Google AI Studio's deprecations page); the setup page sends free-key
  // users straight to this brain, so it must not sit on a retiring model.
  const g = catalog().find((b) => b.id === "google");
  assert.ok(g, "google brain missing from the roster");
  assert.notEqual(g!.model, "gemini-2.5-flash");
});

// Field report, 5 Dec 2026: a window screenshot went to Gemini through
// OpenRouter and the whole turn died on this.
test("a provider refusing an image is recognised, and other 400s are not", () => {
  const real = new Error('OpenAI-compatible API 400: {"error":{"message":"Provider returned error","code":400,"metadata":{"raw":"{\\n  \\"error\\": {\\n    \\"code\\": 400,\\n    \\"message\\": \\"Unable to process input image. Please retry or report in https://developers.generativeai.google/guide/troubleshooting\\",\\n    \\"status\\": \\"INVALID_ARGUMENT\\"\\n  }\\n}\\n","provider_name":"Google AI Studio"}}}');
  assert.equal(isImageRejected(real), true);
  assert.equal(isImageRejected(new Error("API error 400: messages.3.content.0.image.source.base64: Failed to decode image data")), true);
  assert.equal(isImageRejected(new Error("OpenAI-compatible API 400: tools.0.input_schema is invalid")), false, "a bad tool schema is not an image");
  assert.equal(isImageRejected(new Error("OpenAI-compatible API 402: insufficient credits")), false);
  assert.equal(isImageRejected(new Error("Unable to process input image")), false, "without a 400 it is not a refusal of the request");
});

test("a Google refusal does not stop a guarded turn: a trusted brain from another company follows flash in the chain", async () => {
  // 15 Dec 2026: Google refused every Gemini request on the operator's
  // OpenRouter account ("flagged for suspicious activity"). The trusted brains
  // were pro and flash, both Google, so a turn that had read an email could
  // only stop. Haiku is now trusted and follows flash.
  const { isTrustedBrain } = await import("./routing.js");
  const all = catalog();
  const providerOf = (id: string) => String(all.find((b) => b.id === id)?.model ?? "").split("/")[0];
  const trusted = (config.routing?.trustedBrains ?? []).filter((id) => all.some((b) => b.id === id));
  assert.ok(new Set(trusted.map(providerOf)).size >= 2, `trusted brains span more than one maker: ${trusted.join(", ")}`);
  const fallbacks = config.brains?.fallbacks ?? [];
  const after = fallbacks.slice(fallbacks.indexOf("flash") + 1);
  const next = after.map((id) => all.find((b) => b.id === id)!).find((b) => b && isTrustedBrain(b));
  assert.ok(next, "a trusted brain follows flash in the fallbacks");
  assert.notEqual(providerOf(next!.id), "google", "and it is not another Google model");
});
