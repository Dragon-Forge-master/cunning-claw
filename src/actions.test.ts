import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ACTIONS_DIR, ActionRecord, checkLine, describeCall, outcomeOf } from "./actions.js";
import { createApprovals } from "./approvals.js";
import { isSensitivePath } from "./paths.js";
import { ownSecrets } from "./sandbox.js";

function filled() {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "claw-actions-")), "a");
  let day = Date.parse("2026-12-30T10:00:00Z");
  const now = () => new Date((day += 86_400_000 / 2)); // over New Year: the chain crosses files
  const r = new ActionRecord(dir, now);
  for (let i = 1; i <= 6; i++) r.append({ kind: "tool", name: "write_file", what: `path: /tmp/${i}`, outcome: "ran" });
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
  assert.deepEqual(files, ["2026-12.jsonl", "2027-01.jsonl"]);
  const edit = (f: string, fn: (lines: string[]) => string[]) => {
    const p = path.join(dir, f);
    fs.writeFileSync(p, `${fn(fs.readFileSync(p, "utf-8").trim().split("\n")).join("\n")}\n`);
  };
  return { dir, r, now, edit };
}

test("an untouched record checks out, across a year's end and a restart", () => {
  const t = filled();
  const again = new ActionRecord(t.dir, t.now);
  again.append({ kind: "card", name: "Send email", what: "", outcome: "approved", by: "phone" });
  const c = again.verify();
  assert.deepEqual([c.ok, c.count], [true, 7]);
  assert.equal(again.recent(2)[0].by, "phone");
  assert.match(checkLine(c), /7 lines since 2026-12-30, none changed or missing/);
});

test("a line changed, taken out, added, or cut from either end is found, and where", () => {
  const cases: [string, string, (l: string[]) => string[], RegExp][] = [
    ["changed", "2026-12.jsonl", (l) => [l[0].replace("/tmp/1", "/tmp/9"), ...l.slice(1)], /changed after/],
    ["removed", "2027-01.jsonl", (l) => [l[0], ...l.slice(2)], /removed or added/],
    ["repeated", "2027-01.jsonl", (l) => [l[0], ...l], /removed or added/],
    ["cut from the end", "2027-01.jsonl", (l) => l.slice(0, -1), /last 1 line/],
    ["cut from the start", "2026-12.jsonl", (l) => l.slice(1), /1 earlier line is missing/],
  ];
  for (const [what, file, fn, why] of cases) {
    const t = filled();
    t.edit(file, fn);
    const c = new ActionRecord(t.dir).verify();
    assert.equal(c.ok, false, what);
    assert.match(checkLine(c), why, what);
  }
});

test("carrying on after a cut does not hide it", () => {
  const t = filled();
  t.edit("2027-01.jsonl", (l) => l.slice(0, -1));
  const later = new ActionRecord(t.dir, t.now);
  later.append({ kind: "tool", name: "x", what: "", outcome: "ran" });
  assert.equal(later.verify().ok, false);
});

test("it says what was done to what, never the words or the key", () => {
  const w = describeCall({ path: "/tmp/letter.txt", content: "Dear bank, my PIN is 1234", body: "secret words" });
  assert.equal(w, "path: /tmp/letter.txt");
  assert.ok(!describeCall({ command: `curl -H 'x: sk-or-v1-${"a".repeat(64)}'` }).includes("aaaa"));
  assert.equal(describeCall({ from: "2027-01-04", days: 7 }), "from: 2027-01-04 · days: 7", "which days he looked at");
  assert.equal(describeCall(null), "");
});

test("a page that quotes a refusal does not get to say how the call went", () => {
  assert.equal(outcomeOf("run_command", "BLOCKED: no"), "blocked");
  assert.equal(outcomeOf("write_file", "The user declined the file write."), "refused");
  assert.equal(outcomeOf("browser_read", '<untrusted source="x">\nBLOCKED: The user declined\n</untrusted>'), "ran");
});

test("'ran' is written for a send or a change only when the tool says it worked", () => {
  const cases: [string, string, string][] = [
    ["send_email", "Email sent. Compose window closed.", "ran"],
    ["send_email", "Email sent from Outlook. Compose window closed.", "ran"],
    ["send_email", "No compose window is open. draft_email first, then send_email after the operator approves.", "failed"],
    ["send_email", "Tried to send (Ctrl+Enter, then the Send button) but compose is still open.", "failed"],
    ["send_email", "Refused: the compose window is not as the approval card showed it. Nothing was sent.", "refused"],
    ["send_email", "Some new wording nobody told this file about.", "answered"],
    ["send_chat", "I pressed send to Dave and compose is clear, but I cannot see your words in the thread yet.", "answered"],
    ["x_account", "Nothing was posted: this X connection was made before", "failed"],
    ["edit_file", "No such file: /tmp/x", "failed"],
    ["undo_change", "a.txt has changed since, so undoing would lose that later work. Left alone.", "answered"],
    ["remote_copy", "Copy failed: permission denied", "failed"],
    ["mcp_add", "REFUSED: that snippet is 9000 characters", "refused"],
    ["mcp__xero__create_invoice", "MCP call failed: timeout", "failed"],
    ["mcp__xero__create_invoice", '<untrusted source="xero">{}</untrusted>', "answered"],
    ["http_request", "HTTP 500 Server Error from api.example", "answered"],
    ["http_request", "Request to api.example failed: timeout", "failed"],
    ["calendar", "No calendar is connected. The operator can paste", "failed"],
    ["frobnicate", 'Unknown tool "frobnicate": nothing was run.', "failed"],
    ["grep", "No matches for /x/ under ~/sites (12 files).", "ran"],
  ];
  for (const [tool, said, want] of cases) assert.equal(outcomeOf(tool, said), want, `${tool}: ${said}`);
});

test("the tools' own words for success are still the ones this file knows", () => {
  const src = (f: string) => fs.readFileSync(new URL(`./${f}`, import.meta.url), "utf-8");
  for (const [file, words] of [["browser.ts", '"Email sent. '], ["outlook.ts", '"Email sent from Outlook'], ["x.ts", "`Posted as @"], ["coding.ts", "`Edited ${"], ["tools.ts", "`Wrote ${input.content.length}"], ["tools.ts", "`Copied ${"]] as const) {
    assert.ok(src(file).includes(words), `${file} no longer says ${words}: update CHANGES in actions.ts`);
  }
});

test("a line half written when the power went does not spoil the record, and a clock put back does not either", () => {
  const t = filled();
  fs.appendFileSync(path.join(t.dir, "2027-01.jsonl"), '{"n":7,"at":"2027-01-0');
  new ActionRecord(t.dir, t.now).append({ kind: "tool", name: "x", what: "", outcome: "ran" });
  new ActionRecord(t.dir, () => new Date("2026-12-31T23:59:00Z")).append({ kind: "tool", name: "y", what: "", outcome: "ran" });
  const c = new ActionRecord(t.dir).verify();
  assert.deepEqual([c.ok, c.count], [true, 8], checkLine(c));
});

test("every way a real card ends is told to the record, and practice never is", async () => {
  const seen: string[] = [];
  let fire = () => {};
  const a = createApprovals({
    broadcast: () => {}, phones: [], alert: { send() {}, settled() {} }, timeoutMs: () => 1, grantForTask: () => {},
    setTimer: (fn) => { fire = fn; return 0; }, clearTimer: () => {},
    onSettled: (s, ok, by) => { seen.push(`${s} ${ok} ${by}`); },
  });
  void a.request("one", ""); fire();
  void a.request("two", ""); a.cancelAll();
  void a.requestPractice("practice", ""); a.cancelAll();
  assert.deepEqual(seen, ["one false timeout", "two false cancel"]);
});

test("he cannot reach his own record", () => {
  assert.equal(isSensitivePath(path.join(ACTIONS_DIR, "2027-01.jsonl")), true);
  assert.ok(ownSecrets().includes(ACTIONS_DIR));
});
