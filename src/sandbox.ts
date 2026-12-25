import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { config, CONFIG_FILE, DATA_DIR, HOME_ROOT, INSTALLED, ROOT } from "./config.js";
import { cunningclawMcpPath } from "./mcp-config.js";
import { collapseHome, PROFILE_DIR } from "./paths.js";
import { hasBin, host, type Host } from "./platform.js";
import { privateTmp } from "./private-tmp.js";

const execFileAsync = promisify(execFile);

/**
 * A box around the shell.
 *
 * Until this existed, run_command ran straight on the host: HARD_DENY and the
 * approval card were the only things between the model and the machine, and
 * once a command was approved — or covered by a work order, or on the
 * auto-approve list — it could write anywhere the operator can. An approved
 * `npm install` whose postinstall appends to ~/.bashrc was indistinguishable
 * from one that did not. The sandbox confines WRITES: the command's own
 * folder, the temp dir and the folders named in config. It does not confine
 * reads (git over ssh needs ~/.ssh), and it is an extra layer under the floor
 * and the card, never a replacement for either.
 *
 * External binaries only, no npm dependency: bubblewrap on Linux, the
 * built-in sandbox-exec on macOS. Windows has nothing comparable, and the
 * result says "unsandboxed" there rather than pretending.
 *
 * The model never chooses a bind path or a flag. Paths come from config and
 * from the resolved working directory, are normalised and realpath'd, and are
 * refused outright if they hold a character outside a short whitelist — the
 * same rule remote.ts applies to scp paths, for the same reason: a builder
 * that splices a path into another program's language must not be handed one
 * that can close a quote.
 */

export type SandboxMode = "off" | "auto" | "required";

export interface SandboxSettings {
  /** off: never. auto: when available, else run on the host and say so. required: never run without it. */
  mode: SandboxMode;
  /** Whether sandboxed commands keep the network (git push, npm install, curl). */
  network: boolean;
  /** Extra folders sandboxed commands may write to. `~` expands; nothing broader than a subfolder of home. */
  writable: string[];
  /** Extra secret folders or files to hide from sandboxed commands, on top of DEFAULT_HIDDEN. */
  hide: string[];
  /** DEFAULT_HIDDEN entries to show again (e.g. "~/.ssh" for git over ssh). The claw's own secrets cannot be revealed. */
  reveal: string[];
  /**
   * Whether a boxed command with the network is kept off this machine's own
   * services (ownNetArgs). On unless set false; it needs `pasta`, and without
   * it the network is shared as before and the doctor says so.
   */
  isolateLocal: boolean;
  /** The name servers a boxed command uses when isolated; it cannot reach the machine's own resolver. */
  dns: string[];
}

/** Public resolvers, used inside the box only: Cloudflare and Quad9. */
export const DEFAULT_BOX_DNS = ["1.1.1.1", "9.9.9.9"];

/**
 * The claw's own working folders, plus the two caches that `npm install` and
 * pip fail without. In claw.config.json too; this is the fallback for a
 * config copied before the sandbox existed.
 */
export const DEFAULT_WRITABLE = ["~/sites", "~/Documents/CunningClaw", "~/.npm", "~/.cache"];

export function sandboxSettings(raw: unknown = (config as { sandbox?: unknown }).sandbox): SandboxSettings {
  const s = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  // An unrecognised mode is read as "auto": a typo must neither switch the
  // sandbox off nor make every command refuse to run.
  const mode: SandboxMode = s.mode === "off" || s.mode === "required" ? s.mode : "auto";
  const writable = Array.isArray(s.writable)
    ? s.writable.filter((p): p is string => typeof p === "string")
    : DEFAULT_WRITABLE;
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((p): p is string => typeof p === "string") : []);
  const dns = strings(s.dns).filter((a) => /^\d{1,3}(\.\d{1,3}){3}$/.test(a));
  return {
    mode, network: s.network !== false, writable, hide: strings(s.hide), reveal: strings(s.reveal),
    isolateLocal: s.isolateLocal !== false, dns: dns.length ? dns : DEFAULT_BOX_DNS,
  };
}

/**
 * Where credentials live, hidden from every sandboxed command.
 *
 * The box first shipped confining writes only: / was bound read-only, so a
 * command could still `cat ~/.ssh/id_ed25519` and, with the network on, post
 * it anywhere. Written up as the first known gap in
 * docs/SECURITY-ARCHITECTURE.md, and the first thing a reviewer would try.
 * Each of these is replaced by an empty, read-only stand-in inside the box.
 * The cost is real and deliberate: git over ssh, gh and cloud CLIs fail in
 * the box and ask for the card (unsandboxed: true) — a key leaving the
 * machine is the one mistake that cannot be taken back.
 */
export const DEFAULT_HIDDEN = [
  "~/.ssh",
  "~/.gnupg",
  "~/.aws",
  "~/.azure",
  "~/.kube",
  "~/.config/gcloud",
  "~/.config/gh",
  "~/.docker/config.json",
  "~/.netrc",
  "~/.git-credentials",
  "~/.password-store",
  "~/.local/share/keyrings",
  // Everyday browsers' profiles: cookies are signed-in sessions.
  "~/.config/google-chrome",
  "~/.config/chromium",
  "~/.config/BraveSoftware",
  "~/.mozilla",
];

/**
 * Git settings passed in the environment: GIT_CONFIG_COUNT with a
 * GIT_CONFIG_KEY_n and GIT_CONFIG_VALUE_n for each. They go as a set. The
 * names with KEY in them match SECRET_NAME and were dropped while the count
 * and the values stayed, and git then refuses to start at all ("missing
 * config key GIT_CONFIG_KEY_0"): on a machine that sets them, every git
 * command in the box failed (found on the build machine, 12 Dec 2026). A
 * value may also be a token (http.extraheader), so none is kept.
 */
const GIT_ENV_CONFIG = /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/;

/**
 * Environment variables a sandboxed command must not inherit.
 *
 * Hiding the .env FILE was not enough: config.ts loads it into process.env at
 * start, and every child inherited it, so `printenv` inside the box printed
 * every provider key — found by testing the claim "environment secrets are
 * isolated" in a grant pitch, 17 Nov. Names that look like credentials go,
 * every name defined in the claw's .env goes, and so do the variables that
 * point at the desktop session: the ssh and gpg agents (they USE keys without
 * revealing them), the D-Bus session bus (it can unlock the keyring), and the
 * X11/Wayland display (a program that can reach it can type into your windows).
 */
const SECRET_NAME = /(^|_)(API_?KEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|PRIVATE)(_|$)|APIKEY|ACCESS_?KEY/i;
const SESSION_VARS = ["SSH_AUTH_SOCK", "SSH_AGENT_PID", "GPG_AGENT_INFO", "DBUS_SESSION_BUS_ADDRESS", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY"];

export function sandboxEnv(
  env: NodeJS.ProcessEnv,
  dotEnvNames: readonly string[],
  opts: { keepSshAgent?: boolean } = {},
): { env: NodeJS.ProcessEnv; removed: string[] } {
  const drop = new Set(dotEnvNames);
  const out: NodeJS.ProcessEnv = {};
  const removed: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    const agent = k === "SSH_AUTH_SOCK" || k === "SSH_AGENT_PID";
    const session = SESSION_VARS.includes(k) && !(agent && opts.keepSshAgent);
    if (drop.has(k) || SECRET_NAME.test(k) || session || GIT_ENV_CONFIG.test(k)) removed.push(k);
    else out[k] = v;
  }
  return { env: out, removed: removed.sort() };
}

/** The names a .env file defines — values are never read here. */
export function dotEnvNames(text: string): string[] {
  const names: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (m && !names.includes(m[1])) names.push(m[1]);
  }
  return names;
}

/**
 * The desktop session's sockets, hidden inside the box. Stripping the
 * variables only removes the signpost: the agent and bus sockets sit at
 * well-known paths a command could simply guess. Hidden by mounting over
 * them (an empty file or folder), which a live test confirms refuses the
 * connection. Abstract-namespace sockets have no path and cannot be hidden
 * this way; with the network off they are cut too, with it on they are not.
 */
export function sessionSockets(env: NodeJS.ProcessEnv, home: string, opts: { keepSshAgent?: boolean } = {}): string[] {
  const out: string[] = [];
  const run = env.XDG_RUNTIME_DIR;
  if (env.SSH_AUTH_SOCK && !opts.keepSshAgent) out.push(env.SSH_AUTH_SOCK);
  if (run) {
    out.push(path.join(run, "bus"), path.join(run, "gnupg"), path.join(run, "keyring"), path.join(run, "gcr"));
    if (!opts.keepSshAgent) out.push(path.join(run, "ssh-agent.socket"), path.join(run, "openssh_agent"));
    out.push(path.join(run, env.WAYLAND_DISPLAY || "wayland-0"));
  }
  const bus = env.DBUS_SESSION_BUS_ADDRESS?.match(/unix:path=([^,;]+)/)?.[1];
  if (bus) out.push(bus);
  out.push("/tmp/.X11-unix", env.XAUTHORITY || path.join(home, ".Xauthority"));
  return [...new Set(out)];
}

/**
 * The claw's own secrets: its keys, its connector sign-ins, the HUD's key, and its Chrome
 * profile (the Gmail, Outlook and WhatsApp sessions). Hidden whatever the config says —
 * `reveal` cannot reach them.
 */
export function ownSecrets(): string[] {
  return [
    path.join(HOME_ROOT, ".env"),
    path.join(DATA_DIR, "mcp-oauth.json"),
    // The X sign-in (x-oauth.ts): a boxed command that read it could post as the operator.
    path.join(DATA_DIR, "x-oauth.json"),
    // The key that lets a browser into the HUD (auth.ts). A boxed command
    // that could read it could open the HUD for itself and approve its own
    // cards, which is the whole of what the key is there to stop.
    path.join(DATA_DIR, "hud-key"),
    // Files as they were before the claw wrote them (undo.ts): a boxed command
    // that could write here could choose what an undo puts back.
    path.join(DATA_DIR, "undo"),
    // The record of what he did (actions.ts), which a command must not be able to edit.
    path.join(DATA_DIR, "actions"),
    // The skills the operator accepted: a command that wrote here could accept its own.
    path.join(DATA_DIR, "skill-accepts.json"),
    PROFILE_DIR,
  ];
}

// ---------------------------------------------------------------------------
// Paths — pure, with home and realpath injected so tests can stand in.
// ---------------------------------------------------------------------------

/**
 * Letters, digits, space and a few punctuation marks. No quote, backslash,
 * dollar, backtick, glob, bracket or control character can reach a bwrap
 * argv or an SBPL string literal. Non-ASCII names are refused too — a cost
 * paid knowingly, because the alternative is reasoning about every encoding.
 */
const SAFE_PATH = /^[A-Za-z0-9 ._@+,:=~/-]+$/;

export function isSafePath(p: string): boolean {
  return SAFE_PATH.test(p) && !p.split("/").includes("..");
}

export type Normalised = { path: string } | { why: string };

export function normalisePath(raw: string, home: string): Normalised {
  const given = String(raw ?? "").trim();
  if (!given) return { why: "empty" };
  if (!SAFE_PATH.test(given)) return { why: "has characters the sandbox will not pass on" };
  const expanded = given === "~" ? home : given.startsWith("~/") ? path.join(home, given.slice(2)) : given;
  if (!path.isAbsolute(expanded)) return { why: "not an absolute path" };
  return { path: path.resolve(expanded) };
}

const SYSTEM_DIRS = [
  "/bin", "/boot", "/dev", "/etc", "/lib", "/lib32", "/lib64", "/libx32", "/proc", "/sbin",
  "/sys", "/usr", "/System", "/Library", "/private/etc",
];

/** Why a folder is too wide to be writable, or null if it is narrow enough. */
export function tooBroad(p: string, home: string): string | null {
  if (p === "/") return "the whole filesystem";
  if (p === home) return "your whole home folder";
  if (home.startsWith(p + "/")) return "a folder above your home";
  if (SYSTEM_DIRS.some((d) => p === d || p.startsWith(d + "/"))) return "a system folder";
  return null;
}

function inside(p: string, root: string): boolean {
  return p === root || p.startsWith(root === "/" ? "/" : root + "/");
}

export interface HiddenSet {
  /** Folders replaced by an empty read-only one inside the box, realpath'd. */
  dirs: string[];
  /** Files replaced by an empty one. */
  files: string[];
  /** Entries that could not be hidden, and why — the doctor prints these. */
  skipped: { path: string; why: string }[];
}

/**
 * Which secret paths a sandboxed command must not see. Only paths that exist
 * are hidden (bubblewrap cannot mount over nothing, and there is nothing to
 * hide), each resolved through `real` so a symlinked ~/.ssh is hidden where
 * it really lives. A path the whitelist refuses cannot be passed to bwrap,
 * so it is reported rather than silently left visible.
 */
export function planHidden(o: {
  defaults: readonly string[];
  extra: readonly string[];
  reveal: readonly string[];
  own: readonly string[];
  home: string;
  real: (p: string) => string | null;
  isDir: (p: string) => boolean;
}): HiddenSet {
  const expand = (p: string) => (p === "~" ? o.home : p.startsWith("~/") ? path.join(o.home, p.slice(2)) : p);
  const revealed = new Set(o.reveal.map((r) => path.resolve(expand(r))));
  const wanted = [
    ...o.defaults.filter((d) => !revealed.has(path.resolve(expand(d)))),
    ...o.extra,
    ...o.own,
  ];
  const dirs: string[] = [];
  const files: string[] = [];
  const skipped: { path: string; why: string }[] = [];
  for (const w of wanted) {
    const abs = path.resolve(expand(w));
    const r = o.real(abs);
    if (!r) continue; // absent: nothing to hide
    if (!isSafePath(r)) { skipped.push({ path: w, why: "its path has characters the sandbox will not pass on, so it stays visible" }); continue; }
    if (r === "/" || r === o.home) { skipped.push({ path: w, why: "too broad to hide" }); continue; }
    const list = o.isDir(r) ? dirs : files;
    if (!list.includes(r)) list.push(r);
  }
  // A folder hidden as an empty read-only tmpfs already covers everything in
  // it, and bwrap cannot create a mount point inside one: gpg-agent's ssh
  // socket (/run/user/<uid>/gnupg/S.gpg-agent.ssh, the usual SSH_AUTH_SOCK
  // where gpg-agent serves ssh) failed every boxed command. Drop what a hidden
  // folder covers, whichever order the two were listed in.
  const covered = (p: string) => dirs.some((d) => d !== p && inside(p, d));
  return { dirs: dirs.filter((d) => !covered(d)), files: files.filter((f) => !covered(f)), skipped };
}

export interface WriteSet {
  /** Folders (and the odd file) a sandboxed command may write, realpath'd, none inside another. */
  writable: string[];
  /** Paths inside a writable folder that stay read-only: the claw's own controls. */
  readOnly: string[];
  /** Configured entries that were dropped, and why — the doctor prints these. */
  skipped: { path: string; why: string }[];
  /** Set when the working folder itself is read-only, saying why. */
  cwdNote: string;
}

/**
 * Which paths a command run from `cwd` may write.
 *
 * The working folder is writable when it is an ordinary folder under home —
 * that is where a build, a commit or an install legitimately writes. It is
 * not when it is home itself, a hidden folder straight under home (autostart
 * entries and shell rc files live there), or outside home: the model picks
 * cwd, so cwd must never be the way to make ~ or /etc writable. Everything
 * is resolved through `real` first, so a symlink cannot smuggle `/` in under
 * an innocent name.
 */
export function planWrites(o: {
  cwd: string;
  configured: readonly string[];
  home: string;
  tmpDirs: readonly string[];
  protectedPaths: readonly string[];
  real: (p: string) => string | null;
}): WriteSet {
  const roots: string[] = [];
  const skipped: { path: string; why: string }[] = [];

  for (const t of o.tmpDirs) {
    const r = o.real(t);
    if (r && isSafePath(r) && !tooBroad(r, o.home)) roots.push(r);
  }

  for (const c of o.configured) {
    const n = normalisePath(c, o.home);
    if ("why" in n) { skipped.push({ path: c, why: n.why }); continue; }
    const r = o.real(n.path);
    if (!r) { skipped.push({ path: c, why: "does not exist" }); continue; }
    const broad = isSafePath(r) ? tooBroad(r, o.home) : "resolves to a path with characters the sandbox will not pass on";
    if (broad) { skipped.push({ path: c, why: broad }); continue; }
    roots.push(r);
  }

  let cwdNote = "";
  const realCwd = o.real(o.cwd);
  if (!realCwd || !isSafePath(realCwd)) {
    cwdNote = "this folder's path has characters the sandbox will not pass on";
  } else if (!roots.some((r) => inside(realCwd, r))) {
    const broad = tooBroad(realCwd, o.home);
    if (broad) cwdNote = `this folder is ${broad}`;
    else if (!inside(realCwd, o.home)) cwdNote = "this folder is outside your home folder";
    else if (path.relative(o.home, realCwd).split("/")[0].startsWith(".")) cwdNote = "this folder is a hidden folder in your home";
    else roots.push(realCwd);
  }

  // Nested entries add nothing to a bind and lengthen every label.
  const unique = [...new Set(roots)];
  const writable = unique.filter((r) => !unique.some((other) => other !== r && inside(r, other)));

  const readOnly: string[] = [];
  for (const p of o.protectedPaths) {
    const r = o.real(p) ?? path.resolve(p);
    if (isSafePath(r) && writable.some((w) => inside(r, w)) && !readOnly.includes(r)) readOnly.push(r);
  }
  return { writable, readOnly, skipped, cwdNote };
}

/**
 * What the claw reads back as configuration or instructions. A sandboxed
 * command running in this install may build and test it, but not rewrite the
 * config that sets the sandbox, the keys, the data dir (history, memory, the
 * schedule) or the workspace, whose SOUL.md and SCHEDULE.md are read as
 * standing orders — write_file guards those with a card; the shell must not
 * be the way round it.
 *
 * An installed claw protects two more things whole: its code, and the
 * owner's folder. A clone or a download is its own build tree, so a boxed
 * `npm run build` there is legitimate and its source stays writable (known
 * gap 5 in docs/SECURITY-ARCHITECTURE.md). An installer's copy is never
 * built in place — upgrades come from the next installer — so no command has
 * any business writing it, and wherever it lands (a writable ~/Applications,
 * an AppImage unpacked under /tmp) it is mounted read-only. The owner's
 * folder holds nothing a command should change either, and it is where a
 * planted `.mcp.json` would be read at the next start.
 */
export function protectedFor(r: {
  config: string; home: string; data: string; code: string; installed: boolean; mcp: string;
}): string[] {
  const out = [r.config, path.join(r.home, ".env"), r.data, path.join(r.home, "workspace"), r.mcp];
  if (r.installed) out.push(r.code);
  if (r.home !== r.code) out.push(r.home);
  return out;
}

export function protectedPaths(): string[] {
  return protectedFor({
    config: CONFIG_FILE, home: HOME_ROOT, data: DATA_DIR, code: ROOT, installed: INSTALLED, mcp: cunningclawMcpPath(),
  });
}

function assertSafe(paths: readonly string[]): void {
  for (const p of paths) {
    if (!isSafePath(p) || !path.isAbsolute(p)) throw new Error(`sandbox: refusing unsafe path ${JSON.stringify(p)}`);
  }
}

// ---------------------------------------------------------------------------
// Builders — pure.
// ---------------------------------------------------------------------------

export interface BoxSpec {
  writable: readonly string[];
  readOnly: readonly string[];
  /** Secret paths replaced by empty stand-ins. Absent = none (the engine probe). */
  hidden?: { dirs: readonly string[]; files: readonly string[] };
  network: boolean;
  /** A name-lookup file for the box and the file it stands in for, when the box has a network of its own. */
  resolv?: { file: string; over: string };
  shell: string;
  command: string;
}

/**
 * A network of its own for a boxed command: the internet, and nothing on
 * this machine.
 *
 * bubblewrap either shares the host's network or gives none. Shared, a boxed
 * command can open any port this machine listens on, and two of those are
 * the keys to everything the box exists to withhold: Chrome's DevTools port,
 * which has no password and drives the profile signed in to the operator's
 * mail, and the HUD (security review, 9 Dec 2026). `pasta` (the passt
 * package) runs the command in a network namespace whose traffic it carries
 * out through ordinary sockets of its own, so the internet works, while the
 * namespace's loopback is its own and reaches nothing here.
 *
 * Each flag was settled by running it on the operator's Ubuntu 24.04 machine
 * on 9 December 2026, with a listener on 127.0.0.1 and the HUD up:
 *  - with pasta's defaults the box reached the listener (200): it forwards
 *    the host's listening ports into the namespace unless told not to. With
 *    -T none -U none (namespace to host) and -t none -u none (host to
 *    namespace) the listener and the HUD both gave 000.
 *  - --no-map-gw stops the gateway's address standing in for this machine.
 *  - names: the host's resolver is 127.0.0.53, which the box rightly cannot
 *    reach, and neither --dns-forward nor the router's address worked there.
 *    A resolv.conf naming public resolvers, bound over the real one, did
 *    (https://example.com gave 200). So the box looks names up with
 *    sandbox.dns, and does not know the tailnet's or the LAN's own names.
 */
export function ownNetArgs(): string[] {
  return ["--config-net", "--no-map-gw", "-T", "none", "-U", "none", "-t", "none", "-u", "none", "--quiet", "--"];
}

/** What pasta says on every run that is not the command's own output. */
export function stripNetNoise(stderr: string): string {
  return stderr.split("\n").filter((l) => !/^(No routable interface for IPv[46]|Couldn't get any nameserver address)/.test(l)).join("\n");
}

/**
 * The bubblewrap argv. The command is one argument after `-c`, never spliced.
 *
 * The box has processes of its own and a /proc of its own. It used to share
 * the machine's, so that `ps` and `top` in the box could answer "what is
 * eating my CPU". But a shared /proc is every process's environment for the
 * reading: `cat /proc/<the claw's pid>/environ` handed a boxed command every
 * key in .env and the HUD's token, which is the one thing sandboxEnv exists
 * to withhold, and Chrome and the connectors the claw starts carry the same
 * environment (an outside review, 12 Dec 2026). There is no hiding one
 * process at a time: more start after the box does. So ps in the box now
 * shows the box (ownProcessesNote says so on the result, since a quiet
 * machine that looks right is worse than a refusal), and the machine's own
 * processes come from system_status, which the claw reads itself with no
 * environment column. The rest is unshared too; --die-with-parent makes the timeout's kill reach the
 * command, and --new-session stops it pushing keystrokes into a terminal
 * through TIOCSTI. /dev is a fresh minimal one: no disks, no camera. There is
 * no --chdir: with / bound whole, bwrap keeps the cwd it was spawned in, so a
 * working folder whose name the whitelist refuses still runs (read-only).
 */
export function bwrapArgs(o: BoxSpec): string[] {
  const hidden = o.hidden ?? { dirs: [], files: [] };
  assertSafe([...o.writable, ...o.readOnly, ...hidden.dirs, ...hidden.files, o.shell]);
  const a = [
    "--die-with-parent", "--new-session",
    "--unshare-user-try", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try", "--unshare-pid",
  ];
  if (!o.network) a.push("--unshare-net");
  a.push("--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc");
  if (o.resolv) {
    assertSafe([o.resolv.file, o.resolv.over]);
    a.push("--ro-bind", o.resolv.file, o.resolv.over);
  }
  for (const w of o.writable) a.push("--bind", w, w);
  // After the writable binds, so a protected path inside one wins.
  for (const r of o.readOnly) a.push("--ro-bind-try", r, r);
  // Last of all, so a secret inside a writable or read-only bind is still hidden.
  for (const d of hidden.dirs) a.push("--tmpfs", d, "--remount-ro", d);
  for (const f of hidden.files) a.push("--ro-bind", "/dev/null", f);
  a.push("--", o.shell, "-c", o.command);
  return a;
}

/**
 * The macOS Seatbelt profile. Later rules override earlier ones, so: allow
 * everything, deny every write, allow writes under the chosen folders minus
 * the protected paths. Network off denies IP but leaves Unix sockets, which
 * is also what an unshared network namespace does on Linux.
 */
export function sbplProfile(o: Pick<BoxSpec, "writable" | "readOnly" | "network" | "hidden">): string {
  const hidden = o.hidden ?? { dirs: [], files: [] };
  assertSafe([...o.writable, ...o.readOnly, ...hidden.dirs, ...hidden.files]);
  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") ' +
      '(literal "/dev/dtracehelper") (regex #"^/dev/fd/[0-9]+$") (regex #"^/dev/ttys[0-9]+$"))',
  ];
  for (const w of o.writable) {
    const guards = o.readOnly.filter((r) => inside(r, w));
    lines.push(guards.length
      ? `(allow file-write* (require-all (subpath "${w}")${guards.map((g) => ` (require-not (subpath "${g}"))`).join("")}))`
      : `(allow file-write* (subpath "${w}"))`);
  }
  if (!o.network) lines.push("(deny network*)", "(allow network* (remote unix-socket))");
  // Last, so they win over the allows above: secrets can be neither read nor written.
  for (const d of hidden.dirs) lines.push(`(deny file-read* file-write* (subpath "${d}"))`);
  for (const f of hidden.files) lines.push(`(deny file-read* file-write* (literal "${f}"))`);
  return lines.join("\n");
}

export function sandboxExecArgs(o: BoxSpec): string[] {
  assertSafe([o.shell]);
  return ["-p", sbplProfile(o), o.shell, "-c", o.command];
}

// ---------------------------------------------------------------------------
// Detection — injected deps, cached for the running claw.
// ---------------------------------------------------------------------------

export type Engine = "bwrap" | "sandbox-exec";

export interface Detection {
  engine: Engine | null;
  /** Present when engine is null: why there is no sandbox, in the operator's words. */
  why: string;
  /** The fix, or what to expect when there is none. */
  fix: string;
  /** True when `pasta` is here and works: a boxed command can be given a network of its own. */
  ownNet?: boolean;
  /** Why not, when it is not, for the doctor. */
  ownNetWhy?: string;
}

export interface DetectDeps {
  host: () => Host;
  hasBin: (bin: string) => Promise<boolean>;
  /** Run the engine once; resolve null on success, or the first line of what went wrong. */
  probe: (file: string, args: string[]) => Promise<string | null>;
}

const BWRAP_FIX = "sudo apt install bubblewrap (Fedora: sudo dnf install bubblewrap; Arch: sudo pacman -S bubblewrap)";
const NO_FIX = "nothing to install — commands run on the host, behind the approval cards";

export const ENGINE_NAME: Record<Engine, string> = { bwrap: "bubblewrap", "sandbox-exec": "sandbox-exec" };

async function realProbe(file: string, args: string[]): Promise<string | null> {
  try {
    await execFileAsync(file, args, { timeout: 5000, killSignal: "SIGKILL" });
    return null;
  } catch (err: any) {
    return String(err?.stderr || err?.message || err).trim().split("\n")[0].slice(0, 160) || "failed";
  }
}

const realDeps: DetectDeps = { host, hasBin, probe: realProbe };

/**
 * Is a sandbox usable here? Installed is not enough: bubblewrap needs
 * unprivileged user namespaces, which some kernels and AppArmor policies
 * switch off, so the probe runs the real flags once on `true`.
 */
export async function detectEngine(deps: DetectDeps = realDeps): Promise<Detection> {
  const h = deps.host();
  if (h === "linux") {
    if (!(await deps.hasBin("bwrap"))) return { engine: null, why: "bubblewrap is not installed", fix: BWRAP_FIX };
    const err = await deps.probe("bwrap", bwrapArgs({
      writable: [], readOnly: [], network: true, shell: "/bin/sh", command: "true",
    }));
    if (err) {
      return {
        engine: null,
        why: `bubblewrap is installed but cannot start here (${err})`,
        fix: "unprivileged user namespaces are probably switched off (on Ubuntu 24.04+, AppArmor's bwrap profile allows them); or set sandbox.mode to \"off\"",
      };
    }
    if (!(await deps.hasBin("pasta"))) {
      return { engine: "bwrap", why: "", fix: "", ownNet: false, ownNetWhy: "pasta is not installed (sudo apt install passt)" };
    }
    const netErr = await deps.probe("pasta", [...ownNetArgs(), "bwrap", ...bwrapArgs({
      writable: [], readOnly: [], network: true, shell: "/bin/sh", command: "true",
    })]);
    return netErr
      ? { engine: "bwrap", why: "", fix: "", ownNet: false, ownNetWhy: `pasta cannot start here (${netErr})` }
      : { engine: "bwrap", why: "", fix: "", ownNet: true };
  }
  if (h === "darwin") {
    if (!(await deps.hasBin("sandbox-exec"))) return { engine: null, why: "sandbox-exec is missing from this Mac", fix: NO_FIX };
    const err = await deps.probe("sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"]);
    if (err) return { engine: null, why: `sandbox-exec cannot start here (${err})`, fix: NO_FIX };
    return { engine: "sandbox-exec", why: "", fix: "" };
  }
  if (h === "win32") return { engine: null, why: "Windows has no shell sandbox the claw can use", fix: NO_FIX };
  return { engine: null, why: "this OS has no supported shell sandbox", fix: NO_FIX };
}

let cached: Promise<Detection> | null = null;
let settled: Detection | null = null;

/** The detection for this running claw, probed once. */
export function detect(): Promise<Detection> {
  if (!cached) {
    cached = detectEngine().then((d) => (settled = d));
  }
  return cached;
}

/** Pin the detection (or clear it with null) so a test does not depend on what this machine has installed. */
export function setDetectionForTests(d: Detection | null): void {
  settled = d;
  cached = d ? Promise.resolve(d) : null;
}

// ---------------------------------------------------------------------------
// The decision — pure.
// ---------------------------------------------------------------------------

export type Plan =
  | { kind: "sandboxed"; engine: Engine; file: string; args: string[]; label: string; writes: WriteSet; network: boolean; ownNet?: boolean; mode: SandboxMode; hidden: HiddenSet; env?: NodeJS.ProcessEnv }
  | { kind: "host"; label: string; why: string; askFirst: boolean }
  | { kind: "refuse"; text: string };

/**
 * One program that opens something in the desktop session. A browser or
 * editor started inside the box inherits a read-only home and dies, often
 * after xdg-open has already exited 0 — a silent failure of a command that is
 * auto-approved today. A single launcher with nothing chained is exempt; the
 * open tool does the same job without a shell.
 */
export function isLauncher(command: string): boolean {
  const c = command.trim();
  if (/[;&|<>`$()\n\r\\]/.test(c)) return false;
  // notify-send and playerctl speak to the desktop over D-Bus, which the box
  // now hides; alone, with nothing chained, they cannot carry anything out.
  return /^(xdg-open|gio\s+open|gtk-launch|open)\s+\S/.test(c) || /^(notify-send|playerctl)(\s|$)/.test(c);
}

function show(paths: readonly string[], home: string): string {
  return paths.map((p) => collapseHome(p, home)).join(", ");
}

/**
 * Turn settings, detection and the write set into what actually runs.
 *
 * Every label is a pure function of its inputs — no clock, no counter — so
 * the Ouroboros guard still sees two identical runs as identical.
 */
export function decide(o: {
  settings: SandboxSettings;
  detection: Detection;
  unsandboxed: boolean;
  writes: WriteSet;
  /** Secret paths to hide inside the box; none when absent. */
  hidden?: HiddenSet;
  /** The environment the boxed command gets, secrets stripped; inherited when absent. */
  env?: NodeJS.ProcessEnv;
  /** The box's own name-lookup file, when it is to have a network of its own (boxResolv). */
  resolv?: { file: string; over: string };
  shell: string;
  command: string;
  home: string;
}): Plan {
  const { settings, detection } = o;
  if (settings.mode === "off") {
    const why = 'sandbox.mode is "off" in claw.config.json';
    return { kind: "host", label: `[unsandboxed: ${why}]`, why, askFirst: false };
  }
  if (!detection.engine) {
    if (settings.mode === "required") {
      return {
        kind: "refuse",
        text:
          `Refused: sandbox.mode is "required", but ${detection.why}. Nothing ran. ` +
          `Fix: ${detection.fix} — or the operator can set sandbox.mode to "auto" in claw.config.json.`,
      };
    }
    return { kind: "host", label: `[unsandboxed: ${detection.why} — this ran directly on the host]`, why: detection.why, askFirst: false };
  }
  if (o.unsandboxed) {
    if (settings.mode === "required") {
      return {
        kind: "refuse",
        text:
          'Refused: sandbox.mode is "required", so nothing runs outside the sandbox, not even with approval. ' +
          "Nothing ran. If this must run on the host, the operator can run it in a terminal, or set sandbox.mode " +
          'to "auto" in claw.config.json.',
      };
    }
    const why = "the operator approved running this outside the sandbox";
    return { kind: "host", label: `[unsandboxed: ${why}]`, why, askFirst: true };
  }
  if (settings.mode === "auto" && isLauncher(o.command)) {
    const why = "it launches an app, which has to live in your desktop session";
    return { kind: "host", label: `[unsandboxed: ${why}]`, why, askFirst: false };
  }
  const hidden = o.hidden ?? { dirs: [], files: [], skipped: [] };
  const spec: BoxSpec = {
    writable: o.writes.writable, readOnly: o.writes.readOnly, network: settings.network,
    hidden, shell: o.shell, command: o.command,
  };
  const engine = detection.engine;
  // A network of its own: only with bubblewrap, the network on, pasta proved
  // to work here, and a lookup file to give it.
  const ownNet = engine === "bwrap" && settings.network && settings.isolateLocal && detection.ownNet === true && !!o.resolv;
  if (ownNet) spec.resolv = o.resolv;
  const inner = engine === "bwrap" ? bwrapArgs(spec) : sandboxExecArgs(spec);
  const file = ownNet ? "pasta" : engine;
  const args = ownNet ? [...ownNetArgs(), "bwrap", ...inner] : inner;
  const net = !settings.network ? "off" : ownNet ? "on (the internet; not this computer's own services)" : "on";
  const label =
    `[sandboxed by ${ENGINE_NAME[engine]} — writes only to: ${show(o.writes.writable, o.home) || "nowhere"}` +
    `${o.writes.cwdNote ? ` (read-only here: ${o.writes.cwdNote})` : ""}; network ${net}` +
    `${hidden.dirs.length + hidden.files.length ? "; keys and sign-ins hidden" : ""}]`;
  return { kind: "sandboxed", engine, file, args, label, writes: o.writes, network: settings.network, ownNet, mode: settings.mode, hidden, env: o.env };
}

/** One line for the approval card, so the operator knows what a yes lets loose. */
export function cardNote(plan: Plan, home = os.homedir()): string {
  if (plan.kind === "sandboxed") {
    const net = !plan.network ? "off" : plan.ownNet ? "on, but not to this computer's own services" : "on";
    return `\n\nRuns sandboxed (${ENGINE_NAME[plan.engine]}): it can write only to ${show(plan.writes.writable, home) || "nowhere"}; network ${net}.`;
  }
  if (plan.kind === "host" && plan.askFirst) {
    return "\n\nRuns OUTSIDE the sandbox, directly on this machine: it can write anywhere you can.";
  }
  if (plan.kind === "host") return `\n\nRuns unsandboxed: ${plan.why}.`;
  return "";
}

/**
 * What to add to the result of a command that lists processes, when it ran in
 * the box: it saw the box's own, not the machine's.
 */
export function ownProcessesNote(command: string, plan: Plan): string {
  if (plan.kind !== "sandboxed" || plan.engine !== "bwrap") return "";
  if (!/(^|[|;&]\s*)(ps|top|htop|pgrep|pidof|pstree|kill|pkill|killall)\b/.test(command.trim())) return "";
  return (
    "\n\n[sandbox] A sandboxed command sees only its own processes, so this is not the machine's list. " +
    "For what is running on this computer and what is using it, call system_status."
  );
}

/**
 * Say so when a failure is the sandbox's doing. Left unexplained, "Read-only
 * file system" sends a model hunting for a different path, a sudo, or a way
 * round — exactly the wrong lesson. The only way out is the card.
 */
export function explainSandboxFailure(output: string, plan: Plan, home = os.homedir()): string {
  if (plan.kind !== "sandboxed") return "";
  if (/^bwrap: |sandbox-exec: |spawn (bwrap|sandbox-exec|pasta) ENOENT/m.test(output)) {
    return (
      "\n\n[sandbox] The sandbox itself failed to start, so the command did not run. This is the machine, " +
      "not the command. Tell the operator; `npm run doctor` names the fix."
    );
  }
  const way = plan.mode === "required"
    ? 'sandbox.mode is "required", so there is no way round it from here: tell the operator which folder it ' +
      "needs, so they can add it to sandbox.writable in claw.config.json or run it themselves."
    : "If it genuinely has to, call run_command again with the same command and unsandboxed: true — the " +
      "operator is asked every time, and anything it did before the refusal has already happened. If that " +
      "folder is everyday work, they can add it to sandbox.writable in claw.config.json.";
  if (/Read-only file system|EROFS|Operation not permitted/.test(output)) {
    const guarded = plan.writes.readOnly.length
      ? " (inside those, the claw's own config, .env, data and workspace stay read-only)"
      : "";
    return (
      `\n\n[sandbox] That looks like the sandbox refusing a write, not a fault in the command: it may write only ` +
      `to ${show(plan.writes.writable, home) || "nowhere"}${guarded}. Do not hunt for another path or a workaround. ${way}`
    );
  }
  // A box with a network of its own has a loopback of its own: nothing this
  // machine listens on is there, and a server started by an earlier command
  // was in a different box. Said plainly, or the model goes looking for the
  // "crashed" server.
  if (plan.ownNet && /(127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)[^\n]*(refused|unreachable)|(refused|unreachable|ECONNREFUSED)[^\n]*(127\.0\.0\.1|localhost|\[?::1\]?)/i.test(output)) {
    return (
      "\n\n[sandbox] That looks like the sandbox, not a dead server: a sandboxed command has a network of its own " +
      "and cannot reach anything listening on this computer, nor a server an earlier command started. Start the " +
      "server and test it in the same command, show a built site with the preview tool, or " + way
    );
  }
  const hiddenCount = plan.hidden.dirs.length + plan.hidden.files.length;
  if (hiddenCount && /Permission denied \(publickey|Host key verification failed|could not read (Username|Password)|gh auth login|Unable to locate credentials|no credentials|gpg: .*(secret key|keyring)|\/\.ssh\/|\.git-credentials|\.netrc/i.test(output)) {
    return (
      `\n\n[sandbox] That looks like a missing key, and that is the sandbox: ssh keys, git and cloud credentials, ` +
      `keyrings and browser profiles are hidden from sandboxed commands (${show([...plan.hidden.dirs, ...plan.hidden.files], home)}), ` +
      `so nothing in the box can read them and send them anywhere. Do not hunt for the key or another route. ` +
      (plan.mode === "required"
        ? "sandbox.mode is \"required\", so there is no card for this: tell the operator, who can run it themselves "
        : "If it genuinely needs the key, call run_command again with the same command and unsandboxed: true — the " +
          "operator is asked every time. If git over ssh is everyday work, the operator ") +
      `can add "~/.ssh" to sandbox.reveal in claw.config.json.`
    );
  }
  if (!plan.network && /Could not resolve host|Temporary failure in name resolution|Network is unreachable|EAI_AGAIN|ENOTFOUND|ENETUNREACH/.test(output)) {
    return `\n\n[sandbox] The sandbox has no network (sandbox.network is false), so that failure is the sandbox. ${way}`;
  }
  return "";
}

// ---------------------------------------------------------------------------
// The impure edge tools.ts calls.
// ---------------------------------------------------------------------------

function realOrNull(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * Configured folders that do not exist yet are created when they are plain
 * folders under home: ~/sites is where the claw builds websites, and a fresh
 * install that has never built one would otherwise fail its first `mkdir -p
 * ~/sites/x` against a read-only home. Hidden ones (caches) are left alone.
 */
function ensureFolders(configured: readonly string[], home: string): void {
  for (const c of configured) {
    const n = normalisePath(c, home);
    if ("why" in n || fs.existsSync(n.path) || tooBroad(n.path, home)) continue;
    if (!inside(n.path, home) || path.relative(home, n.path).split("/").some((s) => s.startsWith("."))) continue;
    try { fs.mkdirSync(n.path, { recursive: true }); } catch { /* reported as skipped */ }
  }
}

export function currentWrites(cwd: string, settings = sandboxSettings(), home = os.homedir()): WriteSet {
  ensureFolders(settings.writable, home);
  return planWrites({
    cwd,
    configured: settings.writable,
    home,
    tmpDirs: [os.tmpdir(), "/tmp"],
    protectedPaths: protectedPaths(),
    real: realOrNull,
  });
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Whether the operator has asked for ssh to work in the box (sandbox.reveal has ~/.ssh) — the agent goes with the keys. */
function sshRevealed(settings: SandboxSettings, home: string): boolean {
  const ssh = path.join(home, ".ssh");
  return settings.reveal.some((r) => path.resolve(r.startsWith("~/") ? path.join(home, r.slice(2)) : r) === ssh);
}

export function currentHidden(settings = sandboxSettings(), home = os.homedir()): HiddenSet {
  return planHidden({
    defaults: [...DEFAULT_HIDDEN, ...sessionSockets(process.env, home, { keepSshAgent: sshRevealed(settings, home) })],
    extra: settings.hide, reveal: settings.reveal, own: ownSecrets(),
    home, real: realOrNull, isDir: isDirectory,
  });
}

/** The boxed command's environment: process.env without credentials or the session's signposts. */
export function currentSandboxEnv(settings = sandboxSettings(), home = os.homedir()): { env: NodeJS.ProcessEnv; removed: string[] } {
  let names: string[] = [];
  try { names = dotEnvNames(fs.readFileSync(path.join(HOME_ROOT, ".env"), "utf-8")); } catch { /* no .env: nothing extra to drop */ }
  return sandboxEnv(process.env, names, { keepSshAgent: sshRevealed(settings, home) });
}

/**
 * The name-lookup file a box with its own network is given, and the file it
 * is bound over: /etc/resolv.conf itself, or whatever it links to (on Ubuntu
 * a file under /run/systemd/resolve). Undefined when either cannot be had,
 * and then the box shares the network as before.
 */
export function boxResolv(dns: readonly string[], real: (p: string) => string | null = realOrNull): { file: string; over: string } | undefined {
  const over = real("/etc/resolv.conf");
  if (!over || !isSafePath(over)) return undefined;
  try {
    const file = path.join(privateTmp("cunningclaw-net"), "resolv.conf");
    const body = `${dns.map((a) => `nameserver ${a}`).join("\n")}\n`;
    if (!fs.existsSync(file) || fs.readFileSync(file, "utf-8") !== body) fs.writeFileSync(file, body, { mode: 0o644 });
    return isSafePath(file) ? { file, over } : undefined;
  } catch {
    return undefined;
  }
}

/** Decide how `command` runs from `cwd`. HARD_DENY has already run; this never relaxes it. */
export async function prepareCommand(o: { command: string; cwd: string; shell?: string; unsandboxed: boolean }): Promise<Plan> {
  const settings = sandboxSettings();
  const home = os.homedir();
  const off: Detection = { engine: null, why: "", fix: "" };
  const detection = settings.mode === "off" ? off : await detect();
  const writes = detection.engine ? currentWrites(o.cwd, settings, home) : { writable: [], readOnly: [], skipped: [], cwdNote: "" };
  const hidden = detection.engine ? currentHidden(settings, home) : undefined;
  const env = detection.engine ? currentSandboxEnv(settings, home).env : undefined;
  const shell = o.shell && isSafePath(o.shell) ? o.shell : "/bin/sh";
  const resolv = detection.ownNet && settings.network && settings.isolateLocal ? boxResolv(settings.dns) : undefined;
  return decide({ settings, detection, unsandboxed: o.unsandboxed, writes, hidden, env, resolv, shell, command: o.command, home });
}

/** One clause for the model's self-knowledge. Starts the probe if nothing has yet. */
export function sandboxSummary(): string {
  const s = sandboxSettings();
  if (s.mode === "off") return "shell unsandboxed (sandbox.mode off)";
  if (!settled) {
    void detect();
    return "shell sandbox still being checked";
  }
  return settled.engine
    ? `shell commands run sandboxed (${ENGINE_NAME[settled.engine]}) — pass unsandboxed: true only when one must write outside it${settled.engine === "bwrap" ? "; a sandboxed command sees only its own processes, so use system_status for the machine's" : ""}`
    : `shell unsandboxed (${settled.why})`;
}

/** The doctor's row: what the shell runs in, and the fix. Probes fresh each time. */
export async function sandboxDoctor(deps: DetectDeps = realDeps): Promise<{ status: "ok" | "warn" | "fail"; line: string }> {
  const s = sandboxSettings();
  if (s.mode === "off") {
    return { status: "warn", line: 'Shell sandbox: off (sandbox.mode is "off") — commands run directly on the host, behind the approval cards' };
  }
  const d = await detectEngine(deps);
  if (!d.engine) {
    return s.mode === "required"
      ? { status: "fail", line: `Shell sandbox: required, but ${d.why} — every shell command will be refused. Fix: ${d.fix}` }
      : { status: "warn", line: `Shell sandbox: none — ${d.why}; commands run unsandboxed until then. Fix: ${d.fix}` };
  }
  const home = os.homedir();
  const w = planWrites({
    cwd: HOME_ROOT, configured: s.writable, home, tmpDirs: [os.tmpdir(), "/tmp"],
    protectedPaths: protectedPaths(), real: realOrNull,
  });
  // A folder that does not exist yet is not a mistake (it is created, or
  // bound, once it does); one refused as too broad or oddly named is.
  const refused = w.skipped.filter((k) => k.why !== "does not exist");
  const note = refused.length
    ? ` · ignored in sandbox.writable: ${refused.map((k) => `${k.path} (${k.why})`).join(", ")}`
    : "";
  const h = currentHidden(s, home);
  const hiddenList = [...h.dirs, ...h.files].map((p) => collapseHome(p, home));
  const stripped = currentSandboxEnv(s, home).removed;
  const hiddenNote = (hiddenList.length ? `; hidden from commands: ${hiddenList.join(", ")}` : "") +
    (stripped.length ? `; kept out of their environment: ${stripped.join(", ")}` : "");
  const unhidden = h.skipped.length ? ` · could not hide: ${h.skipped.map((k) => `${k.path} (${k.why})`).join(", ")}` : "";
  // A shared network is a warning on Linux: a boxed command can then reach
  // the browser's control port and the HUD on this machine.
  const shared = d.engine === "bwrap" && s.network && !(s.isolateLocal && d.ownNet);
  const netLine = !s.network ? "off"
    : !shared && d.engine === "bwrap" ? "on, kept off this computer's own services"
    : d.engine !== "bwrap" ? "on"
    : !s.isolateLocal ? "on, and SHARED with this computer (sandbox.isolateLocal is false): a boxed command can reach the browser's control port and the HUD"
    : `on, and SHARED with this computer: a boxed command can reach the browser's control port and the HUD. Fix: ${d.ownNetWhy ?? "sudo apt install passt"}`;
  return {
    status: refused.length || h.skipped.length || shared ? "warn" : "ok",
    line: `Shell sandbox: ${ENGINE_NAME[d.engine]} (${s.mode}) — commands write only to their own folder, ` +
      `the temp dir and ${s.writable.join(", ") || "no other folders"}; network ${netLine}${hiddenNote}${note}${unhidden}`,
  };
}
