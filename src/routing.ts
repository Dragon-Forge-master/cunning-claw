import type Anthropic from "@anthropic-ai/sdk";
import { config } from "./config.js";
import { DEFAULT_MEMORY_BODY } from "./workspace.js";
import { catalog, defaultBrainId, brainHasKey, pinnedBrainId, type BrainSpec } from "./brain.js";

/**
 * Risk gate over brain selection.
 *
 * brain.ts decides which model to use from pins, defaults and failover — all
 * questions of preference and availability. None of them ask the question that
 * matters for safety: *can this turn see attacker-controlled text?*
 *
 * The denylist, approval gates and host allowlist are enforced in code and hold
 * on any model. Resisting a prompt injection is behaviour, and a smaller model
 * is measurably worse at it. So a turn that can see hostile text must not be
 * handed to a brain that was chosen for being cheap — whether by a pin, by
 * config, or by a failover firing during a rate limit.
 *
 * Taint is sticky. History persists across turns, so an email read three turns
 * ago is still in the context window now.
 */

/** Tool results that carry bytes an attacker may control. */
export const UNTRUSTED_TOOLS = new Set([
  "check_email", "read_email",
  "check_whatsapp", "read_chat", "draft_chat", "send_chat",
  "http_request", "web_search", "clipboard", "read_file", "landscape",
  "look",
  // Words OCR'd off another program's window: whoever wrote them on screen.
  "read_screen",
  // Documents are what strangers send: the invoice, the CV, the attachment.
  "read_document",
  // Mentions on X are written at the account by anyone, to be read. The whole
  // tool taints, as site_wall does: a post drafted after reading them is drafted
  // in their company.
  "x_account",
  // The site's "ask the forge" wall is a public form: anyone on the internet
  // writes the cards it lists, and a card can be written to the claw.
  "site_wall",
  // A receipt is printed by the shop. Its supplier line is anyone's words,
  // and every receipt tool hands it back — the listing and the fix included.
  "receipt_file", "receipts", "receipt_fix",
  // A foreman job's summary and file list are written by Claude Code after
  // reading the project's files — dependencies, fixtures, other people's
  // READMEs. The words of a model that read strangers are strangers' words.
  "code_job_report",
  // Added after the security review of 9 Dec 2026, which ran each of these
  // and found the turn untainted: no trusted-brain pin, no scan, no foreman
  // refusal, though the words were a stranger's.
  // File contents from wherever the search was pointed, a download included.
  "grep",
  // Window titles: a web page sets its tab's title, and so its window's.
  "list_windows",
  // Entity names and states: a media player's "now playing", a calendar
  // entry, a doorbell's text are all written by someone else.
  "home_assistant",
  // An invitation is written by whoever sent it, and lands without being accepted.
  "calendar",
]);

/**
 * Shell commands whose output is facts about this machine and names of
 * things on it, and nobody's prose. Everything else a command prints may be
 * a stranger's words: "cat ~/Downloads/x.html", "git log" in a cloned
 * repository, "curl", "unzip -l" were all read with the turn still counted
 * clean. Names (ls, git status) are let through on purpose: they are short,
 * and tainting every "ls" would taint every conversation, which is the same
 * as tainting none.
 */
const PLAIN_FACTS = /^(ls|pwd|date|whoami|hostname|uname|df|du|free|uptime|which|where|mkdir|touch|stat|wc|basename|dirname|readlink|lsblk|sensors|true|cd)$/;
const VERSION_ONLY = /^(node|npm|npx|git|python3?|py|ffmpeg|gh|tesseract)$/;

export function commandPrintsOthersWords(command: unknown): boolean {
  const c = String(command ?? "").trim();
  if (!c) return false;
  // One judgement per stage of a chain or a pipe; any stage that can print
  // prose makes the whole output prose.
  for (const stage of c.split(/\|\||&&|[;|&\n]/).map((x) => x.trim()).filter(Boolean)) {
    const words = stage.split(/\s+/);
    const cmd = (words[0] ?? "").replace(/^.*\//, "");
    const args = words.slice(1);
    if (PLAIN_FACTS.test(cmd)) continue;
    if (VERSION_ONLY.test(cmd) && args.length === 1 && /^(--version|-v|-V)$/.test(args[0])) continue;
    if (cmd === "git" && /^(status|branch|remote)$/.test(args[0] ?? "")) continue;
    return true;
  }
  return false;
}

/** The tool call, not only its name: run_command depends on what it runs. */
export function isUntrustedToolCall(name: string, input: unknown): boolean {
  if (isUntrustedToolName(name)) return true;
  return name === "run_command" && commandPrintsOthersWords((input as { command?: unknown } | null | undefined)?.command);
}

/**
 * Any tool from a third-party MCP server returns bytes that server controls,
 * so every one of them taints the turn — the guard cannot know which are safe.
 * Every browser_* result is page content (snapshots included), so they all taint.
 */
export function isUntrustedToolName(name: string): boolean {
  return (
    UNTRUSTED_TOOLS.has(name) ||
    name.startsWith("mcp__") ||
    name.startsWith("browser_") ||
    // Anything a second machine prints is a build log, a fetched repo, or some
    // package's README — other people's words, arriving on our machine. The
    // fence on the output taints the turn that READS it; this taints the turn
    // that calls, which is the one that can still be steered.
    name.startsWith("remote_")
  );
}

/**
 * Phrases whose turn will reach outside before it finishes.
 *
 * These fire *before* anything untrusted has arrived, so they have to catch the
 * request rather than the result. "open example.co.uk" matched none of the first
 * draft — no "http", no "browse" — and went to the cheap brain, which is the
 * exact turn the guard exists for.
 */
const REACHES_OUT = [
  /email|inbox|gmail|mail\b/i,
  // Outlook mail is read by the same check_email, and "check Outlook" or
  // "anything in Office 365?" names no mail word at all. "Outlook" also means
  // a forecast, which only ever routes a turn up to the trusted brain.
  /\boutlook\b|\bhotmail\b|\blive\.com\b|\b(?:office|microsoft) ?365\b|\bm365\b|\bo365\b|\bexchange online\b|\bowa\b/i,
  /whatsapp|\bwa web\b/i,
  /browse|website|web ?page|url|https?:|search|look up|google/i,
  /screenshot|read the (page|screen)|what.*on (my |the )?screen/i,
  /webcam|how do I look|how(?:'s| is) the room|look at me\b|glance at (?:me|the room|the desk)/i,
  /clipboard|download|fetch\b/i,
  // A bare domain is a request to go and look at something.
  /\b[a-z0-9-]+\.(com|co\.uk|org|net|io|dev|ai|app|cloud|uk|me|xyz|pages\.dev|workers\.dev)\b/i,
  // Opening or visiting a named thing generally means the outside world.
  /\b(open|visit|go to|load|pull up|check)\b.{0,24}\b(site|page|link|tab|browser)\b/i,
  // A document someone sent: the paperclip's marker, an office file by name,
  // or the words for one. The read happens mid-turn, after the brain is chosen.
  /\[file attached:|\.(pdf|docx?|xlsx?|pptx?|od[tsp])\b|\b(pdf|attachment)s?\b/i,
  // The site's wall: "what's on the wall?", "any new cards?", "ask the forge".
  /\b(?:the|site|forge|website)(?:'s)? wall\b|\bask the forge\b|\b(?:wall|pending|new) cards?\b/i,
  // "File this receipt", "export my receipts": the receipt tools read
  // what shops printed, mid-turn, after the brain is chosen.
  /\breceipts?\b/i,
];

function hasRecordedContent(text: string): boolean {
  const start = text.indexOf("<recorded>");
  if (start === -1) return false;
  const end = text.indexOf("</recorded>", start);
  const body = text.slice(start + "<recorded>".length, end === -1 ? undefined : end);
  // Anything not blank and not part of the shipped template counts, whatever
  // its formatting — a format heuristic is trivially evaded by planted text.
  const boilerplate = new Set(DEFAULT_MEMORY_BODY.map((l) => l.trim()));
  return body
    .split("\n")
    .map((l) => l.trim())
    .some((l) => l.length > 0 && !boilerplate.has(l));
}

function textIsTainted(text: string): boolean {
  return text.includes("<untrusted") || hasRecordedContent(text);
}

/** Is attacker-controlled text already sitting in this context window? */
export function historyIsTainted(messages: Anthropic.MessageParam[]): boolean {
  for (const m of messages) {
    if (typeof m.content === "string") {
      if (textIsTainted(m.content)) return true;
      continue;
    }
    for (const block of m.content as any[]) {
      if (block.type === "tool_use" && isUntrustedToolCall(block.name, block.input)) return true;
      if (block.type === "image") return true; // vision needs a capable brain anyway
      if (block.type === "tool_result") {
        const body = typeof block.content === "string"
          ? block.content
          : (block.content ?? []).map((b: any) => (b.type === "text" ? b.text : "")).join("");
        if (textIsTainted(body)) return true;
      }
    }
  }
  return false;
}

export interface Guard {
  required: boolean;
  reason: string;
}

/** Does this turn require a trusted-tier brain regardless of pins and failover? */
export function requiresTrustedBrain(
  userMessage: string,
  history: Anthropic.MessageParam[],
): Guard {
  if (config.routing?.enforceTrustedBrain === false) {
    return { required: false, reason: "guard disabled" };
  }
  if (historyIsTainted(history)) {
    return { required: true, reason: "history contains untrusted content" };
  }
  // A message that arrives already fenced (a forwarded Telegram message) is
  // stranger's text in this very turn, before history has it.
  if (textIsTainted(userMessage)) {
    return { required: true, reason: "this message carries untrusted content" };
  }
  if (REACHES_OUT.some((re) => re.test(userMessage))) {
    return { required: true, reason: "this turn will read external content" };
  }
  return { required: false, reason: "no untrusted content in play" };
}

/** Brains cleared to handle hostile input. Defaults to the configured default brain. */
export function trustedBrainIds(): string[] {
  const listed = config.routing?.trustedBrains;
  if (Array.isArray(listed) && listed.length) return listed;
  return [defaultBrainId()];
}

export function isTrustedBrain(spec: BrainSpec): boolean {
  return trustedBrainIds().includes(spec.id);
}

/** Turns that cannot need a frontier model: no tools, no outside world. */
const TRIVIAL = [
  /^(what('s| is) the )?(time|date|day)\b/i,
  /^(hello|hi|hey|good (morning|afternoon|evening|night))\b/i,
  /^(thanks|thank you|cheers|ta)\b/i,
  /^(are you (there|awake|alive)|you there)\b/i,
  /^(set|start) a (timer|reminder)\b/i,
  /^(volume|mute|unmute|louder|quieter)\b/i,
  /^(system )?(status|telemetry|health)\b/i,
];

/**
 * Route down to the cheap brain when a turn plainly cannot need more.
 *
 * The guard above only ever forces *up*. Without this, a cheap brain is
 * configured, paid for, and never used — every "what's the time" costs the same
 * as hard reasoning. Deliberately conservative: only turns matching a known
 * trivial shape, on a clean history, and never the tainted ones.
 */
export function suggestCheapBrain(
  userMessage: string,
  history: Anthropic.MessageParam[],
  kind: "user" | "heartbeat",
): BrainSpec | null {
  if (kind === "heartbeat") return null;              // heartbeat has its own brain
  if (pinnedBrainId()) return null;                   // a pin is the operator's decision, from below as from above
  if (config.routing?.cheapWhenTrivial === false) return null;
  if (historyIsTainted(history)) return null;         // hostile text in the window
  if (userMessage.length > 120) return null;          // long asks are rarely trivial
  if (!TRIVIAL.some((re) => re.test(userMessage.trim()))) return null;

  const id = config.routing?.cheapBrain ?? "cheap";
  const spec = catalog().find((b) => b.id === id);
  if (!spec || !brainHasKey(spec)) return null;       // not configured — stay put
  return spec;
}

/**
 * The making jobs: a verb that produces, aimed at a thing that gets produced.
 * Both halves are required — "make it louder" is not a job, "write a letter" is.
 * A long brief is a job whatever its words: nobody dictates four hundred
 * characters to ask the time.
 */
const MAKING_VERBS = /\b(build|make|create|write|draft|design|generate|produce|compose|code|develop|redesign|rewrite|rework|mock ?up|prototype|put together|knock up|do me|draw|paint|sketch)\b/i;
const MAKING_OBJECTS = /\b(site|website|web ?page|landing page|home ?page|app|dashboard|game|logo|poster|flyer|advert|banner|image|picture|graphic|card|business plan|plan|proposal|spec|specification|report|letter|email|document|doc|essay|story|script|deck|presentation|slides|skill|tool|feature|function|component|api|scraper|bot|cv|invoice|quote|brief|pitch|campaign|newsletter|blog post|article|readme|schema|migration|tests?)\b/i;
const LONG_BRIEF = 400;

export function looksLikeMaking(text: string): boolean {
  const t = text.trim();
  if (t.length >= LONG_BRIEF) return true;
  return MAKING_VERBS.test(t) && MAKING_OBJECTS.test(t);
}

/**
 * Route UP to the capable brain when the turn is a making job.
 *
 * The guard asks one question of a brain — is it safe enough for hostile
 * text — and the trivial rule asks the opposite — is this turn too small to
 * pay for. Nothing asked whether the brain was GOOD enough for the work, so
 * AUTO handed "what's your logo" and "build me a site for the NHS" to the
 * cheapest models on the roster and got a fox and a fiction. The mirror of
 * the trivial rule: a known making shape, a capable brain that has a key,
 * and never over a pin.
 */
export function suggestCapableBrain(
  userMessage: string,
  kind: "user" | "heartbeat",
): BrainSpec | null {
  if (kind === "heartbeat") return null;
  if (pinnedBrainId()) return null;
  if (config.routing?.capableWhenMaking === false) return null;
  if (!looksLikeMaking(userMessage)) return null;

  const id = config.routing?.capableBrain ?? "pro";
  const spec = catalog().find((b) => b.id === id);
  if (!spec || !brainHasKey(spec)) return null;       // not configured — stay put
  return spec;
}

/**
 * Apply the guard. Returns the brain that must actually be used, plus a note
 * when the choice was overridden so the HUD can say why.
 */
export function enforceGuard(
  chosen: BrainSpec,
  guard: Guard,
): { spec: BrainSpec; overridden: boolean } {
  if (!guard.required || isTrustedBrain(chosen)) return { spec: chosen, overridden: false };
  const trusted = cheapestTrusted();
  if (!trusted) return { spec: chosen, overridden: false }; // nothing better available
  return { spec: trusted, overridden: true };
}

/**
 * The trusted brain the guard should force: the cheapest one that can run.
 *
 * It used to take the first id in routing.trustedBrains, which was "pro" —
 * Gemini 2.5 Pro at $10 per million output — when 3.8 Flash was on the same
 * list at $4.12. Every turn that had read an email or a web page paid Pro's
 * price for a safety property Flash already met, and a field log shows that
 * turn on the bill the day the credit ran out. Any brain on the list is
 * trusted by definition; which one is a cost question, so answer it on cost.
 */
export function cheapestTrusted(): BrainSpec | undefined {
  const all = catalog();
  const listed = trustedBrainIds()
    .map((id) => all.find((b) => b.id === id))
    .filter((b): b is BrainSpec => Boolean(b));
  const ready = listed.filter(brainHasKey);
  const pool = ready.length ? ready : listed;
  const cost = (b: BrainSpec) => (b.price ? b.price.in * 3 + b.price.out : Number.POSITIVE_INFINITY);
  // Stable on ties: config order still decides between equally priced brains.
  return pool.map((b, i) => ({ b, i })).sort((x, y) => cost(x.b) - cost(y.b) || x.i - y.i)[0]?.b;
}
