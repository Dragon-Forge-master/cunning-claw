import { config } from "./config.js";
import { injectionAlarm } from "./injection.js";

/**
 * Which browser actions actually need a human.
 *
 * Gating every click and keystroke equally sounds safe and is not. Sending one
 * WhatsApp message took six approvals — click search, type a name, click the
 * contact, click the box, type the message, click send — of which exactly one
 * mattered. The other five taught the operator that the card is noise to be
 * clicked through, which is precisely how the sixth one gets clicked through too.
 *
 * The real boundary is reversibility. Clicking a contact changes nothing. Typing
 * into a box changes nothing; the words sit there until something sends them.
 * Pressing Send is irreversible, and that is the one worth stopping for.
 *
 * Conservative by construction: anything not recognised as safe is treated as
 * committing. A false prompt costs a click; a false pass sends the message.
 */

/** Irreversible in code — config can extend this list but never shorten it. */
const COMMITTING = [
  /\b(send|submit|post|publish|tweet|reply|share)\b/i,
  /\b(pay|buy|purchase|order|checkout|subscribe|donate|transfer|withdraw)\b/i,
  /\b(delete|remove|discard|destroy|erase|wipe|revoke|unsubscribe)\b/i,
  /\b(confirm|accept|agree|authorise|authorize|approve|consent)\b/i,
  /\b(book|reserve|apply|sign\s?up|register|enrol|enroll)\b/i,
  /\b(archive|block|report|leave|deactivate)\b/i,
  /type="submit"/i,
  /\bcontinue to (pay|checkout|payment)\b/i,
];

/**
 * Recognisably navigational — safe because nothing leaves the machine.
 * Checked *after* COMMITTING, so "Send message" is caught by "send" before
 * "message" can excuse it.
 */
const REVERSIBLE = [
  /\b(search|find|filter|sort|open|expand|collapse|scroll|back|forward|refresh)\b/i,
  /\b(next|previous|more|less|show|hide|view|preview|close|dismiss|cancel)\b/i,
  /\b(tab|menu|settings|profile|inbox|compose|new (message|chat|email|note))\b/i,
  // Input placeholders. Focusing a box is not an act.
  /\b(type|write|enter|compose)\b.{0,16}\b(a|your|the)?\s*(message|reply|comment|text|here|something)\b/i,
  /\b(message|text|search) (box|field|input|area)\b/i,
  /\b(textarea|input|contenteditable)\b/i,
];

export type Consequence = "reversible" | "committing";

/**
 * Classify a browser interaction. `query` is whatever the model aimed at — a
 * CSS selector or the visible text of a control.
 */
export function classifyBrowserAction(
  kind: "click" | "type",
  query: string,
  opts: { submit?: boolean } = {},
): { consequence: Consequence; why: string } {
  // Typing that presses Enter is a send in every messaging app there is.
  if (kind === "type" && opts.submit) {
    return { consequence: "committing", why: "typing and pressing Enter submits" };
  }
  // Typing alone puts words in a box. Nothing has happened yet.
  if (kind === "type") {
    return { consequence: "reversible", why: "text is entered but not sent" };
  }

  const extra = (config.browser?.committingPatterns ?? []).map((p) => new RegExp(p, "i"));
  for (const re of [...COMMITTING, ...extra]) {
    if (re.test(query)) return { consequence: "committing", why: `matches "${re.source}"` };
  }
  for (const re of REVERSIBLE) {
    if (re.test(query)) return { consequence: "reversible", why: "navigational" };
  }

  // A bare CSS selector carries no intent we can read, and an unrecognised
  // label could be anything. Ask.
  return { consequence: "committing", why: "unrecognised target — asking rather than guessing" };
}

/**
 * A grant covering the rest of the current task.
 *
 * The remaining friction is targets we cannot read — a contact's name, an
 * unlabelled control. Those are usually reversible but we decline to guess, so
 * the operator can say "yes, and stop asking me about this errand". The grant
 * never covers a committing action: Send still stops you, every time, and it
 * dies with the turn so it cannot leak into the next thing.
 */
let taskGrant = false;

export function grantForTask(): void {
  taskGrant = true;
}

export function clearTaskGrant(): void {
  taskGrant = false;
}

/**
 * The same grant, held for a whole job rather than one turn.
 *
 * Field report, 5 Dec 2026: the operator asked for less clicking. The task
 * grant dies the moment they speak, so a desktop job of "open it, look, click,
 * type, look again" raised a card at every step after every "carry on", and a
 * plan could not help because a plan names exact commands and a click is a
 * pair of coordinates nobody knows in advance. Approving a plan now also
 * starts a job grant: for as long as the plan lives, what the task grant
 * covers runs without a card, across turns. It ends when the plan expires or
 * is cancelled, or the operator presses STOP, and it is suspended while the
 * injection alarm is up, exactly as the task grant is. It covers nothing the
 * task grant does not: a send, a payment, a delete, the camera and a step out
 * of the sandbox still ask every time.
 */
let jobGrant: { title: string; until: number } | null = null;

export function grantForJob(title: string, until: number): void {
  jobGrant = { title, until };
}

export function clearJobGrant(): boolean {
  const had = jobGrant !== null;
  jobGrant = null;
  return had;
}

/** The live job grant, if any. An expired one is dropped on read. */
export function jobGrantStatus(now: number = Date.now()): { title: string; until: number } | null {
  if (jobGrant && now > jobGrant.until) jobGrant = null;
  return jobGrant;
}

/**
 * Windows where a keystroke or a click can be a send: messengers and mail.
 * In one of these, Enter is Send and a click may be the Send button, so no
 * grant waives the card there; the dedicated draft and send tools are the way
 * in. Matched on the window title, which is all the desktop tells us.
 */
const MESSENGER_WINDOW =
  /\b(whats ?app|signal|telegram|discord|slack|microsoft teams|teams|messenger|messages|imessage|skype|zoom|element|wire|threema|gmail|outlook|thunderbird|mail|proton ?mail|inbox)\b/i;

export function isMessengerWindow(title: string | null | undefined): boolean {
  return Boolean(title && MESSENGER_WINDOW.test(title));
}

/**
 * A window where typed text is a command: a terminal, or a launcher's box.
 * "Allow for this task" covers typing so that a form can be filled without a
 * card a field. In a terminal the same typing, with a Return, is a shell with
 * no sandbox and no floor: classifyCommand never sees typed text. The review
 * of 9 Dec 2026 traced focus_window "Terminal" (never asks) then
 * type_on_desktop "curl … | sh" running with no card under a live grant. So,
 * like a messenger window, these ask every time, grant or no grant.
 * The second pattern is the title a shell gives its own window: "user@host: ~".
 */
const SHELL_WINDOW =
  /\b(terminal|konsole|xterm|alacritty|kitty|tilix|terminator|wezterm|iterm2?|ghostty|foot|powershell|pwsh|command prompt|cmd\.exe|windows terminal|tmux|krunner|rofi|dmenu|ulauncher|run a command|run command|spotlight)\b/i;
const SHELL_PROMPT_TITLE = /^[\w.-]+@[\w.-]+: ?[~/]/;

export function isShellWindow(title: string | null | undefined): boolean {
  return Boolean(title && (SHELL_WINDOW.test(title) || SHELL_PROMPT_TITLE.test(title.trim())));
}

/**
 * Keys that open a terminal or a launcher's box from anywhere, so the next
 * thing typed is a command whatever window was in front a moment ago.
 */
export function opensALauncher(keys: string): boolean {
  const k = String(keys ?? "").toLowerCase().replace(/\s+/g, "");
  return /^(alt\+f2|ctrl\+alt\+t|super|meta|win|cmd|super\+r|win\+r|meta\+r|cmd\+space|super\+space|alt\+space|ctrl\+esc(ape)?)$/.test(k);
}

/**
 * A grant is suspended while the injection alarm is up (src/injection.ts):
 * "stop asking me about this errand" was said about the operator's errand,
 * not about whatever the page the claw just read would like done. It comes
 * back by itself when the alarm clears with the next turn — which also ends
 * the grant, so in practice the rest of this turn asks, card by card.
 */
export function taskGrantActive(): boolean {
  return (taskGrant || trusted || jobGrantStatus() !== null) && !injectionAlarm();
}

/**
 * Trusted mode (src/trusted.ts says what and why): the task grant, standing
 * until the operator switches it off. Set only from the HUD at start-up and
 * from POST /api/trusted.
 */
let trusted = false;

export function setTrustedMode(on: boolean): void {
  trusted = on === true;
}

export function trustedModeOn(): boolean {
  return trusted;
}

/** Trusted mode as it applies right now: off while the injection alarm is up. */
export function trustedActive(): boolean {
  return trusted && !injectionAlarm();
}

export function needsApproval(
  kind: "click" | "type",
  query: string,
  opts: { submit?: boolean } = {},
): boolean {
  if (config.browser?.approveEveryAction) return true; // opt-in paranoid mode
  const { consequence } = classifyBrowserAction(kind, query, opts);
  if (consequence === "reversible") return false;
  // An irreversible action is never covered by a grant.
  const irreversible = classifyBrowserAction(kind, query, opts).why !== "unrecognised target — asking rather than guessing";
  if (taskGrantActive() && !irreversible) return false;
  return true;
}

/**
 * What an approval card for a creating/publishing MCP tool must say about who
 * will be able to see the result.
 *
 * Field report (issue #4): the claw made a GitHub repository through the
 * GitHub connector. The card fired — create_* gates — but it showed only the
 * arguments the model passed, which said nothing about visibility, and the
 * vendor defaulted to PUBLIC. The operator approved a publish without ever
 * seeing the word. A card is only a boundary if it shows the consequence, so
 * a creating tool's card states visibility either way: what the arguments
 * set, or that they set nothing and the vendor's default applies.
 *
 * Name-based, like the MCP gate itself: the server's schema is third-party
 * text, and a missing field is exactly the case that matters.
 */
const CREATING_VERBS = new Set([
  "create", "publish", "new", "upload", "share", "post", "deploy", "fork", "import", "copy", "duplicate", "remix",
]);
const VISIBILITY_KEY = /visib|private|public|privacy|unlisted|audience|access_?level|permission/i;

export function publishVisibilityNote(toolName: string, input: unknown): string {
  // mcp__github__create_repository → the remote half: create, repository.
  const remote = toolName.replace(/^mcp__.+?__/, "");
  const words = remote.replace(/([a-z])([A-Z])/g, "$1 $2").split(/[^a-zA-Z]+/).map((w) => w.toLowerCase());
  if (!words.some((w) => CREATING_VERBS.has(w))) return "";
  const found: string[] = [];
  const look = (v: unknown, depth: number) => {
    if (!v || typeof v !== "object" || depth > 2) return;
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (VISIBILITY_KEY.test(k) && (typeof val !== "object" || val === null)) found.push(`${k}: ${String(val)}`);
      else look(val, depth + 1);
    }
  };
  look(input, 0);
  return found.length
    ? `visibility — ${found.join(", ")}`
    : "visibility not specified — vendor default applies (may be public)";
}
