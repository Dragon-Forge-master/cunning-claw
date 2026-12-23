import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./config.js";
import { redact } from "./redact.js";

/**
 * The record: one line for each tool he used and each card that was answered.
 *
 * The journal is what was said, his own account included. This is written by
 * the code that ran the tool, so "I sent it" can be held against it.
 *
 * Each line carries a hash of itself and the line before, and a number, so a
 * line changed, removed or slipped in shows up as the place where the chain
 * stops matching. What that is worth, exactly: it catches an edit. Somebody
 * who can write to this folder and knows the format could rebuild the whole
 * chain, and nothing on one machine can prevent that. His own file tools and
 * boxed commands cannot reach the folder (paths.ts, sandbox.ts).
 *
 * It holds what was done to what, never contents: a file's path and not its
 * text, a message's recipient and not its words. Redacted like everything kept.
 */

export type Outcome = "ran" | "refused" | "blocked" | "failed" | "approved" | "denied";

export interface ActionLine {
  n: number;
  at: string;
  kind: "tool" | "card";
  name: string;
  what: string;
  outcome: Outcome;
  /** Who answered a card: hud, phone, voice, timeout, cancel. */
  by?: string;
  prev: string;
  hash: string;
}

export type Check =
  | { ok: true; count: number; since: string | null }
  | { ok: false; count: number; brokenAt: string; why: string };

const START = "start";
const MAX_WHAT = 160;
const FILE = /^\d{4}-\d{2}\.jsonl$/;

/** Which part of a call says what it was done to. In this order; never a body, a text or a file's content. */
const TELLING = ["command", "path", "url", "to", "query", "name", "id", "ref", "action", "box", "service", "entity_id", "provider", "direction"];

export function describeCall(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const o = input as Record<string, unknown>;
  const parts = TELLING.filter((k) => ["string", "number", "boolean"].includes(typeof o[k]) && String(o[k]).trim())
    .slice(0, 3)
    .map((k) => `${k}: ${String(o[k])}`);
  return tidy(parts.join(" · "));
}

const tidy = (s: string): string => redact(s).replace(/\s+/g, " ").trim().slice(0, MAX_WHAT);

/** From what the tool answered. Only the tools' own fixed openings are read, never a stranger's text further in. */
export function outcomeOf(answer: string): Outcome {
  if (/^BLOCKED\b/.test(answer)) return "blocked";
  if (/^The (?:user|operator) declined\b/.test(answer)) return "refused";
  if (/^(?:Tool error\b|Could not\b|Failed to\b|No kept change\b|The search did not work\b)/.test(answer)) return "failed";
  return "ran";
}

function hashLine(l: Omit<ActionLine, "hash">): string {
  return crypto.createHash("sha256")
    .update(JSON.stringify([l.n, l.at, l.kind, l.name, l.what, l.outcome, l.by ?? "", l.prev]))
    .digest("hex");
}

export class ActionRecord {
  private head: { n: number; hash: string } | null = null;

  constructor(private readonly dir: string, private readonly now: () => Date = () => new Date()) {}

  /** Never throws: a record that cannot be written must not stop the work it records. */
  append(entry: { kind: ActionLine["kind"]; name: string; what: string; outcome: Outcome; by?: string }): void {
    try {
      const head = this.head ?? this.readHead();
      const at = this.now().toISOString();
      const line: Omit<ActionLine, "hash"> = {
        n: head.n + 1, at, kind: entry.kind, name: tidy(entry.name).slice(0, 80), what: tidy(entry.what),
        outcome: entry.outcome, ...(entry.by ? { by: entry.by } : {}), prev: head.hash,
      };
      const hash = hashLine(line);
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      fs.appendFileSync(path.join(this.dir, `${at.slice(0, 7)}.jsonl`), `${JSON.stringify({ ...line, hash })}\n`, { mode: 0o600 });
      this.head = { n: line.n, hash };
      // Where the end is, kept apart, so lines cut off the end are missed too.
      const file = path.join(this.dir, "head.json");
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(this.head), { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
    } catch {
      // Tried again, from the disk, on the next one.
      this.head = null;
    }
  }

  /** Newest first. */
  recent(limit = 40): ActionLine[] {
    const out: ActionLine[] = [];
    for (const f of this.files().reverse()) {
      out.push(...this.lines(f).filter((l): l is ActionLine => l !== null).reverse());
      if (out.length >= limit) break;
    }
    return out.slice(0, limit);
  }

  verify(): Check {
    let prev: ActionLine | null = null;
    let since: string | null = null;
    let count = 0;
    const broken = (where: string, why: string): Check => ({ ok: false, count, brokenAt: where, why });
    for (const f of this.files()) {
      const lines = this.lines(f);
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        const where = `${f} line ${i + 1}`;
        if (!l) return broken(where, "the line cannot be read");
        if (l.hash !== hashLine(l)) return broken(where, "the line was changed after it was written");
        if (!prev && (l.n !== 1 || l.prev !== START)) return broken(where, `${l.n - 1} earlier line${l.n === 2 ? " is" : "s are"} missing`);
        if (prev && (l.prev !== prev.hash || l.n !== prev.n + 1)) return broken(where, "a line before this one was removed or added");
        since ??= l.at;
        prev = l;
        count++;
      }
    }
    const head = this.headFile();
    // One line ahead of the note is a crash between the two writes, not a cut.
    if (head && head.n > (prev?.n ?? 0)) return broken("the end", `the last ${head.n - (prev?.n ?? 0)} line(s) are missing`);
    return { ok: true, count, since };
  }

  private files(): string[] {
    try { return fs.readdirSync(this.dir).filter((f) => FILE.test(f)).sort(); } catch { return []; }
  }

  private lines(file: string): (ActionLine | null)[] {
    return fs.readFileSync(path.join(this.dir, file), "utf-8").split("\n").filter(Boolean).map((raw) => {
      try {
        const l = JSON.parse(raw);
        return typeof l?.n === "number" && typeof l.hash === "string" ? l : null;
      } catch {
        return null;
      }
    });
  }

  private headFile(): { n: number; hash: string } | null {
    try {
      const h = JSON.parse(fs.readFileSync(path.join(this.dir, "head.json"), "utf-8"));
      return typeof h?.n === "number" && typeof h.hash === "string" ? h : null;
    } catch {
      return null;
    }
  }

  /** The last line really there wins over the note about it, so a break is never papered over by carrying on. */
  private readHead(): { n: number; hash: string } {
    const last = this.recent(1)[0];
    const noted = this.headFile();
    if (last && (!noted || last.n >= noted.n)) return { n: last.n, hash: last.hash };
    return noted ?? { n: 0, hash: START };
  }
}

export const ACTIONS_DIR = path.join(DATA_DIR, "actions");
export const actionRecord = new ActionRecord(ACTIONS_DIR);

/** One line for the Board and the doctor. */
export function checkLine(c: Check): string {
  if (!c.ok) return `The record does not match at ${c.brokenAt}: ${c.why}.`;
  return c.count ? `${c.count} line${c.count === 1 ? "" : "s"} since ${c.since!.slice(0, 10)}, none changed or missing.` : "Nothing recorded yet.";
}
