import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { UndoStore } from "./undo.js";

const fresh = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-undo-"));
  return { dir, store: path.join(dir, "store"), file: (n: string) => path.join(dir, n) };
};

/** A write the way the tools make one: hold, write, keep. */
function write(u: UndoStore, file: string, body: string | Buffer): string {
  const held = u.hold(file);
  fs.writeFileSync(file, body);
  const kept = u.keep(held);
  assert.ok(kept, "the write was kept");
  return kept.id;
}

test("an overwritten file comes back byte for byte, pictures included, even after a restart", () => {
  const t = fresh();
  const before = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff, 0xfe, 0x0a]);
  fs.writeFileSync(t.file("logo.png"), before);
  const id = write(new UndoStore(t.store), t.file("logo.png"), "oops");
  const later = new UndoStore(t.store); // another process, another day
  const out = later.undo(id);
  assert.equal(out.ok, true, out.message);
  assert.deepEqual(fs.readFileSync(t.file("logo.png")), before);
});

test("undoing a file he made takes it away; undoing that puts it back", () => {
  const t = fresh();
  const u = new UndoStore(t.store);
  const out = u.undo(write(u, t.file("new.txt"), "hello"));
  assert.ok(out.ok);
  assert.equal(fs.existsSync(t.file("new.txt")), false);
  assert.ok(out.redo, "an undo can itself be undone");
  assert.ok(u.undo(out.redo).ok);
  assert.equal(fs.readFileSync(t.file("new.txt"), "utf-8"), "hello");
});

test("a file changed since is left alone: the operator's own work is never undone with his", () => {
  const t = fresh();
  fs.writeFileSync(t.file("a.txt"), "one");
  const u = new UndoStore(t.store);
  const id = write(u, t.file("a.txt"), "two");
  fs.writeFileSync(t.file("a.txt"), "two, and an hour of typing");
  const out = u.undo(id);
  assert.equal(out.ok, false);
  assert.match(out.message, /changed since/);
  assert.equal(fs.readFileSync(t.file("a.txt"), "utf-8"), "two, and an hour of typing");
});

test("three writes in a row undo one at a time, newest first", () => {
  const t = fresh();
  fs.writeFileSync(t.file("a.txt"), "0");
  const u = new UndoStore(t.store);
  const ids = ["1", "2", "3"].map((b) => write(u, t.file("a.txt"), b));
  assert.equal(u.undo(ids[0]).ok, false, "the oldest cannot jump the queue");
  for (const [id, want] of [[ids[2], "2"], [ids[1], "1"], [ids[0], "0"]] as const) {
    assert.ok(u.undo(id).ok);
    assert.equal(fs.readFileSync(t.file("a.txt"), "utf-8"), want);
  }
  assert.equal(u.undo(ids[0]).ok, false, "and each only once");
});

test("a deleted file is brought back", () => {
  const t = fresh();
  fs.writeFileSync(t.file("a.txt"), "keep me");
  const u = new UndoStore(t.store);
  const id = write(u, t.file("a.txt"), "x");
  fs.rmSync(t.file("a.txt"));
  assert.ok(u.undo(id).ok);
  assert.equal(fs.readFileSync(t.file("a.txt"), "utf-8"), "keep me");
});

test("a link put in the file's place is not followed", { skip: process.platform === "win32" }, () => {
  const t = fresh();
  fs.writeFileSync(t.file("a.txt"), "old");
  fs.writeFileSync(t.file("private"), "new");
  const u = new UndoStore(t.store);
  const id = write(u, t.file("a.txt"), "new");
  fs.rmSync(t.file("a.txt"));
  fs.symlinkSync(t.file("private"), t.file("a.txt"));
  assert.equal(u.undo(id).ok, false);
  assert.equal(fs.readFileSync(t.file("private"), "utf-8"), "new", "what it points at is untouched");
});

test("the store is private, keeps no more than its limits, and says when a file was too big to keep", () => {
  const t = fresh();
  const u = new UndoStore(t.store, { maxEntries: 3, maxFileBytes: 100, maxTotalBytes: 1000 });
  fs.writeFileSync(t.file("a.txt"), "0");
  const ids = ["1", "2", "3", "4", "5"].map((b) => write(u, t.file("a.txt"), b));
  assert.deepEqual(u.list().map((e) => e.id), ids.slice(-3).reverse());
  const blobs = fs.readdirSync(t.store).filter((f) => f.endsWith(".before"));
  assert.equal(blobs.length, 3, "a dropped entry takes its copy with it");
  if (process.platform !== "win32") {
    for (const f of fs.readdirSync(t.store)) assert.equal(fs.statSync(path.join(t.store, f)).mode & 0o077, 0, f);
  }
  fs.writeFileSync(t.file("big.bin"), Buffer.alloc(101));
  const held = u.hold(t.file("big.bin"));
  fs.writeFileSync(t.file("big.bin"), "small");
  assert.equal(u.keep(held), null, "not offered, so no button that cannot work");
});

test("an entry that names a file outside the store cannot be read back through it", () => {
  const t = fresh();
  const u = new UndoStore(t.store);
  for (const id of ["../../etc/passwd", "", "nope"]) assert.equal(u.undo(id).ok, false);
});

test("an undo that worked says so even when the list cannot be written afterwards", () => {
  const t = fresh();
  fs.writeFileSync(t.file("a.txt"), "old");
  const u = new UndoStore(t.store);
  const id = write(u, t.file("a.txt"), "new");
  fs.mkdirSync(path.join(t.store, "index.json.tmp")); // the write of the list now fails
  const out = u.undo(id);
  assert.equal(fs.readFileSync(t.file("a.txt"), "utf-8"), "old");
  assert.equal(out.ok, true, "not 'nothing was undone'");
  assert.equal(out.ok && out.redo, null);
});

test("a script brought back can still be run", { skip: process.platform === "win32" }, () => {
  const t = fresh();
  fs.writeFileSync(t.file("go.sh"), "one", { mode: 0o755 });
  const u = new UndoStore(t.store);
  const id = write(u, t.file("go.sh"), "two");
  fs.rmSync(t.file("go.sh"));
  assert.ok(u.undo(id).ok);
  assert.equal(fs.statSync(t.file("go.sh")).mode & 0o777, 0o755);
});
