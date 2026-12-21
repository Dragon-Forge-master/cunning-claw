import { spawn, type ChildProcess } from "node:child_process";
import { normaliseSystemVoice } from "./hud-prefs.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { addressed, config, HOME_ROOT } from "./config.js";
import { hasBin, host, missing, POWERSHELL, psArgs } from "./platform.js";
import * as win from "./windows.js";
import { privateTmp } from "./private-tmp.js";
import { createMeter, levelsOf, LEVEL_HZ } from "./voice-level.js";
import { ELEVEN_KEY_ENV, ELEVEN_RATE, streamEleven, validVoiceId } from "./voice-cloud.js";

let enabled = config.voice.enabled;

/**
 * The operator's speed: 1 is the voice as configured, 1.3 a third faster.
 * Set by the server from the HUD's preferences (src/hud-prefs.ts); this file
 * imports nothing upward. Each engine has its own idea of speed, so the one
 * number is turned into each engine's setting here, and nowhere else.
 */
let speed = 1;
export function setSpeed(x: number): void {
  speed = Number.isFinite(x) ? Math.min(1.6, Math.max(0.7, x)) : 1;
}
export function getSpeed(): number {
  return speed;
}
/** Piper's length scale is time per phoneme: smaller is faster. */
export function piperLengthScale(base: number, sp = speed): number {
  return Math.round((base / sp) * 1000) / 1000;
}
/** speech-dispatcher's rate runs -100..100 around the voice's normal pace. */
export function spdRate(base: number, sp = speed): number {
  return Math.max(-100, Math.min(100, Math.round(base + (sp - 1) * 100)));
}
/** macOS `say` takes words a minute; 175 is its usual pace. */
export function sayRate(sp = speed): number {
  return Math.round(175 * sp);
}
/** Windows speech takes -10..10. */
export function sapiRate(sp = speed): number {
  return Math.max(-10, Math.min(10, Math.round((sp - 1) * 10)));
}
/** Every process in the current speech pipeline (synth + playback). */
let active: ChildProcess[] = [];

/**
 * Whether the claw is audibly speaking, told to whoever is listening.
 *
 * On 24 Oct the HUD's microphone heard the claw's own reply through the
 * speakers and sent it back as the operator's message — the server spoke and
 * nothing told the browser, so nothing paused the mic. The listener is
 * injected rather than this module importing the SSE bus, because voice.ts is
 * a leaf; it is also what lets the tests watch speech start and stop with no
 * sound card.
 */
export type SpeakingState = { on: boolean; text?: string };
let speakingListener: (state: SpeakingState) => void = () => {};
let speakingNow = false;
/** What is being said, so a mic that hears it anyway can recognise the echo. */
let spokenText = "";
/** A new utterance must be announced even if speech was already running. */
let announce = false;

export function onSpeaking(fn: ((state: SpeakingState) => void) | null): void {
  speakingListener = fn ?? (() => {});
}

export function isSpeaking(): boolean {
  return speakingNow;
}

/**
 * Report a change in "is anything audible", derived from the live process
 * list rather than from each engine remembering to say so — every way speech
 * ends (finished, cancelled, the binary missing) empties that list.
 */
function settle(): void {
  const now = active.length > 0;
  if (now && (!speakingNow || announce)) {
    speakingNow = true;
    announce = false;
    tell({ on: true, text: spokenText });
  } else if (!now) {
    announce = false;
    if (speakingNow) {
      speakingNow = false;
      tell({ on: false });
      // The heartbeat that waited its turn (see react()) speaks now.
      if (queued) {
        const next = queued;
        queued = null;
        void speak(next);
      }
    }
  }
}

function tell(state: SpeakingState): void {
  try { speakingListener(state); } catch { /* a listener's fault must not break speech */ }
}

/** Called by speak()/sample() just before spawning a new utterance. */
function begin(text: string): void {
  spokenText = text;
  announce = true;
  utterance++;
  sent = 0;
}

/**
 * The voice's loudness, sent ahead of the sound so the reactor can move with
 * it (src/voice-level.ts). `seq` names the utterance and `at` is where this
 * batch starts in it, because a neural engine synthesises faster than it
 * plays: the HUD lays the batches on a clock that starts when the first one
 * lands. Injected like onSpeaking — this file stays a leaf.
 */
export type VoiceLevels = { seq: number; at: number; hz: number; levels: number[] };
let levelListener: (batch: VoiceLevels) => void = () => {};
let utterance = 0;
let sent = 0;

export function onLevels(fn: ((batch: VoiceLevels) => void) | null): void {
  levelListener = fn ?? (() => {});
}

/** `seq` is passed in so a batch from an utterance already cut off is dropped, not drawn. */
function sendLevels(seq: number, levels: number[]): void {
  if (!levels.length || seq !== utterance) return;
  const batch = { seq, at: sent, hz: LEVEL_HZ, levels };
  sent += levels.length;
  try { levelListener(batch); } catch { /* a listener's fault must not break speech */ }
}

/** Child processes are spawned through this so the tests can stand in for audio. */
let spawnProc: typeof spawn = spawn;
export function setSpawnForTests(fn: typeof spawn | null): void {
  spawnProc = fn ?? spawn;
}

export type VoiceEngine = "piper" | "spd-say" | "say" | "sapi" | "none";
let availability: { engine: VoiceEngine; detail: string; player?: string } | null = null;

const PIPER_BIN = path.join(HOME_ROOT, ".venv", "bin", "piper");

function resolveModel(): string | null {
  const m = config.voice.piper.model;
  const p = path.isAbsolute(m) ? m : path.join(HOME_ROOT, m);
  return fs.existsSync(p) ? p : null;
}

function sayVoice(): string {
  return config.voice.say?.voice?.trim() || "Daniel";
}

/**
 * paplay is the Linux default in config. On macOS the same config should
 * still speak: swap in afplay rather than failing closed.
 */
async function resolvePiperPlayer(): Promise<string | null> {
  const configured = config.voice.piper.player;
  if (await hasBin(configured)) return configured;
  if (host() === "darwin" && (await hasBin("afplay"))) return "afplay";
  // Windows has no paplay or afplay, but PowerShell can play a WAV file.
  // The sentinel keeps the rest of the pipeline unchanged.
  if (host() === "win32") return WINDOWS_PLAYER;
  return null;
}

/** Not a binary — a marker meaning "play through PowerShell". */
export const WINDOWS_PLAYER = "__powershell__";

function noneDetail(): string {
  if (host() === "win32") {
    return `no TTS engine found. ${missing("piper")}, or Windows' own speech synthesis will be used.`;
  }
  if (host() === "darwin") {
    return `no TTS engine found. ${missing("piper")} (player: afplay), or use the built-in say command.`;
  }
  return `no TTS engine found. ${missing("piper")} and ${missing("paplay")}, or ${missing("spd-say")}`;
}

/**
 * Wrap raw s16le mono PCM in a WAV header so afplay (which cannot play
 * Piper's --output-raw stream) has a real file to open.
 */
export function wrapPcmToWav(pcm: Buffer, sampleRate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export function resetVoiceDetectForTests(
  found: { engine: VoiceEngine; detail: string; player?: string } | null = null,
): void {
  availability = found;
}

/**
 * Decide which engine to use, once. Piper (neural) is strongly preferred;
 * spd-say (espeak) is the Linux fallback; `say` is the macOS fallback.
 * Never report an engine that cannot actually produce audio.
 */
/**
 * What detect() found, without waiting on it. The prompt is assembled per turn
 * and cannot await; the server ran detect() at boot, so by the first turn this
 * is filled in. Null means "not looked yet", never "no voice".
 */
export function detected(): { engine: VoiceEngine; detail: string } | null {
  return availability ? { engine: availability.engine, detail: availability.detail } : null;
}

export async function detect(): Promise<{ engine: VoiceEngine; detail: string; player?: string }> {
  if (availability) return availability;

  const model = resolveModel();
  const preferred = config.voice.engine;

  if (preferred === "say") {
    if (await hasBin("say")) {
      availability = { engine: "say", detail: sayVoice() };
      return availability;
    }
    availability = { engine: "none", detail: missing("say") };
    return availability;
  }

  if (preferred !== "spd-say" && fs.existsSync(PIPER_BIN) && model) {
    const player = await resolvePiperPlayer();
    if (player) {
      availability = { engine: "piper", detail: path.basename(model, ".onnx"), player };
      return availability;
    }
    if (preferred === "piper") {
      const playerHint = host() === "darwin" ? missing("afplay") : missing("paplay");
      availability = { engine: "none", detail: `Piper is installed but has no audio player. ${playerHint}` };
      return availability;
    }
  } else if (preferred === "piper") {
    availability = { engine: "none", detail: missing("piper") };
    return availability;
  }

  if (host() === "darwin" && (await hasBin("say"))) {
    availability = { engine: "say", detail: sayVoice() };
    return availability;
  }

  if (host() === "win32") {
    // System.Speech is part of Windows, so there is always a voice available.
    availability = { engine: "sapi", detail: "Windows speech synthesis" };
    return availability;
  }

  if (await hasBin("spd-say")) {
    availability = { engine: "spd-say", detail: config.voice.spd.voiceName || "default" };
    return availability;
  }

  if (await hasBin("say")) {
    availability = { engine: "say", detail: sayVoice() };
    return availability;
  }

  availability = { engine: "none", detail: noneDetail() };
  return availability;
}

export async function isAvailable(): Promise<boolean> {
  // A chosen cloud voice is a voice, on a machine with no engine of its own too.
  return (await detect()).engine !== "none" || cloudStatus().ready;
}

export function isEnabled(): boolean {
  return enabled;
}

export function setEnabled(value: boolean): void {
  enabled = value;
  if (!enabled) cancel();
}

/** Stop anything currently being spoken, and anything waiting to be. */
export function cancel(): void {
  queued = null;
  halt();
  settle();
}

/** The kind of the turn in flight; turns are serial (agent.ts is a singleton). */
let turnKind: "user" | "heartbeat" = "user";
/** One heartbeat reply held back until the current speech has finished. */
let queued: string | null = null;

/**
 * What the speakers do for each event the HUD is sent. broadcast() hands every
 * event here, so these rules live beside the voice and are tested without a
 * server; the server runs on the operator's machine, so speaking here comes
 * out of their speakers regardless of browser TTS support.
 */
export function react(event: string, data: unknown): void {
  const d = (data ?? {}) as Record<string, unknown>;
  if (event === "turn_start") {
    turnKind = d.kind === "heartbeat" ? "heartbeat" : "user";
    // A heartbeat starting must not cut the operator's speech off mid-sentence.
    if (turnKind !== "heartbeat") cancel();
  } else if (event === "turn_done") {
    // "Stop", said or pressed, ends the turn with stopped: true and must end
    // the voice too. It used to send turn_done with empty text, which matched
    // nothing here, so a long reply (maxChars 0 is unlimited) talked on for
    // minutes after the operator said stop.
    if (d.stopped) cancel();
    else if (typeof d.text === "string" && d.text) {
      // A heartbeat with news used to call speak(), which halts whatever is
      // playing — cutting the operator's own reply off mid-read. It waits.
      if (turnKind === "heartbeat" && speakingNow) queued = d.text;
      else void speak(d.text);
    }
  } else if (event === "aside") {
    // An answer given beside a running job (src/aside.ts). Spoken like a
    // reply; the job's own reply, when it comes, is spoken after it.
    if (typeof d.answer === "string" && d.answer) void speak(d.answer);
  } else if (event === "timer_fired") void speak(`${addressed(true)}, a reminder: ${String(d.label ?? "")}`);
  else if (event === "approval_request") {
    // With a passphrase set the operator may not be looking, so the card is
    // read aloud: its summary only (already redacted), never the code or the
    // passphrase, and the HUD's ears are deaf while the claw speaks.
    const summary = typeof d.summary === "string" ? d.summary.trim().slice(0, 160) : "";
    if (d.byPassphrase === true && summary && d.practice !== true) {
      void speak(`Authorisation, ${addressed()}: ${summary}. Say your passphrase, or deny.`);
    } else void speak(`Requesting authorisation, ${addressed()}.`);
  }
  else if (event === "say_missed") void speak(`I didn't catch that, ${addressed()}. The card is still waiting.`);
  else if (event === "agent_error" && typeof d.message === "string" && d.message) void speak(d.message);
  else if (event === "preview" && d.action === "open") void speak(`Preview on the glass, ${addressed()}.`);
  // heartbeat_ok is silent on purpose — OpenClaw-style.
}

/**
 * Kill the pipeline without reporting it. speak() halts the old utterance and
 * starts the new one in the same tick, and a stop-then-start pair would tell
 * the HUD to resume listening for no reason.
 */
function halt(): void {
  const wasSpeaking = active.length > 0;
  // A cloud voice still on its way is stopped at the source: nothing more is
  // fetched, and what has arrived is never played.
  cloudFetch?.abort();
  cloudFetch = null;
  for (const proc of active) {
    try { proc.stdout?.unpipe(); } catch { /* noop */ }
    try { proc.stdin?.destroy(); } catch { /* noop */ }
    try { proc.kill("SIGKILL"); } catch { /* already gone */ }
  }
  active = [];
  // Killing spd-say does not stop speech-dispatcher, so flush it — but only
  // when something was speaking. The flush is a separate process that races
  // the next utterance, and fired unconditionally it cut a fresh reply off a
  // fifth of a second in (seen driving the HUD, after spd-say gained -w).
  if (wasSpeaking && availability?.engine === "spd-say") {
    try { spawnProc("spd-say", ["-C"], { stdio: "ignore" }).unref(); } catch { /* noop */ }
  }
}

/** Strip markup and artefacts that sound wrong when read aloud. */
/**
 * What reaches the speaker. Markdown aside, the brand line in the prompt put
 * "cyan #35d6ed on ink #0a111c" into replies, and Piper read it out as "hash
 * three five d six e d" — as it did commit hashes, session ids and every
 * slash of a URL. None of that is for ears: a URL is said as its site, a
 * colour code, hash or long id is dropped, a code block is announced, not
 * read. The HUD's browser voice runs a copy of this (speech-clean block in
 * public/app.js); voice.test.ts checks the two agree.
 */
const LOCAL_HOST = /^(?:localhost|127(?:\.\d+){3}|0\.0\.0\.0|10(?:\.\d+){3}|192\.168(?:\.\d+){2})$/i;

export function cleanForSpeech(text: string): string {
  return String(text ?? "")
    .replace(/```[\s\S]*?```/g, " — code omitted — ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\b(?:https?:\/\/|www\.)(?:www\.)?([^\s/?#:]+)\S*?([.,;:!?)]*)(?=\s|$)/gi, (_m, host: string, tail: string) =>
      (LOCAL_HOST.test(host.replace(/\.$/, "")) ? "a local address" : host) + tail)
    .replace(/(^|[^\w&])#(?:[0-9a-f]{6}(?:[0-9a-f]{2})?|(?=[0-9]*[a-f])[0-9a-f]{3,4})\b/gi, "$1")
    .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, "")
    .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,}\b/gi, "")
    .replace(/\b(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{16,}\b/gi, "")
    .replace(/\b\d{12,}\b/g, "")
    .replace(/^\s{0,3}#{1,6}\s*/gm, "")
    .replace(/^\s*[-*•]\s+/gm, "")
    .replace(/[*_~`>|#]/g, "")
    .replace(/\(\s*\)|\[\s*\]/g, "")
    .replace(/\s+([.,;:!?])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function track(procs: ChildProcess[]): void {
  active = procs;
  for (const p of procs) {
    // Only the process that exited leaves the list. Dropping the whole group
    // when Piper finished synthesising meant paplay, still playing the
    // buffered audio, was neither cancellable nor counted as speaking — so the
    // mic reopened mid-sentence on exactly the long replies that echo worst.
    p.on("exit", () => {
      active = active.filter((x) => x !== p);
      settle();
    });
    // A pipeline missing a stage makes no sound: end it all, and say so.
    p.on("error", () => {
      for (const q of procs) if (q !== p) { try { q.kill("SIGKILL"); } catch { /* gone */ } }
      active = active.filter((x) => !procs.includes(x));
      settle();
    });
  }
  settle();
}

function swallow(proc: ChildProcess): void {
  proc.on("error", () => {});
  proc.stdout?.on("error", () => {});
  proc.stdin?.on("error", () => {});
}

function speakWithPiperStream(text: string, model: string, player: string): void {
  const piper = config.voice.piper;
  const rate = String(piper.sampleRate);

  // piper --output-raw  →  paplay / aplay (raw s16le mono). Streaming, so
  // audio starts before the whole utterance has been synthesised.
  const synth = spawnProc(
    PIPER_BIN,
    [
      "-m", model,
      "--output-raw",
      "--length-scale", String(piperLengthScale(piper.lengthScale)),
      "--noise-scale", String(piper.noiseScale),
      "--noise-w-scale", String(piper.noiseWScale),
      "--sentence-silence", String(piper.sentenceSilence),
      "--volume", String(piper.volume),
    ],
    { stdio: ["pipe", "pipe", "ignore"] },
  );

  const playArgs = player === "paplay"
    ? ["--raw", `--rate=${rate}`, "--format=s16le", "--channels=1"]
    : ["-r", rate, "-f", "S16_LE", "-c", "1", "-q", "-t", "raw"];
  const play = spawnProc(player, playArgs, { stdio: ["pipe", "ignore", "ignore"] });

  swallow(synth);
  swallow(play);
  play.on("error", (err) => {
    console.error(`Voice playback failed (${player}): ${err.message}`);
  });

  synth.stdout.pipe(play.stdin);
  // The same samples, read on their way past, for the reactor.
  const meter = createMeter(piper.sampleRate);
  const seq = utterance;
  synth.stdout.on("data", (c: Buffer) => sendLevels(seq, meter.push(c)));
  synth.stdin.end(text);

  track([synth, play]);
  synth.on("exit", () => {
    try { synth.stdout.unpipe(play.stdin); } catch { /* noop */ }
    try { play.stdin.end(); } catch { /* noop */ }
  });
}

/**
 * afplay cannot play raw s16le on stdin. Buffer Piper's PCM, wrap a WAV,
 * then play the file. If Piper produces nothing, log it — do not claim success.
 */
function speakWithPiperFile(text: string, model: string, player: string): void {
  const piper = config.voice.piper;
  const synth = spawnProc(
    PIPER_BIN,
    [
      "-m", model,
      "--output-raw",
      "--length-scale", String(piperLengthScale(piper.lengthScale)),
      "--noise-scale", String(piper.noiseScale),
      "--noise-w-scale", String(piper.noiseWScale),
      "--sentence-silence", String(piper.sentenceSilence),
      "--volume", String(piper.volume),
    ],
    { stdio: ["pipe", "pipe", "ignore"] },
  );
  swallow(synth);
  const chunks: Buffer[] = [];
  const seq = utterance;
  synth.stdout.on("data", (c: Buffer) => chunks.push(c));
  synth.stdin.end(text);

  // Registered before track() so the hand-over to the player happens before
  // the synth leaves the list — otherwise speech reads as over for a moment
  // between synthesis and playback, and the mic would reopen into it.
  synth.on("exit", (code) => {
    const pcm = Buffer.concat(chunks);
    if (code !== 0 || pcm.length === 0) {
      console.error("Voice: Piper produced no audio. Check the model file and ./setup-voice.sh.");
      return;
    }
    const wav = path.join(privateTmp("cunningclaw-tts"), `${process.pid}-${Date.now()}.wav`);
    try {
      fs.writeFileSync(wav, wrapPcmToWav(pcm, piper.sampleRate));
    } catch (err) {
      console.error(`Voice: could not write WAV: ${(err as Error).message}`);
      return;
    }
    const play = spawnProc(player, [wav], { stdio: "ignore" });
    swallow(play);
    sendLevels(seq, levelsOf(pcm, piper.sampleRate));
    play.on("error", (err) => {
      console.error(`Voice playback failed (${player}): ${err.message}`);
      try { fs.unlinkSync(wav); } catch { /* noop */ }
    });
    play.on("exit", () => {
      try { fs.unlinkSync(wav); } catch { /* noop */ }
    });
    track([play]);
  });
  track([synth]);
}

function speakWithPiper(text: string, model: string, player: string): void {
  if (player === "afplay") speakWithPiperFile(text, model, player);
  else speakWithPiperStream(text, model, player);
}

function speakWithSpd(text: string): void {
  const s = config.voice.spd;
  const args = ["-l", s.language, "-r", String(spdRate(s.rate)), "-p", String(s.pitch), "-i", String(s.volume)];
  if (s.voiceName) args.push("-y", s.voiceName);
  // -w keeps spd-say alive until the words have been spoken. Without it the
  // client hands the text to speech-dispatcher and exits at once, so the
  // process list — and the HUD's mic — would think speech ended as it began.
  args.push("-w", "--", text);
  const child = spawnProc("spd-say", args, { stdio: "ignore" });
  swallow(child);
  child.on("error", (err) => {
    console.error(`Voice: spd-say failed: ${err.message}`);
  });
  track([child]);
}

function speakWithSay(text: string, voice = sayVoice()): void {
  const child = spawnProc("say", ["-v", voice, "-r", String(sayRate()), "--", text], { stdio: "ignore" });
  swallow(child);
  child.on("error", (err) => {
    console.error(`Voice: say failed: ${err.message}`);
  });
  track([child]);
}

/**
 * Speak text through the local sound card. Non-blocking; interrupts whatever
 * was already speaking. Logs (does not silently succeed) when no engine can
 * produce audio — that exact bug cost an hour when Chrome TTS reported voices
 * it did not have.
 */
export async function speak(text: string): Promise<void> {
  if (!enabled || !text) return;
  const { engine, detail, player } = await detect();
  // No engine on this machine is only the end of it when no cloud voice was chosen.
  if (engine === "none" && !cloudStatus().ready) {
    console.error(`Voice produced no audio: ${detail}`);
    return;
  }

  const max = config.voice.maxChars;
  const clean = max > 0 ? cleanForSpeech(text).slice(0, max) : cleanForSpeech(text);
  if (!clean) return;

  halt();
  begin(clean);
  const local = () => {
    try {
      const model = resolveModel();
      if (engine === "piper" && model && player) speakWithPiper(clean, model, player);
      else if (engine === "say") speakWithSay(clean);
      else if (engine === "sapi") speakWithSapi(clean);
      else if (engine === "spd-say") speakWithSpd(clean);
      else console.error(`Voice produced no audio: ${detail}`);
    } catch (err) {
      console.error(`Voice: engine vanished mid-run: ${(err as Error).message}`);
    } finally {
      settle(); // nothing spawned is "not speaking", including after the halt
    }
  };
  if (cloudStatus().ready) {
    settle();
    void speakWithCloud(clean, local);
  } else local();
}

// --- The cloud voice (src/voice-cloud.ts) --------------------------------------
// Chosen by the operator, never by default: `on` and the voice come from the
// HUD's preferences through setCloud, the key from the Keys page. With either
// missing, every word is spoken on this machine exactly as before.

let cloud: { on: boolean; voiceId: string } = { on: false, voiceId: "" };
let cloudFetch: AbortController | null = null;
let cloudFetchFn: typeof fetch | null = null;

export function setCloud(next: { on: boolean; voiceId: string }): void {
  cloud = { on: next.on === true, voiceId: validVoiceId(next.voiceId) ? next.voiceId : "" };
}

/** `ready` is the only thing that sends words away: switched on, a voice picked, a key saved. */
export function cloudStatus(): { on: boolean; keySet: boolean; voiceId: string; ready: boolean } {
  const keySet = Boolean(process.env[ELEVEN_KEY_ENV]?.trim());
  return { on: cloud.on, keySet, voiceId: cloud.voiceId, ready: cloud.on && keySet && Boolean(cloud.voiceId) };
}

export function setFetchForTests(fn: typeof fetch | null): void {
  cloudFetchFn = fn;
}

/**
 * Told when the cloud voice could not speak and the local one stepped in —
 * once per reason, not once per sentence. Injected, like the other listeners.
 */
let faultListener: (message: string) => void = () => {};
let lastFault = "";
export function onCloudFault(fn: ((message: string) => void) | null): void {
  faultListener = fn ?? (() => {});
  lastFault = "";
}

/** How this machine plays sound it is handed: a pipe where one exists, a file where it does not. */
type CloudPlayer = { kind: "pipe"; bin: string; args: string[] } | { kind: "file"; bin: string };
let cloudPlayerForTests: CloudPlayer | null | undefined;
/** Which player the cloud voice uses depends on the machine; a test says which. */
export function setCloudPlayerForTests(p: CloudPlayer | null | undefined): void {
  cloudPlayerForTests = p;
}

async function cloudPlayer(): Promise<CloudPlayer | null> {
  if (cloudPlayerForTests !== undefined) return cloudPlayerForTests;
  const rate = String(ELEVEN_RATE);
  if (host() === "win32") return { kind: "file", bin: WINDOWS_PLAYER };
  if (host() === "darwin") return (await hasBin("afplay")) ? { kind: "file", bin: "afplay" } : null;
  if (await hasBin("paplay")) return { kind: "pipe", bin: "paplay", args: ["--raw", `--rate=${rate}`, "--format=s16le", "--channels=1"] };
  if (await hasBin("aplay")) return { kind: "pipe", bin: "aplay", args: ["-r", rate, "-f", "S16_LE", "-c", "1", "-q", "-t", "raw"] };
  return null;
}

function playFile(bin: string, wav: string): ChildProcess {
  // Windows has no command-line player, but its own SoundPlayer plays a WAV
  // and PlaySync holds the process open until the last sample, which is what
  // tells the HUD he is still speaking.
  if (bin === WINDOWS_PLAYER) {
    return spawnProc(POWERSHELL, psArgs(`(New-Object System.Media.SoundPlayer ${win.psQuote(wav)}).PlaySync()`), { stdio: "ignore" });
  }
  return spawnProc(bin, [wav], { stdio: "ignore" });
}

async function speakWithCloud(text: string, local: () => void): Promise<void> {
  const seq = utterance;
  const control = new AbortController();
  cloudFetch = control;
  const mine = () => seq === utterance && !control.signal.aborted;
  let played = false;
  try {
    const out = await cloudPlayer();
    if (!out) throw new Error("This machine has no way to play the sound ElevenLabs sends back.");
    const sound = streamEleven(
      { key: process.env[ELEVEN_KEY_ENV]!.trim(), voiceId: cloud.voiceId, text, speed, signal: control.signal },
      (cloudFetchFn ?? fetch) as any,
    );
    const meter = createMeter(ELEVEN_RATE);
    if (out.kind === "pipe") {
      // Played as it arrives: the first words are heard while the last are still being made.
      let play: ChildProcess | null = null;
      for await (const chunk of sound) {
        if (!mine()) return;
        if (!play) {
          play = spawnProc(out.bin, out.args, { stdio: ["pipe", "ignore", "ignore"] });
          swallow(play);
          track([play]);
          played = true;
        }
        play.stdin?.write(chunk);
        sendLevels(seq, meter.push(chunk));
      }
      sendLevels(seq, meter.flush());
      try { play?.stdin?.end(); } catch { /* already gone */ }
    } else {
      const chunks: Buffer[] = [];
      for await (const chunk of sound) {
        if (!mine()) return;
        chunks.push(chunk);
      }
      const pcm = Buffer.concat(chunks);
      if (!pcm.length || !mine()) return;
      const wav = path.join(privateTmp("cunningclaw-tts"), `${process.pid}-${Date.now()}.wav`);
      fs.writeFileSync(wav, wrapPcmToWav(pcm, ELEVEN_RATE), { mode: 0o600 });
      const play = playFile(out.bin, wav);
      swallow(play);
      const tidy = () => { try { fs.unlinkSync(wav); } catch { /* noop */ } };
      play.on("error", tidy);
      play.on("exit", tidy);
      sendLevels(seq, levelsOf(pcm, ELEVEN_RATE));
      track([play]);
      played = true;
    }
    lastFault = "";
  } catch (err) {
    if (!mine()) return; // stopped, or overtaken by the next thing he had to say
    const why = (err as Error).message || "The cloud voice failed.";
    console.error(`Voice: ${why}`);
    if (why !== lastFault) {
      lastFault = why;
      try { faultListener(why); } catch { /* a listener's fault must not break speech */ }
    }
    // He does not go silent because a third party did: the local voice says it,
    // unless the cloud voice had already begun the sentence.
    if (!played) local();
  } finally {
    if (cloudFetch === control) cloudFetch = null;
  }
}

/**
 * Windows' built-in speech synthesis, the counterpart to `say` on macOS.
 * Runs detached so it can be cancelled the same way as the other engines.
 */
function speakWithSapi(text: string, voice = systemVoice): void {
  const child = spawnProc(POWERSHELL, psArgs(sapiScript(text, voice, sapiRate())), { stdio: "ignore" });
  child.on("error", () => {});
  track([child]);
}

// --- The computer's own voices (Windows) ----------------------------------------
// He used whichever voice Windows had set as its default, with no way to choose
// another from the HUD (asked for 21 Dec 2026). The choice is a name kept in the
// HUD's preferences; an empty name is the default. A voice that has gone (an
// update removed it) is not an error: SelectVoice fails inside a try and the
// default speaks instead.

let systemVoice = "";

export function setSystemVoice(name: string): void {
  systemVoice = normaliseSystemVoice(name) ?? "";
}

export function chosenSystemVoice(): string {
  return systemVoice;
}

/** The PowerShell that speaks `text`: the chosen voice if it is there, at the HUD's speed. */
export function sapiScript(text: string, voice: string, rate: number): string {
  const name = normaliseSystemVoice(voice);
  return "Add-Type -AssemblyName System.Speech;" +
    "$s=New-Object System.Speech.Synthesis.SpeechSynthesizer;" +
    (name ? `try{$s.SelectVoice(${win.psQuote(name)})}catch{};` : "") +
    `$s.Rate=${rate};$s.Speak(${win.psQuote(text)});`;
}

export interface SystemVoice {
  name: string;
  /** Language and country, e.g. "en-GB". */
  culture: string;
  gender: string;
}

/** One voice a line, "name|culture|gender", as the listing script prints them. */
export function parseSystemVoices(stdout: string): SystemVoice[] {
  const out: SystemVoice[] = [];
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const [name = "", culture = "", gender = ""] = line.trim().split("|");
    if (normaliseSystemVoice(name) && name.trim() && out.every((v) => v.name !== name.trim())) {
      out.push({ name: name.trim(), culture: /^[A-Za-z-]{2,12}$/.test(culture) ? culture : "", gender: /^[A-Za-z]{1,12}$/.test(gender) ? gender : "" });
    }
  }
  return out;
}

const LIST_SCRIPT =
  "Add-Type -AssemblyName System.Speech;$s=New-Object System.Speech.Synthesis.SpeechSynthesizer;" +
  "foreach($v in $s.GetInstalledVoices()){if($v.Enabled){$i=$v.VoiceInfo;'{0}|{1}|{2}' -f $i.Name,$i.Culture.Name,$i.Gender}}";

let voiceList: { at: number; voices: SystemVoice[] } | null = null;

/**
 * The voices this computer has, for the voice menu. Windows only for now: on
 * Linux and macOS the choice is Piper's model or the `say` voice in the config.
 * Kept for a minute, because the menu asks each time it opens.
 */
export async function listSystemVoices(
  run: (script: string) => Promise<string> = (script) => win.runPs(script, 15000),
  now: () => number = Date.now,
): Promise<SystemVoice[]> {
  if (host() !== "win32") return [];
  if (voiceList && now() - voiceList.at < 60_000) return voiceList.voices;
  let voices: SystemVoice[] = [];
  try {
    voices = parseSystemVoices(await run(LIST_SCRIPT));
  } catch { /* no PowerShell, or System.Speech missing: no list, and the default still speaks */ }
  voiceList = { at: now(), voices };
  return voices;
}

export function forgetSystemVoicesForTests(): void {
  voiceList = null;
}

/** Speak a sample with an explicit Piper model or spd/`say` voice — used by the auditioner. */
export async function sample(opts: { model?: string; voiceName?: string; text: string }): Promise<void> {
  const { engine, player } = await detect();
  // Found driving it: on a machine with no engine of its own, the line that
  // lets the operator hear a cloud voice they have just chosen stopped here.
  if (engine === "none" && !cloudStatus().ready) {
    console.error(`Voice produced no audio: ${(await detect()).detail}`);
    return;
  }
  halt();
  const clean = cleanForSpeech(opts.text);
  begin(clean);
  try {
    if (opts.model) {
      const p = path.isAbsolute(opts.model) ? opts.model : path.join(HOME_ROOT, opts.model);
      if (fs.existsSync(p)) return void speakWithPiper(clean, p, player ?? config.voice.piper.player);
    }
    if (opts.voiceName && engine === "spd-say") {
      const saved = config.voice.spd.voiceName;
      config.voice.spd.voiceName = opts.voiceName;
      speakWithSpd(clean);
      config.voice.spd.voiceName = saved;
      return;
    }
    if (opts.voiceName && engine === "say") {
      speakWithSay(clean, opts.voiceName);
      return;
    }
    if (opts.voiceName && engine === "sapi") {
      speakWithSapi(clean, opts.voiceName);
      return;
    }
    await speak(clean);
  } finally {
    settle(); // a sample that spawned nothing must still end the halted speech
  }
}

/**
 * Why Piper cannot make a voice note, or null when it can. Only Piper: a
 * voice note is a file, and spd-say, say and SAPI speak to the sound card
 * with no file to send. Exact, because it is told to the operator as is.
 */
export function piperMissing(where: PiperAt = {}): string | null {
  if (!fs.existsSync(where.bin ?? PIPER_BIN)) return `Piper is not installed — ${host() === "win32" ? "voice notes back need Piper (see setup-voice.sh)" : "run ./setup-voice.sh"}`;
  if (!(where.model === undefined ? resolveModel() : where.model)) return `the Piper voice ${config.voice.piper.model} is missing — run ./setup-voice.sh`;
  return null;
}

/** Where Piper and its voice are; the install's own unless a test says otherwise. */
export interface PiperAt { bin?: string; model?: string | null }

export const SYNTH_TIMEOUT_MS = 60_000;
/** Ten minutes of 22 kHz speech; nothing sane is longer, and the buffer stays bounded. */
const MAX_SYNTH_BYTES = 30_000_000;

/**
 * Words to raw s16le mono PCM, for a Telegram voice note rather than the
 * speakers. The same Piper and the same voice settings as speak(), so the
 * phone hears the butler the room hears; but none of speak()'s state is
 * touched — this is not audible here, so the HUD's mic must not pause for it
 * and a reply being read aloud must not be cut off by it.
 */
export function synthesise(text: string, maxChars = 1200, where: PiperAt = {}): Promise<{ pcm: Buffer; rate: number }> {
  return new Promise((resolve, reject) => {
    const why = piperMissing(where);
    if (why) return reject(new Error(why));
    const model = (where.model === undefined ? resolveModel() : where.model)!;
    const clean = cleanForSpeech(text).slice(0, Math.max(1, maxChars));
    if (!clean) return reject(new Error("nothing to say aloud once the markup was taken out"));
    const piper = config.voice.piper;
    const synth = spawnProc(
      where.bin ?? PIPER_BIN,
      [
        "-m", model,
        "--output-raw",
        "--length-scale", String(piperLengthScale(piper.lengthScale)),
        "--noise-scale", String(piper.noiseScale),
        "--noise-w-scale", String(piper.noiseWScale),
        "--sentence-silence", String(piper.sentenceSilence),
        "--volume", String(piper.volume),
      ],
      { stdio: ["pipe", "pipe", "ignore"] },
    );
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      try { synth.kill("SIGKILL"); } catch { /* gone */ }
      finish(() => reject(new Error(`Piper took longer than ${SYNTH_TIMEOUT_MS / 1000}s`)));
    }, SYNTH_TIMEOUT_MS);
    synth.stdin?.on("error", () => {});
    synth.stdout?.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_SYNTH_BYTES) {
        try { synth.kill("SIGKILL"); } catch { /* gone */ }
        return finish(() => reject(new Error("Piper produced more audio than a voice note can carry")));
      }
      chunks.push(c);
    });
    synth.on("error", (err) => finish(() => reject(new Error(`Piper could not start: ${err.message}`))));
    synth.on("close", (code) => {
      const pcm = Buffer.concat(chunks);
      if (code !== 0 || !pcm.length) {
        return finish(() => reject(new Error("Piper produced no audio — check the model file and ./setup-voice.sh")));
      }
      finish(() => resolve({ pcm, rate: piper.sampleRate }));
    });
    synth.stdin?.end(clean);
  });
}

/** Piper voice models present on disk. */
export function listPiperVoices(): string[] {
  const dir = path.join(HOME_ROOT, "voices");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".onnx")).map((f) => `voices/${f}`);
}
