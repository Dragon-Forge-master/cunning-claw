import test from "node:test";
import assert from "node:assert/strict";
import { makeDiff } from "./filewatch.js";

const page = (extra: { rule?: boolean; logo?: boolean } = {}) => [
  "<style>",
  "  header {",
  "    margin-bottom: 3rem;",
  ...(extra.rule ? ["    text-align: center;"] : []),
  "  }",
  ...Array.from({ length: 90 }, (_, i) => `  .rule-${i} { color: red; }`),
  "</style>",
  "<header>",
  '  <div class="badge">Dragon Forge Doctrine</div>',
  ...(extra.logo ? ['  <div class="logo-lockup">', '    <svg width="120" height="120"></svg>', "  </div>"] : []),
  "  <h1>The Local Edge</h1>",
  "</header>",
].join("\n");

test("two small edits far apart are shown as two small edits, not as the file rewritten", () => {
  // Found 19 Dec: a rule added near the top and a logo further down were
  // shown as "+104 −94" with every line between removed and added back.
  const d = makeDiff(page(), page({ rule: true, logo: true }));
  assert.equal(d.added, 4);
  assert.equal(d.removed, 0);
  assert.ok(d.diff.includes("+     text-align: center;"));
  assert.ok(d.diff.includes('+   <div class="logo-lockup">'));
  assert.ok(!d.diff.includes(".rule-40"), "the ninety untouched lines between them are not in the view");
  assert.equal((d.diff.match(/^@@ line \d+ @@$/gm) ?? []).length, 2, "one heading for each place that changed");
  assert.ok(d.diff.split("\n").length < 20);
});

test("a changed line is one out and one in, with the lines around it for bearings", () => {
  const d = makeDiff("a\nb\nc\nd\ne\nf\ng", "a\nb\nc\nD\ne\nf\ng");
  assert.equal(d.added, 1);
  assert.equal(d.removed, 1);
  assert.equal(d.diff, ["@@ line 2 @@", "  b", "  c", "- d", "+ D", "  e", "  f"].join("\n"));
});

test("a new file is all additions, an emptied one all removals, and no change is nothing", () => {
  assert.deepEqual(makeDiff("", "one\ntwo"), { diff: "- \n+ one\n+ two", added: 2, removed: 1 });
  assert.equal(makeDiff("one\ntwo", "one\ntwo").diff, "");
  assert.equal(makeDiff("one\ntwo", "one\ntwo").added + makeDiff("one\ntwo", "one\ntwo").removed, 0);
});

test("a file too big to compare line by line still shows the change, coarsely", () => {
  const big = Array.from({ length: 2600 }, (_, i) => `line ${i}`);
  const changed = big.map((l, i) => (i % 2 ? l : `${l}!`));
  const d = makeDiff(big.join("\n"), changed.join("\n"));
  assert.ok(d.added >= 1300 && d.removed >= 1300);
  assert.ok(d.diff.length <= 6000, "and the view stays a view");
});

test("writing over a file that was there is a change, not a new file", async () => {
  const { record, snapshot } = await import("./filewatch.js");
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "claw-fw-")), "a.txt");
  fs.writeFileSync(f, "one");
  const before = snapshot(f);
  fs.writeFileSync(f, "two");
  assert.equal(record(f, "write", before)?.action, "edit");
});
