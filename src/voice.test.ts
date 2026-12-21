import assert from "node:assert/strict";
import type { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import {
  cancel,
  cleanForSpeech,
  onSpeaking,
  react,
  resetVoiceDetectForTests,
  sample,
  setEnabled,
  setSpawnForTests,
  isSpeaking,
  piperMissing,
  speak,
  synthesise,
  wrapPcmToWav,
  type SpeakingState, piperLengthScale, sapiRate, sayRate, setSpeed, spdRate,
  cloudStatus, onCloudFault, onLevels, setCloud, setCloudPlayerForTests, setFetchForTests, type VoiceLevels,
  forgetSystemVoicesForTests, listSystemVoices, parseSystemVoices, sapiScript, setSystemVoice } from "./voice.js";
import { setHostForTests } from "./platform.js";
import { config } from "./config.js";

test("WAV wrapper is a real RIFF header over the PCM payload", () => {
  const pcm = Buffer.from([0x00, 0x01, 0x02, 0x03]);
  const wav = wrapPcmToWav(pcm, 22050);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.readUInt32LE(24), 22050);
  assert.equal(wav.subarray(44).equals(pcm), true);
  assert.equal(wav.readUInt32LE(40), pcm.length);
});

test("cleanForSpeech strips markdown so it is not read aloud", () => {
  const out = cleanForSpeech("See [docs](https://example.com) and `code`.");
  assert.match(out, /docs/);
  assert.match(out, /code/);
  assert.doesNotMatch(out, /https/);
  assert.doesNotMatch(out, /`/);
});

function hudSpeechText(): (text: string) => string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = fs.readFileSync(path.join(here, "..", "public", "app.js"), "utf-8");
  const start = src.indexOf("// speech-clean:begin");
  const end = src.indexOf("// speech-clean:end");
  assert.ok(start >= 0 && end > start, "public/app.js must carry the speech-clean block");
  return vm.runInNewContext(`${src.slice(start, end)}\nspeechText`);
}

// What the voice must never read out character by character. Each case is
// [reply text, what is said]; both the server voice and the HUD's say it.
const SPOKEN: [string, string][] = [
  // The brand line: "hash three five d six e d", twice.
  ["Your mark is cyan #35d6ed on ink #0a111c.", "Your mark is cyan on ink."],
  ["The accent (#fff) stays.", "The accent stays."],
  ["Merged as 626d48f, see commit ca35aa660ba1e7e9ad284da7505ed9f0a05cc045 for the rest.", "Merged as, see commit for the rest."],
  ["Session session_01WKx8stV5FGA8fRNerFMUSx is done.", "Session is done."],
  ["Job 3f2b8c1e-9a4d-4e2b-8c1f-0a1b2c3d4e5f finished.", "Job finished."],
  ["Your user id is 819273645501.", "Your user id is."],
  ["The docs are at https://github.com/Dragon-Forge-master/cunning-claw/blob/main/README.md.", "The docs are at github.com."],
  ["See www.example.co.uk/path?q=1, then (https://docs.anthropic.com/en/api).", "See example.co.uk, then (docs.anthropic.com)."],
  ["The HUD is on http://127.0.0.1:3900/docs right now.", "The HUD is on a local address right now."],
  ["Run this:\n```bash\nnpm test\n```\nThen check.", "Run this: — code omitted — Then check."],
  // Ordinary words, issue numbers and short numbers are left alone.
  ["Issue #4 and #45 are fixed; the faded decade cafe opens at 0900.", "Issue 4 and 45 are fixed; the faded decade cafe opens at 0900."],
  ["Call 07700 900123 about the MOT on 17 November.", "Call 07700 900123 about the MOT on 17 November."],
];

test("colour codes, hashes, long ids, URLs and code blocks are not read out character by character", () => {
  const hud = hudSpeechText();
  for (const [text, said] of SPOKEN) {
    assert.equal(cleanForSpeech(text), said, `server voice: ${text}`);
    assert.equal(hud(text), said, `HUD voice: ${text}`);
  }
});

test("the prompt can read what detect() found without waiting, and never mistakes 'not looked' for 'no voice'", async () => {
  // The claw once offered to build offline speech it already had, because
  // nothing told it what engine was installed. The stable prompt now reads
  // this synchronously each turn; before detect() has run it must say so
  // rather than report an absent voice.
  const { detected, detect } = await import("./voice.js");
  resetVoiceDetectForTests();
  assert.equal(detected(), null, "not looked yet is null, not 'none'");
  const found = await detect();
  const seen = detected();
  assert.ok(seen, "cached after detect()");
  assert.equal(seen?.engine, found.engine);
  assert.equal(seen?.detail, found.detail);
});

// --- Speaking state, with no sound card ---------------------------------------
// On 24 Oct the HUD's mic heard the claw's spoken reply and posted it back as
// the operator's message: nothing told the HUD the server was talking. These
// stand a fake process in for every engine and watch what the HUD would be told.

type FakeProc = EventEmitter & {
  cmd: string;
  args: string[];
  stdin: PassThrough;
  stdout: PassThrough;
  killed: boolean;
  kill: () => boolean;
  unref: () => void;
};

let spawned: FakeProc[] = [];
let heard: SpeakingState[] = [];

function fakeSpawn(cmd: string, args: readonly string[] = []): FakeProc {
  const p = new EventEmitter() as FakeProc;
  p.cmd = cmd;
  p.args = [...args];
  p.stdin = new PassThrough();
  p.stdout = new PassThrough();
  p.killed = false;
  // Like a real child: the exit arrives after kill() returns, not inside it.
  p.kill = () => {
    if (!p.killed) { p.killed = true; setImmediate(() => p.emit("exit", null, "SIGKILL")); }
    return true;
  };
  p.unref = () => {};
  spawned.push(p);
  return p;
}

/** The utterances, not the `spd-say -C` flushes that cancel() fires. */
const speakers = () => spawned.filter((p) => !p.args.includes("-C"));
const tick = () => new Promise((r) => setImmediate(r));

function useEngine(found: Parameters<typeof resetVoiceDetectForTests>[0]): void {
  cancel();
  spawned = [];
  heard = [];
  setEnabled(true);
  resetVoiceDetectForTests(found);
  setSpawnForTests(fakeSpawn as unknown as typeof spawn);
  onSpeaking((s) => heard.push(s));
}

test("server speech tells the HUD when it starts, with what it is saying, and when it ends", async () => {
  useEngine({ engine: "spd-say", detail: "default" });
  await speak("Good evening, sir. All systems are nominal.");
  assert.deepEqual(heard, [{ on: true, text: "Good evening, sir. All systems are nominal." }]);
  speakers()[0].emit("exit", 0, null);
  assert.deepEqual(heard.at(-1), { on: false });
});

test("cancelling speech tells the HUD it has stopped", async () => {
  useEngine({ engine: "say", detail: "Daniel" });
  await speak("A long reply that the operator talks over.");
  cancel();
  assert.equal(speakers()[0].killed, true);
  assert.deepEqual(heard.at(-1), { on: false });
});

test("an engine that fails to start reports silence, so the mic is not left shut", async () => {
  useEngine({ engine: "say", detail: "Daniel" });
  await speak("Nobody will hear this.");
  speakers()[0].emit("error", new Error("spawn say ENOENT"));
  assert.deepEqual(heard.at(-1), { on: false });
});

test("spd-say is told to wait until it has spoken, or speech would 'end' as it began", async () => {
  // Without -w the client hands the text to speech-dispatcher and exits at
  // once; the process list would read as silent while espeak talks on.
  useEngine({ engine: "spd-say", detail: "default" });
  await speak("Waiting for the words.");
  assert.ok(speakers()[0].args.includes("-w"), `spd-say args: ${speakers()[0].args.join(" ")}`);
});

test("speaking into silence does not flush speech-dispatcher, which would race and cut off the new words", async () => {
  useEngine({ engine: "spd-say", detail: "default" });
  await speak("A fresh reply with nothing before it.");
  assert.equal(spawned.filter((p) => p.args.includes("-C")).length, 0, "nothing was playing, so nothing to flush");
  cancel();
  assert.equal(spawned.filter((p) => p.args.includes("-C")).length, 1, "stopping real speech still flushes");
});

test("Piper finishing synthesis is not the end of speech: the player is still talking and still cancellable", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cunningclaw-voice-"));
  const model = path.join(dir, "fake.onnx");
  fs.writeFileSync(model, "");
  try {
    useEngine({ engine: "piper", detail: "fake", player: "paplay" });
    await sample({ model, text: "A reply long enough that synthesis finishes before playback." });
    const [synth, play] = speakers();
    assert.equal(play.cmd, "paplay");
    synth.emit("exit", 0, null);
    assert.deepEqual(heard.at(-1)?.on, true, "paplay is still playing the buffered audio");
    cancel();
    assert.equal(play.killed, true, "the operator talking over it must be able to stop the player");
    assert.deepEqual(heard.at(-1), { on: false });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("one utterance replacing another is announced, without a stop in between to reopen the mic", async () => {
  useEngine({ engine: "spd-say", detail: "default" });
  await speak("First thing.");
  await speak("Second thing.");
  assert.deepEqual(heard, [{ on: true, text: "First thing." }, { on: true, text: "Second thing." }]);
});

test("'stop' ends the voice: a stopped turn_done cancels what is being read", async () => {
  // Both stop paths sent turn_done with empty text, which matched no voice
  // rule, so a reply with maxChars 0 talked on for minutes after "stop".
  useEngine({ engine: "spd-say", detail: "default" });
  react("turn_start", { kind: "user" });
  react("turn_done", { text: "A very long reply indeed." });
  await tick();
  assert.equal(speakers().length, 1);
  react("turn_done", { text: "", stopped: true });
  assert.equal(speakers()[0].killed, true);
  assert.deepEqual(heard.at(-1), { on: false });
});

test("both stop paths in the server mark their turn_done as stopped", () => {
  // react() can only cancel on what the server sends; pin the sending side.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = fs.readFileSync(path.join(here, "server.ts"), "utf-8");
  const empties = [...src.matchAll(/broadcast\("turn_done",\s*\{\s*text:\s*""([^}]*)\}/g)];
  assert.ok(empties.length >= 2, "the /api/cancel and stop-words paths both end the turn");
  for (const m of empties) assert.match(m[1], /stopped:\s*true/, `unmarked stop: ${m[0]}`);
});

test("a heartbeat with news waits for the operator's reply to finish instead of cutting it off", async () => {
  useEngine({ engine: "spd-say", detail: "default" });
  react("turn_start", { kind: "user" });
  react("turn_done", { text: "Here is the answer you asked for." });
  await tick();
  react("turn_start", { kind: "heartbeat" });
  react("turn_done", { text: "Sir, the build has finished." });
  await tick();
  const reply = speakers()[0];
  assert.equal(reply.killed, false, "the reply must not be cut off");
  assert.equal(speakers().length, 1, "the heartbeat waits");
  reply.emit("exit", 0, null);
  await tick();
  assert.equal(speakers().length, 2, "then speaks");
  assert.ok(speakers()[1].args.includes("Sir, the build has finished."));
});

test("the approval chime and a reminder address the operator as chosen at setup, not 'sir'", async () => {
  // Issue #5: the model's words honoured persona.addressUserAs, these fixed
  // lines did not. Fails with "Requesting authorisation, sir." put back.
  const saved = config.persona.addressUserAs;
  try {
    config.persona.addressUserAs = "madam";
    useEngine({ engine: "spd-say", detail: "default" });
    react("approval_request", { id: "a1" });
    await tick();
    assert.ok(speakers()[0].args.includes("Requesting authorisation, madam."), speakers()[0].args.join(" "));
    react("timer_fired", { label: "the MOT" });
    await tick();
    assert.ok(speakers().at(-1)!.args.includes("Madam, a reminder: the MOT"), speakers().at(-1)!.args.join(" "));
  } finally {
    config.persona.addressUserAs = saved;
  }
});

test("with a passphrase set, the card is read aloud so it can be answered from another room", async () => {
  // Fails with the byPassphrase branch taken out of react(): the operator
  // hears only "Requesting authorisation" and has to look after all.
  const saved = config.persona.addressUserAs;
  try {
    config.persona.addressUserAs = "madam";
    useEngine({ engine: "spd-say", detail: "default" });
    react("approval_request", { id: "a2", summary: "Send this email to Elin", byPassphrase: true, spoken: "amber falcon" });
    await tick();
    const said = speakers().at(-1)!.args.join(" ");
    assert.ok(said.includes("Authorisation, madam: Send this email to Elin. Say your passphrase, or deny."), said);
    assert.ok(!said.includes("amber"), "the card's code is never spoken: it is the one thing the room must not hear");
  } finally {
    config.persona.addressUserAs = saved;
  }
});

test("when SAY hears no usable answer, the claw says so out loud: the operator may not be looking", async () => {
  // Fails with the say_missed line taken out of react().
  useEngine({ engine: "spd-say", detail: "default" });
  react("say_missed", {});
  await tick();
  const said = speakers().at(-1)!.args.join(" ");
  assert.ok(/I didn't catch that, \w+\. The card is still waiting\./.test(said), said);
});

test("one speed for every engine: faster shortens Piper, raises spd-say, say and SAPI, and 1 changes nothing", async () => {
  // Asked for on 25 November 2026. Fails with spdRate() taken out of
  // speakWithSpd (the last assertion), or the mappings changed.
  assert.equal(piperLengthScale(0.92, 1), 0.92);
  assert.ok(piperLengthScale(0.92, 1.4) < 0.92, "a smaller length scale is faster speech");
  assert.equal(spdRate(-10, 1), -10);
  assert.equal(spdRate(-10, 1.4), 30);
  assert.equal(spdRate(-10, 0.7), -40);
  assert.equal(spdRate(80, 1.6), 100, "held inside speech-dispatcher's range");
  assert.equal(sayRate(1), 175);
  assert.equal(sayRate(1.2), 210);
  assert.equal(sapiRate(1), 0);
  assert.equal(sapiRate(1.6), 6);
  try {
    useEngine({ engine: "spd-say", detail: "default" });
    setSpeed(1.4);
    react("timer_fired", { label: "the MOT" });
    await tick();
    const args = speakers().at(-1)!.args;
    assert.equal(args[args.indexOf("-r") + 1], String(spdRate(config.voice.spd.rate, 1.4)), args.join(" "));
    setSpeed(99);
    assert.equal(spdRate(0), 60, "an absurd speed is held to the top of the range");
  } finally {
    setSpeed(1);
  }
});

test("a heartbeat queued behind a reply is dropped when the operator stops the voice", async () => {
  useEngine({ engine: "spd-say", detail: "default" });
  react("turn_start", { kind: "user" });
  react("turn_done", { text: "Here is the answer you asked for." });
  await tick();
  react("turn_start", { kind: "heartbeat" });
  react("turn_done", { text: "Sir, the build has finished." });
  await tick();
  react("turn_done", { text: "", stopped: true });
  await tick();
  await tick();
  assert.equal(speakers().length, 1, "stop means quiet, not the next thing in the queue");
});

// --- The HUD's echo guard -------------------------------------------------------
// The second guard runs in the browser, which has no build step. Rather than a
// TypeScript twin that could drift from it, the test runs the exact block the
// HUD ships, cut out of public/app.js between its markers.

function hudEchoGuard(): (heard: string, spoken: string) => boolean {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = fs.readFileSync(path.join(here, "..", "public", "app.js"), "utf-8");
  const start = src.indexOf("// echo-guard:begin");
  const end = src.indexOf("// echo-guard:end");
  assert.ok(start >= 0 && end > start, "public/app.js must carry the echo-guard block");
  return vm.runInNewContext(`${src.slice(start, end)}\nisOwnEcho`);
}

const REPLY =
  "I've checked the build server, sir. The last three deploys all passed, but the " +
  "staging box is running low on disk — about four gigabytes left. I'd suggest clearing " +
  "the old Docker images before tonight's release, and I can do that now if you'd like.";

test("the HUD drops a transcript that is the claw's own reply heard back", () => {
  const isOwnEcho = hudEchoGuard();
  // As a recogniser hands it over: no capitals, no punctuation, a curly
  // apostrophe swapped for a straight one, the first words missed.
  const heard =
    "the last three deploys all passed but the staging box is running low on disk about " +
    "four gigabytes left id suggest clearing the old docker images before tonight’s release";
  assert.equal(isOwnEcho(heard, REPLY), true);
});

test("the HUD keeps what the operator actually said, even when it echoes a phrase", () => {
  const isOwnEcho = hudEchoGuard();
  assert.equal(isOwnEcho("go ahead and clear the old images but leave the database volumes alone", REPLY), false);
  // Quoting a few words back inside a new instruction is not an echo.
  assert.equal(
    isOwnEcho("you said the staging box is running low on disk so what is using it all and can we grow the volume", REPLY),
    false,
  );
  // Under five words cannot be judged, and short commands must never be eaten.
  assert.equal(isOwnEcho("stop", REPLY), false);
  assert.equal(isOwnEcho("yes do that now", REPLY), false);
  assert.equal(isOwnEcho("anything at all said here today", ""), false);
});

// ── A voice note, not the speakers ──────────────────────────────────────────
//
// synthesise() makes Telegram's voice reply with the same Piper and voice as
// the room hears, into a buffer. It must say exactly what is missing when
// Piper is not there, and must not touch the speaking state: the HUD's mic
// pausing for audio nobody in the room can hear would be a new echo bug.

test("synthesise names what is missing and spawns nothing when Piper is not installed", async () => {
  useEngine({ engine: "none", detail: "none" });
  const nowhere = path.join(os.tmpdir(), "no-such-piper-here");
  assert.match(String(piperMissing({ bin: nowhere })), /Piper is not installed — run \.\/setup-voice\.sh/);
  await assert.rejects(synthesise("Hello, sir.", 1200, { bin: nowhere }), /Piper is not installed/);
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "claw-piper-"));
  assert.match(String(piperMissing({ bin, model: null })), /voice .* is missing — run \.\/setup-voice\.sh/);
  assert.equal(spawned.length, 0);
});

test("synthesise returns Piper's PCM, reads the cleaned text, caps it, and leaves the speakers' state alone", async () => {
  useEngine({ engine: "piper", detail: "alan", player: "paplay" });
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "claw-piper-"));
  let stdinText = "";
  const pending = synthesise("**Done**, sir — see https://example.com/a/b. " + "word ".repeat(400), 200, { bin, model: "/voices/x.onnx" });
  await tick();
  const piper = spawned[0];
  assert.equal(piper.cmd, bin);
  assert.ok(piper.args.includes("--output-raw") && piper.args.includes("/voices/x.onnx"));
  piper.stdin.on("data", (c: Buffer) => { stdinText += c.toString(); });
  await tick();
  piper.stdout.write(Buffer.from([1, 2, 3, 4]));
  piper.emit("close", 0);
  const out = await pending;
  assert.deepEqual([...out.pcm], [1, 2, 3, 4]);
  assert.equal(out.rate, config.voice.piper.sampleRate);
  assert.match(stdinText, /^Done, sir/);
  assert.ok(stdinText.length <= 200, "capped at maxChars");
  assert.doesNotMatch(stdinText, /\*\*|https/, "the same cleaning as the speakers");
  assert.equal(isSpeaking(), false, "a voice note is not the room hearing speech");
  assert.equal(heard.length, 0, "the HUD was told nothing");
});

// --- The cloud voice -----------------------------------------------------------

const CLOUD_VOICE = "AbCdEfGhIjKlMnOpQrSt";
const settleCloud = async () => { for (let i = 0; i < 6; i++) await tick(); };

/** One second of a loud tone, s16le mono at 24 kHz, as ElevenLabs would send it. */
function cloudPcm(): Buffer {
  const buf = Buffer.alloc(24000 * 2);
  for (let i = 0; i < 24000; i++) buf.writeInt16LE(Math.round(Math.sin(i / 17) * 9000), i * 2);
  return buf;
}

function useCloud(fetchFn: typeof fetch, player: Parameters<typeof setCloudPlayerForTests>[0] = { kind: "pipe", bin: "paplay", args: ["--raw"] }) {
  useEngine({ engine: "spd-say", detail: "default" });
  process.env.ELEVENLABS_API_KEY = "test-key";
  setCloud({ on: true, voiceId: CLOUD_VOICE });
  setCloudPlayerForTests(player);
  setFetchForTests(fetchFn);
  const levels: VoiceLevels[] = [];
  const faults: string[] = [];
  onLevels((b) => levels.push(b));
  onCloudFault((m) => faults.push(m));
  return { levels, faults };
}

function endCloud() {
  cancel();
  setCloud({ on: false, voiceId: "" });
  setCloudPlayerForTests(undefined);
  setFetchForTests(null);
  onLevels(null);
  onCloudFault(null);
  delete process.env.ELEVENLABS_API_KEY;
}

test("the cloud voice is used only when it is switched on, a voice is chosen and a key is saved", async () => {
  let calls = 0;
  const { levels } = useCloud((async () => { calls++; return new Response(cloudPcm()); }) as unknown as typeof fetch);
  try {
    assert.equal(cloudStatus().ready, true);
    for (const off of [() => setCloud({ on: false, voiceId: CLOUD_VOICE }), () => setCloud({ on: true, voiceId: "" }), () => { delete process.env.ELEVENLABS_API_KEY; }]) {
      off();
      assert.equal(cloudStatus().ready, false);
      await speak("Kept on this machine.");
      await settleCloud();
      assert.equal(calls, 0, "nothing was sent anywhere");
      assert.equal(speakers().at(-1)!.cmd, "spd-say");
      setCloud({ on: true, voiceId: CLOUD_VOICE });
      process.env.ELEVENLABS_API_KEY = "test-key";
    }
    assert.equal(levels.length, 0);
  } finally {
    endCloud();
  }
});

test("the cloud voice plays as it arrives, and the reactor is sent its loudness — numbers, never sound", async () => {
  const sent: { url: string; body: any }[] = [];
  const { levels } = useCloud((async (url: string, init: any) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return new Response(cloudPcm());
  }) as unknown as typeof fetch);
  try {
    await speak("Good evening, sir.");
    await settleCloud();
    assert.equal(sent.length, 1);
    assert.ok(sent[0].url.includes(`/v1/text-to-speech/${CLOUD_VOICE}/stream`));
    assert.equal(sent[0].body.text, "Good evening, sir.");
    const play = speakers().at(-1)!;
    assert.equal(play.cmd, "paplay");
    assert.equal((play.stdin.read() as Buffer).length, 48000, "the PCM went to the player untouched");
    assert.deepEqual(heard.at(-1), { on: true, text: "Good evening, sir." });
    const all = levels.flatMap((b) => b.levels);
    assert.equal(all.length, 25, "one second at 25 a second");
    assert.ok(all.every((v) => v > 0.5 && v <= 1));
    assert.equal(levels[0].at, 0);
    assert.ok(levels.every((b) => b.seq === levels[0].seq && b.hz === 25));
  } finally {
    endCloud();
  }
});

test("when the cloud voice is refused he says it with his own, and the operator is told once", async () => {
  const { faults } = useCloud((async () => new Response(JSON.stringify({ detail: { code: "insufficient_credits" } }), { status: 402 })) as unknown as typeof fetch);
  try {
    await speak("First thing.");
    await settleCloud();
    assert.equal(speakers().at(-1)!.cmd, "spd-say", "the local voice stepped in");
    assert.ok(speakers().at(-1)!.args.includes("First thing."));
    await speak("Second thing.");
    await settleCloud();
    assert.ok(speakers().at(-1)!.args.includes("Second thing."));
    assert.equal(faults.length, 1, "once per reason, not once per sentence");
    assert.match(faults[0], /out of credits/);
  } finally {
    endCloud();
  }
});

test("stop reaches the cloud voice before it has made a sound", async () => {
  let signal: AbortSignal | undefined;
  let release!: (r: Response) => void;
  const { faults } = useCloud(((_: string, init: any) => {
    signal = init.signal;
    return new Promise<Response>((resolve, reject) => {
      release = resolve;
      init.signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
  }) as unknown as typeof fetch);
  try {
    await speak("A reply the operator talks over before it starts.");
    await tick();
    cancel();
    assert.equal(signal!.aborted, true);
    release(new Response(cloudPcm()));
    await settleCloud();
    assert.equal(speakers().length, 0, "no player, and no local voice either: stopped is stopped");
    assert.equal(faults.length, 0);
    assert.equal(isSpeaking(), false);
  } finally {
    endCloud();
  }
});

test("a machine with no pipe player gets a WAV file instead, removed when it has played", async () => {
  useCloud((async () => new Response(cloudPcm())) as unknown as typeof fetch, { kind: "file", bin: "afplay" });
  try {
    await speak("On a Mac.");
    await settleCloud();
    const play = speakers().at(-1)!;
    assert.equal(play.cmd, "afplay");
    const wav = play.args[0];
    assert.equal(fs.readFileSync(wav).subarray(0, 4).toString(), "RIFF");
    play.emit("exit", 0, null);
    assert.equal(fs.existsSync(wav), false);
  } finally {
    endCloud();
  }
});

test("Piper's own voice moves the reactor too: its samples are measured on their way to the speakers", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cunningclaw-voice-"));
  const model = path.join(dir, "fake.onnx");
  fs.writeFileSync(model, "");
  const levels: VoiceLevels[] = [];
  try {
    useEngine({ engine: "piper", detail: "fake", player: "paplay" });
    onLevels((b) => levels.push(b));
    await sample({ model, text: "Measured as it passes." });
    const [synth] = speakers();
    const rate = config.voice.piper.sampleRate;
    const pcm = Buffer.alloc(rate * 2);
    for (let i = 0; i < rate; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 15) * 8000), i * 2);
    synth.stdout.write(pcm.subarray(0, 12345));
    synth.stdout.write(pcm.subarray(12345));
    await tick(); await tick();
    const all = levels.flatMap((b) => b.levels);
    assert.equal(all.length, 25);
    assert.ok(all.every((v) => v > 0.5));
    assert.deepEqual(levels.map((b) => b.at), levels.map((_, i) => levels.slice(0, i).reduce((n, b) => n + b.levels.length, 0)), "each batch says where it starts");
  } finally {
    onLevels(null);
    cancel();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a machine with no voice of its own still speaks, and samples, with a chosen cloud voice", async () => {
  // Found driving a fresh install: speak() and sample() both gave up at
  // "no TTS engine found" before the cloud voice was ever asked.
  let calls = 0;
  useCloud((async () => { calls++; return new Response(cloudPcm()); }) as unknown as typeof fetch);
  resetVoiceDetectForTests({ engine: "none", detail: "nothing installed" });
  try {
    await sample({ text: "This is how I sound now." });
    await settleCloud();
    assert.equal(calls, 1);
    assert.equal(speakers().at(-1)!.cmd, "paplay");
    await speak("And a reply.");
    await settleCloud();
    assert.equal(calls, 2);
  } finally {
    endCloud();
  }
});

// --- The computer's own voices (Windows) -----------------------------------------

test("a chosen Windows voice is selected before he speaks, and a gone one falls back to the default", async () => {
  // Asked for 21 Dec 2026: on Windows he could only use the system default.
  useEngine({ engine: "sapi", detail: "Windows speech synthesis" });
  try {
    setSystemVoice("Microsoft Hazel Desktop");
    await speak("Good evening.");
    const script = speakers().at(-1)!.args.at(-1)!;
    assert.match(script, /try\{\$s\.SelectVoice\('Microsoft Hazel Desktop'\)\}catch\{\};/, "inside a try: a removed voice must not silence him");
    assert.ok(script.indexOf("SelectVoice") < script.indexOf("Speak("));
    setSystemVoice("");
    await speak("And the default.");
    assert.ok(!speakers().at(-1)!.args.at(-1)!.includes("SelectVoice"));
  } finally {
    setSystemVoice("");
    cancel();
  }
});

test("a voice name cannot carry PowerShell: anything but plain characters is refused", () => {
  setSystemVoice("Hazel'); Remove-Item C:\\ -Recurse; ('");
  assert.ok(!sapiScript("hi", "Hazel'); Remove-Item C:\\ -Recurse; ('", 0).includes("SelectVoice"));
  assert.ok(!sapiScript("hi", "$(calc)", 0).includes("SelectVoice"));
  assert.match(sapiScript("it's", "Microsoft George Desktop", 2), /SelectVoice\('Microsoft George Desktop'\).*\$s\.Rate=2;\$s\.Speak\('it''s'\)/);
  setSystemVoice("");
});

test("hearing a voice from the menu uses that voice, once, without choosing it", async () => {
  useEngine({ engine: "sapi", detail: "Windows speech synthesis" });
  try {
    await sample({ voiceName: "Microsoft Zira Desktop", text: "This is how I sound now." });
    assert.match(speakers().at(-1)!.args.at(-1)!, /SelectVoice\('Microsoft Zira Desktop'\)/);
    await speak("Then my usual voice.");
    assert.ok(!speakers().at(-1)!.args.at(-1)!.includes("SelectVoice"));
  } finally {
    cancel();
  }
});

test("the voice list is read from Windows, cleaned, and asked for once a minute", async () => {
  assert.deepEqual(parseSystemVoices("Microsoft Hazel Desktop|en-GB|Female\r\nMicrosoft David Desktop|en-US|Male\r\nbad;name|en-GB|Male\r\n\r\nMicrosoft Hazel Desktop|en-GB|Female\r\n"), [
    { name: "Microsoft Hazel Desktop", culture: "en-GB", gender: "Female" },
    { name: "Microsoft David Desktop", culture: "en-US", gender: "Male" },
  ]);
  forgetSystemVoicesForTests();
  setHostForTests("linux");
  assert.deepEqual(await listSystemVoices(async () => { throw new Error("not asked"); }), [], "only Windows is asked");
  setHostForTests("win32");
  let asked = 0;
  const run = async (script: string) => { asked++; assert.match(script, /GetInstalledVoices/); return "Microsoft George Desktop|en-GB|Male\r\n"; };
  try {
    assert.equal((await listSystemVoices(run, () => 1000))[0]!.name, "Microsoft George Desktop");
    await listSystemVoices(run, () => 30_000);
    assert.equal(asked, 1);
    forgetSystemVoicesForTests();
    assert.deepEqual(await listSystemVoices(async () => { throw new Error("no PowerShell"); }), [], "a failure is an empty list, not a crash");
  } finally {
    setHostForTests(null);
    forgetSystemVoicesForTests();
  }
});
