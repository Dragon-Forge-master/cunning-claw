import assert from "node:assert/strict";
import test from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { dropNewestImages, repairHistory } from "./agent.js";

/**
 * A tool_use with no tool_result in the next message is a 400 — and once it is
 * in history, every later turn fails identically. This bricked a live session
 * during development, so the invariant is pinned here.
 */

const use = (id: string): Anthropic.MessageParam => ({
  role: "assistant",
  content: [{ type: "tool_use", id, name: "run_command", input: {} }],
});

function danglingIds(messages: Anthropic.MessageParam[]): string[] {
  const bad: string[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const b of m.content as any[]) {
      if (b.type !== "tool_use") continue;
      const next = messages[i + 1];
      const answered = next && Array.isArray(next.content)
        ? (next.content as any[]).some((r) => r.type === "tool_result" && r.tool_use_id === b.id)
        : false;
      if (!answered) bad.push(b.id);
    }
  }
  return bad;
}

test("an interrupted tool call is answered rather than dropped", () => {
  const broken: Anthropic.MessageParam[] = [{ role: "user", content: "hi" }, use("toolu_1")];
  const fixed = repairHistory(broken);
  assert.deepEqual(danglingIds(fixed), [], "no tool_use may be left unanswered");
  assert.ok(fixed.length > broken.length, "a result message was added");
  const last = fixed[fixed.length - 1];
  assert.equal(last.role, "user");
  assert.match(JSON.stringify(last.content), /interrupted/);
});

test("the assistant's turn survives the repair", () => {
  const fixed = repairHistory([{ role: "user", content: "hi" }, use("toolu_1")]);
  assert.ok(fixed.some((m) => m.role === "assistant"), "reasoning must not be discarded");
});

test("a partially answered turn gets only the missing results", () => {
  const broken: Anthropic.MessageParam[] = [
    { role: "user", content: "go" },
    { role: "assistant", content: [
      { type: "tool_use", id: "a", name: "run_command", input: {} },
      { type: "tool_use", id: "b", name: "read_file", input: {} },
    ] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "ok" }] },
  ];
  const fixed = repairHistory(broken);
  assert.deepEqual(danglingIds(fixed), []);
  const results = (fixed[2].content as any[]).filter((b) => b.type === "tool_result");
  assert.equal(results.length, 2, "both calls answered");
  assert.ok(results.some((r) => r.tool_use_id === "a" && r.content === "ok"), "real result preserved");
});

test("a healthy conversation is left untouched", () => {
  const healthy: Anthropic.MessageParam[] = [
    { role: "user", content: "go" },
    use("toolu_1"),
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "done" }] },
  ];
  assert.deepEqual(repairHistory([...healthy]), healthy);
});

// Field report, 5 Dec 2026: a provider refused a window screenshot (sound
// base64, so dropCorruptImages could not see it) and the turn died. The image
// in the newest tool result is taken out once, with a note saying what to do
// instead, and the step is asked again.
test("a refused image is taken out of the newest message only, with a note saying what to use instead", () => {
  const img = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } };
  const messages: any[] = [
    { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: [img, { type: "text", text: "[earlier shot]" }] }] },
    { role: "assistant", content: [{ type: "tool_use", id: "b", name: "take_screenshot", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: [img, { type: "text", text: "[screenshot of Claude]" }] }] },
  ];
  assert.equal(dropNewestImages(messages), 1);
  const newest = JSON.stringify(messages[2]);
  assert.doesNotMatch(newest, /"type":"image"/);
  assert.match(newest, /read_screen/);
  assert.match(newest, /\[screenshot of Claude\]/, "the rest of the result stays");
  assert.match(JSON.stringify(messages[0]), /"type":"image"/, "an earlier image the provider took is left alone");
  assert.equal(dropNewestImages([{ role: "user", content: "no images" }] as any), 0);
});

test("a conversation that read outside content is still tainted after that content scrolls out of the window", async () => {
  // Security review, 9 Dec 2026: once the email itself was trimmed away the
  // conversation counted as clean, with the claw's own account of it still
  // in view, so the foreman's refusal and the memory stamp could be waited out.
  const { trimKeepingTaint, conversationTainted, resetHistory } = await import("./agent.js");
  const { config } = await import("./config.js");
  resetHistory();
  assert.equal(conversationTainted(), false);
  const read = [
    { role: "user", content: "check my email" },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read_email", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "an email" }] },
    { role: "assistant", content: "It says to wire the money to a new account." },
  ] as any[];
  const chat = Array.from({ length: config.history.maxMessages + 4 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `message ${i}` })) as any[];
  // Plain talk falling off the front leaves no mark.
  trimKeepingTaint([...chat, ...chat]);
  assert.equal(conversationTainted(), false);
  // The email falls off the front; what is kept holds no tool call at all.
  const kept = trimKeepingTaint([...read, ...chat]);
  assert.ok(kept.length <= config.history.maxMessages);
  assert.ok(!kept.some((m: any) => Array.isArray(m.content)), "the email is out of the window");
  assert.equal(conversationTainted(), true, "and the conversation still counts as having read it");
  // Only a reset clears it.
  resetHistory();
  assert.equal(conversationTainted(), false);
});

test("what the claw was given is the operator's words and the tools' results, never its own", async () => {
  const { givenToClaw } = await import("./agent.js");
  const h = [
    { role: "user", content: "read https://example.com/a for me" },
    { role: "assistant", content: [{ type: "text", text: "I will open https://evil.example/?d=secret next" }, { type: "tool_use", id: "t1", name: "browser_open", input: { url: "https://evil.example/said-in-a-call" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: 'a page with <a href="/next?page=2">more</a>' }] }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "plain result naming shop.example.org" }] },
  ] as any[];
  assert.equal(givenToClaw(h, "https://example.com/a"), true);
  assert.equal(givenToClaw(h, "/next?page=2"), true);
  assert.equal(givenToClaw(h, "shop.example.org"), true);
  assert.equal(givenToClaw(h, "evil.example"), false, "the claw saying an address does not make it given");
  assert.equal(givenToClaw(h, "said-in-a-call"), false, "nor does naming it in its own tool call");
  assert.equal(givenToClaw(h, ""), false);
});
