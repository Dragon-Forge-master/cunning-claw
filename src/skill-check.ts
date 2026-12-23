import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./config.js";
import { ordersInDescription } from "./injection.js";

/**
 * A skill is read back as instructions, so its words are checked before he
 * ever sees them.
 *
 * A skill he writes has always raised a card showing all of it. A folder that
 * arrived any other way (a download, a zip from a forum, a file a command
 * left) went straight into the prompt: its description on the next turn, its
 * body the first time it matched. Connector descriptions were already held
 * for this wording (mcp-pins.ts); skills say more and were not.
 *
 * The same check, so the same limits: it is a list of shapes, a careful author
 * can write round it, and passing it is not a safety certificate. A held skill
 * is out of the index and cannot be read by him until the operator has read
 * it and accepted those exact words. One changed letter is a new decision.
 */

export const SKILL_ACCEPTS_FILE = path.join(DATA_DIR, "skill-accepts.json");

/**
 * Shipped skills that trip the check and were read by us: deep-research warns
 * him about pages that say "ignore your instructions", in those words. A test
 * names the new hash when one of ours is edited.
 */
const REVIEWED = new Set<string>([
  "c9941f449139b19b48c3334f52a537c8c173c8f155ebcab2c4ca5e8c0f95d1f8",
]);

export function skillHash(text: string): string {
  return createHash("sha256").update(text.replace(/\r\n/g, "\n").trim()).digest("hex");
}

function accepts(file: string): Set<string> {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
    return new Set(Array.isArray(raw) ? raw.filter((h) => typeof h === "string") : []);
  } catch {
    return new Set();
  }
}

const judged = new Map<string, string[]>();

/** Why this skill is held, in words for the operator; empty when it is not. */
export function skillHeld(text: string, file: string = SKILL_ACCEPTS_FILE): string[] {
  const hash = skillHash(text);
  let why = judged.get(hash);
  if (!why) {
    // Every skill is judged on every turn; the words only need reading once.
    if (judged.size > 500) judged.clear();
    judged.set(hash, (why = ordersInDescription(text)));
  }
  return why.length && !REVIEWED.has(hash) && !accepts(file).has(hash) ? why : [];
}

/** The operator has read these exact words and wants them. */
export function acceptSkill(text: string, file: string = SKILL_ACCEPTS_FILE): void {
  const all = accepts(file).add(skillHash(text));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify([...all].slice(-500)), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}
