import assert from "node:assert/strict";
import test from "node:test";
import {
  clearJobGrant, clearTaskGrant, grantForJob, isMessengerWindow, jobGrantStatus, needsApproval, taskGrantActive,
} from "./consequence.js";
import { clearInjectionAlarm, raiseInjectionAlarm } from "./injection.js";
import { executeTool, setKeyboardForTests, type ToolContext } from "./tools.js";
import * as workorder from "./workorder.js";

// Field report, 5 December 2026: "there's too many authorisation cards. He
// needs to come up with a plan and to carry on." The task grant dies the
// moment the operator speaks, so a desktop job raised a card at every click
// after every "carry on", and a plan could not cover a click because a click
// is a pair of coordinates nobody can write down in advance. Approving a plan
// now holds the grant for the job. These pin what it does and does not cover.

const HOUR = 60 * 60_000;

function quiet() {
  clearTaskGrant();
  clearJobGrant();
  clearInjectionAlarm();
  workorder.reset();
}

test("a job grant outlives the turn: the operator saying 'carry on' does not end it", () => {
  quiet();
  grantForJob("tidy the downloads folder", Date.now() + HOUR);
  clearTaskGrant(); // what agent.ts does at the start of every turn
  assert.equal(taskGrantActive(), true, "the job is still on");
  assert.equal(needsApproval("click", "div.x7f2"), false, "so an unreadable click runs");
  quiet();
});

test("a job grant covers what the task grant covers and never a send, a payment or a delete", () => {
  quiet();
  grantForJob("job", Date.now() + HOUR);
  assert.equal(needsApproval("click", "Ffion"), false);
  assert.equal(needsApproval("click", "Send"), true, "a send still asks");
  assert.equal(needsApproval("click", "Pay now"), true, "a payment still asks");
  assert.equal(needsApproval("click", "Delete account"), true, "a delete still asks");
  assert.equal(needsApproval("type", "#msg", { submit: true }), true, "enter-to-send still asks");
  quiet();
});

test("a job grant ends when its plan's time is up, and when it is cleared", () => {
  quiet();
  grantForJob("job", Date.now() - 1);
  assert.equal(jobGrantStatus(), null, "an expired grant is gone");
  assert.equal(taskGrantActive(), false);
  grantForJob("job", Date.now() + HOUR);
  assert.equal(clearJobGrant(), true);
  assert.equal(taskGrantActive(), false, "cleared means asking again");
  quiet();
});

test("a job grant is suspended while the turn has read text that tried to give orders", () => {
  quiet();
  grantForJob("job", Date.now() + HOUR);
  raiseInjectionAlarm({ score: 0.8, signals: ["override"] });
  try {
    assert.equal(taskGrantActive(), false, "the operator approved their job, not the page's");
    assert.equal(needsApproval("click", "div.x7f2"), true);
  } finally {
    quiet();
  }
});

test("messenger and mail windows are recognised by title, and ordinary windows are not", () => {
  for (const t of ["WhatsApp", "(3) WhatsApp — Chromium", "Signal", "Telegram Desktop", "Slack | general", "Inbox (12) - me@x.com - Gmail", "Mozilla Thunderbird", "Microsoft Teams"]) {
    assert.equal(isMessengerWindow(t), true, t);
  }
  for (const t of ["Terminal", "Files", "GIMP", "Untitled 1 - LibreOffice Writer", "Settings", "", null]) {
    assert.equal(isMessengerWindow(t), false, String(t));
  }
});

// --- the wiring, with a stand-in desktop ---

function desk(title: string) {
  const cards: string[] = [];
  const done: string[] = [];
  setKeyboardForTests({
    agentTarget: async () => ({ agent: null, title }),
    activeWindowName: async () => title,
    pressKeys: async (keys) => { done.push(`keys:${keys}`); return "Pressed"; },
    typeOnDesktop: async (text) => { done.push(`text:${text}`); return "Typed"; },
    clickAt: async (x, y) => { done.push(`click:${x},${y}`); return "Clicked"; },
  });
  const ctx = {
    requestApproval: async (summary: string) => { cards.push(summary); return true; },
    emit: () => {},
    tainted: () => false,
  } as unknown as ToolContext;
  return { cards, done, ctx };
}

test("under an approved plan, clicks, keys and typing on the desktop run without a card", async () => {
  quiet();
  grantForJob("rename the photos", Date.now() + HOUR);
  try {
    const d = desk("Files");
    await executeTool("click_at", { x: 10, y: 20 }, d.ctx);
    await executeTool("press_keys", { keys: "F2" }, d.ctx);
    await executeTool("type_on_desktop", { text: "garage-2026" }, d.ctx);
    assert.deepEqual(d.cards, [], "no cards for the hands-on steps");
    assert.deepEqual(d.done, ["click:10,20", "keys:F2", "text:garage-2026"]);
  } finally {
    setKeyboardForTests(null);
    quiet();
  }
});

test("under an approved plan, a click, a key or typing in a messenger window still asks", async () => {
  quiet();
  grantForJob("reply to everyone", Date.now() + HOUR);
  try {
    const d = desk("(2) WhatsApp");
    await executeTool("click_at", { x: 10, y: 20 }, d.ctx);
    await executeTool("press_keys", { keys: "Return" }, d.ctx);
    await executeTool("type_on_desktop", { text: "on my way" }, d.ctx);
    assert.equal(d.cards.length, 3, "one card each: in a messenger, Enter is Send");
  } finally {
    setKeyboardForTests(null);
    quiet();
  }
});

test("with no plan, the desktop asks as it always did", async () => {
  quiet();
  try {
    const d = desk("Files");
    await executeTool("click_at", { x: 1, y: 2 }, d.ctx);
    assert.deepEqual(d.cards, ["Click on the desktop"]);
  } finally {
    setKeyboardForTests(null);
    quiet();
  }
});

test("approving a plan starts the job grant; cancelling it puts every card back", async () => {
  quiet();
  const d = desk("Files");
  try {
    const out = String(await executeTool("plan", { action: "propose", title: "Sort the screenshots folder", steps: [] }, d.ctx));
    assert.match(out, /Plan approved/);
    assert.match(out, /Crack on/);
    assert.ok(jobGrantStatus(), "the job grant is live");
    assert.equal(d.cards.length, 1, "one card: the plan");
    await executeTool("plan", { action: "cancel" }, d.ctx);
    assert.equal(jobGrantStatus(), null, "cancelled with the plan");
  } finally {
    setKeyboardForTests(null);
    quiet();
  }
});

test("a declined plan grants nothing", async () => {
  quiet();
  const ctx = {
    requestApproval: async () => false,
    emit: () => {},
    tainted: () => false,
  } as unknown as ToolContext;
  await executeTool("plan", { action: "propose", title: "anything", steps: [] }, ctx);
  assert.equal(jobGrantStatus(), null);
  quiet();
});

test("the plan card says plainly what still asks", () => {
  const p = workorder.prepare("Sort the screenshots folder", [], () => false);
  assert.ok(p.ok);
  if (!p.ok) return;
  const card = workorder.orderCard(p.order);
  assert.match(card, /No commands listed: this job is clicks and typing/);
  assert.match(card, /Still asks every time: sends, payments, deletes, publishing, the camera, a messenger or mail window/);
  assert.match(card, /press STOP/);
  assert.equal(workorder.prepare("", [], () => false).ok, false, "a plan with no steps must still say what it is for");
});
