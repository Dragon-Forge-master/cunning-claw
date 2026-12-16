import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { attachScreen, screenName } from "./screen-attach.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "claw-screen-"));
const writes = (bytes: number) => async (dir: string, name: string) => {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, Buffer.alloc(bytes, 7));
  return { ok: true as const, file };
};

test("screen-attach: the name is the time, to the second, and nothing else", () => {
  assert.equal(screenName(new Date(2026, 11, 16, 9, 5, 3)), "screen-20261216-090503.png");
});

test("screen-attach: a picture comes back with its path and its bytes for the preview", async () => {
  const dir = tmp();
  const got = await attachScreen({ capture: writes(2048), dir, max: 5000, now: () => new Date(2026, 0, 2, 3, 4, 5) });
  assert.ok(got.ok);
  assert.equal(got.path, path.join(dir, "screen-20260102-030405.png"));
  assert.equal(got.bytes, 2048);
  assert.equal(Buffer.from(got.data, "base64").length, 2048);
});

test("screen-attach: a picture too big for him to look at is refused and not left behind", async () => {
  const dir = tmp();
  const got = await attachScreen({ capture: writes(6000), dir, max: 5000 });
  assert.equal(got.ok, false);
  assert.match((got as { error: string }).error, /more than he can look at/);
  assert.deepEqual(fs.readdirSync(dir), [], "the oversized picture is deleted, not left in uploads");
});

test("screen-attach: a desktop that will not give a picture says why", async () => {
  const got = await attachScreen({ capture: async () => ({ ok: false, error: "no screenshot tool" }), dir: tmp(), max: 5000 });
  assert.deepEqual(got, { ok: false, error: "No picture of the screen: no screenshot tool" });
});
