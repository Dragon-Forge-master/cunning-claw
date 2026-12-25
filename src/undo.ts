import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Undo for the files the claw writes.
 *
 * The HUD always showed what changed and could never put it back, while the
 * comments beside the write gate counted on an undo that did not exist (field
 * map, 23 Dec 2026). The freedom to write without a card is only fair if a
 * write can be reversed.
 *
 * Before a write the old bytes are held in memory; after it they are kept on
 * disk with a hash of what was written. An undo happens only while the file
 * still holds exactly that, so nobody's later work is ever thrown away with
 * the claw's. What a shell command writes is not seen here and is not covered.
 *
 * A leaf: no config, no knowledge of who may ask. That is for the callers.
 */

export interface UndoEntry {
  id: string;
  path: string;
  at: string;
  action: "write" | "append" | "edit" | "undo";
  /** Hash of the file as the claw left it; null when the claw removed it. */
  after: string | null;
  /** Bytes kept, or null when there was no file before. */
  before: number | null;
  /** The file's permissions before, so a script brought back can still be run. */
  mode?: number;
}

export interface Held {
  path: string;
  before: Buffer | null;
  tooBig: boolean;
  mode?: number;
}

export type UndoResult = { ok: true; message: string; path: string; redo: string | null } | { ok: false; message: string };

export interface UndoLimits {
  maxEntries: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

const LIMITS: UndoLimits = { maxEntries: 200, maxFileBytes: 20 * 1024 * 1024, maxTotalBytes: 200 * 1024 * 1024 };

const sha = (b: Buffer): string => crypto.createHash("sha256").update(b).digest("hex");

/** The file itself: a link is followed at the time of the write, never later. */
function realTarget(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    try {
      return path.join(fs.realpathSync(path.dirname(p)), path.basename(p));
    } catch {
      return path.resolve(p);
    }
  }
}

export class UndoStore {
  private readonly limits: UndoLimits;

  constructor(private readonly dir: string, limits: Partial<UndoLimits> = {}) {
    this.limits = { ...LIMITS, ...limits };
  }

  /** Newest first. */
  list(): UndoEntry[] {
    return this.load().reverse();
  }

  /** The bytes kept for an entry, for showing what an undo would do. Null when there was no file. */
  before(id: string): Buffer | null {
    const e = this.load().find((x) => x.id === id);
    if (!e || e.before === null) return null;
    try { return fs.readFileSync(this.blob(e.id)); } catch { return null; }
  }

  /** Call before writing. */
  hold(p: string): Held {
    const target = realTarget(p);
    try {
      const st = fs.statSync(target);
      if (!st.isFile() || st.size > this.limits.maxFileBytes) return { path: target, before: null, tooBig: true };
      return { path: target, before: fs.readFileSync(target), tooBig: false, mode: st.mode & 0o777 };
    } catch (err: any) {
      // Unreadable is not the same as absent: undoing would delete the file.
      return { path: target, before: null, tooBig: err?.code !== "ENOENT" };
    }
  }

  /** Call after writing. Null when nothing changed or it cannot be offered. Never throws: a full disk must not fail the write. */
  keep(held: Held, action: UndoEntry["action"] = "write"): UndoEntry | null {
    if (held.tooBig) return null;
    try {
      const target = held.path === realTarget(held.path) ? held.path : realTarget(held.path);
      const after = this.read(target);
      if (after === "other") return null;
      const afterHash = after ? sha(after) : null;
      if ((held.before ? sha(held.before) : null) === afterHash) return null;
      const entry: UndoEntry = {
        id: crypto.randomBytes(9).toString("hex"),
        path: target,
        at: new Date().toISOString(),
        action,
        after: afterHash,
        before: held.before ? held.before.length : null,
        ...(held.mode !== undefined ? { mode: held.mode } : {}),
      };
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      if (held.before) fs.writeFileSync(this.blob(entry.id), held.before, { mode: 0o600 });
      this.save([...this.load(), entry]);
      return entry;
    } catch {
      return null;
    }
  }

  undo(id: string): UndoResult {
    const entries = this.load();
    const entry = entries.find((e) => e.id === id);
    if (!entry) return { ok: false, message: "That change is no longer kept, so it cannot be undone." };
    const name = path.basename(entry.path);
    const now = this.read(entry.path);
    if (now === "other" || realTarget(entry.path) !== entry.path) {
      return { ok: false, message: `${name} is not the same file any more (a link or a folder is in its place). Left alone.` };
    }
    // Gone altogether loses nothing by coming back; anything else must be
    // exactly what the claw left there.
    const gone = now === null && entry.after !== null;
    if (!gone && (now ? sha(now) : null) !== entry.after) {
      return { ok: false, message: `${name} has changed since, so undoing would lose that later work. Left alone.` };
    }
    if (gone && entry.before === null) return { ok: false, message: `${name} is already gone.` };
    let before: Buffer | null = null;
    if (entry.before !== null) {
      try {
        before = fs.readFileSync(this.blob(entry.id));
      } catch {
        return { ok: false, message: `The kept copy of ${name} is missing, so it cannot be put back.` };
      }
    }
    const held: Held = { ...this.hold(entry.path), path: entry.path, before: now, tooBig: false };
    try {
      if (before) {
        fs.mkdirSync(path.dirname(entry.path), { recursive: true });
        fs.writeFileSync(entry.path, before);
        if (now === null && entry.mode !== undefined) fs.chmodSync(entry.path, entry.mode);
      } else {
        fs.rmSync(entry.path);
      }
    } catch (err: any) {
      return { ok: false, message: `Could not put ${name} back: ${err?.code ?? err?.message ?? err}` };
    }
    // The file is back whatever happens next. A list that cannot be written (a
    // full disk, another program holding it) must not be reported as "nothing
    // was undone"; the entry left behind refuses a second go by itself.
    let redo: UndoEntry | null = null;
    try {
      this.save(this.load().filter((e) => e.id !== id));
      redo = this.keep(held, "undo");
    } catch { /* no redo, and the undo stands */ }
    return {
      ok: true, path: entry.path, redo: redo?.id ?? null,
      message: before ? `Put ${name} back as it was.` : `Removed ${name}, which was not there before.`,
    };
  }

  /** null: no file. "other": something that is not a plain file, or cannot be read. */
  private read(p: string): Buffer | null | "other" {
    try {
      if (!fs.lstatSync(p).isFile()) return "other";
      return fs.readFileSync(p);
    } catch (err: any) {
      return err?.code === "ENOENT" ? null : "other";
    }
  }

  private blob(id: string): string {
    return path.join(this.dir, `${id}.before`);
  }

  private load(): UndoEntry[] {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.dir, "index.json"), "utf-8"));
      return Array.isArray(raw) ? raw.filter((e) => /^[0-9a-f]{18}$/.test(e?.id) && typeof e.path === "string") : [];
    } catch {
      return [];
    }
  }

  private save(all: UndoEntry[]): void {
    let total = 0;
    const kept: UndoEntry[] = [];
    for (const e of [...all].reverse()) {
      total += e.before ?? 0;
      if (kept.length >= this.limits.maxEntries || total > this.limits.maxTotalBytes) break;
      kept.unshift(e);
    }
    const file = path.join(this.dir, "index.json");
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(kept), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
    // The index first, then the copies nothing points at any more.
    const wanted = new Set(kept.map((e) => `${e.id}.before`));
    for (const f of fs.readdirSync(this.dir)) {
      if (f.endsWith(".before") && !wanted.has(f)) fs.rmSync(path.join(this.dir, f), { force: true });
    }
  }
}
