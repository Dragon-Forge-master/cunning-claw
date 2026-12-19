import test from "node:test";
import assert from "node:assert/strict";
import { calledByName, createAddressed, FOLLOW_UP_MS, inConversation, judgePrompt, saidYes, type Conversation } from "./addressed.js";

const quiet: Conversation = { busy: false, speaking: false, lastSpokeAt: 0, lastReply: "" };

function ears(talk: Partial<Conversation> = {}, reply: string | Error = "NO") {
  const asked: { system: string; user: string }[] = [];
  const now = 1_000_000;
  const a = createAddressed({
    now: () => now,
    conversation: () => ({ ...quiet, ...talk }),
    judge: async (system, user) => { asked.push({ system, user }); if (reply instanceof Error) throw reply; return reply; },
    names: () => ["jarvis-ish"],
    addressed: () => "boss",
  });
  return { a, asked, now };
}

test("background talk is ignored without a word of it leaving the machine", async () => {
  const { a, asked } = ears();
  for (const said of ["Did you pick the kids up?", "I'll have the chicken, please.", "And now the weather for South Wales."]) {
    assert.deepEqual(await a.heard(said), { take: false, why: "not-spoken-to" });
  }
  assert.equal(asked.length, 0, "no brain was asked: it was decided here");
});

test("his name, said as a call, is taken — and the call itself is not part of the message", async () => {
  const { a, asked } = ears();
  assert.deepEqual(await a.heard("Claw, what's the time?"), { take: true, why: "named", text: "what's the time?" });
  assert.deepEqual(await a.heard("Hey Cunning Claw open the garage"), { take: true, why: "named", text: "open the garage" });
  assert.deepEqual(await a.heard("What's on my calendar tomorrow, Claw?"), { take: true, why: "named", text: "What's on my calendar tomorrow" });
  assert.equal(asked.length, 0);
});

test("a claw that is merely mentioned is not a call", () => {
  for (const about of ["The cat's claw is stuck in the curtain", "You need a claw hammer for that", "He said the claw machine ate his pound", "Go and sharpen the claw", "Where is my claw?", "That's a lobster's claw"]) {
    assert.equal(calledByName(about, []), null, about);
  }
  assert.equal(calledByName("ok claw", []), "ok claw", "a bare call is still a call");
  assert.equal(calledByName("what time is it claw", []), "what time is it", "a recogniser that leaves the comma out");
});

test("straight after he speaks, a reply needs no name — but only a clear YES from the judge is taken", async () => {
  const { now } = ears();
  const justSpoke = { lastSpokeAt: now - 4000, lastReply: "Shall I book the 9:40 or the 11:15?" };
  const yes = ears(justSpoke, "YES");
  assert.deepEqual(await yes.a.heard("The 9:40 please."), { take: true, why: "reply", text: "The 9:40 please." });
  assert.ok(yes.asked[0].system.includes("Shall I book the 9:40 or the 11:15?"), "the judge is told what he just said");
  assert.equal(yes.asked[0].user, "The 9:40 please.");
  for (const muddled of ["NO", "Maybe", "It could be yes or no", ""]) {
    const no = ears(justSpoke, muddled);
    assert.deepEqual(await no.a.heard("Mum, where's my charger?"), { take: false, why: "not-a-reply" }, muddled);
  }
});

test("with no brain to ask, he stays out of it", async () => {
  const { a } = ears({ busy: true }, new Error("fetch failed"));
  assert.deepEqual(await a.heard("so I told her it was fine"), { take: false, why: "unsure" });
});

test("the follow-up window closes: twenty seconds on, the room has moved on", () => {
  const now = 5_000_000;
  assert.equal(inConversation({ ...quiet, lastSpokeAt: now - FOLLOW_UP_MS + 1000 }, now), true);
  assert.equal(inConversation({ ...quiet, lastSpokeAt: now - FOLLOW_UP_MS - 1000 }, now), false);
  assert.equal(inConversation({ ...quiet, busy: true }, now), true, "while he works, he is in conversation");
  assert.equal(inConversation(quiet, now), false, "never spoke: not in conversation");
});

test("what the recogniser invents for silence is nothing at all", async () => {
  const { a, asked } = ears({ busy: true }, "YES");
  for (const noise of ["", "  ", "[BLANK_AUDIO]", "(music)", "Thank you.", "you", "...", "."]) {
    assert.deepEqual(await a.heard(noise), { take: false, why: "nothing" }, JSON.stringify(noise));
  }
  assert.equal(asked.length, 0);
});

test("the judge is told to stay out when unsure, and only yes means yes", () => {
  assert.match(judgePrompt("boss", ""), /When in doubt, NO/);
  assert.equal(saidYes("YES"), true);
  assert.equal(saidYes("Yes."), true);
  assert.equal(saidYes("NO — yes would be wrong"), false);
  assert.equal(saidYes("yesterday"), false);
});
