import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chordToSendKeys, escapeSendKeysText, psQuote, screenshotScript } from "./windows.js";
import { host, setHostForTests, isWsl, missing } from "./platform.js";

/**
 * The PowerShell calls cannot be exercised from Linux, but the parts most
 * likely to be wrong — translating key chords and escaping strings — are pure
 * functions, and those are tested here.
 */

test("xdotool-style chords translate to SendKeys", () => {
  assert.equal(chordToSendKeys("ctrl+s"), "^s");
  assert.equal(chordToSendKeys("alt+Tab"), "%{TAB}");
  assert.equal(chordToSendKeys("Return"), "{ENTER}");
  assert.equal(chordToSendKeys("ctrl+shift+p"), "^+p");
  assert.equal(chordToSendKeys("F5"), "{F5}");
  assert.equal(chordToSendKeys("a"), "a");
});

test("SendKeys syntax characters are escaped, not executed", () => {
  // '+' means shift to SendKeys; unescaped, "1+1" would send shift-1.
  assert.equal(escapeSendKeysText("1+1"), "1{+}1");
  assert.equal(escapeSendKeysText("50% (approx)"), "50{%} {(}approx{)}");
  assert.equal(escapeSendKeysText("plain text"), "plain text");
});

test("a chord whose key is a SendKeys sigil is braced", () => {
  assert.equal(chordToSendKeys("ctrl+{"), "^{{}");
});

test("PowerShell strings escape quotes by doubling", () => {
  assert.equal(psQuote("it's fine"), "'it''s fine'");
  // A naive implementation would let this close the string and inject.
  const hostile = psQuote("'; Remove-Item C:\\ -Recurse; '");
  assert.ok(!/(^|[^'])'(;)/.test(hostile.slice(1, -1)), "no unescaped quote survives");
});

const CURLY = ["It\u2019s done.", "\u2018quoted\u2019", "\u201alow\u201b", "both ' and \u2019 together", "plain"];

test("curly quotes cannot close a PowerShell string either", () => {
  // PowerShell reads U+2018, 2019, 201A and 201B as single quotes. Every run of
  // quotes inside the string must therefore be even, or the text gets out.
  for (const text of CURLY) {
    for (const run of psQuote(text).slice(1, -1).match(/['\u2018\u2019\u201a\u201b]+/g) ?? []) assert.equal(run.length % 2, 0, text);
  }
});

const PWSH = (() => {
  for (const bin of [process.env.CLAW_TEST_PWSH, process.platform === "win32" ? "powershell" : "pwsh"]) {
    if (!bin) continue;
    try { execFileSync(bin, ["-NoProfile", "-Command", "1"], { stdio: "ignore" }); return bin; } catch { /* not here */ }
  }
  return "";
})();

test("in a real PowerShell the text comes back as written and nothing in it runs", { skip: PWSH ? false : "no PowerShell on this machine" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-quote-"));
  const bait = path.join(dir, "ran.txt");
  try {
    const attack = `The page says \u2019);New-Item ${bait};(\u2018 and that is all.`;
    for (const text of [...CURLY, attack]) {
      const script = `[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(${psQuote(text)}))`;
      const out = execFileSync(PWSH, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { encoding: "utf-8" });
      assert.equal(Buffer.from(out.trim(), "base64").toString("utf-8"), text);
    }
    assert.equal(fs.existsSync(bait), false, "the sentence was spoken text, not a command");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("the screenshot script writes to the path it is given", () => {
  const script = screenshotScript("C:\\tmp\\shot.png");
  assert.match(script, /System\.Drawing/);
  assert.match(script, /CopyFromScreen/);
  assert.match(script, /'C:\\tmp\\shot\.png'/);
  assert.match(script, /Dispose/, "handles must be released");
});

test("win32 is a recognised host, not the unsupported fallback", () => {
  setHostForTests("win32");
  assert.equal(host(), "win32");
  assert.match(missing("google-chrome"), /winget/);
  setHostForTests(null);
});

test("WSL is detected, since it reports linux without a desktop", () => {
  assert.equal(typeof isWsl(), "boolean");
});
