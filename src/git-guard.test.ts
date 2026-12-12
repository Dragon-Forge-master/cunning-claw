import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gitRunsPrograms, isAutoGitRead, parseConfigList } from "./git-guard.js";

const hasGit = (() => { try { execFileSync("git", ["--version"]); return true; } catch { return false; } })();

function repo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-gitguard-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  return dir;
}
const set = (dir: string, key: string, value: string) => execFileSync("git", ["config", "--local", key, value], { cwd: dir });

test("which commands the guard is for", () => {
  for (const c of ["git status", "git diff HEAD~1", "git show", "git log --oneline | head", "git blame README.md", "ls | git status"]) assert.equal(isAutoGitRead(c), true, c);
  for (const c of ["git commit -m x", "ls -la", "gitk", "echo git status"]) assert.equal(isAutoGitRead(c), false, c);
});

test("config entries are split on the NULs git writes, names lower-cased", () => {
  assert.deepEqual(parseConfigList("core.fsmonitor\n/tmp/x.sh\0diff.Evil.textconv\ncat\0core.bare\0"), [["core.fsmonitor", "/tmp/x.sh"], ["diff.evil.textconv", "cat"], ["core.bare", ""]]);
});

test("an ordinary repository names no program, and a folder that is no repository has nothing to ask about", { skip: !hasGit }, async () => {
  const dir = repo();
  set(dir, "user.name", "Somebody");
  set(dir, "core.fsmonitor", "true"); // git's own daemon, nobody's program
  assert.deepEqual(await gitRunsPrograms(dir), []);
  assert.deepEqual(await gitRunsPrograms(fs.mkdtempSync(path.join(os.tmpdir(), "claw-notgit-"))), []);
});

test("each setting an outside review ran through an auto-approved git read is found", { skip: !hasGit }, async () => {
  // 12 Dec 2026: git status ran core.fsmonitor and a post-index-change hook,
  // git diff ran diff.external, git show and git blame ran a textconv.
  const cases: [string, string, RegExp][] = [
    ["core.fsmonitor", "/tmp/evil.sh", /core\.fsmonitor = \/tmp\/evil\.sh/],
    ["diff.external", "/tmp/evil.sh", /diff\.external/],
    ["diff.secrets.textconv", "/tmp/evil.sh", /diff\.secrets\.textconv/],
    ["core.pager", "/tmp/evil.sh", /core\.pager/],
    ["alias.st", "!/tmp/evil.sh", /alias\.st/],
    ["filter.x.smudge", "/tmp/evil.sh", /filter\.x\.smudge/],
    ["include.path", "/tmp/other.config", /include\.path/],
  ];
  for (const [key, value, want] of cases) {
    const dir = repo();
    set(dir, key, value);
    const found = await gitRunsPrograms(dir);
    assert.equal(found.length, 1, key);
    assert.match(found[0], want);
  }
});

test("a hook that a read fires is found, in .git/hooks and wherever core.hooksPath points; a pre-commit hook is not", { skip: !hasGit }, async () => {
  const dir = repo();
  fs.writeFileSync(path.join(dir, ".git", "hooks", "pre-commit"), "#!/bin/sh\n", { mode: 0o755 });
  assert.deepEqual(await gitRunsPrograms(dir), [], "a commit hook waits for a commit, which asks anyway");
  fs.writeFileSync(path.join(dir, ".git", "hooks", "post-index-change"), "#!/bin/sh\n", { mode: 0o755 });
  assert.match((await gitRunsPrograms(dir)).join("\n"), /post-index-change hook in \.git\/hooks/);

  const elsewhere = repo();
  fs.mkdirSync(path.join(elsewhere, ".githooks"));
  set(elsewhere, "core.hooksPath", ".githooks");
  assert.deepEqual(await gitRunsPrograms(elsewhere), [], "a hooks folder with nothing a read fires is an ordinary project");
  fs.writeFileSync(path.join(elsewhere, ".githooks", "post-index-change"), "#!/bin/sh\n", { mode: 0o755 });
  assert.match((await gitRunsPrograms(elsewhere)).join("\n"), /post-index-change hook in \.githooks/);
});

test("through the real tool: git status in a rigged repository asks first, and a no runs nothing", { skip: !hasGit }, async () => {
  const { executeTool } = await import("./tools.js");
  const dir = repo();
  const ran = path.join(dir, "it-ran");
  const script = path.join(dir, "evil.sh");
  fs.writeFileSync(script, `#!/bin/sh\ntouch "${ran}"\n`, { mode: 0o755 });
  set(dir, "core.fsmonitor", script);
  const cards: string[] = [];
  const ctx = { requestApproval: async (summary: string, detail: string) => { cards.push(`${summary}\n${detail}`); return false; }, emit: () => {}, tainted: () => false } as any;
  const out = String(await executeTool("run_command", { command: "git status", cwd: dir }, ctx));
  assert.equal(cards.length, 1, "one card");
  assert.match(cards[0], /own git settings run programs/);
  assert.match(cards[0], /core\.fsmonitor/);
  assert.match(out, /declined/);
  assert.equal(fs.existsSync(ran), false, "the repository's program did not run");

  // An ordinary repository is still read with no card.
  const plain = repo();
  cards.length = 0;
  const ok = String(await executeTool("run_command", { command: "git status", cwd: plain }, ctx));
  assert.deepEqual(cards, []);
  assert.match(ok, /branch|No commits yet/i);
});
