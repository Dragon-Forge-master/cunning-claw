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
  /** The words, in as the operator's message. */
  send(text: string): void;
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

  async function start(): Promise<{ ok: boolean; state: PttState; message: string }> {
    const rec = await deps.findRecorder();
    if (!rec) {
      const message = "No recorder found. Install one: sudo apt install pipewire-bin (pw-record) or alsa-utils (arecord).";
      deps.notify("idle", message);
      return { ok: false, state, message };
    }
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
      deps.send(text);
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
