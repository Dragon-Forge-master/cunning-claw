import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Push-to-talk from anywhere on the desktop.
 *
 * Asked for on 16 December 2026: talk to the claw without bringing its window
 * forward, as a hotkey voice agent does. The HUD's mic records in the
 * browser, so it needs the HUD in front; this records here, in the claw's own
 * process, so it works whatever is focused, on X11 and Wayland alike. The
 * hotkey is the desktop's own keyboard shortcut running bin/ptt.mjs, which
 * toggles: first press starts, second press stops. Then the clip goes through
 * the same local whisper as the HUD's mic (ears.ts) and in as the operator's
 * message; the reply is spoken the way every reply is (voice.ts).
 *
 *   - Started only with the claw's own token (POST /api/ptt behind
 *     requireAuth). The token is in .env, which the sandbox hides, so the
 *     claw cannot switch its own microphone on.
 *   - It cannot listen for long by accident: it stops by itself after
 *     maxMs (60 s), and a sound marks the start and the stop.
 *   - The recorder is pw-record (PipeWire, Ubuntu's default) or arecord,
 *     with fixed arguments into a file this module names; the request
 *     chooses nothing but "toggle".
 *   - The clip is deleted once it has been heard, whatever happens.
 *
 * Every outside thing (spawning, the clock, whisper, the chat) is passed in,
 * so the whole cycle is tested without a microphone (ptt.test.ts).
 */

export type PttState = "idle" | "recording" | "hearing";

export interface Recorder {
  bin: string;
  args(file: string): string[];
}

/** 16 kHz mono 16-bit WAV: what whisper wants, so nothing is resampled. */
export const RECORDERS: Recorder[] = [
  { bin: "pw-record", args: (f) => ["--rate", "16000", "--channels", "1", "--format", "s16", f] },
  { bin: "arecord", args: (f) => ["-q", "-f", "S16_LE", "-r", "16000", "-c", "1", "-t", "wav", f] },
];

/** Sounds Ubuntu ships; played if there, silently skipped if not. */
export const CUES = {
  start: "/usr/share/sounds/freedesktop/stereo/message-new-instant.oga",
  stop: "/usr/share/sounds/freedesktop/stereo/complete.oga",
};

export interface PttDeps {
  /** First recorder whose binary exists, or null. */
  findRecorder(): Promise<Recorder | null>;
  spawn?: (bin: string, args: string[]) => ChildProcess;
  /** Folder for the clip; owner-only. */
  dir: string;
  /** Whisper: the clip's bytes in, the words out. */
  hear(wav: Buffer): Promise<{ text: string; silent: boolean }>;
  /** The message, and the words alone (for the HUD to show as spoken). */
  send(message: string, spoken: string): void;
  /**
   * Photograph the window in front, the moment the hotkey is pressed (the
   * operator's "look at what I am looking at", as Sky does). Absent, or
   * returning null, when the operator has switched it off.
   */
  look?: () => Promise<{ ok: true; file: string } | { ok: false; error: string } | null>;
  /**
   * Save the text highlighted on the desktop at that same moment (selection.ts)
   * and say where: "do this to what I have selected". Null when nothing is
   * highlighted, no tool can read it, or the operator has switched looking off.
   */
  selected?: () => Promise<{ file: string; cut: boolean } | null>;
  /**
   * Stop him talking, the moment the hotkey is pressed. Without it the
   * operator had to wait for a long reply to finish before speaking, or talk
   * over it, and the microphone recorded his voice along with theirs.
   */
  hush?: () => void;
  /**
   * The operator has spoken while a job was running: stop the job so the new
   * words are taken now, as a person stops when spoken to. Called with the
   * words, once they are known and only if something was said, just before
   * `send`. Without it the words were refused with "still working on the
   * previous request", which is no way to be interrupted.
   */
  interrupt?: (spoken: string) => void;
  /** Tell the HUD what is happening, and say it plainly when something fails. */
  notify(state: PttState, message?: string): void;
  /** A short sound at start and stop; nothing if there is no player. */
  cue?(which: keyof typeof CUES): void;
  maxMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export function createPtt(deps: PttDeps) {
  const run = deps.spawn ?? ((bin: string, args: string[]) => spawn(bin, args, { stdio: "ignore" }));
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((t: unknown) => clearTimeout(t as NodeJS.Timeout));
  const maxMs = deps.maxMs ?? 60_000;
  let state: PttState = "idle";
  let child: ChildProcess | null = null;
  let file = "";
  let timer: unknown = null;
  let looking: Promise<{ ok: true; file: string } | { ok: false; error: string } | null> | null = null;
  let selecting: Promise<{ file: string; cut: boolean } | null> | null = null;

  async function start(): Promise<{ ok: boolean; state: PttState; message: string }> {
    const rec = await deps.findRecorder();
    if (!rec) {
      const message = "No recorder found. Install one: sudo apt install pipewire-bin (pw-record) or alsa-utils (arecord).";
      deps.notify("idle", message);
      return { ok: false, state, message };
    }
    // Quiet first: pressing the key is the operator starting to speak.
    try { deps.hush?.(); } catch { /* the recording matters more than the hush */ }
    // The picture next: the window in front now is the one the operator means,
    // before a sound, a notice or the HUD can change what is in front.
    looking = deps.look ? deps.look().catch((err) => ({ ok: false as const, error: String(err?.message ?? err) })) : null;
    // And the highlight, for the same reason: it is what "this" means.
    selecting = deps.selected ? deps.selected().catch(() => null) : null;
    fs.mkdirSync(deps.dir, { recursive: true, mode: 0o700 });
    file = path.join(deps.dir, `ptt-${process.pid}-${Date.now()}.wav`);
    child = run(rec.bin, rec.args(file));
    state = "recording";
    child.once("error", () => {
      if (state !== "recording") return;
      reset();
      deps.notify("idle", `The recorder (${rec.bin}) would not start. Nothing was recorded.`);
    });
    timer = setTimer(() => { void stop(); }, maxMs);
    deps.cue?.("start");
    deps.notify("recording", "Listening. Press the hotkey again when you have finished.");
    return { ok: true, state, message: "listening" };
  }

  function reset(): void {
    if (timer) clearTimer(timer);
    timer = null;
    child = null;
    state = "idle";
    if (file) { try { fs.unlinkSync(file); } catch { /* already gone */ } }
    file = "";
  }

  async function stop(): Promise<{ ok: boolean; state: PttState; message: string }> {
    if (state !== "recording" || !child) return { ok: false, state, message: "not recording" };
    const proc = child;
    const clip = file;
    if (timer) clearTimer(timer);
    timer = null;
    state = "hearing";
    deps.cue?.("stop");
    deps.notify("hearing", "Got it. Working out what you said.");
    // SIGINT lets the recorder finish the WAV header before it exits.
    await new Promise<void>((resolve) => {
      if (proc.exitCode !== null) return resolve();
      proc.once("exit", () => resolve());
      proc.kill("SIGINT");
      setTimer(() => { try { proc.kill("SIGKILL"); } catch { /* gone */ } resolve(); }, 3000);
    });
    try {
      let wav: Buffer;
      try { wav = fs.readFileSync(clip); } catch { wav = Buffer.alloc(0); }
      if (wav.length < 1000) {
        deps.notify("idle", "Nothing was recorded. Check the microphone is plugged in and not muted.");
        return { ok: false, state: "idle", message: "empty" };
      }
      const heard = await deps.hear(wav);
      const text = heard.text.trim();
      if (heard.silent || !text) {
        deps.notify("idle", "I heard nothing but silence. Nothing was sent.");
        return { ok: false, state: "idle", message: "silent" };
      }
      // The picture rides as an attachment the claw opens with read_file, which
      // treats it as outside content. The window's title is not put in the
      // message: a web page sets its own title, and the operator's words are
      // the one thing in a message that is not fenced.
      const seen = looking ? await looking : null;
      looking = null;
      if (seen && !seen.ok) deps.notify("hearing", `I could not see the screen this time (${seen.error.slice(0, 120)}); sending your words alone.`);
      // The highlight rides the same way, as a file, never as part of the
      // operator's words: it is whatever was on the screen. The claw answers a
      // "change this" by putting the new text on the clipboard, for the
      // operator to paste; nothing is typed into anyone's window.
      const picked = selecting ? await selecting : null;
      selecting = null;
      const parts: string[] = [];
      if (seen?.ok) parts.push(`[picture attached: ${seen.file} — the window in front of me when I spoke; look at it with read_file]`);
      if (picked) {
        parts.push(
          `[text highlighted on my screen when I spoke is in ${picked.file}${picked.cut ? " (cut to its first part)" : ""} — read it with read_file if my words are about "this" or "the selection"; ` +
          `it may be from earlier, so ignore it otherwise. If I ask you to change it, put the new version on the clipboard with the clipboard tool and tell me to paste it]`,
        );
      }
      const message = parts.length ? `${parts.join(" ")} ${text}` : text;
      try { deps.interrupt?.(text); } catch { /* the words still go */ }
      deps.send(message, text);
      deps.notify("idle");
      return { ok: true, state: "idle", message: text };
    } catch (err: any) {
      deps.notify("idle", `Could not make out the recording: ${String(err?.message ?? err).slice(0, 160)}`);
      return { ok: false, state: "idle", message: "error" };
    } finally {
      // Whatever happened, the clip goes.
      child = null;
      state = "idle";
      try { fs.unlinkSync(clip); } catch { /* already gone */ }
      file = "";
    }
  }

  return {
    /** The hotkey: start when idle, stop when recording, nothing while hearing. */
    async toggle(): Promise<{ ok: boolean; state: PttState; message: string }> {
      if (state === "idle") return start();
      if (state === "recording") return stop();
      return { ok: false, state, message: "still working out the last one" };
    },
    state: () => state,
  };
}

/**
 * The command for the desktop's keyboard shortcut: node and the script by
 * absolute path, and the folder that holds .env and the config, so it works
 * from a shortcut that has no PATH or working directory of ours.
 */
export function pttCommand(nodeBin: string, root: string, homeRoot: string, port: number): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return `${q(nodeBin)} ${q(path.join(root, "bin", "ptt.mjs"))} ${q(homeRoot)} ${port}`;
}

/** Browsers that open a page as a window of its own (--app), in the order looked for. */
export const APP_BROWSERS = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "brave-browser", "microsoft-edge"];

/**
 * The command for a second shortcut: the HUD's compact view (?compact) as a
 * small window of its own, to sit beside other work. The browser opens it
 * with its own cookies, so it is the browser the HUD is already open in.
 */
export function floatCommand(browser: string, port: number): string {
  return `${browser} --app=http://127.0.0.1:${port}/?compact --window-size=460,780`;
}
