import fs from "node:fs";
import path from "node:path";
import { displayHistory } from "./history-view.js";
import { redactDeep } from "./redact.js";

/**
 * Conversations set aside, and brought back.
 *
 * RESET always kept a copy, and there was no way to open one: a day's thread
 * was safe and unreachable. The files are the same; this reads them.
 *
 * Two things changed in how they are kept. They were written as they stood in
 * memory, so a key pasted in chat sat in the archive in full while the live
 * file beside it was masked: they are masked now too. And each says whether it
 * had read outside content, because a conversation brought back brings its
 * strangers' words with it. An old file cannot say, so it counts as having.
 *
 * A leaf: agent.ts owns the live conversation and calls this.
 */

export interface PastConversation { id: string; at: string; title: string; messages: number }

const NAME = /^reset-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z(?:-\d+)?\.json$/;

export function setAside(dir: string, messages: readonly unknown[], tainted: boolean, now = new Date()): void {
  if (!messages.length) return;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = `reset-${now.toISOString().replace(/[:.]/g, "-")}`;
  let file = path.join(dir, `${stamp}.json`);
  for (let i = 2; fs.existsSync(file); i++) file = path.join(dir, `${stamp}-${i}.json`);
  // The home folder is kept as it is, as in history.json: he may be quoting a path.
  fs.writeFileSync(file, JSON.stringify({ tainted, messages: redactDeep(messages, "") }, null, 2), { mode: 0o600 });
}

function read(file: string): { messages: any[]; tainted: boolean } | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (Array.isArray(raw)) return { messages: raw, tainted: true };
    return Array.isArray(raw?.messages) ? { messages: raw.messages, tainted: raw.tainted !== false } : null;
  } catch {
    return null;
  }
}

/** Newest first. The title is the operator's own first words. */
export function pastConversations(dir: string, contextEnd: string, limit = 50): PastConversation[] {
  let names: string[];
  try { names = fs.readdirSync(dir).filter((f) => NAME.test(f)).sort().reverse(); } catch { return []; }
  const out: PastConversation[] = [];
  for (const id of names) {
    if (out.length >= limit) break;
    const got = read(path.join(dir, id));
    if (!got) continue;
    const turns = displayHistory(got.messages, contextEnd);
    const first = turns.find((t) => t.role === "user")?.text ?? turns[0]?.text;
    if (!first) continue; // nothing but heartbeats
    const [, day, h, m, s, ms] = NAME.exec(id)!;
    out.push({ id, at: `${day}T${h}:${m}:${s}.${ms}Z`, title: first.replace(/\s+/g, " ").trim().slice(0, 90), messages: turns.length });
  }
  return out;
}

/** The id is a file name we made, matched whole, so it cannot name anything else. */
export function takeBack(dir: string, id: string): { messages: any[]; tainted: boolean; done(): void } | null {
  if (!NAME.test(id)) return null;
  const file = path.join(dir, id);
  const got = read(file);
  return got && { ...got, done: () => fs.rmSync(file, { force: true }) };
}
