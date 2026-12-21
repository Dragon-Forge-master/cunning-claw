import fs from "node:fs";
import path from "node:path";

/**
 * How the HUD looks to the person reading it, remembered per install.
 *
 * The first preference is the typeface. The operator asked for OpenDyslexic
 * on 25 Sept because it is easier to read; it is vendored under public/fonts (SIL
 * OFL, licence beside it) because the HUD is loopback and must not phone a
 * font host. It is a choice, not the default: the evidence that a special
 * face helps is mixed, and plenty of readers with dyslexia prefer a plain
 * sans. So the switch lives in the header and the choice lives here, in the
 * data dir, so it follows the install across every browser that opens the
 * HUD rather than living in one browser's localStorage.
 *
 * "plain" was added on 20 Nov 2026 when the operator asked for "normal text
 * as well": the HUD's own face is a monospace, which reads as code to most
 * people, and the only alternative was OpenDyslexic. Plain is the system's
 * everyday sans — what every other app on the machine uses.
 *
 * A leaf: fs and path only, directory injected so tests need no DATA_DIR.
 */

export const FONTS = ["standard", "plain", "dyslexic"] as const;
export type HudFont = (typeof FONTS)[number];
/**
 * How fast the claw speaks, as a multiple of the voice as configured. Asked
 * for on 25 November 2026: once approval cards are read aloud, a voice that
 * dawdles is a voice in the way. One number for every engine (src/voice.ts
 * turns it into each engine's own setting), in tenths so the HUD's button can
 * step through it.
 */
export const VOICE_SPEED_MIN = 0.7;
export const VOICE_SPEED_MAX = 1.6;
export function normaliseVoiceSpeed(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : NaN;
  if (!Number.isFinite(n) || n < VOICE_SPEED_MIN - 1e-9 || n > VOICE_SPEED_MAX + 1e-9) return null;
  return Math.round(n * 10) / 10;
}

/**
 * pttLooks: whether push-to-talk shows the claw the window in front when the
 * hotkey is pressed (src/ptt.ts). On by default, because "it sees what I am
 * looking at" is what the operator asked for (16 Dec 2026); off sends the
 * words alone. The picture goes to the chosen model, as any screenshot does.
 */
/**
 * cloudVoice: whether he speaks with ElevenLabs instead of this machine's own
 * voice, and with which of the operator's voices (src/voice-cloud.ts). Off by
 * default and off whenever anything about it is malformed: turning it on
 * sends every word he says to a third party, so it is only ever the
 * operator's explicit choice. The name is kept for the menu and is shown as
 * text; the id is all that is ever sent.
 */
export type CloudVoicePref = { on: boolean; voiceId: string; voiceName: string };
export function normaliseCloudVoice(raw: unknown): CloudVoicePref | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const voiceId = typeof r.voiceId === "string" && /^[A-Za-z0-9]{10,40}$/.test(r.voiceId) ? r.voiceId : "";
  const voiceName = typeof r.voiceName === "string" ? r.voiceName.replace(/[^\p{L}\p{N} .,'&()-]/gu, "").trim().slice(0, 48) : "";
  if (typeof r.on !== "boolean") return null;
  // On with no voice chosen would be a switch that does nothing; refuse it.
  if (r.on && !voiceId) return null;
  return { on: r.on, voiceId, voiceName };
}

/**
 * systemVoice: which of the computer's own voices he speaks with, by name — on
 * Windows "Microsoft Hazel Desktop" and the like. Empty is the system default.
 * Asked for on 21 Dec 2026: on Windows he could only use whatever voice Windows
 * had set as its default. The name ends up inside a PowerShell command, so only
 * plain characters are kept; anything else is refused, not cleaned.
 */
export function normaliseSystemVoice(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.trim();
  if (!name) return "";
  return /^[\p{L}\p{N} .,()'-]{1,80}$/u.test(name) ? name : null;
}

export type HudPrefs = { font: HudFont; voiceSpeed: number; pttLooks: boolean; cloudVoice: CloudVoicePref; systemVoice: string };

export const DEFAULT_PREFS: HudPrefs = { font: "standard", voiceSpeed: 1, pttLooks: true, cloudVoice: { on: false, voiceId: "", voiceName: "" }, systemVoice: "" };

const FILE = "hud-prefs.json";

/** Anything not recognised falls back to the default, field by field. */
export function normalisePrefs(raw: unknown): HudPrefs {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const font = FONTS.includes(r.font as HudFont) ? (r.font as HudFont) : DEFAULT_PREFS.font;
  return {
    font,
    voiceSpeed: normaliseVoiceSpeed(r.voiceSpeed) ?? DEFAULT_PREFS.voiceSpeed,
    pttLooks: typeof r.pttLooks === "boolean" ? r.pttLooks : DEFAULT_PREFS.pttLooks,
    cloudVoice: normaliseCloudVoice(r.cloudVoice) ?? { ...DEFAULT_PREFS.cloudVoice },
    systemVoice: normaliseSystemVoice(r.systemVoice) ?? "",
  };
}

export function loadPrefs(dir: string): HudPrefs {
  try {
    return normalisePrefs(JSON.parse(fs.readFileSync(path.join(dir, FILE), "utf-8")));
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

/** Merge a partial update over what is stored; unknown values are refused, not saved. */
export function savePrefs(dir: string, update: unknown): HudPrefs {
  const current = loadPrefs(dir);
  const u = (update && typeof update === "object" ? update : {}) as Record<string, unknown>;
  const next: HudPrefs = { ...current };
  if (FONTS.includes(u.font as HudFont)) next.font = u.font as HudFont;
  const speed = normaliseVoiceSpeed(u.voiceSpeed);
  if (speed !== null) next.voiceSpeed = speed;
  if (typeof u.pttLooks === "boolean") next.pttLooks = u.pttLooks;
  const cloudVoice = normaliseCloudVoice(u.cloudVoice);
  if (cloudVoice) next.cloudVoice = cloudVoice;
  const systemVoice = normaliseSystemVoice(u.systemVoice);
  if (systemVoice !== null) next.systemVoice = systemVoice;
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, FILE + ".tmp");
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
  fs.renameSync(tmp, path.join(dir, FILE));
  return next;
}
