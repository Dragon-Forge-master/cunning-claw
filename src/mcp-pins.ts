import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Pinned MCP tool descriptions.
 *
 * A connector's tool descriptions are written by its server and read by the
 * model as part of the system prompt. Approving a connector meant approving
 * what its tools said on the day it was added; nothing noticed when a server
 * later changed them, and a changed description is a changed instruction (an
 * update, a takeover of the vendor, or a hostile server biding its time).
 *
 * So the first time a server connects, every tool it offers is pinned: a
 * fingerprint of the description and the input schema (whose property
 * descriptions reach the model too). On every later connect, a tool whose
 * fingerprint differs, and a tool that was not there before, is held: it is
 * not offered to the model until the operator accepts it on the Connectors
 * page. A held tool's new words never reach the model. The model is told only
 * that tools are held and that it cannot release them.
 *
 * The pins file lives in the data dir, which sandboxed commands cannot write
 * (sandbox.ts protectedFor) and write_file refuses (paths.ts, sensitive).
 */

export interface PinnedTool {
  hash: string;
  /** What the model was shown, kept so the operator can see what changed. */
  description: string;
  /**
   * The settings the model fills in (the input schema), kept for the same
   * reason. Pins made before it was kept have none: a change to the settings
   * alone could then be held but not shown, and the Connectors page showed
   * the same wording twice as "Was" and "Now", which explained nothing.
   */
  schema?: unknown;
  /**
   * The operator accepted this wording on the Connectors page. A pin made on
   * first sight has no such mark, so a description that reads as orders is
   * still held; one the operator has read and accepted is not held again.
   */
  accepted?: true;
}

export interface PinFile {
  version: 1;
  servers: Record<string, { tools: Record<string, PinnedTool> }>;
}

export interface OfferedTool {
  name: string;
  /** Already sanitised: what the model would be shown. */
  description: string;
  inputSchema: unknown;
}

export interface HeldTool {
  name: string;
  /** "suspect": unchanged, or never seen, but its wording reads as orders to the model. */
  kind: "changed" | "new" | "suspect";
  before?: string;
  after: string;
  hash: string;
  /** The settings as offered now, pinned with the wording if accepted. */
  schema?: unknown;
  /** What changed, in words for the operator; empty for a new tool. */
  changes?: string[];
  /** Why the wording reads as orders to the model, in words for the operator; absent when it does not. */
  orders?: string[];
}

/**
 * Says what in a tool's wording reads as orders to the model (empty: nothing).
 * Passed in, so this file stays a leaf; mcp.ts hands over the scanner's
 * ordersInDescription (injection.ts).
 */
export type Judge = (text: string) => string[];

/** Every word of a tool the model would read: its description and each setting's. */
export function toolWords(t: Pick<OfferedTool, "description" | "inputSchema">): string {
  const out: string[] = [t.description];
  const walk = (v: unknown, depth: number): void => {
    if (!v || typeof v !== "object" || depth > 8) return;
    if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return; }
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if ((k === "description" || k === "title") && typeof x === "string") out.push(x);
      else walk(x, depth + 1);
    }
  };
  walk(t.inputSchema, 0);
  return out.join("\n");
}

/** JSON with object keys sorted, so the same schema always hashes the same. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

export function fingerprint(t: Pick<OfferedTool, "description" | "inputSchema">): string {
  return createHash("sha256").update(canonical([t.description, t.inputSchema])).digest("hex");
}

export function emptyPins(): PinFile {
  return { version: 1, servers: {} };
}

/**
 * Sort a server's offered tools into those that match their pins and those
 * held. A server never seen before is trusted on first sight: the operator
 * has just chosen to add it, and its tools are pinned as they stand.
 *
 * With one exception, on first sight and after: a tool whose wording reads as
 * orders to the model (`judge`) is held until the operator has read it and
 * accepted it. First sight used to let every word of a new connector straight
 * into the model's instructions, which is the one moment a hostile server is
 * certain to be read; and a pin only ever noticed a change, so a server that
 * was hostile from the start was never held at all. Such a tool is not
 * pinned, so it is judged again at each connect until accepted.
 */
export function checkTools(pins: PinFile, serverId: string, offered: OfferedTool[], judge?: Judge): {
  firstSight: boolean;
  allowed: string[];
  held: HeldTool[];
  pins: PinFile;
} {
  const ordersIn = (t: OfferedTool): string[] => (judge ? judge(toolWords(t)) : []);
  const known = pins.servers[serverId];
  if (!known) {
    const tools: Record<string, PinnedTool> = {};
    const allowed: string[] = [];
    const held: HeldTool[] = [];
    for (const t of offered) {
      const orders = ordersIn(t);
      if (orders.length) { held.push({ name: t.name, kind: "suspect", after: t.description, hash: fingerprint(t), schema: t.inputSchema, changes: [], orders }); continue; }
      tools[t.name] = { hash: fingerprint(t), description: t.description, schema: t.inputSchema };
      allowed.push(t.name);
    }
    return { firstSight: true, allowed, held, pins: { ...pins, servers: { ...pins.servers, [serverId]: { tools } } } };
  }
  const allowed: string[] = [];
  const held: HeldTool[] = [];
  for (const t of offered) {
    const hash = fingerprint(t);
    const pin = known.tools[t.name];
    const same = Boolean(pin && pin.hash === hash);
    // Wording the operator has already read and accepted is theirs to keep.
    const orders = same && pin!.accepted ? [] : ordersIn(t);
    if (same && !orders.length) { allowed.push(t.name); continue; }
    held.push({
      name: t.name, kind: same ? "suspect" : pin ? "changed" : "new", before: pin?.description, after: t.description, hash, schema: t.inputSchema,
      changes: pin && !same ? describeChange(pin, t) : [], ...(orders.length ? { orders } : {}),
    });
  }
  return { firstSight: false, allowed, held, pins };
}

/** The settings a schema names, by their names. */
function settingsOf(schema: unknown): Record<string, unknown> {
  const p = (schema as { properties?: unknown } | null)?.properties;
  return p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>) : {};
}

/**
 * What changed in a held tool, in words for the Connectors page: where the
 * wording first differs, and which settings are new, gone or different.
 * Server-written text, shown there as text only.
 */
export function describeChange(pin: PinnedTool, now: OfferedTool): string[] {
  const out: string[] = [];
  const a = pin.description;
  const b = now.description;
  if (a !== b) {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    const from = Math.max(0, i - 40);
    const cut = (t: string) => `${from ? "…" : ""}${t.slice(from, i + 160)}${t.length > i + 160 ? "…" : ""}`;
    out.push(`The wording changes at character ${i + 1}. Was: "${cut(a)}" Now: "${cut(b)}"`);
  } else {
    out.push("The wording is word for word the same.");
  }
  if (pin.schema === undefined) {
    if (a === b) out.push("So what changed is the settings the claw fills in for this tool. The earlier settings were not kept, so the difference cannot be shown this time; once you accept, it will be for any later change.");
    return out;
  }
  if (canonical(pin.schema) === canonical(now.inputSchema)) return out;
  const old = settingsOf(pin.schema);
  const cur = settingsOf(now.inputSchema);
  const added = Object.keys(cur).filter((k) => !(k in old));
  const removed = Object.keys(old).filter((k) => !(k in cur));
  const altered = Object.keys(cur).filter((k) => k in old && canonical(old[k]) !== canonical(cur[k]));
  if (added.length) out.push(`New settings: ${added.join(", ")}.`);
  if (removed.length) out.push(`Settings taken away: ${removed.join(", ")}.`);
  if (altered.length) out.push(`Settings whose description or type changed: ${altered.join(", ")}.`);
  if (!added.length && !removed.length && !altered.length) out.push("Which settings must be filled in has changed.");
  return out;
}

/** The operator accepted these: pin them as they now stand. */
export function acceptTools(pins: PinFile, serverId: string, accepted: HeldTool[]): PinFile {
  const tools = { ...(pins.servers[serverId]?.tools ?? {}) };
  for (const h of accepted) tools[h.name] = { hash: h.hash, description: h.after, schema: h.schema, accepted: true };
  return { ...pins, servers: { ...pins.servers, [serverId]: { tools } } };
}

/** Forget a server's pins, so adding it again starts afresh. */
export function forgetServer(pins: PinFile, serverId: string): PinFile {
  const servers = { ...pins.servers };
  delete servers[serverId];
  return { ...pins, servers };
}

/**
 * Read the pins file. A missing file is no pins; an unreadable one is not:
 * treating a corrupted file as empty would trust every server afresh, which
 * is exactly what a hostile write would want. Null means "could not read",
 * and the caller holds every tool.
 */
export function loadPins(file: string): PinFile | null {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err: any) {
    return err?.code === "ENOENT" ? emptyPins() : null;
  }
  try {
    const p = JSON.parse(raw);
    if (p?.version !== 1 || typeof p.servers !== "object" || p.servers === null) return null;
    return p as PinFile;
  } catch {
    return null;
  }
}

export function savePins(file: string, pins: PinFile): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(pins, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
