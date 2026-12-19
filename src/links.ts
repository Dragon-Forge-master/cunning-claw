/**
 * The map: one list of everything this claw is attached to.
 *
 * The HUD already says each of these somewhere — brains in the picker, phone
 * lines in telemetry, connectors in their own sheet, boxes in config — and so
 * no single glance answered "what is he connected to?". This builds that
 * glance: a flat list of nodes, each with a state, for public/links.js to
 * draw as a space around the claw.
 *
 * It is a picture the operator will screenshot and film, so nothing personal
 * is in it. A node carries a name, a state and a line of our own words: never
 * a chat id, a host, a user, an address, a url or a command (a command line
 * holds paths). Counts, not identities.
 *
 * A leaf: the facts are passed in, so the tests build them by hand and
 * nothing here imports the modules it describes.
 */

export type LinkGroup = "brain" | "line" | "machine" | "connector";

/**
 * live: carrying work now, or signed in and answering.
 * ready: set up, idle.
 * needs: set up but waiting on the operator (a sign-in, an approval of changed tools).
 * off: set up and not working.
 * ghost: not set up — a popular connector shown faintly, as an invitation.
 */
export type LinkState = "live" | "ready" | "needs" | "off" | "ghost";

export interface LinkNode {
  id: string;
  label: string;
  group: LinkGroup;
  state: LinkState;
  /** One line, our own words. */
  detail: string;
  /** Connectors only: the catalogue id, so the map can open its row. */
  connector?: string;
}

export interface LinkFacts {
  brains: { id: string; label: string; ready: boolean; active: boolean; local: boolean }[];
  telegram: { enabled: boolean; chats: number };
  discord: { enabled: boolean; users: number };
  ntfy: { enabled: boolean };
  pocket: { paired: boolean };
  home: { enabled: boolean; link: string };
  mail: { accounts: number };
  boxes: { id: string; label?: string }[];
  connectors: {
    id: string; label: string; category: string; status: string; tools: number;
    configured: boolean; popular: boolean; held: number;
  }[];
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A config id is the operator's own, but it is still drawn on the glass: plain characters, short. */
function plain(text: string, max = 28): string {
  const clean = String(text ?? "").replace(/[^\p{L}\p{N} ._+&/-]/gu, "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function connectorState(c: LinkFacts["connectors"][number]): { state: LinkState; detail: string } {
  if (!c.configured) return { state: "ghost", detail: `${c.category} — not set up. Open Connect to add it.` };
  if (c.held > 0) return { state: "needs", detail: `${plural(c.held, "tool")} changed since you approved — held back until you look.` };
  if (c.status === "connected") return { state: "live", detail: `${c.category} — connected, ${plural(c.tools, "tool")}.` };
  if (c.status === "needs_auth") return { state: "needs", detail: `${c.category} — needs you to sign in.` };
  if (c.status === "connecting") return { state: "ready", detail: `${c.category} — connecting.` };
  if (c.status === "disabled") return { state: "off", detail: `${c.category} — connectors are switched off in the config.` };
  return { state: "off", detail: `${c.category} — set up, not connected.` };
}

export function buildLinks(facts: LinkFacts): { nodes: LinkNode[]; live: number; total: number } {
  const nodes: LinkNode[] = [];

  for (const b of facts.brains) {
    nodes.push({
      id: `brain:${b.id}`,
      label: plain(b.label),
      group: "brain",
      state: b.active && b.ready ? "live" : b.ready ? "ready" : "off",
      detail: b.active && b.ready
        ? `The brain in the seat${b.local ? " — runs on this machine" : ""}.`
        : b.ready ? `Ready${b.local ? " — runs on this machine" : ""}.` : "No key yet — add one on the Keys page.",
    });
  }

  const line = (id: string, label: string, on: boolean, onText: string, offText: string) =>
    nodes.push({ id: `line:${id}`, label, group: "line", state: on ? "live" : "off", detail: on ? onText : offText });
  line("telegram", "Telegram", facts.telegram.enabled, `Listening — ${plural(facts.telegram.chats, "chat")} allowed.`, "Not set up.");
  line("discord", "Discord", facts.discord.enabled, `Listening — ${plural(facts.discord.users, "person", "people")} allowed.`, "Not set up.");
  line("ntfy", "ntfy alerts", facts.ntfy.enabled, "Pushing alerts to your phone.", "Not set up.");
  line("pocket", "Pocket Claw", facts.pocket.paired, "A phone is paired.", "No phone paired.");
  if (facts.mail.accounts > 0) line("mail", "Mail", true, `${plural(facts.mail.accounts, "named account")}.`, "");

  if (facts.home.enabled || facts.home.link !== "off") {
    const up = facts.home.link === "live"; // home-events.ts: the socket is subscribed and listening
    nodes.push({
      id: "machine:home", label: "Home Assistant", group: "machine",
      state: up ? "live" : facts.home.enabled ? "ready" : "off",
      detail: up ? "Watching the house." : "Set up — not connected just now.",
    });
  }
  for (const box of facts.boxes) {
    nodes.push({
      id: `machine:box:${plain(box.id, 40)}`, label: plain(box.label || box.id), group: "machine",
      state: "ready", detail: "A second machine he can run work on, over ssh.",
    });
  }

  for (const c of facts.connectors) {
    if (!c.configured && !c.popular) continue; // the whole catalogue would bury what is real
    const s = connectorState(c);
    nodes.push({ id: `connector:${plain(c.id, 40)}`, label: plain(c.label), group: "connector", state: s.state, detail: s.detail, connector: c.id });
  }

  const real = nodes.filter((n) => n.state !== "ghost");
  return { nodes, live: real.filter((n) => n.state === "live").length, total: real.length };
}
