import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { privateTmp } from "./private-tmp.js";

const base = () => fs.mkdtempSync(path.join(os.tmpdir(), "claw-ptmp-test-"));
const posix = process.platform !== "win32";

test("privateTmp: a new folder is closed to every other account", { skip: !posix }, () => {
  const b = base();
  const dir = privateTmp("shots", b);
  assert.equal(dir, path.join(b, "shots"));
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
});

test("privateTmp: a folder of ours left open by an older version is closed, and kept", { skip: !posix }, () => {
  const b = base();
  fs.mkdirSync(path.join(b, "shots"), { mode: 0o755 });
  fs.chmodSync(path.join(b, "shots"), 0o755);
  const dir = privateTmp("shots", b);
  assert.equal(dir, path.join(b, "shots"));
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
});

test("privateTmp: a link planted under the name is never written through", { skip: !posix }, () => {
  const b = base();
  const victim = path.join(b, "victim");
  fs.mkdirSync(victim);
  fs.symlinkSync(victim, path.join(b, "shots"));
  const dir = privateTmp("shots", b);
  assert.notEqual(dir, path.join(b, "shots"));
  assert.notEqual(fs.realpathSync(dir), fs.realpathSync(victim));
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  fs.writeFileSync(path.join(dir, "raw.png"), "x");
  assert.deepEqual(fs.readdirSync(victim), [], "nothing landed where the link pointed");
});

test("privateTmp: a file under the name is stepped round too", () => {
  const b = base();
  fs.writeFileSync(path.join(b, "shots"), "not a folder");
  const dir = privateTmp("shots", b);
  assert.ok(fs.statSync(dir).isDirectory());
  assert.notEqual(dir, path.join(b, "shots"));
});
