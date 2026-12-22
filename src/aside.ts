/**
 * Asides: talking to the claw while it works.
 *
 * Before this, a message that arrived mid-turn was refused — "Still working on
 * the previous request" — and speaking through push-to-talk abandoned the job
 * outright. So the operator could either wait in silence or throw the work
 * away, and "how's it going?" cost them the job they were asking about.
 *
 * An aside is answered by a second, tool-less call that runs beside the turn.
 * It is deliberately blind and deliberately powerless:
 *
 *   - It is shown the operator's own words for the job, how long it has run,
 *     the name of the tool in use and mission control's own status lines. It
 *     never sees the conversation, so nothing a stranger wrote (a web page, an
 *     email) reaches it, and any brain may answer it — the trusted-brain pin
 *     is about hostile text, and there is none here.
 *   - It has no tools. The only thing it can do is speak to the operator, or
 *     say QUEUE. What then gets queued is the operator's message, verbatim —
 *     the model never writes the instruction that runs next.
 *
 * A queued message runs as an ordinary turn when the current one ends, with
 * every gate an ordinary turn has. "Stop" empties the queue; "stop and …" or
 * "instead …" abandons the job and takes the new instruction at once.
 *
 * Near enough a leaf (claims.ts is one): everything it touches is injected, so the tests need no brain, no
 * server and no clock.
 */

import { straightQuotes } from "./claims.js";

export interface Flight {
  busy: boolean;
  forMs: number;
  /** "user" or "heartbeat" — a heartbeat is the claw's own routine check. */
  kind: string;
  /** The operator's words for the job in flight; empty for a heartbeat. */
  task: string;
  /** The tool running this moment, or "" while the brain is thinking. */
  tool: string;
}

export interface AsideSaid {
  question: string;
  answer: string;
  /** True when the message was not answered but put in line to run next. */
  queued: boolean;
}

export interface AsideDeps {
  flight(): Flight;
  /** One tool-less question to a brain. Rejects on any failure or abort. */
  ask(system: string, user: string, signal: AbortSignal): Promise<string>;
  /** The answer, to the glass and the voice. */
  say(said: AsideSaid): void;
  /** Start an ordinary turn with the operator's own message. */
  run(message: string): void;
  /** Keep the exchange for the next turn and the journal. */
  note(question: string, answer: string): void;
  /** How the operator is addressed, e.g. "boss". */
  addressed(): string;
  /** Mission control's status lines — our own words, never the work's. */
  jobs(): string;
}

/** More than this waiting and the operator has lost track; say so instead. */
export const QUEUE_LIMIT = 5;

/**
 * "Stop and …", "forget that, …", "instead, …": the operator is not asking
 * about the job, they are replacing it. A bare "stop" never reaches here — the
 * server's stop words take it first. Narrow on purpose: a false match throws
 * the job away, so "stop the music" is an aside (it will queue), not this.
 */
const REDIRECT = new RegExp(
  "^\\s*(?:no[,.!]?\\s+)?(?:" +
    "(?:stop|cancel|abort|halt)(?:\\s+(?:that|it|this))?" +
    "|(?:scrap|forget|drop|leave)\\s+(?:that|it|this)" +
    "|never ?mind(?:\\s+(?:that|it|this))?" +
  ")\\s*(?:[,.!;:—-]+\\s*|\\s+(?:and|then|instead)\\b\\s*)\\S" +
  "|^\\s*instead\\b[\\s,:;—-]+\\S",
  "i",
);

export function isRedirect(message: string): boolean {
  return REDIRECT.test(message);
}

function minutes(ms: number): string {
  if (ms < 50_000) return "under a minute";
  const m = Math.round(ms / 60_000);
  return m <= 1 ? "about a minute" : `about ${m} minutes`;
}

/** Tool names come from MCP servers too; only a plain identifier is repeated. */
function plainTool(name: string): string {
  return /^[\w.:-]{1,64}$/.test(name) ? name : "";
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function asidePrompt(f: {
  owner: string;
  task: string;
  forMs: number;
  tool: string;
  jobs: string;
  earlier: { question: string; answer: string }[];
}): string {
  const tool = plainTool(f.tool);
  const earlier = f.earlier.length
    ? f.earlier.map((e) => `  - They asked: "${oneLine(e.question, 200)}" — you said: "${oneLine(e.answer, 300)}"`).join("\n")
    : "  (none)";
  return [
    `You are Cunning Claw, a personal assistant. You call the person you work for "${f.owner}".`,
    `You are in the middle of a job. Another part of you is doing the work; this part of you cannot use any tool, cannot see the conversation and cannot see the results so far. ${f.owner} has just said something to you while the job runs.`,
    "",
    "What you know for certain:",
    `- The job, in their own words: "${oneLine(f.task, 500)}"`,
    `- It has been running for ${minutes(f.forMs)}.`,
    `- Right now: ${tool ? `using the ${tool} tool` : "thinking between steps"}.`,
    `- Other long work on the books:\n${f.jobs.trim() ? f.jobs.trim().split("\n").map((l) => `  ${l}`).join("\n") : "  (none)"}`,
    `- Said earlier during this job:\n${earlier}`,
    "",
    "What you do NOT know, and must never guess: how far the job has got, what it has done or found so far, whether it is going well, and how long is left. None of that can be seen from here. If you are asked any of it, say plainly that this part of you cannot see the job's results, give what you do know — the job, how long it has run, the tool in use this moment — and say the full account comes when the job ends. Never say it is going to plan, nearly done, finished or will be finished shortly, and never describe a step as done.",
    "",
    "Reply in exactly one of two ways.",
    "1. If you can answer from the facts above or from general knowledge — what the job is, how long it has run, a quick question, a bit of conversation — answer in one to three short sentences, as you would say them aloud.",
    "2. If it needs a tool, a file, the web, anything from the conversation, or it is a new job or a change to this one, reply with the single word QUEUE on the first line and nothing else on that line, then one short sentence telling them you will do it as soon as this job is done.",
    "Plain words only: no markdown, no lists.",
  ].join("\n");
}

/**
 * Words that claim progress. The aside's brain cannot see the job, so any of
 * these is invented — and on 19 Dec one was: asked "what have you done so
 * far" mid-download, it said "I am currently running the necessary commands
 * to swap out the files, sir. Everything is proceeding according to plan. It
 * should be finished shortly." Nothing had been swapped and the download had
 * already failed. The prompt now forbids it; this is the lock behind the
 * prompt, because a model told not to guess still sometimes does.
 */
const JOB = "(?:it|it's|that|that's|this|they|we|we're|I|I'm|all|everything|things|job|work|task|files?|pages?|downloads?|install(?:ation)?)";
const CLAIMS_PROGRESS = new RegExp(
  // Tied to the job, or standing alone as a sentence: an answer to "how do I
  // make cheese sauce" may say "until nearly done", and a train may be on track.
  `(?:^\\W*|\\b${JOB}\\b[^.!?]{0,40}\\b)(?:according to plan|going (?:well|smoothly|fine|great|nicely)|on track|(?:nearly|almost|just about) (?:done|finished|there|complete)|(?:finished|done|completed?|ready|be) (?:shortly|soon|in a (?:moment|minute)))\\b|` +
  "won'?t be (?:long|much longer)|" +
  "\\b(?:files?|pages?|folders?|downloads?|emails?|job|work|task|everything|they|it) (?:has|have) (?:now |already |all |just )*been (?:swapped|deleted|removed|installed|downloaded|moved|sent|saved|completed|finished)\\b|" +
  "\\bI(?: have|'ve| am|'m)? (?:already |now |just |currently |successfully )*(?:done|finished|completed|swapped|deleted|removed|installed|downloaded|moved|sent|saved|running the|executing|swapping|deleting|installing|downloading)",
  "i",
);

export function claimsProgress(text: string): boolean {
  // "I can't say it's nearly done" is the honest answer, not the claim.
  return straightQuotes(text).split(/(?<=[.!?])\s+|\n+/).some((s) => CLAIMS_PROGRESS.test(s) && !/\b(?:can't|cannot|can not|couldn't|don't know|unable)\b/i.test(s));
}

/** What is actually known about the job, in our own words: the answer when the model's own cannot be trusted. */
export function factualLine(f: { owner: string; forMs: number; tool: string }): string {
  const tool = plainTool(f.tool);
  return `I can't see the job's results from this side, ${f.owner}. It has been running for ${minutes(f.forMs)}${tool ? `, and I'm in the ${tool} tool at the moment` : ""}. You'll have the full account when it ends.`;
}

export function parseReply(text: string): { queue: boolean; say: string } {
  const trimmed = text.trim();
  const m = /^\W{0,3}QUEUE\b[\s:.,—-]*/.exec(trimmed);
  if (!m) return { queue: false, say: trimmed };
  return { queue: true, say: trimmed.slice(m[0].length).trim() };
}

export function createAsides(deps: AsideDeps) {
  const waiting: string[] = [];
  /** What has been said beside the job in flight; cleared when a turn starts fresh. */
  let earlier: { question: string; answer: string }[] = [];
  let chain: Promise<void> = Promise.resolve();
  /** Taken but not yet looked at: they wait behind the one being thought about. */
  let unheard = 0;
  /** Bumped by "stop", so a message taken before it can tell it has been dropped. */
  let era = 0;
  let thinking: AbortController | null = null;

  function drain(): void {
    if (!waiting.length || deps.flight().busy) return;
    earlier = [];
    deps.run(waiting.shift()!);
  }

  /** Put the operator's message in line. Returns false when the line is full. */
  function queue(message: string): boolean {
    if (waiting.length >= QUEUE_LIMIT) return false;
    waiting.push(message);
    return true;
  }

  function queuedLine(said: string): string {
    return said || `I'll take that as soon as this job is done, ${deps.addressed()}.`;
  }

  function fullLine(): string {
    return `I already have ${QUEUE_LIMIT} things waiting behind this job, ${deps.addressed()} — say "stop" to clear them, or ask me again when it is done.`;
  }

  async function answer(message: string): Promise<void> {
    const flight = deps.flight();
    // The job ended while this aside waited its turn: it is simply the next message.
    if (!flight.busy) {
      if (waiting.length) { if (!queue(message)) deps.say({ question: message, answer: fullLine(), queued: false }); drain(); }
      else { earlier = []; deps.run(message); }
      return;
    }
    // The claw's own routine check is short, and its "job" text is not the
    // operator's (a finished remote job's output rides in it). Nothing to
    // discuss: the message waits a moment and runs as itself.
    if (flight.kind === "heartbeat") {
      const ok = queue(message);
      deps.say({ question: message, answer: ok ? `Just finishing a routine check, ${deps.addressed()} — that is next.` : fullLine(), queued: ok });
      return;
    }
    const control = new AbortController();
    thinking = control;
    let reply: string;
    try {
      reply = await deps.ask(
        asidePrompt({ owner: deps.addressed(), task: flight.task, forMs: flight.forMs, tool: flight.tool, jobs: deps.jobs(), earlier }),
        message,
        control.signal,
      );
    } catch {
      if (control.signal.aborted) return; // "stop": nothing is said, nothing queued
      // No spare brain to talk with (offline, rate-limited). The message is
      // not lost and the job is not disturbed: it runs next.
      const ok = queue(message);
      deps.say({ question: message, answer: ok ? `I can't talk and work at once just now, ${deps.addressed()} — I'll take that as soon as this job is done.` : fullLine(), queued: ok });
      if (!deps.flight().busy) drain();
      return;
    } finally {
      if (thinking === control) thinking = null;
    }
    if (control.signal.aborted) return;
    const parsed = parseReply(reply);
    if (parsed.queue || !parsed.say) {
      const ok = queue(message);
      deps.say({ question: message, answer: ok ? queuedLine(parsed.say) : fullLine(), queued: ok });
      if (!deps.flight().busy) drain();
      return;
    }
    // An answer that claims progress is replaced by what is actually known.
    const now = deps.flight();
    const said = claimsProgress(parsed.say)
      ? factualLine({ owner: deps.addressed(), forMs: now.busy ? now.forMs : flight.forMs, tool: now.busy ? now.tool : "" })
      : parsed.say;
    earlier.push({ question: message, answer: said });
    if (earlier.length > 6) earlier.shift();
    deps.note(message, said);
    deps.say({ question: message, answer: said, queued: false });
  }

  return {
    /** A message that arrived while a turn was in flight. One at a time, in order. */
    take(message: string): Promise<void> {
      const mine = era;
      unheard++;
      chain = chain.then(() => {
        if (mine !== era) return; // stopped while it waited its turn
        unheard--;
        return answer(message);
      }).catch(() => { /* an aside never breaks the line */ });
      return chain;
    },
    queue,
    /** Called whenever a turn ends: the next waiting message runs. */
    drain,
    /** "Stop": nothing waiting survives it, and a half-thought answer is dropped. */
    clear(): number {
      const n = waiting.length + unheard;
      waiting.length = 0;
      unheard = 0;
      era++;
      earlier = [];
      thinking?.abort();
      thinking = null;
      return n;
    },
    waiting: (): readonly string[] => waiting,
  };
}
