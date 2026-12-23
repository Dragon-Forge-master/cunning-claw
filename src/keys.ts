import fs from "node:fs";
import path from "node:path";
import { HOME_ROOT } from "./config.js";
import { usablePassphrase } from "./approvals.js";
import { CALENDAR_ENV, refuseAddress } from "./calendar.js";

/**
 * The Keys page's engine — the easy-secrets place.
 *
 * Not everyone can open a terminal, and the retail tier depends on that being
 * fine: paste a key into a masked box on the HUD, it lands in .env, and the
 * machine uses it. The rules that make this safe rather than a hole:
 *
 *   - Only names on the roster below can be written. This endpoint must never
 *     become "set any environment variable" — PATH, LD_PRELOAD and NODE_OPTIONS
 *     are attack surface, not settings.
 *   - Values are one line, trimmed, quotes stripped, newlines refused — a value
 *     cannot smuggle a second .env entry in on its back.
 *   - Values are WRITE-ONLY. The API reports set/unset and the last four
 *     characters for recognition, never the value. The HUD shows "•••• 1234".
 *   - The write also lands in process.env, so anything that reads its key at
 *     call time (the brains do) works immediately. Things that listen from
 *     boot (the phone lines) are honest about needing a relight.
 */

export interface KeySpec {
  name: string;
  label: string;
  hint: string;
  /** "live" applies the moment it is saved; "restart" needs the claw relit. */
  applies: "live" | "restart";
  /** Not even the last four characters on the glass: a short phrase would be half given away. */
  hideTail?: boolean;
  /**
   * The page where this key is made, for a link beside the box: an operator
   * should not have to know which of a provider's pages hands out keys. https
   * only, and a constant in this file, never anything read at run time.
   */
  where?: string;
  /** Refuse a value that would not work, with the reason. */
  refuse?: (value: string) => string | null;
}

export const KEY_ROSTER: KeySpec[] = [
  { name: "OPENROUTER_API_KEY", label: "OpenRouter key", applies: "live", where: "https://openrouter.ai/keys",
    hint: "One key, many models (Gemini and friends). Get one at openrouter.ai — starts sk-or-." },
  { name: "DRAGONFORGE_TOKEN", label: "Dragon Forge token", applies: "live",
    hint: "The Just Works subscription token — one token, no other setup." },
  { name: "GEMINI_API_KEY", label: "Google Gemini key", applies: "live", where: "https://aistudio.google.com/apikey",
    hint: "Straight from Google AI Studio (aistudio.google.com), no broker. Starts AIza. Thinks and paints — this one key also unlocks image generation." },
  { name: "OPENAI_API_KEY", label: "OpenAI key", applies: "live", where: "https://platform.openai.com/api-keys",
    hint: "Straight from platform.openai.com. Starts sk-." },
  { name: "ANTHROPIC_API_KEY", label: "Anthropic key", applies: "live", where: "https://console.anthropic.com/settings/keys",
    hint: "Straight from console.anthropic.com. Starts sk-ant-." },
  { name: "TELEGRAM_BOT_TOKEN", label: "Telegram bot token", applies: "restart", where: "https://t.me/BotFather",
    hint: "From @BotFather. Pair with the chat id below." },
  { name: "TELEGRAM_CHAT_ID", label: "Telegram chat id", applies: "restart",
    hint: "Message your bot /whoami and it tells you this number." },
  { name: "DISCORD_BOT_TOKEN", label: "Discord bot token", applies: "restart", where: "https://discord.com/developers/applications",
    hint: "From the Discord Developer Portal (Bot → Reset Token)." },
  { name: "DISCORD_ALLOWED_USER_ID", label: "Discord user id", applies: "restart",
    hint: "Your own Discord id — the only user the bot will obey." },
  { name: "ELEVENLABS_API_KEY", label: "ElevenLabs key (optional voice)", applies: "live", where: "https://elevenlabs.io/app/settings/api-keys",
    hint: "Only if you want him to speak with an ElevenLabs voice. Saving the key changes nothing by itself: choose a voice from the voice menu in the header. While it is on, the words he says are sent to ElevenLabs." },
  { name: CALENDAR_ENV, label: "Calendar address", applies: "live", hideTail: true, refuse: refuseAddress,
    hint: "So he can read your calendar. He cannot change it. Google: on a computer, Settings, your calendar, Integrate calendar, Secret address in iCal format. Outlook on the web: Settings, Calendar, Shared calendars, Publish a calendar, then the ICS link. Anyone who has this address can read the calendar, so treat it like a key; the same page can reset it. For two calendars, paste both with a space between." },
  { name: "REPLICATE_API_TOKEN", label: "Replicate token", applies: "live", where: "https://replicate.com/account/api-tokens",
    hint: "For image, video and music generation. Starts r8_." },
  { name: "X_CLIENT_ID", label: "X Client ID", applies: "live", where: "https://developer.x.com/en/portal/dashboard",
    hint: "The way to connect X for any app made today. At developer.x.com, open your app, User authentication settings: turn on OAuth 2.0, choose Native App, give it Read and write, and add the callback address shown under Connect X below. Then copy the Client ID from Keys and tokens and paste it here. Then press Connect X below; no restart is needed. Every post is still a card first." },
  { name: "X_CLIENT_SECRET", label: "X Client Secret (only some apps)", applies: "live", where: "https://developer.x.com/en/portal/dashboard",
    hint: "Leave this empty if you chose Native App. Only an app set up as a Web App, Automated App or bot has a Client Secret, shown once beside the Client ID." },
  { name: "X_API_KEY", label: "X API key (older apps)", applies: "live", where: "https://developer.x.com/en/portal/dashboard",
    hint: "Only for an X app made before X switched these keys off for new apps; they stop working on 31 March 2027, so Connect X above is the better way. From developer.x.com, your app, Keys and tokens: the API Key (also called the consumer key). All four X keys are needed; with all four saved, he can post to X and delete your posts (always a card first) and read your mentions." },
  { name: "X_API_SECRET", label: "X API key secret", applies: "live", where: "https://developer.x.com/en/portal/dashboard",
    hint: "The API Key Secret, shown once beside the API key." },
  { name: "X_ACCESS_TOKEN", label: "X access token", applies: "live", where: "https://developer.x.com/en/portal/dashboard",
    hint: "On the app's Keys and tokens page: Access Token and Secret, Generate. First set the app to Read and write (User authentication settings), or the token is read-only. The Bearer Token is not needed." },
  { name: "X_ACCESS_SECRET", label: "X access token secret", applies: "live", where: "https://developer.x.com/en/portal/dashboard",
    hint: "The Access Token Secret, shown once beside the access token." },
  { name: "GITHUB_TOKEN", label: "GitHub token", applies: "live", where: "https://github.com/settings/personal-access-tokens",
    hint: "A fine-grained PAT if you want the GitHub connector." },
  { name: "FORGENET_TOKEN", label: "Forgenet token", applies: "live",
    hint: "Unlocks the Forgenet design suite connector. Starts fgn_." },
  { name: "RESEND_API_KEY", label: "Resend API key", applies: "live", where: "https://resend.com/api-keys",
    hint: "Optional — the Resend connector signs in through the browser. A key from resend.com/api-keys (starts re_) is for a claw with no browser to hand." },
  { name: "CLAW_SAY_PASSPHRASE", label: "Voice approval passphrase", applies: "live", hideTail: true,
    refuse: (v) => usablePassphrase(v) ? null
      : "Pick something of four letters or more that is not a plain yes, and does not start with no or stop.",
    hint: "With SAY on, the claw reads each approval card out loud and saying this phrase approves it, so you need not look. Pick something you would not say by chance, such as “crack on, Claw”. Anyone in earshot who knows it can use it while a card is waiting, so do not say it on a call, and change it if it has been overheard. One card at a time: with two waiting, say the words on the card. SAY needs the local ears (whisper on this machine): if the SAY switch refuses, it says how to install them." },
];

const rosterByName = new Map(KEY_ROSTER.map((k) => [k.name, k]));

export function envPath(): string {
  return path.join(HOME_ROOT, ".env");
}

/** One value, one line: trims, strips wrapping quotes, refuses anything sneaky. */
export function cleanValue(raw: string): { ok: true; value: string } | { ok: false; why: string } {
  const v = String(raw ?? "").trim().replace(/^["']|["']$/g, "");
  if (!v) return { ok: false, why: "The value is empty." };
  if (/[\r\n]/.test(v)) return { ok: false, why: "A key is one line — this has line breaks in it." };
  if (v.length > 512) return { ok: false, why: "That is far longer than any real key." };
  return { ok: true, value: v };
}

/** Pure: replace or append NAME=value in .env text, preserving everything else. */
export function upsertEnvLine(envText: string, name: string, value: string): string {
  const line = `${name}=${value}`;
  const re = new RegExp(`^${name}=.*$`, "m");
  if (re.test(envText)) return envText.replace(re, line);
  const sep = envText.length === 0 || envText.endsWith("\n") ? "" : "\n";
  return `${envText}${sep}${line}\n`;
}

/** Pure: drop NAME= from .env text. */
export function removeEnvLine(envText: string, name: string): string {
  return envText
    .split("\n")
    .filter((l) => !l.startsWith(`${name}=`))
    .join("\n");
}

export function listKeys(): Array<KeySpec & { set: boolean; tail: string }> {
  return KEY_ROSTER.map((spec) => {
    const v = process.env[spec.name]?.trim() ?? "";
    const looksReal = v.length > 0 && !/your-?key|placeholder|changeme|\.\.\.$/.test(v);
    return {
      ...spec,
      set: looksReal,
      tail: looksReal && !spec.hideTail ? v.slice(-4) : "",
    };
  });
}

export function setKey(name: string, rawValue: string): { ok: boolean; message: string; applies?: "live" | "restart" } {
  const spec = rosterByName.get(name);
  if (!spec) return { ok: false, message: "That name is not on the key roster." };
  const cleaned = cleanValue(rawValue);
  if (!cleaned.ok) return { ok: false, message: cleaned.why };
  const refused = spec.refuse?.(cleaned.value);
  if (refused) return { ok: false, message: refused };

  const p = envPath();
  const existing = fs.existsSync(p) ? fs.readFileSync(p, "utf-8") : "";
  fs.writeFileSync(p, upsertEnvLine(existing, name, cleaned.value), { mode: 0o600 });
  try { fs.chmodSync(p, 0o600); } catch { /* windows */ }
  process.env[name] = cleaned.value;

  return {
    ok: true,
    applies: spec.applies,
    message: spec.applies === "live"
      ? `${spec.label} saved — working immediately.`
      : `${spec.label} saved — relight the claw to apply (restart the service or npm run dev).`,
  };
}

export function deleteKey(name: string): { ok: boolean; message: string } {
  const spec = rosterByName.get(name);
  if (!spec) return { ok: false, message: "That name is not on the key roster." };
  const p = envPath();
  if (fs.existsSync(p)) {
    fs.writeFileSync(p, removeEnvLine(fs.readFileSync(p, "utf-8"), name), { mode: 0o600 });
  }
  delete process.env[name];
  return { ok: true, message: `${spec.label} removed.` };
}

export type KeyCheck = { status: "valid" | "invalid" | "unchecked"; message: string };

/**
 * Is this key real? Checked against the provider for free, before it is saved.
 *
 * A new owner pastes one key and then judges the whole product by the first
 * reply. A typo'd key used to surface three screens later as a 401 in the
 * middle of a turn. Both checks are read-only listings that cost nothing:
 * OpenRouter's key-info endpoint, Google's model list. Anything else, or a
 * network failure, is "unchecked" — saved, with a plain warning.
 */
export async function checkKey(
  name: string,
  value: string,
  doFetch: typeof fetch = fetch,
): Promise<KeyCheck> {
  const probe: { url: string; headers: Record<string, string>; who: string } | null =
    name === "OPENROUTER_API_KEY"
      ? { url: "https://openrouter.ai/api/v1/key", headers: { Authorization: `Bearer ${value}` }, who: "OpenRouter" }
      : name === "GEMINI_API_KEY"
        ? { url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", headers: { "x-goog-api-key": value }, who: "Google" }
        : null;
  if (!probe) return { status: "unchecked", message: "Saved. This kind of key is checked the first time it is used." };
  try {
    const res = await doFetch(probe.url, { headers: probe.headers, signal: AbortSignal.timeout(10_000) });
    if (res.ok) return { status: "valid", message: `${probe.who} accepted the key.` };
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      return { status: "invalid", message: `${probe.who} did not recognise that key. Check it was copied whole — no spaces, nothing missing at the ends.` };
    }
    return { status: "unchecked", message: `${probe.who} answered ${res.status}, so the key could not be checked. It is saved; try a message and see.` };
  } catch {
    return { status: "unchecked", message: `Could not reach ${probe.who} to check the key — is this machine online? It is saved anyway.` };
  }
}
