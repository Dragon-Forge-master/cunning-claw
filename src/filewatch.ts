import fs from "node:fs";
import path from "node:path";

/**
 * Tracks what CUNNING CLAW writes during a session so the HUD can show the work, not
 * just the result. Watching a diff land is the difference between trusting the
 * agent and hoping.
 *
 * Content is capped and held in memory only — this is a view of the current
 * session, not a version-control system.
 */

export interface FileChange {
  path: string;
  name: string;
  action: "write" | "append" | "edit";
  at: string;
  bytes: number;
  /** Unified-ish diff for edits, or the body for a new file. */
  diff: string;
  added: number;
  removed: number;
  /** Names the kept copy (src/undo.ts); absent when there is nothing to put back. */
  undoId?: string;
}

const MAX_CHANGES = 40;
const MAX_DIFF_CHARS = 6000;

let changes: FileChange[] = [];

export function recentChanges(): FileChange[] {
  return changes;
}

export function clearChanges(): void {
  changes = [];
}

/** Beyond this many cells the table is not worth its memory; the coarse view below is used instead. */
const MAX_LCS_CELLS = 4_000_000;
const CONTEXT = 2;

type Op = { kind: " " | "-" | "+"; line: string };

/**
 * The lines that really changed between two versions of the middle of a file
 * (longest common subsequence). Null when the two are too big to compare
 * line by line.
 */
function lineOps(a: string[], b: string[]): Op[] | null {
  const n = a.length, m = b.length;
  if ((n + 1) * (m + 1) > MAX_LCS_CELLS) return null;
  const w = m + 1;
  const table = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * w + j] = a[i] === b[j] ? table[(i + 1) * w + j + 1] + 1 : Math.max(table[(i + 1) * w + j], table[i * w + j + 1]);
    }
  }
  const ops: Op[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ kind: " ", line: a[i] }); i++; j++; }
    else if (table[(i + 1) * w + j] >= table[i * w + j + 1]) ops.push({ kind: "-", line: a[i++] });
    else ops.push({ kind: "+", line: b[j++] });
  }
  while (i < n) ops.push({ kind: "-", line: a[i++] });
  while (j < m) ops.push({ kind: "+", line: b[j++] });
  return ops;
}

/**
 * Line-level diff: what was really added and removed, in hunks with a little
 * context. Not trying to be `git diff`, but it must not lie about size.
 *
 * It used to trim the common start and end and call everything between
 * "changed". Two small edits far apart in one file — a CSS rule near the top
 * and a logo further down, on 19 Dec — were shown as "+104 −94" and a wall of
 * identical lines removed and added back, for a change of eleven lines. The
 * whole point of this view is that the operator can see what the claw did.
 */
export function makeDiff(before: string, after: string): { diff: string; added: number; removed: number } {
  const a = before.split("\n");
  const b = after.split("\n");

  // Trim the common prefix and suffix: cheap, and it keeps the table small.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) { endA--; endB--; }

  const ops = lineOps(a.slice(start, endA + 1), b.slice(start, endB + 1))
    // Too big to compare line by line: the old coarse view, which over-counts but never hides a change.
    ?? [...a.slice(start, endA + 1).map((line) => ({ kind: "-" as const, line })), ...b.slice(start, endB + 1).map((line) => ({ kind: "+" as const, line }))];

  // The unchanged lines either side, so a hunk at the edge still has its context.
  const all: Op[] = [
    ...a.slice(Math.max(0, start - CONTEXT), start).map((line) => ({ kind: " " as const, line })),
    ...ops,
    ...a.slice(endA + 1, endA + 1 + CONTEXT).map((line) => ({ kind: " " as const, line })),
  ];
  let newLine = Math.max(0, start - CONTEXT) + 1; // 1-based line in the file as it now stands

  const out: string[] = [];
  let added = 0, removed = 0;
  let lastShown = -1;
  for (let k = 0; k < all.length; k++) {
    const op = all[k];
    if (op.kind === "+") added++;
    if (op.kind === "-") removed++;
    // A line is shown if it changed or sits within CONTEXT of a change.
    let near = op.kind !== " ";
    for (let d = 1; !near && d <= CONTEXT; d++) {
      near = (all[k - d]?.kind ?? " ") !== " " || (all[k + d]?.kind ?? " ") !== " ";
    }
    if (near) {
      // A heading wherever the view jumps: at the first hunk unless it starts the file, and at every gap after.
      if (out.length ? lastShown !== k - 1 : newLine > 1) out.push(`@@ line ${newLine} @@`);
      out.push(`${op.kind} ${op.line}`);
      lastShown = k;
    }
    if (op.kind !== "-") newLine++;
  }

  return { diff: out.join("\n").slice(0, MAX_DIFF_CHARS), added, removed };
}

/** Capture a file's state before a write, so the change can be diffed after. */
export function snapshot(filePath: string): string {
  try {
    return fs.readFileSync(filePath, "utf-8");
  } catch {
    return "";
  }
}

export function record(
  filePath: string,
  action: FileChange["action"],
  before: string,
): FileChange | null {
  let after = "";
  let bytes = 0;
  try {
    after = fs.readFileSync(filePath, "utf-8");
    bytes = fs.statSync(filePath).size;
  } catch {
    return null;
  }

  const isNew = before === "";
  const { diff, added, removed } = isNew
    ? {
        diff: after.split("\n").slice(0, 200).map((l) => `+ ${l}`).join("\n").slice(0, MAX_DIFF_CHARS),
        added: after.split("\n").length,
        removed: 0,
      }
    : makeDiff(before, after);

  const change: FileChange = {
    path: filePath,
    name: path.basename(filePath),
    // "write" is what the HUD labels "new"; a whole file written over is a change to one.
    action: isNew ? "write" : action === "write" ? "edit" : action,
    at: new Date().toISOString(),
    bytes,
    diff,
    added,
    removed,
  };

  changes = [change, ...changes.filter((c) => c.path !== filePath)].slice(0, MAX_CHANGES);
  return change;
}
