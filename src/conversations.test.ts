import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DATA_DIR } from "./config.js";
import { pastConversations, setAside, takeBack } from "./conversations.js";
import { isSensitivePath } from "./paths.js";

const fresh = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "claw-past-")), "archive");
const say = (q: string, a: string) => [{ role: "user", content: q }, { role: "assistant", content: [{ type: "text", text: a }] }];
const END = "[/context]";

test("a key pasted in chat is not in the copy that is set aside", () => {
  const dir = fresh();
  const key = `sk-or-v1-${"b".repeat(64)}`;
  setAside(dir, say(`my key is ${key}`, "Noted"), false);
  const [file] = fs.readdirSync(dir);
  assert.ok(!fs.readFileSync(path.join(dir, file), "utf-8").includes(key));
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, file)).mode & 0o077, 0);
  assert.equal(isSensitivePath(path.join(DATA_DIR, "history-archive", file)), true, "nor his to read as a file");
});

test("they are listed newest first under the operator's own first words, and heartbeats alone are not a conversation", () => {
  const dir = fresh();
  setAside(dir, say("Quote for the  Volvo\nplease", "Done"), false, new Date("2026-12-01T09:00:00Z"));
  setAside(dir, say("[heartbeat] tick", "HEARTBEAT_OK"), false, new Date("2026-12-02T09:00:00Z"));
  setAside(dir, say("Plan January", "Right"), false, new Date("2026-12-03T09:00:00Z"));
  setAside(dir, [], false);
  assert.deepEqual(pastConversations(dir, END).map((c) => [c.title, c.at.slice(0, 10), c.messages]),
    [["Plan January", "2026-12-03", 2], ["Quote for the Volvo please", "2026-12-01", 2]]);
});

test("two set aside in the same instant are both kept", () => {
  const dir = fresh(), at = new Date();
  setAside(dir, say("a", "1"), false, at); setAside(dir, say("b", "2"), false, at);
  assert.equal(pastConversations(dir, END).length, 2);
});

test("a stranger's words come back as a stranger's: an old copy that cannot say counts as having read some", () => {
  const dir = fresh();
  setAside(dir, say("clean", "1"), false, new Date("2026-12-01T09:00:00Z"));
  setAside(dir, say("read my mail", "2"), true, new Date("2026-12-02T09:00:00Z"));
  fs.writeFileSync(path.join(dir, "reset-2026-11-01T09-00-00-000Z.json"), JSON.stringify(say("old", "3")));
  assert.deepEqual(pastConversations(dir, END).map((c) => takeBack(dir, c.id)!.tainted), [true, false, true]);
});

test("only a file it made can be opened", () => {
  const dir = fresh();
  setAside(dir, say("a", "1"), false);
  fs.writeFileSync(path.join(dir, "..", "outside.json"), "[]");
  for (const id of ["../outside.json", "outside.json", "", "reset-x.json"]) assert.equal(takeBack(dir, id), null, id);
});

test("opening one swaps it for the one in hand, taint and all, and neither is lost", async () => {
  const { conversationTainted, getHistory, listPastConversations, openPastConversation, resetHistory } = await import("./agent.js");
  resetHistory();
  const dir = path.join(DATA_DIR, "history-archive");
  fs.rmSync(dir, { recursive: true, force: true });
  setAside(dir, say("about the invoice email", "It says £80"), true, new Date("2026-12-01T09:00:00Z"));
  getHistory().push(...(say("today's job", "On it") as any));
  assert.equal(conversationTainted(), false);
  const [old] = listPastConversations();
  assert.equal(openPastConversation(old.id), true);
  assert.equal(getHistory()[0].content, "about the invoice email");
  assert.equal(conversationTainted(), true, "the gates that follow outside content are back on");
  assert.deepEqual(listPastConversations().map((c) => c.title), ["today's job"]);
  assert.equal(openPastConversation(old.id), false, "it is in hand now, not in the archive");
  resetHistory();
  assert.equal(conversationTainted(), false);
});

test("with history switched off, opening a past conversation does not delete the only copy of it", async () => {
  const { listPastConversations, openPastConversation, resetHistory } = await import("./agent.js");
  const { config } = await import("./config.js");
  const dir = path.join(DATA_DIR, "history-archive");
  resetHistory();
  fs.rmSync(dir, { recursive: true, force: true });
  setAside(dir, say("keep this", "1"), false);
  const was = config.history.persist;
  config.history.persist = false;
  try {
    assert.equal(openPastConversation(listPastConversations()[0].id), true);
    assert.equal(fs.readdirSync(dir).length, 1);
  } finally {
    config.history.persist = was;
    resetHistory();
  }
});
