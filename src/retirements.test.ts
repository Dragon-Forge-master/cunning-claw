import assert from "node:assert/strict";
import test from "node:test";
import { brainNotices, catalog, handOver, type BrainSpec } from "./brain.js";
import { config } from "./config.js";
import { isOver, NODE_ENDS, nodeWarning, RETIREMENTS, retirementOf } from "./retirements.js";

const OR = "https://openrouter.ai/api/v1";
const brain = (model: string, baseUrl = OR): BrainSpec => ({ id: "x", label: "X", provider: "openai", model, baseUrl, price: { in: 9, out: 9 } });

test("an install still naming a shut-down model moves to the replacement, and its price with it", () => {
  const b = handOver(brain("google/gemini-2.5-pro"), new Date("2026-12-24T00:00:00Z"));
  assert.equal(b.model, "google/gemini-4-hydrogen");
  assert.deepEqual(b.price, { in: 1.5, out: 7.5 });
  assert.equal(b.movedFrom, "google/gemini-2.5-pro");
});

test("nothing moves a day early, so nobody pays more before they must", () => {
  const b = brain("google/gemini-3.1-flash-lite");
  assert.equal(handOver(b, new Date("2027-05-06T23:59:59Z")).model, b.model);
  assert.equal(handOver(b, new Date("2027-05-07T00:00:00Z")).model, "google/gemini-3.5-flash-lite");
  const direct = brain("gpt-4.1-mini", "https://api.openai.com/v1");
  assert.equal(handOver(direct, new Date("2027-01-14T08:00:00Z")).model, "gpt-6-luna", "no prefix where there was none");
});

test("the same name on somebody else's server is left alone", () => {
  for (const url of ["http://127.0.0.1:11434/v1", "https://relay.cunningclaw.com/v1", "https://openrouter.ai.example.com/v1", undefined]) {
    assert.equal(retirementOf("gemini-2.5-pro", url), null, String(url));
  }
});

test("a replacement is never itself on the list, or a year from now it hands over to a dead model", () => {
  for (const r of RETIREMENTS) assert.ok(!RETIREMENTS.some((x) => x.model === r.next), r.next);
});

test("no shipped brain is on a model already gone when this was written", () => {
  const written = new Date("2026-12-23T00:00:00Z");
  for (const b of config.brains!.catalog!) {
    const r = retirementOf(String(b.model), b.baseUrl);
    assert.ok(!r || !isOver(r, written), `${b.id}: ${b.model}`);
  }
  assert.ok(catalog().length);
});

test("the owner is told before and after, by name and date, and not before it matters", () => {
  const b = [brain("google/gemini-3.1-flash-lite")];
  assert.deepEqual(brainNotices(b, new Date("2027-01-02T00:00:00Z")), []);
  assert.match(brainNotices(b, new Date("2027-04-01T00:00:00Z"))[0], /will be shut down on 2027-05-07.*gemini-3\.5-flash-lite/);
  const gone = [handOver(brain("google/gemini-2.5-pro"), new Date("2026-12-24T00:00:00Z"))];
  assert.match(brainNotices(gone, new Date("2026-12-24T00:00:00Z"))[0], /gemini-2\.5-pro.*has been shut down.*using google\/gemini-4-hydrogen/);
});

test("an ageing Node is mentioned in time, and a current or unknown one is not", () => {
  assert.equal(nodeWarning(22, new Date("2027-01-01T00:00:00Z")), null);
  assert.match(nodeWarning(22, new Date("2027-04-01T00:00:00Z"))!, /stops getting security fixes on 2027-04-30/);
  assert.match(nodeWarning(22, new Date("2027-06-01T00:00:00Z"))!, /stopped/);
  assert.equal(nodeWarning(99, new Date("2027-06-01T00:00:00Z")), null);
  assert.ok(NODE_ENDS[24] > NODE_ENDS[22]);
});
