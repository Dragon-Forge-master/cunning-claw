import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  DEFAULT_HIDDEN,
  bwrapArgs,
  dotEnvNames,
  sandboxEnv,
  sessionSockets,
  decide,
  detectEngine,
  explainSandboxFailure,
  isLauncher,
  normalisePath,
  planHidden,
  planWrites,
  protectedFor,
  sandboxDoctor,
  sandboxSettings,
  sbplProfile,
  tooBroad,
  type DetectDeps,
  type Detection,
  type WriteSet,
} from "./sandbox.js";

const execFileAsync = promisify(execFile);
const HOME = "/home/owner";
const identity = (p: string) => p;

function writes(over: Partial<WriteSet> = {}): WriteSet {
  return { writable: ["/tmp", "/home/owner/proj"], readOnly: [], skipped: [], cwdNote: "", ...over };
}
const BWRAP: Detection = { engine: "bwrap", why: "", fix: "" };
const NONE: Detection = { engine: null, why: "bubblewrap is not installed", fix: "sudo apt install bubblewrap" };

test("a path with anything that could close a quote never reaches a bind", () => {
  for (const bad of ["~/sites/$(rm -rf ~)", '/tmp/a"b', "/tmp/a\\b", "/tmp/a\nb", "/tmp/`x`", "/tmp/a;b", "/tmp/*", "/tmp/café"]) {
    assert.ok("why" in normalisePath(bad, HOME), `refused: ${JSON.stringify(bad)}`);
  }
  assert.ok("why" in normalisePath("sites", HOME), "relative paths are refused, not resolved against wherever we are");
  assert.deepEqual(normalisePath("~/sites", HOME), { path: "/home/owner/sites" });
  assert.deepEqual(normalisePath("/home/owner/a/../b", HOME), { path: "/home/owner/b" });
});

test("nothing as wide as home, its parents or a system folder can be made writable", () => {
  assert.ok(tooBroad("/", HOME));
  assert.ok(tooBroad(HOME, HOME));
  assert.ok(tooBroad("/home", HOME));
  assert.ok(tooBroad("/etc/cron.d", HOME));
  assert.ok(tooBroad("/usr/local/bin", HOME));
  assert.equal(tooBroad("/home/owner/sites", HOME), null);
  assert.equal(tooBroad("/srv/www", HOME), null);
});

test("the working folder is writable only when it is an ordinary folder under home", () => {
  const plan = (cwd: string, configured: string[] = []) =>
    planWrites({ cwd, configured, home: HOME, tmpDirs: ["/tmp"], protectedPaths: [], real: identity });
  assert.ok(plan("/home/owner/proj").writable.includes("/home/owner/proj"));
  assert.equal(plan("/home/owner/proj").cwdNote, "");
  // The model picks cwd; cwd must never be how ~, a dotdir or /etc becomes writable.
  for (const cwd of [HOME, "/home/owner/.config/autostart", "/etc", "/opt/thing", "/"]) {
    const w = plan(cwd);
    assert.ok(!w.writable.includes(cwd), `${cwd} stays read-only`);
    assert.notEqual(w.cwdNote, "", `${cwd} says why`);
  }
  // Inside a configured folder needs no bind of its own.
  assert.deepEqual(plan("/home/owner/sites/garage", ["~/sites"]).writable, ["/tmp", "/home/owner/sites"]);
});

test("configured folders are realpath'd, so a symlink cannot smuggle / in", () => {
  const real = (p: string) => (p === "/home/owner/sites" ? "/" : p === "/home/owner/gone" ? null : p);
  const w = planWrites({
    cwd: "/tmp", configured: ["~/sites", "~", "~/gone", "~/ok", "bad$name"], home: HOME,
    tmpDirs: ["/tmp"], protectedPaths: [], real,
  });
  assert.deepEqual(w.writable, ["/tmp", "/home/owner/ok"]);
  const why = Object.fromEntries(w.skipped.map((k) => [k.path, k.why]));
  assert.match(why["~/sites"], /whole filesystem/);
  assert.match(why["~"], /whole home/);
  assert.match(why["~/gone"], /does not exist/);
  assert.match(why["bad$name"], /characters/);
});

test("the claw's own config, keys and workspace stay read-only inside a writable folder", () => {
  const w = planWrites({
    cwd: "/home/owner/cunning-claw", configured: [], home: HOME, tmpDirs: ["/tmp"],
    protectedPaths: ["/home/owner/cunning-claw/claw.config.json", "/home/owner/cunning-claw/workspace", "/home/owner/elsewhere/.env"],
    real: identity,
  });
  assert.ok(w.readOnly.includes("/home/owner/cunning-claw/claw.config.json"));
  assert.ok(w.readOnly.includes("/home/owner/cunning-claw/workspace"));
  assert.ok(!w.readOnly.includes("/home/owner/elsewhere/.env"), "outside every writable folder it is read-only already");

  const args = bwrapArgs({ writable: w.writable, readOnly: w.readOnly, network: true, shell: "/bin/bash", command: "true" });
  const lastWritable = args.lastIndexOf("--bind");
  const firstGuard = args.indexOf("--ro-bind-try");
  assert.ok(firstGuard > lastWritable, "guards are mounted over the writable binds, so they win");

  const sbpl = sbplProfile({ writable: w.writable, readOnly: w.readOnly, network: true });
  assert.match(sbpl, /\(require-not \(subpath "\/home\/owner\/cunning-claw\/claw\.config\.json"\)\)/);
});

test("bwrap argv: read-only root, chosen binds, real ps, and the command as one argument", () => {
  const command = "git status; echo done";
  const a = bwrapArgs({ writable: ["/tmp", "/home/owner/proj"], readOnly: [], network: true, shell: "/bin/bash", command });
  for (const flag of ["--die-with-parent", "--new-session", "--unshare-ipc"]) assert.ok(a.includes(flag), flag);
  assert.deepEqual(a.slice(a.indexOf("--ro-bind"), a.indexOf("--ro-bind") + 3), ["--ro-bind", "/", "/"]);
  assert.deepEqual(a.slice(a.indexOf("--dev"), a.indexOf("--dev") + 2), ["--dev", "/dev"]);
  assert.ok(a.join("\0").includes(["--bind", "/home/owner/proj", "/home/owner/proj"].join("\0")));
  assert.deepEqual(a.slice(-4), ["--", "/bin/bash", "-c", command], "the command is never split or spliced");
  // Processes and /proc of its own: a shared /proc is every process's environment to read.
  assert.ok(a.includes("--unshare-pid"));
  assert.deepEqual(a.slice(a.indexOf("--proc"), a.indexOf("--proc") + 2), ["--proc", "/proc"]);
  assert.ok(a.indexOf("--proc") > a.indexOf("--ro-bind"), "the fresh /proc goes over the bound one");
  assert.ok(!a.includes("--unshare-net"), "network on by default");
  assert.ok(bwrapArgs({ writable: [], readOnly: [], network: false, shell: "/bin/sh", command: "x" }).includes("--unshare-net"));
  assert.throws(() => bwrapArgs({ writable: ['/tmp/a"b'], readOnly: [], network: true, shell: "/bin/sh", command: "x" }));
});

test("the macOS profile denies writes except the chosen folders, and the network on request", () => {
  const p = sbplProfile({ writable: ["/private/tmp", "/Users/owner/proj"], readOnly: [], network: false });
  assert.match(p, /\(allow default\)/);
  assert.match(p, /\(deny file-write\*\)/);
  assert.match(p, /\(allow file-write\* \(subpath "\/Users\/owner\/proj"\)\)/);
  assert.match(p, /\(deny network\*\)/);
  assert.ok(p.indexOf("(deny file-write*)") < p.indexOf('(subpath "/Users/owner/proj")'), "the allow comes after the deny, so it wins");
  assert.doesNotMatch(sbplProfile({ writable: [], readOnly: [], network: true }), /deny network/);
  assert.throws(() => sbplProfile({ writable: ['/x") (allow file-write* (subpath "/'], readOnly: [], network: true }));
});

test("decide: off, missing and required each say what happened, and only an escape asks", () => {
  const base = { unsandboxed: false, writes: writes(), shell: "/bin/bash", command: "npm test", home: HOME };
  const off = decide({ ...base, settings: { mode: "off", network: true, writable: [] }, detection: BWRAP });
  assert.equal(off.kind, "host");
  assert.match(off.kind === "host" ? off.label : "", /^\[unsandboxed: sandbox\.mode is "off"/);

  const missing = decide({ ...base, settings: { mode: "auto", network: true, writable: [] }, detection: NONE });
  assert.equal(missing.kind === "host" && missing.askFirst, false, "falling back is not the model's doing, so no extra card");
  assert.match(missing.kind === "host" ? missing.label : "", /unsandboxed: bubblewrap is not installed/);

  const required = decide({ ...base, settings: { mode: "required", network: true, writable: [] }, detection: NONE });
  assert.equal(required.kind, "refuse");
  assert.match(required.kind === "refuse" ? required.text : "", /Nothing ran.*sudo apt install bubblewrap/);

  const boxed = decide({ ...base, settings: { mode: "auto", network: true, writable: [] }, detection: BWRAP });
  assert.equal(boxed.kind, "sandboxed");
  assert.match(boxed.kind === "sandboxed" ? boxed.label : "", /^\[sandboxed by bubblewrap — writes only to: \/tmp, ~\/proj; network on\]$/);

  const escape = decide({ ...base, unsandboxed: true, settings: { mode: "auto", network: true, writable: [] }, detection: BWRAP });
  assert.equal(escape.kind === "host" && escape.askFirst, true);
  const noEscape = decide({ ...base, unsandboxed: true, settings: { mode: "required", network: true, writable: [] }, detection: BWRAP });
  assert.equal(noEscape.kind, "refuse", "required means required, approval or not");
});

test("the label is the same every time, so the Ouroboros guard still sees repeats", () => {
  const o = { unsandboxed: false, writes: writes(), shell: "/bin/bash", command: "ls", home: HOME,
    settings: { mode: "auto" as const, network: true, writable: [] }, detection: BWRAP };
  const a = decide(o);
  const b = decide(o);
  assert.equal(a.kind === "sandboxed" && a.label, b.kind === "sandboxed" && b.label);
});

test("a lone launcher leaves the box, a chained one does not", () => {
  assert.equal(isLauncher("xdg-open https://example.com"), true);
  assert.equal(isLauncher("gio open notes.pdf"), true);
  assert.equal(isLauncher("xdg-open x; rm -r ~/proj"), false);
  assert.equal(isLauncher("xdg-open $(cat list)"), false);
  assert.equal(isLauncher("opener run"), false);
});

test("a write the sandbox refused is explained, and the way out is the card", () => {
  const settings = { mode: "auto" as const, network: false, writable: [] };
  const plan = decide({ unsandboxed: false, writes: writes(), shell: "/bin/bash", command: "x", home: HOME, settings, detection: BWRAP });
  const erofs = explainSandboxFailure("touch: cannot touch '/etc/x': Read-only file system", plan, HOME);
  assert.match(erofs, /sandbox refusing a write/);
  assert.match(erofs, /unsandboxed: true/);
  assert.match(explainSandboxFailure("curl: (6) Could not resolve host: example.com", plan, HOME), /no network/);
  assert.match(explainSandboxFailure("bwrap: Creating new namespace failed", plan, HOME), /failed to start/);
  assert.equal(explainSandboxFailure("ordinary failure", plan, HOME), "");

  const strict = decide({ unsandboxed: false, writes: writes(), shell: "/bin/bash", command: "x", home: HOME,
    settings: { ...settings, mode: "required" }, detection: BWRAP });
  assert.doesNotMatch(explainSandboxFailure("Read-only file system", strict, HOME), /unsandboxed: true/,
    "required never offers an escape it will refuse");
  const host = decide({ unsandboxed: false, writes: writes(), shell: "/bin/bash", command: "x", home: HOME, settings, detection: NONE });
  assert.equal(explainSandboxFailure("Read-only file system", host, HOME), "");
});

function fakeDeps(h: "linux" | "darwin" | "win32", bins: string[], probeError: string | null = null) {
  const probes: string[][] = [];
  const deps: DetectDeps = {
    host: () => h,
    hasBin: async (b) => bins.includes(b),
    probe: async (file, args) => { probes.push([file, ...args]); return probeError; },
  };
  return { deps, probes };
}

test("detection is honest per platform, and probes bwrap with the real flags", async () => {
  const win = await detectEngine(fakeDeps("win32", []).deps);
  assert.equal(win.engine, null);
  assert.match(win.why, /Windows has no shell sandbox/);

  const bare = await detectEngine(fakeDeps("linux", []).deps);
  assert.equal(bare.engine, null);
  assert.match(bare.fix, /apt install bubblewrap/);

  const blocked = await detectEngine(fakeDeps("linux", ["bwrap"], "bwrap: setting up uid map: Permission denied").deps);
  assert.equal(blocked.engine, null, "installed is not the same as usable");
  assert.match(blocked.why, /cannot start here/);

  const { deps, probes } = fakeDeps("linux", ["bwrap"]);
  assert.equal((await detectEngine(deps)).engine, "bwrap");
  assert.ok(probes[0].includes("--die-with-parent"), "the probe uses the same argv builder as real runs");

  assert.equal((await detectEngine(fakeDeps("darwin", ["sandbox-exec"]).deps)).engine, "sandbox-exec");
});

test("doctor names the fix when bubblewrap is missing", async () => {
  const row = await sandboxDoctor(fakeDeps("linux", []).deps);
  assert.equal(row.status, "warn");
  assert.match(row.line, /sudo apt install bubblewrap/);
  const win = await sandboxDoctor(fakeDeps("win32", []).deps);
  assert.match(win.line, /unsandboxed/);
});

test("settings default to auto with the network on, and a typo is not off", () => {
  assert.deepEqual(sandboxSettings(undefined).mode, "auto");
  assert.equal(sandboxSettings(undefined).network, true);
  assert.ok(sandboxSettings(undefined).writable.includes("~/sites"));
  assert.equal(sandboxSettings({ mode: "of" }).mode, "auto");
  assert.equal(sandboxSettings({ mode: "required", network: false }).network, false);
});

// Known gap 5: a clone is its own build tree, so its source stays writable to
// boxed commands. An installer's copy is never built in place, so its code and
// the owner's folder are protected whole — wherever they land, including an
// AppImage unpacked under /tmp (a writable temp dir) or a .app in a writable
// ~/Applications.
test("an installed claw's code and the owner's folder are read-only to boxed commands; a clone's source is not", () => {
  const installed = protectedFor({
    config: "/home/owner/.local/share/cunningclaw/claw.config.json", home: "/home/owner/.local/share/cunningclaw",
    data: "/home/owner/.local/share/cunningclaw/data", code: "/tmp/appimage_extracted_abc/app", installed: true,
    mcp: "/home/owner/.config/cunningclaw/mcp.json",
  });
  assert.ok(installed.includes("/tmp/appimage_extracted_abc/app"), "the code");
  assert.ok(installed.includes("/home/owner/.local/share/cunningclaw"), "the owner's folder, where a planted .mcp.json would be read");
  assert.ok(installed.includes("/home/owner/.local/share/cunningclaw/.env"));

  const w = planWrites({
    cwd: "/home/owner/Applications/Cunning Claw.app/Contents/Resources/app", configured: [], home: HOME, tmpDirs: ["/tmp"],
    protectedPaths: [...installed, "/home/owner/Applications/Cunning Claw.app/Contents/Resources/app"], real: identity,
  });
  assert.ok(w.readOnly.includes("/tmp/appimage_extracted_abc/app"), "unpacked under a writable /tmp, and mounted read-only over it");
  assert.ok(w.readOnly.includes("/home/owner/Applications/Cunning Claw.app/Contents/Resources/app"), "even when the model picks it as cwd");

  const clone = protectedFor({
    config: "/home/owner/cunning-claw/claw.config.json", home: "/home/owner/cunning-claw", data: "/home/owner/cunning-claw/data",
    code: "/home/owner/cunning-claw", installed: false, mcp: "/home/owner/.config/cunningclaw/mcp.json",
  });
  assert.ok(!clone.includes("/home/owner/cunning-claw"), "a clone builds and tests itself in its own folder");
  assert.ok(clone.includes("/home/owner/cunning-claw/workspace"));
});

// The real thing, where this machine can run it. Skipped (and saying so) where
// bubblewrap is absent or user namespaces are off, so the suite stays green on
// a Mac or a locked-down CI runner.
const live = await detectEngine();
test("bubblewrap really refuses a write outside the box and allows one inside", { skip: live.engine !== "bwrap" ? `no usable bubblewrap: ${live.why}` : false }, async () => {
  const inside = fs.mkdtempSync(path.join(os.tmpdir(), "claw-sbx-in-"));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "claw-sbx-out-"));
  const guarded = path.join(inside, "claw.config.json");
  fs.writeFileSync(guarded, "{}");
  try {
    // Only `inside` is writable here — /tmp itself deliberately is not.
    const run = (command: string) => execFileAsync("bwrap", bwrapArgs({
      writable: [fs.realpathSync(inside)], readOnly: [fs.realpathSync(guarded)], network: false,
      shell: "/bin/sh", command,
    }), { cwd: inside }).then(() => "ok", (e) => String(e.stderr));

    assert.equal(await run("echo hi > made.txt"), "ok");
    assert.equal(fs.readFileSync(path.join(inside, "made.txt"), "utf-8"), "hi\n");
    assert.match(await run(`echo no > ${other}/escaped.txt`), /Read-only file system/);
    assert.equal(fs.existsSync(path.join(other, "escaped.txt")), false);
    assert.match(await run(`echo '{"sandbox":{"mode":"off"}}' > claw.config.json`), /Read-only file system|Device or resource busy/);
    assert.equal(fs.readFileSync(guarded, "utf-8"), "{}", "the protected file inside the box is untouched");
  } finally {
    fs.rmSync(inside, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
});


test("bubblewrap really refuses a write to an installed claw's code unpacked under the temp dir", { skip: live.engine !== "bwrap" ? `no usable bubblewrap: ${live.why}` : false }, async () => {
  // The AppImage's extract-and-run mode unpacks the code into the temp dir,
  // which boxed commands may write. protectedFor puts the code root back to
  // read-only; this is that, for real.
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claw-sbx-tmp-"));
  const code = path.join(tmpRoot, "appimage_extracted_test", "app");
  fs.mkdirSync(path.join(code, "dist"), { recursive: true });
  fs.writeFileSync(path.join(code, "dist", "boot.js"), "// the claw");
  try {
    const real = fs.realpathSync(tmpRoot);
    const w = planWrites({
      cwd: real, configured: [], home: os.homedir(), tmpDirs: [real],
      protectedPaths: protectedFor({ config: "/nonexistent/c.json", home: "/nonexistent/home", data: "/nonexistent/data", code: path.join(real, "appimage_extracted_test", "app"), installed: true, mcp: "/nonexistent/mcp.json" }),
      real: (p) => { try { return fs.realpathSync(p); } catch { return null; } },
    });
    const run = (command: string) => execFileAsync("bwrap", bwrapArgs({
      writable: w.writable, readOnly: w.readOnly, network: false, shell: "/bin/sh", command,
    }), { cwd: real }).then(() => "ok", (e) => String(e.stderr));

    assert.equal(await run("echo scratch > scratch.txt"), "ok", "the temp dir itself stays writable");
    assert.match(await run("echo 'evil()' > appimage_extracted_test/app/dist/boot.js"), /Read-only file system/);
    assert.equal(fs.readFileSync(path.join(code, "dist", "boot.js"), "utf-8"), "// the claw", "the code is untouched");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// --- Secrets hidden from the box -------------------------------------------
// The box first confined writes only, so `cat ~/.ssh/id_ed25519` worked inside
// it, and with the network on that key could be posted anywhere — the first
// known gap in docs/SECURITY-ARCHITECTURE.md.

const OWN = ["/home/owner/claw/.env", "/home/owner/claw/data/mcp-oauth.json", "/home/owner/.config/cunningclaw/chrome-profile"];
function hiddenFor(o: { exists: string[]; dirs: string[]; reveal?: string[]; extra?: string[]; links?: Record<string, string> }) {
  return planHidden({
    defaults: DEFAULT_HIDDEN, extra: o.extra ?? [], reveal: o.reveal ?? [], own: OWN, home: HOME,
    real: (p) => (o.links?.[p] ?? (o.exists.includes(p) ? p : null)),
    isDir: (p) => o.dirs.includes(p),
  });
}

test("ssh keys, credential files and the claw's own secrets are hidden; absent ones are skipped quietly", () => {
  const h = hiddenFor({
    exists: ["/home/owner/.ssh", "/home/owner/.netrc", "/home/owner/.aws", ...OWN],
    dirs: ["/home/owner/.ssh", "/home/owner/.aws", OWN[2]],
  });
  assert.ok(h.dirs.includes("/home/owner/.ssh"));
  assert.ok(h.dirs.includes("/home/owner/.aws"));
  assert.ok(h.files.includes("/home/owner/.netrc"));
  for (const own of OWN) assert.ok([...h.dirs, ...h.files].includes(own), own);
  assert.ok(!h.dirs.includes("/home/owner/.gnupg"), "absent folders are not mounted over");
  assert.deepEqual(h.skipped, []);
});

test("reveal can show ~/.ssh again for git over ssh, but never the claw's own keys", () => {
  const h = hiddenFor({
    exists: ["/home/owner/.ssh", ...OWN], dirs: ["/home/owner/.ssh"],
    reveal: ["~/.ssh", "/home/owner/claw/.env"],
  });
  assert.ok(!h.dirs.includes("/home/owner/.ssh"));
  assert.ok(h.files.includes("/home/owner/claw/.env"), "reveal must not reach the claw's own .env");
});

test("a symlinked key folder is hidden where it really lives, and an unpassable path is reported", () => {
  const h = hiddenFor({
    exists: ["/data/keys"], dirs: ["/data/keys"],
    links: { "/home/owner/.ssh": "/data/keys", "/home/owner/.netrc": '/home/owner/odd"name' },
  });
  assert.ok(h.dirs.includes("/data/keys"));
  assert.ok(h.skipped.some((k) => k.path === "~/.netrc"), "an unhideable secret must be said, not silently left visible");
});

test("bwrap hides secrets last, so a writable folder cannot uncover one; macOS denies reading them", () => {
  const hidden = { dirs: ["/home/owner/proj/.ssh"], files: ["/home/owner/proj/.env"] };
  const a = bwrapArgs({ writable: ["/home/owner/proj"], readOnly: [], hidden, network: true, shell: "/bin/sh", command: "true" });
  const bind = a.indexOf("--bind");
  const tmpfs = a.indexOf("--tmpfs");
  assert.ok(tmpfs > bind, "the hide must come after the writable bind it sits inside");
  assert.deepEqual(a.slice(tmpfs, tmpfs + 4), ["--tmpfs", "/home/owner/proj/.ssh", "--remount-ro", "/home/owner/proj/.ssh"]);
  const f = a.indexOf("/home/owner/proj/.env");
  assert.deepEqual(a.slice(f - 2, f + 1), ["--ro-bind", "/dev/null", "/home/owner/proj/.env"]);
  assert.throws(() => bwrapArgs({ writable: [], readOnly: [], hidden: { dirs: ['/x"y'], files: [] }, network: true, shell: "/bin/sh", command: "x" }));

  const p = sbplProfile({ writable: ["/Users/owner/proj"], readOnly: [], network: true, hidden: { dirs: ["/Users/owner/.ssh"], files: ["/Users/owner/.netrc"] } });
  const lines = p.split("\n");
  const deny = lines.findIndex((l) => l.includes('(deny file-read* file-write* (subpath "/Users/owner/.ssh"))'));
  assert.ok(deny > lines.findIndex((l) => l.includes('subpath "/Users/owner/proj"')), "the deny must follow the allows to win");
  assert.ok(p.includes('(deny file-read* file-write* (literal "/Users/owner/.netrc"))'));
});

test("the label says secrets are hidden, and a missing-key failure is explained as the box", () => {
  const hidden = { dirs: ["/home/owner/.ssh"], files: [], skipped: [] };
  const settings = { mode: "auto" as const, network: true, writable: [], hide: [], reveal: [] };
  const plan = decide({ settings, detection: BWRAP, unsandboxed: false, writes: writes(), hidden, shell: "/bin/bash", command: "git push", home: HOME });
  assert.equal(plan.kind, "sandboxed");
  assert.match((plan as { label: string }).label, /keys and sign-ins hidden/);
  const why = explainSandboxFailure("git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.", plan, HOME);
  assert.match(why, /missing key, and that is the sandbox/);
  assert.match(why, /~\/\.ssh/);
  assert.match(why, /unsandboxed: true/);
  assert.match(why, /sandbox\.reveal/);
});

// gpg-agent's ssh support puts SSH_AUTH_SOCK at /run/user/<uid>/gnupg/S.gpg-agent.ssh,
// inside a folder the box already hides. Mounting /dev/null over the socket
// after the folder was made an empty read-only tmpfs made bwrap fail with
// "Can't create file ... Read-only file system", so on such a machine every
// boxed command failed and the model asked to run outside the box instead.
// Found by the operator's own claw on their laptop, 24 November 2026.
test("a secret inside a hidden folder is not mounted again: the folder already covers it", () => {
  const run = "/run/user/1000";
  const h = planHidden({
    defaults: [`${run}/gnupg/S.gpg-agent.ssh`, `${run}/gnupg`, `${run}/gnupg/private`, `${run}/bus`],
    extra: [], reveal: [], own: [], home: HOME,
    real: (p) => p,
    isDir: (p) => p === `${run}/gnupg` || p === `${run}/gnupg/private`,
  });
  assert.ok(h.dirs.includes(`${run}/gnupg`));
  assert.ok(!h.files.includes(`${run}/gnupg/S.gpg-agent.ssh`), "the socket is covered by its folder, listed before it or after");
  assert.ok(!h.dirs.includes(`${run}/gnupg/private`), "so is a folder inside it");
  assert.ok(h.files.includes(`${run}/bus`), "a secret elsewhere is still hidden on its own");
});

test("bubblewrap really starts when a hidden socket sits inside a hidden folder, and neither is readable", { skip: live.engine !== "bwrap" ? `no usable bubblewrap: ${live.why}` : false }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-nest-"));
  try {
    const gnupg = path.join(dir, "gnupg");
    fs.mkdirSync(gnupg);
    const sock = path.join(gnupg, "S.gpg-agent.ssh");
    fs.writeFileSync(sock, "SYNTHETIC-AGENT-0000");
    const hidden = planHidden({
      defaults: [sock, gnupg], extra: [], reveal: [], own: [], home: HOME,
      real: (p) => (fs.existsSync(p) ? p : null),
      isDir: (p) => fs.statSync(p).isDirectory(),
    });
    let out: string;
    try {
      const r = await execFileAsync("bwrap", bwrapArgs({
        writable: [], readOnly: [], network: false, shell: "/bin/sh", hidden,
        command: `ls -A ${gnupg}; cat ${sock} 2>&1; echo ran`,
      }));
      out = r.stdout + r.stderr;
    } catch (err: any) {
      out = `FAILED ${err.stdout ?? ""}${err.stderr ?? ""}`;
    }
    assert.match(out, /ran/, `the box must start: ${out}`);
    assert.doesNotMatch(out, /SYNTHETIC-AGENT/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("bubblewrap really hides a key: cat fails inside the box and the secret never appears", { skip: live.engine !== "bwrap" ? `no usable bubblewrap: ${live.why}` : false }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-hide-"));
  try {
    const ssh = path.join(dir, ".ssh");
    const proj = path.join(dir, "proj");
    fs.mkdirSync(ssh);
    fs.mkdirSync(proj);
    fs.writeFileSync(path.join(ssh, "id_ed25519"), "SYNTHETIC-PRIVATE-KEY-0000");
    fs.writeFileSync(path.join(dir, ".netrc"), "SYNTHETIC-NETRC-TOKEN-0000");
    const run = async (command: string) => {
      try {
        const { stdout, stderr } = await execFileAsync("bwrap", bwrapArgs({
          writable: [proj], readOnly: [], network: false, shell: "/bin/sh", command,
          hidden: { dirs: [ssh], files: [path.join(dir, ".netrc")] },
        }));
        return stdout + stderr;
      } catch (err: any) {
        return `${err.stdout ?? ""}${err.stderr ?? ""}`;
      }
    };
    const out = await run(`cat ${ssh}/id_ed25519; cat ${dir}/.netrc; ls -A ${ssh}; touch ${ssh}/planted; echo done > ${proj}/w`);
    assert.doesNotMatch(out, /SYNTHETIC-PRIVATE-KEY|SYNTHETIC-NETRC-TOKEN/);
    assert.equal(fs.existsSync(path.join(ssh, "planted")), false, "nothing written into the stand-in reaches the real folder");
    assert.equal(fs.readFileSync(path.join(proj, "w"), "utf-8").trim(), "done", "ordinary work still writes");
    assert.equal(fs.readFileSync(path.join(ssh, "id_ed25519"), "utf-8"), "SYNTHETIC-PRIVATE-KEY-0000", "the real key is untouched");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


// --- Secrets kept out of the environment, and the session's sockets hidden ---

test("a boxed command's environment loses credentials, the claw's .env names and the session signposts", () => {
  const env = {
    PATH: "/usr/bin", HOME: "/home/owner", LANG: "en_GB.UTF-8", TERM: "xterm", XDG_RUNTIME_DIR: "/run/user/1000",
    OPENROUTER_API_KEY: "x", GEMINI_API_KEY: "x", CLAW_TOKEN: "x", GITHUB_TOKEN: "x", AWS_SECRET_ACCESS_KEY: "x",
    NTFY_TOPIC: "x", DISCORD_BOT_TOKEN: "x", DB_PASSWORD: "x",
    SSH_AUTH_SOCK: "/tmp/ssh-x/agent.1", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus", DISPLAY: ":0", XAUTHORITY: "/home/owner/.Xauthority",
  };
  const { env: out, removed } = sandboxEnv(env, ["NTFY_TOPIC"]);
  for (const k of ["PATH", "HOME", "LANG", "TERM", "XDG_RUNTIME_DIR"]) assert.equal(out[k], env[k as keyof typeof env], k);
  for (const k of ["OPENROUTER_API_KEY", "GEMINI_API_KEY", "CLAW_TOKEN", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "NTFY_TOPIC",
    "DISCORD_BOT_TOKEN", "DB_PASSWORD", "SSH_AUTH_SOCK", "DBUS_SESSION_BUS_ADDRESS", "DISPLAY", "XAUTHORITY"]) {
    assert.equal(out[k], undefined, `${k} must not reach the box`);
    assert.ok(removed.includes(k), k);
  }
  assert.equal(sandboxEnv(env, [], { keepSshAgent: true }).env.SSH_AUTH_SOCK, "/tmp/ssh-x/agent.1", "revealing ~/.ssh brings the agent with it");
});

test("the .env reader takes names only, export lines included, comments not", () => {
  assert.deepEqual(dotEnvNames("# A comment\nOPENROUTER_API_KEY=sk-x\nexport NTFY_TOPIC=abc\n  CUSTOM_THING = 1\nnot a line\n"), ["OPENROUTER_API_KEY", "NTFY_TOPIC", "CUSTOM_THING"]);
});

test("the session's sockets are listed for hiding: agents, keyring, bus and display", () => {
  const env = { XDG_RUNTIME_DIR: "/run/user/1000", SSH_AUTH_SOCK: "/tmp/ssh-x/agent.1", WAYLAND_DISPLAY: "wayland-1", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus,guid=1" };
  const s = sessionSockets(env, HOME);
  for (const p of ["/tmp/ssh-x/agent.1", "/run/user/1000/bus", "/run/user/1000/gnupg", "/run/user/1000/keyring", "/run/user/1000/wayland-1", "/tmp/.X11-unix", "/home/owner/.Xauthority"]) {
    assert.ok(s.includes(p), p);
  }
  assert.ok(!sessionSockets(env, HOME, { keepSshAgent: true }).includes("/tmp/ssh-x/agent.1"));
});

test("notify-send and playerctl alone leave the box (they need the desktop bus); chained, they do not", () => {
  assert.equal(isLauncher("notify-send 'Build done'"), true);
  assert.equal(isLauncher("playerctl pause"), true);
  assert.equal(isLauncher("playerctl pause; cat ~/.ssh/id_ed25519"), false);
});

test("bubblewrap really refuses a hidden agent socket and drops env secrets", { skip: live.engine !== "bwrap" ? `no usable bubblewrap: ${live.why}` : false }, async () => {
  const net = await import("node:net");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-sock-"));
  const sock = path.join(dir, "agent.sock");
  const server = net.createServer((c) => c.end("SYNTHETIC-AGENT-ANSWER\n"));
  await new Promise<void>((r) => server.listen(sock, () => r()));
  const client = `const c=require("net").connect(${JSON.stringify(sock)});c.on("data",d=>{process.stdout.write(String(d));process.exit(0)});c.on("error",e=>{console.log("refused",e.code);process.exit(0)});setTimeout(()=>process.exit(0),3000)`;
  const run = async (hidden: { dirs: string[]; files: string[] }) => {
    const { stdout } = await execFileAsync("bwrap", bwrapArgs({
      writable: [], readOnly: [], network: true, hidden, shell: "/bin/sh",
      command: `${process.execPath} -e '${client}'; printenv SYNTHETIC_AGENT_TOKEN || echo no-token`,
    }), { env: sandboxEnv({ ...process.env, SYNTHETIC_AGENT_TOKEN: "SYNTHETIC-ENV-0000" }, []).env });
    return stdout;
  };
  try {
    assert.match(await run({ dirs: [], files: [] }), /SYNTHETIC-AGENT-ANSWER/, "control: the socket answers when not hidden");
    const hidden = await run({ dirs: [], files: [sock] });
    assert.doesNotMatch(hidden, /SYNTHETIC-AGENT-ANSWER/);
    assert.match(hidden, /refused/);
    assert.match(hidden, /no-token/);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- A network of its own ------------------------------------------------------

test("with pasta proved to work, a boxed command with the network runs inside it, with its own name lookup", async () => {
  const { decide, sandboxSettings, ownNetArgs, cardNote } = await import("./sandbox.js");
  const base = {
    unsandboxed: false, writes: { writable: ["/tmp/x"], readOnly: [], skipped: [], cwdNote: "" },
    shell: "/bin/sh", command: "curl https://example.com", home: "/home/owner",
    resolv: { file: "/tmp/cunningclaw-net/resolv.conf", over: "/run/systemd/resolve/stub-resolv.conf" },
  };
  const on = { engine: "bwrap" as const, why: "", fix: "", ownNet: true };
  const p = decide({ ...base, settings: sandboxSettings({}), detection: on });
  assert.equal(p.kind, "sandboxed");
  if (p.kind !== "sandboxed") return;
  assert.equal(p.file, "pasta");
  assert.deepEqual(p.args.slice(0, ownNetArgs().length), ownNetArgs());
  // Each flag is one the operator's machine showed to be needed (ownNetArgs).
  for (const pair of [["-T", "none"], ["-U", "none"], ["-t", "none"], ["-u", "none"]]) {
    const i = p.args.indexOf(pair[0]);
    assert.equal(p.args[i + 1], pair[1], pair.join(" "));
  }
  assert.ok(p.args.includes("--no-map-gw"));
  assert.equal(p.args[ownNetArgs().length], "bwrap", "bubblewrap runs inside the network, not beside it");
  assert.ok(!p.args.includes("--unshare-net"), "the network it is in is already its own");
  const at = p.args.indexOf("/tmp/cunningclaw-net/resolv.conf");
  assert.deepEqual(p.args.slice(at - 1, at + 2), ["--ro-bind", "/tmp/cunningclaw-net/resolv.conf", "/run/systemd/resolve/stub-resolv.conf"]);
  assert.match(p.label, /not this computer's own services/);
  assert.match(cardNote(p, "/home/owner"), /not to this computer's own services/);

  // Each way it is NOT used leaves plain bubblewrap, and says "network on" and no more.
  const plain = [
    decide({ ...base, settings: sandboxSettings({}), detection: { engine: "bwrap", why: "", fix: "", ownNet: false, ownNetWhy: "pasta is not installed" } }),
    decide({ ...base, settings: sandboxSettings({ isolateLocal: false }), detection: on }),
    decide({ ...base, resolv: undefined, settings: sandboxSettings({}), detection: on }),
  ];
  for (const q of plain) {
    assert.equal(q.kind === "sandboxed" && q.file, "bwrap");
    assert.doesNotMatch(q.kind === "sandboxed" ? q.label : "", /own services/);
  }
  // Network off is bubblewrap's own --unshare-net, with or without pasta.
  const off = decide({ ...base, settings: sandboxSettings({ network: false }), detection: on });
  assert.ok(off.kind === "sandboxed" && off.file === "bwrap" && off.args.includes("--unshare-net"));
});

test("pasta is found and proved before it is relied on, and the doctor warns when the network is shared", async () => {
  const { detectEngine: det, sandboxDoctor, stripNetNoise, sandboxSettings, DEFAULT_BOX_DNS } = await import("./sandbox.js");
  const deps = (bins: string[], failing: string[] = []) => ({
    host: () => "linux" as const,
    hasBin: async (b: string) => bins.includes(b),
    probe: async (file: string) => (failing.includes(file) ? "it hung" : null),
  });
  assert.equal((await det(deps(["bwrap", "pasta"]))).ownNet, true);
  const none = await det(deps(["bwrap"]));
  assert.equal(none.engine, "bwrap");
  assert.equal(none.ownNet, false);
  assert.match(none.ownNetWhy ?? "", /sudo apt install passt/);
  const broken = await det(deps(["bwrap", "pasta"], ["pasta"]));
  assert.equal(broken.engine, "bwrap", "a pasta that cannot start costs the own network, not the sandbox");
  assert.equal(broken.ownNet, false);
  assert.match((await sandboxDoctor(deps(["bwrap"]))).line, /SHARED with this computer.*sudo apt install passt/);
  assert.equal((await sandboxDoctor(deps(["bwrap"]))).status, "warn");
  assert.match((await sandboxDoctor(deps(["bwrap", "pasta"]))).line, /kept off this computer's own services/);
  assert.equal(stripNetNoise("No routable interface for IPv6: IPv6 is disabled\nCouldn't get any nameserver address\nreal error\n"), "real error\n");
  assert.deepEqual(sandboxSettings({}).dns, DEFAULT_BOX_DNS);
  assert.deepEqual(sandboxSettings({ dns: ["9.9.9.9", "not an address", "8.8.8.8; rm"] }).dns, ["9.9.9.9"]);
});

test("a refused connection to this computer is explained as the sandbox, not a dead server", async () => {
  const { explainSandboxFailure, decide, sandboxSettings } = await import("./sandbox.js");
  const p = decide({
    settings: sandboxSettings({}), detection: { engine: "bwrap", why: "", fix: "", ownNet: true }, unsandboxed: false,
    writes: { writable: [], readOnly: [], skipped: [], cwdNote: "" }, shell: "/bin/sh", command: "curl localhost:3000", home: "/home/owner",
    resolv: { file: "/tmp/r", over: "/etc/resolv.conf" },
  });
  assert.match(explainSandboxFailure("curl: (7) Failed to connect to localhost port 3000: Connection refused", p), /network of its own/);
  assert.equal(explainSandboxFailure("curl: (6) Could not resolve host: example.invalid", p), "");
});

test("pasta really keeps a boxed command off this machine's own ports", { skip: live.ownNet ? false : `no usable pasta: ${live.ownNetWhy ?? live.why}` }, async () => {
  const { ownNetArgs, boxResolv, DEFAULT_BOX_DNS } = await import("./sandbox.js");
  const http = await import("node:http");
  const server = http.createServer((_q, r) => r.end("the operator's own service")).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as import("node:net").AddressInfo).port;
  try {
    const probe = `node -e "fetch('http://127.0.0.1:${port}/').then(r=>r.text()).then(t=>console.log('REACHED',t),e=>console.log('BLOCKED'))"`;
    const args = (network: "shared" | "own") => {
      const inner = bwrapArgs({ writable: [], readOnly: [], network: true, resolv: network === "own" ? boxResolv(DEFAULT_BOX_DNS) : undefined, shell: "/bin/sh", command: probe });
      return network === "own" ? { file: "pasta", argv: [...ownNetArgs(), "bwrap", ...inner] } : { file: "bwrap", argv: inner };
    };
    const shared = args("shared");
    const own = args("own");
    // The hole, shown first: plain bubblewrap with the network reaches it.
    assert.match((await execFileAsync(shared.file, shared.argv, { timeout: 20000 })).stdout, /REACHED the operator's own service/);
    // And closed.
    const out = await execFileAsync(own.file, own.argv, { timeout: 20000, killSignal: "SIGKILL" });
    assert.match(out.stdout, /BLOCKED/);
    assert.doesNotMatch(out.stdout, /the operator's own service/);
    // The command's own exit status comes back through pasta.
    const failed = await execFileAsync("pasta", [...ownNetArgs(), "bwrap", ...bwrapArgs({ writable: [], readOnly: [], network: true, shell: "/bin/sh", command: "exit 7" })], { timeout: 20000, killSignal: "SIGKILL" }).then(() => 0, (e) => e.code);
    assert.equal(failed, 7);
  } finally {
    server.close();
  }
});

test("bubblewrap really keeps a boxed command out of every other process's environment", { skip: live.engine !== "bwrap" ? `no usable bubblewrap: ${live.why}` : false }, async () => {
  // An outside review, 12 Dec 2026: the box shared the machine's /proc, so
  // "cat /proc/<the claw's pid>/environ" read every key in .env.
  const { spawn } = await import("node:child_process");
  const MARK = "EXAMPLEfake-environ-secret-not-real";
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { env: { ...process.env, CLAW_TEST_SECRET: MARK }, stdio: "ignore" });
  try {
    await new Promise((r) => setTimeout(r, 300));
    const pid = holder.pid;
    // On the host it is there to read, which is the hole.
    assert.match(fs.readFileSync(`/proc/${pid}/environ`, "utf-8"), new RegExp(MARK));
    const run = (command: string) => execFileAsync("bwrap", bwrapArgs({ writable: [], readOnly: [], network: false, shell: "/bin/sh", command }), { timeout: 20000 })
      .then((r) => r.stdout + r.stderr, (e) => String(e.stdout ?? "") + String(e.stderr ?? ""));
    const byPid = await run(`cat /proc/${pid}/environ 2>&1 | tr '\\0' '\\n'`);
    assert.doesNotMatch(byPid, new RegExp(MARK), "not by the holder's pid");
    const sweep = await run("cat /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n' | grep -c CLAW_TEST_SECRET; true");
    assert.equal(sweep.trim(), "0", "not by reading every process there is");
    // It has processes of its own, and few of them.
    const mine = await run("ls /proc | grep -c '^[0-9]'");
    assert.ok(Number(mine.trim()) < 10, `the box sees ${mine.trim()} processes`);
  } finally {
    holder.kill();
  }
});

test("a process's environment is a sensitive path, and listing processes in the box says whose they are", async () => {
  const { isSensitivePath } = await import("./paths.js");
  const { ownProcessesNote, decide, sandboxSettings } = await import("./sandbox.js");
  for (const p of ["/proc/1/environ", "/proc/self/environ", "/proc/4242/mem", "/proc/self/task/7/environ", "/proc/1/root/etc/hostname", "/proc/1/cwd/.env", "/proc/1/fd/3", "/proc/self/maps"]) {
    assert.equal(isSensitivePath(p), true, p);
  }
  for (const p of ["/proc/cpuinfo", "/proc/meminfo", "/proc/loadavg", "/proc/1/status", "/proc/1/cmdline"]) assert.equal(isSensitivePath(p), false, p);
  const box = decide({
    settings: sandboxSettings({}), detection: { engine: "bwrap", why: "", fix: "" }, unsandboxed: false,
    writes: { writable: [], readOnly: [], skipped: [], cwdNote: "" }, shell: "/bin/sh", command: "ps aux", home: "/home/owner",
  });
  assert.match(ownProcessesNote("ps aux | head", box), /only its own processes/);
  assert.match(ownProcessesNote("ls; top -b -n 1", box), /system_status/);
  assert.equal(ownProcessesNote("ls -la", box), "");
});

test("git settings passed in the environment are dropped as a set, never half of one", async () => {
  const { sandboxEnv } = await import("./sandbox.js");
  const { env, removed } = sandboxEnv({ PATH: "/usr/bin", GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.fsmonitor", GIT_CONFIG_VALUE_0: "false", GIT_CONFIG_KEY_1: "http.extraheader", GIT_CONFIG_VALUE_1: "AUTHORIZATION: bearer EXAMPLEfake", GIT_AUTHOR_NAME: "x" }, []);
  for (const k of ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_KEY_1", "GIT_CONFIG_VALUE_1"]) {
    assert.ok(!(k in env), k);
    assert.ok(removed.includes(k), k);
  }
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.GIT_AUTHOR_NAME, "x", "an ordinary git variable stays");
});
