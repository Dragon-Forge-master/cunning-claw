/**
 * Was that said to him?
 *
 * With the mic left open (the HUD's LIVE switch) the claw hears the room: the
 * operator, but also the phone call, the television and whoever else is in
 * it. An assistant that answers all of that is worse than one with no ears.
 * So everything heard passes through here first, and the default answer is
 * no: he waits until he is spoken to.
 *
 * Three rules, in order, cheapest and most private first:
 *
 *   1. His name was said — taken. Decided on this machine, nothing sent.
 *   2. Not in conversation — ignored. Decided on this machine, nothing sent,
 *      nothing kept. This is where nearly all background talk ends.
 *   3. In conversation (he is working, is speaking, or spoke in the last few
 *      seconds) and no name — a tool-less brain is asked one yes/no question:
 *      given what he last said, is this a reply to him, or people talking to
 *      each other? Only a clear YES is taken. No brain, a muddled answer, an
 *      error: ignored.
 *
 * What is ignored is dropped here. It is not journalled, not put in the
 * conversation and not shown on the glass — it is other people's talk. What
 * is taken becomes an ordinary operator message and meets every gate an
 * ordinary message meets; a name said by the television gets a turn, as the
 * wake word always could, and still cannot get past an approval card.
 *
 * A leaf: the clock, the conversation's state and the brain are injected.
 */

export interface Conversation {
  /** A turn is in flight. */
  busy: boolean;
  /** He is audibly speaking. (The mic is shut then; this is for the moment after.) */
  speaking: boolean;
  /** When he last finished replying or speaking, ms since epoch; 0 for never. */
  lastSpokeAt: number;
  /** The end of his last reply, so the judge can tell an answer from a stranger's remark. */
  lastReply: string;
}

export interface AddressedDeps {
  now(): number;
  conversation(): Conversation;
  /** One tool-less question. Rejects on any failure. */
  judge(system: string, user: string): Promise<string>;
  /** The names he answers to, lower case; "claw" is always one. */
  names(): string[];
  addressed(): string;
}

export type Verdict =
  | { take: true; why: "named" | "reply"; text: string }
  | { take: false; why: "not-spoken-to" | "not-a-reply" | "unsure" | "nothing" };

/** How long after he stops talking a reply needs no name. Long enough to think, short enough that the room moves on. */
export const FOLLOW_UP_MS = 20_000;

/** Whisper's own inventions for a silent or noisy clip; never words anyone said. */
const NOISE = /^[\s\W]*(?:\[[^\]]*\]|\([^)]*\)|thank you\.?|thanks for watching\.?|you\.?|\.+)?[\s\W]*$/i;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * His name, said as a call: at the start ("Claw, what's the time"), at the
 * end ("what's the time, Claw?") or after "hey/ok". Not merely mentioned —
 * "the cat's claw is stuck" is about a claw, not to one. Returns what was
 * said without the call, or null.
 */
export function calledByName(text: string, names: string[]): string | null {
  const all = [...new Set(["cunning claw", "claw", ...names.map((n) => n.trim().toLowerCase()).filter((n) => n.length >= 3)])]
    .sort((a, b) => b.length - a.length)
    .map(escapeRe)
    .join("|");
  const said = text.trim();
  const lead = new RegExp(`^(?:(?:hey|hi|ok|okay|oi|right|so|and|excuse me)[,\\s]+)?(?:${all})\\b[\\s,.!?:;—-]*`, "i");
  const m = lead.exec(said);
  if (m) return said.slice(m[0].length).trim() || said;
  const tail = new RegExp(`[,\\s]+(?:${all})[\\s.!?]*$`, "i");
  const t = tail.exec(said);
  // At the end it is a call when a comma sets it off, or when it plainly is
  // not the object of the sentence: "sharpen the claw" and "where is my
  // claw?" end with the word and are about one, not to one.
  if (t) {
    const before = said.slice(0, t.index);
    const comma = said[t.index] === ",";
    const owned = /(?:\b(?:the|a|an|that|this|my|your|his|her|its|their|our|some|any|no|of)|['’]s)$/i.test(before.trim());
    if (comma || (!owned && before.trim().split(/\s+/).length >= 3)) return before.trim() || said;
  }
  return null;
}

export function inConversation(c: Conversation, now: number): boolean {
  return c.busy || c.speaking || (c.lastSpokeAt > 0 && now - c.lastSpokeAt <= FOLLOW_UP_MS);
}

export function judgePrompt(owner: string, lastReply: string): string {
  const tail = lastReply.replace(/\s+/g, " ").trim().slice(-400);
  return [
    `You are the ears of a voice assistant called Cunning Claw. Its microphone is open in a room. The assistant calls its owner "${owner}".`,
    tail ? `The assistant has just said: "${tail}"` : "The assistant is in the middle of a job for its owner.",
    "Someone in the room has now said the sentence you are given. Decide one thing: was it said TO the assistant — a reply to what it just said, a follow-up question, or an instruction for it — or was it people talking to each other, a phone call, or the television or radio?",
    "Answer with one word. YES if it was said to the assistant. NO if it was not, or if you cannot tell. When in doubt, NO: the assistant must not join other people's conversations.",
  ].join("\n");
}

/** Only a plain yes counts. */
export function saidYes(reply: string): boolean {
  return /^\W*yes\b/i.test(reply.trim());
}

export function createAddressed(deps: AddressedDeps) {
  return {
    async heard(raw: string): Promise<Verdict> {
      const text = String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, 1000);
      if (!text || NOISE.test(text) || text.replace(/\W/g, "").length < 2) return { take: false, why: "nothing" };
      const rest = calledByName(text, deps.names());
      if (rest !== null) return { take: true, why: "named", text: rest };
      const talk = deps.conversation();
      if (!inConversation(talk, deps.now())) return { take: false, why: "not-spoken-to" };
      let answer: string;
      try {
        answer = await deps.judge(judgePrompt(deps.addressed(), talk.lastReply), text);
      } catch {
        return { take: false, why: "unsure" };
      }
      return saidYes(answer) ? { take: true, why: "reply", text } : { take: false, why: "not-a-reply" };
    },
  };
}
