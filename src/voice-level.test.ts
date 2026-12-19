import test from "node:test";
import assert from "node:assert/strict";
import { createMeter, levelsOf, LEVEL_HZ } from "./voice-level.js";

/** A tone at a given peak, as s16le mono. */
function tone(seconds: number, rate: number, peak: number): Buffer {
  const n = Math.round(seconds * rate);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((i / rate) * 2 * Math.PI * 220) * peak), i * 2);
  return buf;
}

test("one value for every 40 ms of sound, loud above quiet above silence", () => {
  const rate = 22050;
  const levels = levelsOf(Buffer.concat([tone(1, rate, 9000), tone(1, rate, 900), Buffer.alloc(rate * 2)]), rate);
  assert.equal(levels.length, 3 * LEVEL_HZ);
  const loud = levels[10], quiet = levels[35], silent = levels[60];
  assert.ok(loud > 0.8 && loud <= 1, `loud ${loud}`);
  assert.ok(quiet > 0.15 && quiet < loud / 2, `quiet ${quiet}`);
  assert.equal(silent, 0);
});

test("the values do not depend on how the stream was cut up", () => {
  // Piper and the network hand over audio in whatever pieces they like —
  // including pieces that end half-way through a sample.
  const rate = 16000;
  const pcm = Buffer.concat([tone(0.7, rate, 5000), tone(0.5, rate, 12000)]);
  const whole = levelsOf(pcm, rate);
  for (const size of [1, 7, 333, 4097]) {
    const meter = createMeter(rate);
    const got: number[] = [];
    for (let i = 0; i < pcm.length; i += size) got.push(...meter.push(pcm.subarray(i, i + size)));
    got.push(...meter.flush());
    assert.deepEqual(got, whole, `chunks of ${size}`);
  }
});

test("only loudness comes out: numbers from 0 to 1, two decimals, nothing to replay", () => {
  const levels = levelsOf(tone(2, 24000, 32767), 24000);
  assert.ok(levels.every((v) => v >= 0 && v <= 1 && Math.round(v * 100) === v * 100));
  assert.equal(levels.length, 2 * LEVEL_HZ);
});

test("a clip shorter than a window still shows, and an empty one shows nothing", () => {
  assert.equal(levelsOf(tone(0.02, 22050, 8000), 22050).length, 1);
  assert.deepEqual(levelsOf(Buffer.alloc(0), 22050), []);
});
