import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Does this repository tell git to run a program?
 *
 * "git status", "git diff", "git show", "git log" and "git blame" are on the
 * list of commands that run without a card, because they only read. They
 * only read git's objects; what else they do is up to the repository's own
 * settings. core.fsmonitor and a post-index-change hook are run by
 * "git status", diff.external by "git diff", a textconv by "git show" and
 * "git blame", a pager or an alias by any of them. A folder the claw has
 * downloaded, or a .git/config the claw was talked into writing in a folder
 * where writes are free, therefore turned a read into running a stranger's
 * program with no card (the security review of 9 Dec 2026 named "git
 * status"; an outside review on 12 Dec ran all four).
 *
 * The settings cannot be switched off from outside one by one (a textconv
 * driver may have any name), so they are looked for instead. A repository
 * that names no program stays free to read. One that does gets a card that
 * says which settings would run something. Only the repository's own config
 * is read: the operator's global config is theirs, not a stranger's.
 *
 * Reading the config runs nothing: "git config --list" does not consult
 * hooks, fsmonitor, a pager (its output is a pipe) or any driver.
 */

/** A git stage that would run without a card, and in which the repository's settings matter. */
export function isAutoGitRead(command: string): boolean {
  return command.split("|").some((stage) => /^\s*git\s+(status|log|diff|show|branch|remote|shortlog|blame)(\s|$)/.test(stage));
}

/** Config names that name a program, or pull in another file that may. */
const RUNS_A_PROGRAM =
  /^(core\.(fsmonitor|pager|editor|sshcommand|gitproxy|askpass|alternaterefscommand)|diff\.external|diff\..+\.(textconv|command)|filter\..+\.(clean|smudge|process)|merge\..+\.driver|pager\..+|alias\..+|include\.path|includeif\..+|credential\.(.+\.)?helper|gpg\.(.+\.)?program|sequence\.editor|interactive\.difffilter|uploadpack\.packobjectshook|url\..+\.(insteadof|pushinsteadof))$/;

/** Hooks a read can fire. The rest (pre-commit and the like) wait for a write, which asks anyway. */
const READ_HOOKS = ["post-index-change", "fsmonitor-watchman", "reference-transaction"];

export interface GitGuardDeps {
  /** The repository's own config as [name, value] pairs, or null when `cwd` is in no repository. */
  localConfig: (cwd: string) => Promise<[string, string][] | null>;
  /** The repository's git directory, absolute. */
  gitDir: (cwd: string) => Promise<string | null>;
  exists: (p: string) => boolean;
}

/** `git config -z --list`: "name\nvalue\0" per entry; a name with no value has no "\n". */
export function parseConfigList(out: string): [string, string][] {
  return out.split("\0").filter(Boolean).map((entry) => {
    const at = entry.indexOf("\n");
    return at < 0 ? [entry.toLowerCase(), ""] : [entry.slice(0, at).toLowerCase(), entry.slice(at + 1)];
  });
}

const quiet = { timeout: 5000, maxBuffer: 256 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } };

const realDeps: GitGuardDeps = {
  localConfig: async (cwd) => {
    try {
      return parseConfigList((await execFileAsync("git", ["config", "--local", "-z", "--list"], { ...quiet, cwd })).stdout);
    } catch {
      return null; // not a repository, or no git: nothing of a stranger's to run
    }
  },
  gitDir: async (cwd) => {
    try {
      const out = (await execFileAsync("git", ["rev-parse", "--absolute-git-dir"], { ...quiet, cwd })).stdout.trim();
      return out || null;
    } catch {
      return null;
    }
  },
  exists: (p) => fs.existsSync(p),
};

/**
 * The settings in the repository at `cwd` that would run a program during a
 * read, as short phrases for a card. Empty when there are none, or when
 * `cwd` is in no repository.
 */
export async function gitRunsPrograms(cwd: string, deps: GitGuardDeps = realDeps): Promise<string[]> {
  const config = await deps.localConfig(cwd);
  if (!config) return [];
  const found: string[] = [];
  let hooksPath = "";
  for (const [name, value] of config) {
    if (name === "core.hookspath") hooksPath = value;
    // fsmonitor may be a plain true or false, which runs git's own daemon and nobody's program.
    if (name === "core.fsmonitor" && /^(true|false|0|1|yes|no|on|off)?$/i.test(value.trim())) continue;
    if (RUNS_A_PROGRAM.test(name)) found.push(`${name} = ${value.replace(/\s+/g, " ").slice(0, 80)}`);
  }
  const gitDir = await deps.gitDir(cwd);
  if (gitDir) {
    const dir = hooksPath ? path.resolve(path.dirname(gitDir), hooksPath) : path.join(gitDir, "hooks");
    for (const hook of READ_HOOKS) {
      if (deps.exists(path.join(dir, hook))) found.push(`a ${hook} hook in ${hooksPath || ".git/hooks"}`);
    }
  }
  return found;
}
