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
  kind: "changed" | "new";
  before?: string;
  after: string;
  hash: string;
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
 * has just chosen to add it, and every tool is pinned as it stands.
 */
export function checkTools(pins: PinFile, serverId: string, offered: OfferedTool[]): {
  firstSight: boolean;
  allowed: string[];
  held: HeldTool[];
  pins: PinFile;
} {
  const known = pins.servers[serverId];
  if (!known) {
    const tools: Record<string, PinnedTool> = {};
    for (const t of offered) tools[t.name] = { hash: fingerprint(t), description: t.description };
    return {
      firstSight: true,
      allowed: offered.map((t) => t.name),
      held: [],
      pins: { ...pins, servers: { ...pins.servers, [serverId]: { tools } } },
    };
  }
  const allowed: string[] = [];
  const held: HeldTool[] = [];
  for (const t of offered) {
    const hash = fingerprint(t);
    const pin = known.tools[t.name];
    if (pin && pin.hash === hash) allowed.push(t.name);
    else held.push({ name: t.name, kind: pin ? "changed" : "new", before: pin?.description, after: t.description, hash });
  }
  return { firstSight: false, allowed, held, pins };
}

/** The operator accepted these: pin them as they now stand. */
export function acceptTools(pins: PinFile, serverId: string, accepted: HeldTool[]): PinFile {
  const tools = { ...(pins.servers[serverId]?.tools ?? {}) };
  for (const h of accepted) tools[h.name] = { hash: h.hash, description: h.after };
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
