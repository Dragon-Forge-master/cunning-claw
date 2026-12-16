/**
 * The rules for the agent-desktop connector (vercel-labs/agent-desktop,
 * Apache-2.0): desktop apps worked by their buttons and fields, read from the
 * accessibility tree (AT-SPI on Linux, UI Automation on Windows, AX on macOS),
 * not by screen coordinates.
 *
 * Why it is here: the claw's own desktop hands are xdotool and coordinates,
 * which do not work under Wayland, Ubuntu 24.04's default, and which cannot
 * say what they are about to press. This connector can: a card may read
 * "Press the button 'Save' in LibreOffice Writer". Asked for on 16 December
 * 2026, to do on Linux and Windows what OpenAI's Skydive does on a Mac.
 *
 * Why it needs rules of its own, and not the connector default (a card for
 * every tool that changes anything, and no grant covering any of them):
 *
 *   - It acts without moving the pointer or taking focus. A click can land on
 *     Send in a messenger in the background, with nothing on screen to see.
 *     So every action is tied to the app its target was found in (the
 *     snapshot that issued the ref), and in a messenger, mail or terminal
 *     window it asks every time, whatever grant is live: the same rule as the
 *     claw's own keystrokes (consequence.ts isMessengerWindow).
 *   - Its `sandbox exec` runs a command, and `batch` runs a list of commands
 *     in one call. Either would be a way round the claw's own sandbox, floor
 *     and cards, so both are refused here before anything reaches a card.
 *     `trace` writes what it saw to disk and is refused with them.
 *   - A password field is never typed into, set or read out through this.
 *   - A button whose name says it commits (Send, Pay, Delete, Post: the
 *     browser's own list, consequence.ts) asks every time. A button with an
 *     ordinary name rides the task grant and trusted mode, as a browser click
 *     does. A target the claw cannot name (no snapshot on record) asks.
 *   - Looking is free: snapshots, finds, lists, a screenshot. What they return
 *     is outside content, fenced like every connector result.
 *
 * Pure: the window classifiers and the grant are parameters, so every rule is
 * tested without a desktop (agent-desktop.test.ts).
 */

export const AGENT_DESKTOP_ID = "agent-desktop";

/**
 * Is this tool agent-desktop's, whatever name the operator gave the connector?
 * The rules must not depend on the name: added as "desktop" or "ad", its
 * `sandbox exec` would otherwise be one generic card away. Recognised by the
 * connector's own shape: tools named desktop_*, with desktop_snapshot among
 * its server's tools.
 */
export function isAgentDesktopTool(
  tool: { serverId: string; remoteName: string } | undefined,
  all: { serverId: string; remoteName: string }[],
): boolean {
  if (!tool) return false;
  if (tool.serverId === AGENT_DESKTOP_ID) return true;
  return /^desktop[_-]/.test(tool.remoteName) && all.some((t) => t.serverId === tool.serverId && /^desktop[_-]snapshot$/.test(t.remoteName));
}

export type DesktopVerdict =
  | { kind: "refuse"; message: string }
  | { kind: "free" }
  /** `always` is true when no grant, plan or trusted mode may cover it. */
  | { kind: "ask"; always: boolean; summary: string; note: string };

export interface DesktopRules {
  isMessenger(title: string | null | undefined): boolean;
  isShell(title: string | null | undefined): boolean;
  /** consequence.ts needsApproval("click", label): false for a plainly navigational name, or under a grant for an unrecognised one. */
  clickNeedsApproval(label: string): boolean;
  /** The task grant, the job grant or trusted mode, as of now. */
  grant(): boolean;
  /** The title of the window that has the keyboard, if the desktop will say. */
  focusedTitle?: string | null;
}

export interface Box { x: number; y: number; width: number; height: number }
interface SeenElement { role: string; name: string; bounds?: Box }
interface SeenSnapshot { app: string; elements: Map<string, SeenElement>; window?: Box }

/** A box as the connector reports one: four finite numbers, a real size. */
function boxOf(raw: any): Box | undefined {
  const b = { x: Number(raw?.x), y: Number(raw?.y), width: Number(raw?.width), height: Number(raw?.height) };
  return [b.x, b.y, b.width, b.height].every(Number.isFinite) && b.width > 0 && b.height > 0 ? b : undefined;
}

/** The last few snapshots, by id: which app each was of, and what each ref is. */
const snapshots = new Map<string, SeenSnapshot>();
const KEEP = 24;

export function forgetSnapshots(): void {
  snapshots.clear();
}

/**
 * Note what a snapshot or find returned, so a later action on one of its refs
 * can be judged by the app it is in and named on its card. The text is the
 * connector's JSON envelope; anything else is ignored.
 */
export function rememberSnapshot(resultText: string): void {
  let env: any;
  try {
    const start = resultText.indexOf("{");
    env = JSON.parse(start >= 0 ? resultText.slice(start, resultText.lastIndexOf("}") + 1) : resultText);
  } catch {
    return;
  }
  const data = env?.data;
  const id = typeof data?.snapshot_id === "string" ? data.snapshot_id : "";
  if (!/^[A-Za-z0-9]{1,40}$/.test(id)) return;
  const app = String(data?.app ?? data?.window?.title ?? data?.tree?.name ?? "").slice(0, 200);
  const elements = new Map<string, SeenElement>();
  const walk = (node: any, depth: number): void => {
    if (!node || typeof node !== "object" || depth > 60 || elements.size > 5000) return;
    if (typeof node.ref_id === "string") {
      elements.set(node.ref_id, { role: String(node.role ?? "").slice(0, 60), name: String(node.name ?? node.value ?? "").replace(/\s+/g, " ").slice(0, 120), bounds: boxOf(node.bounds) });
    }
    for (const key of ["children", "matches", "elements", "results"]) {
      if (Array.isArray(node[key])) for (const c of node[key]) walk(c, depth + 1);
    }
  };
  walk(data?.tree ?? data, 0);
  snapshots.delete(id);
  snapshots.set(id, { app, elements, window: boxOf(data?.tree?.bounds) });
  while (snapshots.size > KEEP) snapshots.delete(snapshots.keys().next().value as string);
}

/** `desktop_double-click`, `desktop_double_click`, `double-click` → `double_click`. */
function commandOf(remoteName: string): string {
  return remoteName.replace(/^desktop[_-]/, "").replace(/-/g, "_").toLowerCase();
}

const REFUSED = new Set(["sandbox", "batch", "trace", "key_down", "key_up", "mouse_down", "mouse_up"]);
const LOOKING = new Set([
  "snapshot", "find", "get", "is", "screenshot", "observe", "list_surfaces", "list_apps", "list_windows", "list_displays",
  "list_notifications", "clipboard_get", "wait", "status", "permissions", "version", "skills", "session", "session_start",
  "session_end", "cursor_overlay",
]);
/** Changes nothing that cannot be put back with the same gesture. */
const HARMLESS = new Set([
  "scroll", "scroll_to", "hover", "expand", "collapse", "mouse_move", "mouse_wheel", "focus_window", "resize_window",
  "move_window", "minimize", "maximize", "restore", "clipboard_set", "clipboard_clear",
]);
const ON_A_REF = new Set([
  "click", "double_click", "triple_click", "right_click", "type", "set_value", "clear", "focus", "select", "toggle",
  "check", "uncheck", "expand", "collapse", "scroll", "scroll_to", "hover",
]);
const WRITES_TEXT = new Set(["type", "set_value", "clear"]);
const PASSWORD = /password|passwd|secret|secure ?text|pin code|passcode/i;

/** The first `@snapshot:eN` ref anywhere in the arguments. */
function refIn(input: unknown, depth = 0): string | null {
  if (typeof input === "string") return /^@[A-Za-z0-9]{1,40}:e\d{1,6}$/.test(input.trim()) ? input.trim() : null;
  if (!input || typeof input !== "object" || depth > 4) return null;
  for (const v of Object.values(input as Record<string, unknown>)) {
    const r = refIn(v, depth + 1);
    if (r) return r;
  }
  return null;
}

const textIn = (input: any): string => String(input?.text ?? input?.value ?? "");

/** Decide one call. Nothing here runs anything. */
export function judgeDesktopCall(remoteName: string, input: unknown, rules: DesktopRules): DesktopVerdict {
  const cmd = commandOf(remoteName);
  const family = cmd.split("_")[0];
  if (REFUSED.has(cmd) || REFUSED.has(family)) {
    return {
      kind: "refuse",
      message:
        `Refused: agent-desktop's ${cmd.replace(/_/g, "-")} is not available through the claw. ` +
        (family === "sandbox" || cmd === "batch"
          ? "It runs commands of its own, which would go round the claw's sandbox and approval cards. Use run_command for a command, and one desktop action per call."
          : "Nothing was done."),
    };
  }
  // skills_get, session_start, cursor_overlay_enable, list_windows: looked up by family too.
  if (LOOKING.has(cmd) || ["skills", "session", "cursor", "list"].includes(family)) {
    // Reading a value out of a password field is still reading a password.
    if (cmd === "get" || cmd === "is") {
      const ref = refIn(input);
      const el = ref ? snapshots.get(ref.slice(1).split(":")[0])?.elements.get(ref) : undefined;
      if (el && PASSWORD.test(`${el.role} ${el.name}`)) return { kind: "refuse", message: "Refused: that is a password field. The claw does not read passwords." };
    }
    return { kind: "free" };
  }

  if (ON_A_REF.has(cmd) && refIn(input)) {
    const ref = refIn(input)!;
    const seen = snapshots.get(ref.slice(1).split(":")[0]);
    const el = seen?.elements.get(ref);
    if (el && PASSWORD.test(`${el.role} ${el.name}`) && (WRITES_TEXT.has(cmd) || cmd === "select")) {
      return { kind: "refuse", message: "Refused: that is a password field. The claw does not type into, set or clear passwords; the operator does that by hand." };
    }
    const what = el ? `${el.role || "control"} "${el.name || "(no name)"}"` : `a control the claw has no record of (${ref})`;
    const where = seen?.app ? ` in ${seen.app}` : "";
    const verb = cmd.replace(/_/g, " ");
    const summary = `Desktop: ${verb} the ${what}${where}`;
    if (!seen) {
      return { kind: "ask", always: true, summary, note: "The claw has not taken a snapshot that holds this control, so it cannot say which app or button this is. Take a snapshot first." };
    }
    if (rules.isMessenger(seen.app) || rules.isShell(seen.app)) {
      return { kind: "ask", always: true, summary, note: "This is a messenger, mail or terminal window, where a click or a line of text can send or run something. It asks every time; the dedicated draft and send tools are the way to send." };
    }
    if (HARMLESS.has(cmd) || cmd === "focus") return { kind: "free" };
    if (WRITES_TEXT.has(cmd)) {
      // Words in a box change nothing yet; words followed by Enter are a submit.
      if (/[\r\n]/.test(textIn(input))) return { kind: "ask", always: true, summary, note: "The text ends a line, which submits in most apps." };
      return rules.grant() ? { kind: "free" } : { kind: "ask", always: false, summary, note: `Text to enter:\n${textIn(input).slice(0, 1000)}` };
    }
    // A press: judged by the control's own name, as a browser click is.
    const label = el?.name ?? "";
    if (!label) return rules.grant() ? { kind: "free" } : { kind: "ask", always: false, summary, note: "The control has no name the claw can read." };
    if (!rules.clickNeedsApproval(label)) return { kind: "free" };
    // clickNeedsApproval already let a grant cover an unrecognised name, so what is left commits.
    return { kind: "ask", always: true, summary, note: "Read the control's name: pressing it may send, pay, delete or publish." };
  }

  if (HARMLESS.has(cmd)) return { kind: "free" };

  // A pointer click aimed at a window by id lands without raising it, and the
  // claw cannot say what is under it: that asks every time.
  if (cmd === "mouse_click" && (input as any)?.window_id !== undefined) {
    return { kind: "ask", always: true, summary: "Desktop: mouse click inside a window chosen by id, without bringing it forward", note: `${JSON.stringify(input ?? {}).slice(0, 600)}\n\nThe claw cannot say what is at that point. Prefer a snapshot and a click on a named control.` };
  }
  // Keys and pointer with no ref go to the app they name (press can send keys
  // to an app in the background), or else wherever the keyboard is.
  if (["press", "mouse_click", "drag", "type"].includes(cmd)) {
    const named = typeof (input as any)?.app === "string" && (input as any).app.trim() ? String((input as any).app).trim() : null;
    const title = named ?? rules.focusedTitle ?? null;
    const summary = named
      ? `Desktop: ${cmd.replace(/_/g, " ")} sent to ${named.slice(0, 80)}, without bringing it forward`
      : `Desktop: ${cmd.replace(/_/g, " ")} in whatever window has the keyboard${title ? ` ("${title.slice(0, 80)}")` : ""}`;
    if (rules.isMessenger(title) || rules.isShell(title)) {
      return { kind: "ask", always: true, summary, note: "That window is a messenger, mail or terminal: a key press there can send or run something." };
    }
    return rules.grant() ? { kind: "free" } : { kind: "ask", always: false, summary, note: JSON.stringify(input ?? {}).slice(0, 600) };
  }
  if (["launch", "close_app", "open_system_surface", "dismiss_notification", "dismiss_all_notifications"].includes(cmd)) {
    return rules.grant() ? { kind: "free" } : { kind: "ask", always: false, summary: `Desktop: ${cmd.replace(/_/g, " ")}`, note: JSON.stringify(input ?? {}).slice(0, 600) };
  }
  // A notification's button can be Reply or Accept; and anything not listed is unknown.
  return { kind: "ask", always: true, summary: `Desktop: ${cmd.replace(/_/g, " ")}`, note: JSON.stringify(input ?? {}).slice(0, 600) };
}

/** Whether a result should be noted for later actions. */
export function isSnapshotLike(remoteName: string): boolean {
  return ["snapshot", "find", "observe"].includes(commandOf(remoteName));
}

/**
 * Where a control is, for "show me where": the claw points instead of
 * pressing. Known only when the snapshot that issued the ref was taken with
 * bounds (include_bounds), which the reply says how to get.
 */
export function whereIs(ref: string): { app: string; role: string; name: string; bounds?: Box; window?: Box } | null {
  const seen = snapshots.get(String(ref).trim().slice(1).split(":")[0]);
  const el = seen?.elements.get(String(ref).trim());
  if (!seen || !el) return null;
  return { app: seen.app, role: el.role, name: el.name, bounds: el.bounds, window: seen.window };
}

/**
 * The ring to draw over a picture of the screen, as fractions of the
 * picture, with a little room round the control. Null when the control is
 * not inside the picture: then the coordinates are not the screen's (a
 * desktop that reports positions inside the window only), and a ring in the
 * wrong place would be worse than none.
 */
export function ringOn(bounds: Box, screen: { w: number; h: number }, pad = 6): { left: number; top: number; width: number; height: number } | null {
  if (!(screen.w > 0 && screen.h > 0)) return null;
  if (bounds.x < 0 || bounds.y < 0 || bounds.x + bounds.width > screen.w + 1 || bounds.y + bounds.height > screen.h + 1) return null;
  const x = Math.max(0, bounds.x - pad);
  const y = Math.max(0, bounds.y - pad);
  const w = Math.min(screen.w - x, bounds.width + pad * 2);
  const h = Math.min(screen.h - y, bounds.height + pad * 2);
  const f = (n: number) => Math.round(n * 1e5) / 1e5;
  return { left: f(x / screen.w), top: f(y / screen.h), width: f(w / screen.w), height: f(h / screen.h) };
}
