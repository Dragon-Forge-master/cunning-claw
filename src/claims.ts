/**
 * Words against deeds: what a reply says was done, checked against whether a
 * tool was used at all.
 *
 * A small local model will say "I have completed the full four-page site"
 * having written nothing, and "I'm beginning that now" before stopping dead.
 * Both happened on 19 Dec, on the operator's first evening running the claw
 * on gemma4:12b: he was told three pages existed that were never written, and
 * had to type "carry on, what's happening" to a claw that had announced it
 * was starting. The model cannot be made honest by instruction alone; the
 * loop, though, knows for a fact whether any tool ran. These two readers are
 * what it asks.
 *
 * Pure and a leaf. Deliberately narrow: a false match costs the operator a
 * needless note, so each pattern is a phrase that only makes sense as a claim
 * about work.
 */

/** Models write ’ as often as '; every pattern here is written with the straight one. */
export function straightQuotes(text: string): string {
  return text.replace(/[\u2018\u2019\u201b]/g, "'");
}

/** "I'm beginning that now", "I'll start right away": a promise the turn must not end on. */
const PROMISES_NOW = new RegExp(
  "\\bI(?:'m| am) (?:beginning|starting|doing|getting started on|working on) (?:that|it|this|them)\\b[^.!?\\n]{0,40}\\b(?:now|right away|straight away)\\b|" +
  "\\bI(?:'ll| will) (?:start|begin|get started|do (?:that|it|this)|proceed|get on with (?:that|it|this))\\b[^.!?\\n]{0,80}\\b(?:now|right away|straight away|immediately)\\b|" +
  // On its own only at the head of a sentence: "Starting now." is him; "your
  // timer is starting now" is the thing he has just done.
  "^\\W*(?:(?:right|ok(?:ay)?|understood|very well)\\W+)?(?:beginning|starting) (?:that |it |this |work )?(?:now|right away)\\b",
  "i",
);

/** "…right away once you approve the card" is waiting on something, not a promise broken. */
const WAITING_ON = /\b(?:once|after|when|if|until|unless)\b/i;

/** Only the close of a reply counts: "I'll start now" in the middle of a plan that then asks a question is not a promise broken. */
export function promisesNow(reply: string): boolean {
  const tail = straightQuotes(reply).trim().slice(-260);
  if (/\?\s*$/.test(tail)) return false; // it ended by asking; the operator's answer is awaited, rightly
  return tail.split(/(?<=[.!?])\s+|\n+/).some((s) => PROMISES_NOW.test(s) && !WAITING_ON.test(s));
}

/**
 * "I have created…", "it has been saved", "the site is now live": work reported
 * as done. "Written" needs a thing that is kept (a file, a page): "I've written
 * this for you", with the poem under it, is the whole of the work.
 */
const CLAIMS_DONE = new RegExp(
  "\\bI(?:'ve| have) (?:now |just |also |successfully |already )*(?:completed|finished|created|built|added|updated|saved|generated|installed|sent|deleted|removed|ensured|formatted|printed|moved|renamed|published|posted|booked)\\b|" +
  "\\bI(?:'ve| have)? (?:now |just |also |successfully |already )*(?:re)?written\\b[^.!?\\n]{0,60}(?:\\b(?:files?|pages?|sites?|scripts?|documents?|reports?|folder|desk)\\b|\\.\\w{2,4}\\b)|" +
  "\\bI (?:just |now |also |successfully )?(?:created|built|saved|deleted|installed|sent|published|renamed) (?:the|your|all|a|an|it|them|both|every)\\b|" +
  "(?<!\\b(?:nothing|none|neither) )\\b(?:has|have) been (?:created|saved|updated|added|written|sent|deleted|installed|published)\\b|" +
  "\\b(?:is|are) now (?:live|saved|complete|in place|installed|published)\\b",
  "i",
);

export function claimsDone(reply: string): boolean {
  return CLAIMS_DONE.test(straightQuotes(reply));
}
