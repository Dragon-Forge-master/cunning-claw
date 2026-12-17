import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPtt, pttCommand, RECORDERS, type PttDeps, type PttState } from "./ptt.js";

/** A stand-in recorder: writes a clip when told to stop, as pw-record finishes its WAV on SIGINT. */
function rig(over: Partial<PttDeps> & { clip?: Buffer; heard?: { text: string; silent: boolean }; noRecorder?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ptt-"));
  const spawned: { bin: string; args: string[] }[] = [];
  const signals: string[] = [];
  const sent: string[] = [];
  const notes: { state: PttState; message?: string }[] = [];
  const cues: string[] = [];
  const heardClips: Buffer[] = [];
  const timers: (() => void)[] = [];
  const clip = over.clip ?? Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4000)]);
  const deps: PttDeps = {
    findRecorder: async () => (over.noRecorder ? null : RECORDERS[0]),
    spawn: (bin, args) => {
      spawned.push({ bin, args });
      const child: any = new EventEmitter();
      child.exitCode = null;
      child.kill = (sig: string) => {
        signals.push(sig);
        if (sig === "SIGINT") { fs.writeFileSync(args[args.length - 1], clip); child.exitCode = 0; child.emit("exit", 0); }
        return true;
      };
      return child;
    },
    dir,
    hear: async (wav) => { heardClips.push(wav); return over.heard ?? { text: "What's on my calendar today?", silent: false }; },
    send: (t) => sent.push(t),
    notify: (state, message) => notes.push({ state, message }),
    cue: (w) => cues.push(w),
    setTimer: (fn) => { timers.push(fn); return timers.length; },
    clearTimer: () => {},
    ...over,
  };
  return { ptt: createPtt(deps), dir, spawned, signals, sent, notes, cues, heardClips, timers, clip };
}

test("ptt: first press records with fixed arguments into its own folder; second press stops it cleanly, hears it, sends the words, and deletes the clip", async () => {
  const r = rig();
  const started = await r.ptt.toggle();
  assert.equal(started.state, "recording");
  assert.equal(r.spawned[0].bin, "pw-record");
  const file = r.spawned[0].args.at(-1)!;
  assert.deepEqual(r.spawned[0].args.slice(0, -1), ["--rate", "16000", "--channels", "1", "--format", "s16"], "16 kHz mono, what whisper wants");
  assert.equal(path.dirname(file), r.dir);
  assert.deepEqual(r.cues, ["start"], "a sound says it is listening");
  const stopped = await r.ptt.toggle();
  assert.deepEqual(r.signals[0], "SIGINT", "SIGINT, so the recorder finishes the WAV header");
  assert.equal(r.heardClips[0].equals(r.clip), true);
  assert.deepEqual(r.sent, ["What's on my calendar today?"]);
  assert.equal(stopped.state, "idle");
  assert.deepEqual(r.cues, ["start", "stop"]);
  assert.equal(fs.existsSync(file), false, "the clip is deleted once heard");
  assert.equal(r.ptt.state(), "idle");
});

test("ptt: it stops by itself after the time limit, so it cannot go on listening by accident", async () => {
  const r = rig();
  await r.ptt.toggle();
  assert.equal(r.timers.length >= 1, true);
  r.timers[0]();   // the minute is up
  await new Promise((res) => setImmediate(res));
  await new Promise((res) => setImmediate(res));
  assert.deepEqual(r.signals, ["SIGINT"]);
  assert.deepEqual(r.sent, ["What's on my calendar today?"]);
});

test("ptt: silence, an empty clip and a missing recorder send nothing and say why; a press while it is still hearing is ignored", async () => {
  const quiet = rig({ heard: { text: "", silent: true } });
  await quiet.ptt.toggle();
  await quiet.ptt.toggle();
  assert.deepEqual(quiet.sent, []);
  assert.match(quiet.notes.at(-1)!.message!, /silence\. Nothing was sent/);

  const empty = rig({ clip: Buffer.alloc(10) });
  await empty.ptt.toggle();
  await empty.ptt.toggle();
  assert.deepEqual(empty.heardClips, [], "an empty clip is not sent to whisper");
  assert.match(empty.notes.at(-1)!.message!, /microphone/);

  const none = rig({ noRecorder: true });
  const out = await none.ptt.toggle();
  assert.equal(out.ok, false);
  assert.match(out.message, /pipewire-bin.*alsa-utils/);
  assert.deepEqual(none.spawned, []);

  let release!: () => void;
  const slow = rig({ hear: () => new Promise((res) => { release = () => res({ text: "hello", silent: false }); }) });
  await slow.ptt.toggle();
  const stopping = slow.ptt.toggle();
  await new Promise((res) => setImmediate(res));
  assert.equal(slow.ptt.state(), "hearing");
  assert.match((await slow.ptt.toggle()).message, /still working out the last one/);
  assert.equal(slow.spawned.length, 1, "no second recording over the first");
  release();
  await stopping;
  assert.deepEqual(slow.sent, ["hello"]);
});

test("ptt: the hotkey's command names node, the script and the claw's folder by absolute path, quoted for a shell", () => {
  assert.equal(
    pttCommand("/usr/bin/node", "/home/chris/cunning-claw", "/home/chris/cunning-claw", 3900),
    "'/usr/bin/node' '/home/chris/cunning-claw/bin/ptt.mjs' '/home/chris/cunning-claw' 3900",
  );
  assert.equal(pttCommand("/n", "/r", "/home/o'brien/claw", 3900), "'/n' '/r/bin/ptt.mjs' '/home/o'\\''brien/claw' 3900");
});

test("ptt looks: the window in front is photographed the moment the hotkey is pressed, before recording, and goes with the words as an attachment", async () => {
  const order: string[] = [];
  const sentPairs: [string, string][] = [];
  const r = rig({
    look: async () => { order.push("look"); return { ok: true, file: "/home/chris/Documents/CunningClaw/uploads/screen-1.png" }; },
    send: (message, spoken) => sentPairs.push([message, spoken]),
  });
  const realSpawn = r.ptt;
  await realSpawn.toggle();
  order.push(`spawn:${r.spawned.length}`);
  assert.deepEqual(order, ["look", "spawn:1"], "the picture is asked for before anything else happens");
  await r.ptt.toggle();
  assert.deepEqual(sentPairs, [[
    "[picture attached: /home/chris/Documents/CunningClaw/uploads/screen-1.png — the window in front of me when I spoke; look at it with read_file] What's on my calendar today?",
    "What's on my calendar today?",
  ]]);
});

test("ptt looks: a failed capture sends the words alone and says so; switched off, nothing is photographed; a window's title never enters the message", async () => {
  const sent: string[] = [];
  const failed = rig({ look: async () => ({ ok: false, error: "no working screenshot tool" }), send: (m) => sent.push(m) });
  await failed.ptt.toggle();
  await failed.ptt.toggle();
  assert.deepEqual(sent, ["What's on my calendar today?"]);
  assert.ok(failed.notes.some((n) => /could not see the screen this time \(no working screenshot tool\); sending your words alone/.test(n.message ?? "")));

  const off: string[] = [];
  const r = rig({ look: async () => null, send: (m) => off.push(m) });
  await r.ptt.toggle();
  await r.ptt.toggle();
  assert.deepEqual(off, ["What's on my calendar today?"]);

  // The capture reports a file and nothing else: there is no field through
  // which a page's title (which the page chooses) could reach the message.
  const src = fs.readFileSync(new URL("./ptt.ts", import.meta.url), "utf-8");
  assert.doesNotMatch(src, /seen\??\.title/);
});

test("the floating window's command opens the compact view as an app window on this claw's port", async () => {
  const { floatCommand } = await import("./ptt.js");
  assert.equal(floatCommand("google-chrome", 3900), "google-chrome --app=http://127.0.0.1:3900/?compact --window-size=460,780");
});

test("ptt selection: highlighted text rides as a file the claw reads, never inside the operator's words, with the clipboard as the way back", async () => {
  const sent: string[] = [];
  const r = rig({
    selected: async () => ({ file: "/home/chris/Documents/CunningClaw/uploads/selected-text.txt", cut: false }),
    look: async () => ({ ok: true, file: "/home/chris/Documents/CunningClaw/uploads/screen-1.png" }),
    heard: { text: "Make this more polite.", silent: false },
    send: (m) => sent.push(m),
  });
  await r.ptt.toggle();
  await r.ptt.toggle();
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^\[picture attached: .*screen-1\.png[^\]]*\] \[text highlighted on my screen when I spoke is in .*selected-text\.txt — read it with read_file/);
  assert.match(sent[0], /it may be from earlier, so ignore it otherwise/);
  assert.match(sent[0], /put the new version on the clipboard with the clipboard tool and tell me to paste it\] Make this more polite\.$/);
  // Nothing highlighted: no mention of a selection at all.
  const plain: string[] = [];
  const none = rig({ selected: async () => null, send: (m) => plain.push(m) });
  await none.ptt.toggle();
  await none.ptt.toggle();
  assert.deepEqual(plain, ["What's on my calendar today?"]);
});

test("ptt interrupts: the hotkey hushes him before a sound is recorded, and words spoken over a job stop the job before they are sent", async () => {
  const order: string[] = [];
  const r = rig({ hush: () => order.push("hush"), interrupt: (spoken) => order.push(`interrupt:${spoken}`), send: (t) => order.push(`send:${t}`) });
  const spawn0 = r.spawned.length;
  await r.ptt.toggle();
  assert.deepEqual(order, ["hush"], "quiet the moment the key is pressed");
  assert.equal(r.spawned.length, spawn0 + 1, "and then the recorder starts");
  await r.ptt.toggle();
  assert.deepEqual(order, ["hush", "interrupt:What's on my calendar today?", "send:What's on my calendar today?"], "the job is stopped first, so the words are not refused as 'still working'");

  // Nothing said, nothing interrupted: a slip of the hotkey must not cost a long job.
  for (const over of [{ heard: { text: "", silent: true } }, { clip: Buffer.alloc(10) }]) {
    const stopped: string[] = [];
    const q = rig({ ...over, interrupt: (s) => stopped.push(s) });
    await q.ptt.toggle();
    await q.ptt.toggle();
    assert.deepEqual(stopped, [], "silence or an empty clip stops nothing");
    assert.deepEqual(q.sent, []);
  }

  // A hush or an interrupt that throws does not lose the recording or the words.
  const rough = rig({ hush: () => { throw new Error("no speaker"); }, interrupt: () => { throw new Error("nothing running"); } });
  await rough.ptt.toggle();
  await rough.ptt.toggle();
  assert.deepEqual(rough.sent, ["What's on my calendar today?"]);
});
