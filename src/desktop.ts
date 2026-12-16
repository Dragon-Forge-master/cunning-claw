import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { config } from "./config.js";
import * as win from "./windows.js";
import { hasBin, host, missing, unsupportedDesktop } from "./platform.js";
import { privateTmp } from "./private-tmp.js";
import { agentFromTitle, agentInTree, type Proc } from "./agent-prompt.js";
import type { ToolResultContent } from "./tools.js";

const execFileAsync = promisify(execFile);
/** Where a capture is held: a folder only this account can open (private-tmp.ts says why). */
const tmp = (): string => privateTmp("cunningclaw-shots");

async function runOsa(script: string): Promise<string> {
  if (!(await hasBin("osascript"))) throw new Error(missing("osascript"));
  return await new Promise<string>((resolve, reject) => {
    const child = execFile("osascript", [], { timeout: 15000 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message || "").trim() || "osascript failed"));
      else resolve(stdout.trim());
    });
    child.stdin?.end(script);
  });
}

/** Quote a JS string as an AppleScript string literal. */
export function appleString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

const KEY_CODES: Record<string, number> = {
  return: 36,
  enter: 36,
  tab: 48,
  escape: 53,
  esc: 53,
  space: 49,
  backspace: 51,
  delete: 51,
  up: 126,
  down: 125,
  left: 123,
  right: 124,
  home: 115,
  end: 119,
  page_up: 116,
  page_down: 121,
  f1: 122,
  f2: 120,
  f3: 99,
  f4: 118,
  f5: 96,
  f6: 97,
  f7: 98,
  f8: 100,
  f9: 101,
  f10: 109,
  f11: 103,
  f12: 111,
};

const MOD_MAP: Record<string, string> = {
  ctrl: "command",
  control: "command",
  alt: "option",
  option: "option",
  shift: "shift",
  super: "command",
  meta: "command",
  cmd: "command",
  command: "command",
  win: "command",
};

export interface DarwinChord {
  mods: string[];
  keystroke?: string;
  keyCode?: number;
}

/**
 * Translate an xdotool chord list (`ctrl+s`, `alt+Tab`, `Return`) into
 * System Events AppleScript. Linux ctrl → macOS command, because that is
 * the shortcut the user actually means.
 */
export function parseLinuxChord(chord: string): DarwinChord {
  const parts = chord.split("+").map((p) => p.trim()).filter(Boolean);
  const rawKey = parts.pop() ?? "";
  let mods = parts.map((p) => MOD_MAP[p.toLowerCase()]).filter((m): m is string => Boolean(m));

  // Linux alt+Tab is the app switcher; on macOS that is command+tab.
  if (rawKey.toLowerCase() === "tab" && mods.includes("option") && !mods.includes("command")) {
    mods = mods.map((m) => (m === "option" ? "command" : m));
  }
  mods = [...new Set(mods)];

  const named = KEY_CODES[rawKey.toLowerCase()];
  if (named !== undefined) return { mods, keyCode: named };
  if (rawKey.length === 1) return { mods, keystroke: rawKey.toLowerCase() };
  const symbols: Record<string, string> = { plus: "+", minus: "-", equal: "=", comma: ",", period: "." };
  if (symbols[rawKey.toLowerCase()]) return { mods, keystroke: symbols[rawKey.toLowerCase()] };
  return { mods, keystroke: rawKey };
}

function chordToApple(chord: DarwinChord): string {
  const using = chord.mods.length ? ` using ${chord.mods.map((m) => `${m} down`).join(", ")}` : "";
  if (chord.keyCode !== undefined) return `key code ${chord.keyCode}${using}`;
  return `keystroke ${appleString(chord.keystroke ?? "")}${using}`;
}

export function keysToDarwinScript(keys: string): string {
  const lines = keys.trim().split(/\s+/).filter(Boolean).map((c) => `  ${chordToApple(parseLinuxChord(c))}`);
  return `tell application "System Events"\n${lines.join("\n")}\nend tell`;
}

export function textToDarwinScript(text: string): string {
  const chunks = text.split("\n");
  const lines: string[] = ["tell application \"System Events\""];
  for (let i = 0; i < chunks.length; i++) {
    if (chunks[i]) lines.push(`  keystroke ${appleString(chunks[i])}`);
    if (i < chunks.length - 1) lines.push("  key code 36");
  }
  lines.push("end tell");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Vision
// ---------------------------------------------------------------------------

/**
 * Which capture backend this platform uses — one value, so exactly one branch
 * of screenshot() can run. The bug this replaces was a control-flow
 * fallthrough that ran two.
 */
export function captureBackend(platform: string = host()): "windows" | "darwin" | "x11" {
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "darwin";
  return "x11";
}

async function captureLinux(raw: string, target: "screen" | "window"): Promise<boolean> {
  if (await hasBin("gnome-screenshot")) {
    try {
      await execFileAsync("gnome-screenshot", target === "window" ? ["-w", "-f", raw] : ["-f", raw], {
        timeout: 15000,
      });
      if (fs.existsSync(raw)) return true;
    } catch { /* fall through */ }
  }
  if (await hasBin("ffmpeg")) {
    let geom = "1920x1080";
    try {
      const { stdout } = await execFileAsync("xdotool", ["getdisplaygeometry"]);
      geom = stdout.trim().replace(/\s+/g, "x");
    } catch { /* use default */ }
    // Unguarded, this rejection escaped screenshot() entirely and killed the
    // tool call rather than falling through to the message that names the fix.
    try {
      await execFileAsync("ffmpeg", [
        "-f", "x11grab", "-video_size", geom, "-i", process.env.DISPLAY || ":0",
        "-frames:v", "1", "-y", raw,
      ], { timeout: 20000 });
    } catch { /* no X display, or ffmpeg without x11grab — say so below */ }
    return fs.existsSync(raw);
  }
  return false;
}

async function captureDarwin(raw: string): Promise<{ ok: boolean; error?: string }> {
  if (!(await hasBin("screencapture"))) return { ok: false, error: missing("screencapture") };
  try {
    await execFileAsync("screencapture", ["-x", raw], { timeout: 20000 });
    if (fs.existsSync(raw) && fs.statSync(raw).size > 0) return { ok: true };
    return {
      ok: false,
      error:
        "Screen capture produced an empty file. Grant Screen Recording to your terminal in System Settings → Privacy & Security → Screen Recording.",
    };
  } catch (err) {
    return {
      ok: false,
      error:
        `Screen capture failed. Grant Screen Recording to your terminal in System Settings → Privacy & Security → Screen Recording. ${(err as Error).message}`,
    };
  }
}

async function downscale(raw: string, out: string): Promise<string> {
  const width = String(config.desktop.maxImageWidth);
  if (await hasBin("ffmpeg")) {
    try {
      await execFileAsync("ffmpeg", [
        "-i", raw, "-vf", `scale='min(${width},iw)':-1`, "-y", out,
      ], { timeout: 20000 });
      if (fs.existsSync(out)) return out;
    } catch { /* keep the original */ }
  }
  if (host() === "darwin" && (await hasBin("sips"))) {
    try {
      await execFileAsync("sips", ["-Z", width, raw, "--out", out], { timeout: 20000 });
      if (fs.existsSync(out)) return out;
    } catch { /* keep the original */ }
  }
  return raw;
}

/**
 * Capture at full resolution into `raw`. Shared by the screenshot, which then
 * downscales for the model's eyes, and by read_screen, whose OCR needs every
 * pixel the screen has.
 */
export async function captureRaw(raw: string, target: "screen" | "window" = "screen", windowName?: string):
  Promise<{ ok: true } | { ok: false; error: string }> {
  if (host() === "other") return { ok: false, error: unsupportedDesktop() };
  fs.mkdirSync(path.dirname(raw), { recursive: true });
  if (fs.existsSync(raw)) fs.unlinkSync(raw);

  if (windowName) {
    // For a window-target shot, focus is required. For a SCREEN shot, a
    // windowName means "front this first": clicking Approve in the HUD steals
    // focus from the app being automated, so the next screenshot faithfully
    // photographed the HUD and the whole aim went stale. Refocus, then shoot.
    try { await focusWindow(windowName); } catch { /* best effort */ }
    await new Promise((r) => setTimeout(r, target === "window" ? 600 : 350));
  }

  // Exactly one backend runs, chosen from one value. This used to read
  // `if (win32) {…}` followed by `if (!captured && darwin) {…} else {x11}` —
  // so on Windows the first branch succeeded, `!captured` was then false, and
  // control fell into the ELSE and ran the X11 path anyway, throwing away a
  // perfectly good capture. With ffmpeg installed that meant an unhandled
  // x11grab rejection killing the tool call; without it, "no working
  // screenshot tool" plus a macOS hint, on Windows. A working subsystem
  // reported failure.
  const backend = captureBackend();
  let captured = false;
  if (backend === "windows") {
    try {
      await win.screenshot(raw);
      captured = fs.existsSync(raw);
    } catch { /* fall through to the shared failure message */ }
  } else if (backend === "darwin") {
    const result = await captureDarwin(raw);
    if (!result.ok) return { ok: false, error: result.error ?? missing("screencapture") };
    captured = true;
  } else {
    captured = await captureLinux(raw, target);
  }

  if (!captured) {
    const hint = backend === "x11"
      ? `${missing("gnome-screenshot")} (or ${installOr("ffmpeg")})`
      : backend === "windows"
        ? "PowerShell's System.Drawing capture failed — check that this session has a desktop to photograph."
        : missing("screencapture");
    return { ok: false, error: `Screen capture failed — no working screenshot tool. ${hint}` };
  }
  return { ok: true };
}

/**
 * Capture the screen (or one window) and return it as an image content block,
 * so Claude can actually look at it. Downscaled first — a raw 4K frame costs
 * far more tokens than it adds detail.
 */
export async function screenshot(target: "screen" | "window" = "screen", windowName?: string):
  Promise<ToolResultContent[]> {
  if (host() === "other") return [{ type: "text", text: unsupportedDesktop() }];

  const TMP = tmp();
  const raw = path.join(TMP, "raw.png");
  const out = path.join(TMP, "shot.png");
  if (fs.existsSync(out)) fs.unlinkSync(out);
  const cap = await captureRaw(raw, target, windowName);
  if (!cap.ok) return [{ type: "text", text: cap.error }];

  const final = await downscale(raw, out);

  // A capture tool can "succeed" into a zero-byte or truncated file — which
  // then rides to the model as an undecodable image and 400s the entire turn
  // ("Failed to decode image data"). No frame leaves here without a valid PNG
  // header and a sane size.
  const bytes = fs.existsSync(final) ? fs.statSync(final).size : 0;
  const probe = imageSize(final);
  if (!probe || bytes < 1024) {
    return [{
      type: "text",
      text:
        `Screenshot came back broken (${bytes} bytes, ${probe ? "odd header" : "not a valid PNG"}) — ` +
        `the capture glitched (window minimised or mid-redraw, perhaps). Take it again; ` +
        `if a window capture keeps failing, use target "screen" instead.`,
    }];
  }

  const data = fs.readFileSync(final).toString("base64");
  const kb = Math.round(bytes / 1024);

  // Report the geometry rather than leaving it to be worked out.
  //
  // The screenshot is downscaled to keep the token cost sane, so a coordinate
  // read off the image is not a screen coordinate. Cunning Claw had derived the
  // conversion factor by hand and written it into its own memory — which works
  // until the resolution changes and the remembered number is silently wrong.
  const shot = imageSize(final);
  const screen = await displaySize();
  const scale = shot && screen ? screen.w / shot.w : null;
  lastShot = shot && screen && target === "screen"
    ? { imageW: shot.w, imageH: shot.h, screenW: screen.w, screenH: screen.h }
    : null;

  const where = target === "window" ? windowName ?? "active window" : "the screen";
  const geometry = shot && screen
    ? target === "window"
      ? ` The image is ${shot.w}x${shot.h}; it is a window capture, so do NOT derive click ` +
        `coordinates from it — take a full-screen shot and use click_at instead.`
      : ` The image is ${shot.w}x${shot.h} and the screen is ${screen.w}x${screen.h} ` +
        `(scale ${scale!.toFixed(4)}). Use click_at with coordinates read straight off this ` +
        `image — it converts for you. Do not do the arithmetic yourself.`
    : "";

  return [
    { type: "image", source: { type: "base64", media_type: "image/png", data } },
    { type: "text", text: `[screenshot of ${where}, ${kb}KB.${geometry}]` },
  ];
}

/** Geometry of the last full-screen capture, so click_at can convert. */
let lastShot: { imageW: number; imageH: number; screenW: number; screenH: number } | null = null;

export function lastShotGeometry() {
  return lastShot;
}

/** PNG dimensions straight from the IHDR header — no decoder needed. */
function imageSize(file: string): { w: number; h: number } | null {
  try {
    const buf = fs.readFileSync(file).subarray(0, 33);
    if (buf.readUInt32BE(12) !== 0x49484452) return null; // "IHDR"
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  } catch {
    return null;
  }
}

/**
 * Screen size, per platform.
 *
 * This asked xdotool and nothing else, so on macOS it always returned null —
 * which nulled lastShot even after a perfectly good screencapture, suppressed
 * the geometry hint, and made every click_at answer "No full-screen screenshot
 * to measure against. Take one with take_screenshot first." That is advice the
 * caller has already followed, so it loops. The capture worked; only the
 * measurement was missing.
 */
async function displaySize(): Promise<{ w: number; h: number } | null> {
  if (host() === "darwin") {
    try {
      // AppleScript reports the desktop's logical bounds, which is the space
      // screencapture and `cliclick`-style coordinates both live in.
      const { stdout } = await execFileAsync("osascript", [
        "-e",
        'tell application "Finder" to get bounds of window of desktop',
      ], { timeout: 5000 });
      const nums = stdout.trim().split(",").map((n) => Number(n.trim()));
      const w = nums[2];
      const h = nums[3];
      return w && h ? { w, h } : null;
    } catch {
      return null;
    }
  }
  if (host() === "win32") {
    try {
      return await win.displaySize();
    } catch {
      return null;
    }
  }
  try {
    const { stdout } = await execFileAsync("xdotool", ["getdisplaygeometry"], { timeout: 5000 });
    const [w, h] = stdout.trim().split(/\s+/).map(Number);
    return w && h ? { w, h } : null;
  } catch {
    return null;
  }
}

/**
 * Click a point read off the last full-screen screenshot.
 *
 * The whole point is that the caller never converts. It reads a coordinate off
 * the image it was shown and says so; the scale is applied here, where the two
 * sizes are actually known.
 */
export async function clickAt(imageX: number, imageY: number, button = 1, window?: string): Promise<string> {
  if (host() === "other") return unsupportedDesktop();
  if (!lastShot) {
    return "No full-screen screenshot to measure against. Take one with take_screenshot first.";
  }
  // Approval clicks steal focus to the HUD; a click aimed at WhatsApp then
  // lands on whatever is in front. Naming the window re-aims after the theft.
  if (window) {
    const aim = await aimWindow(window);
    if (aim.error) return aim.error;
  }
  const sx = Math.round(imageX * (lastShot.screenW / lastShot.imageW));
  const sy = Math.round(imageY * (lastShot.screenH / lastShot.imageH));

  if (sx < 0 || sy < 0 || sx > lastShot.screenW || sy > lastShot.screenH) {
    return `That lands at ${sx},${sy}, which is off a ${lastShot.screenW}x${lastShot.screenH} screen. ` +
      `Coordinates should be read off the image (${lastShot.imageW}x${lastShot.imageH}).`;
  }

  if (host() === "win32") {
    return "click_at is not wired for Windows yet.";
  }
  if (!(await hasBin("xdotool"))) return missing("xdotool");
  await execFileAsync("xdotool", ["mousemove", String(sx), String(sy), "click", String(button)], { timeout: 8000 });
  return `Clicked image ${imageX},${imageY} → screen ${sx},${sy}.`;
}

function installOr(tool: string): string {
  return missing(tool).replace(`${tool} is not installed. `, "");
}

// ---------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------

const LIST_WINDOWS_OSA = `
tell application "System Events"
  set out to ""
  repeat with proc in (application processes whose background only is false)
    try
      repeat with w in windows of proc
        set out to out & name of proc & " — " & name of w & linefeed
      end repeat
    end try
  end repeat
  return out
end tell
`.trim();

function focusWindowOsa(name: string): string {
  return `
tell application "System Events"
  set needle to ${appleString(name)}
  repeat with proc in (application processes whose background only is false)
    if name of proc contains needle then
      set frontmost of proc to true
      return "ok"
    end if
    try
      repeat with w in windows of proc
        if name of w contains needle then
          set frontmost of proc to true
          return "ok"
        end if
      end repeat
    end try
  end repeat
  error "no match"
end tell
`.trim();
}

export async function listWindows(): Promise<string> {
  if (host() === "other") return unsupportedDesktop();
  if (host() === "win32") {
    try { return await win.listWindows(); } catch (err) { return (err as Error).message; }
  }
  if (host() === "darwin") {
    try {
      const stdout = await runOsa(LIST_WINDOWS_OSA);
      const lines = stdout.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => `- ${l}`);
      return lines.length ? `Open windows:\n${lines.join("\n")}` : "No windows open.";
    } catch (err) {
      return (err as Error).message;
    }
  }
  if (!(await hasBin("wmctrl"))) return missing("wmctrl");
  const { stdout } = await execFileAsync("wmctrl", ["-l"]);
  const lines = stdout.trim().split("\n").filter(Boolean).map((l) => {
    const m = l.match(/^(\S+)\s+(\S+)\s+(\S+)\s+(.*)$/);
    return m ? `- ${m[4]}` : `- ${l}`;
  });
  return lines.length ? `Open windows:\n${lines.join("\n")}` : "No windows open.";
}

export async function focusWindow(name: string): Promise<string> {
  if (host() === "other") return unsupportedDesktop();
  if (host() === "win32") {
    try { return await win.focusWindow(name); } catch (err) { return (err as Error).message; }
  }
  if (host() === "darwin") {
    try {
      await runOsa(focusWindowOsa(name));
      return `Focused window matching "${name}".`;
    } catch (err) {
      const msg = (err as Error).message;
      if (/osascript is not installed/i.test(msg)) return msg;
      return `No window matching "${name}".`;
    }
  }
  if (!(await hasBin("wmctrl"))) return missing("wmctrl");
  try {
    await execFileAsync("wmctrl", ["-a", name]);
    return `Focused window matching "${name}".`;
  } catch {
    return `No window matching "${name}".`;
  }
}

// ---------------------------------------------------------------------------
// Input synthesis
// ---------------------------------------------------------------------------

/** Title of the window that has focus right now, or null where unknowable. */
export async function activeWindowName(): Promise<string | null> {
  try {
    if (host() === "darwin") {
      const name = await runOsa(
        `tell application "System Events" to get name of first application process whose frontmost is true`,
      );
      return name || null;
    }
    if (host() === "win32" || host() === "other") return null;
    if (!(await hasBin("xdotool"))) return null;
    const { stdout } = await execFileAsync(
      "xdotool", ["getactivewindow", "getwindowname"], { timeout: 5000 },
    );
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Keystrokes land on whatever has focus — which could be anything, including
 * the user's own typing. When the caller names a window, aim first and refuse
 * to fire blind if the aim fails; either way, report where the input went, so
 * "typed into the wrong app" is visible in the result instead of discovered
 * later on the screen.
 */
async function aimWindow(window?: string): Promise<{ error?: string }> {
  if (!window) return {};
  const focused = await focusWindow(window);
  if (/^No window matching/.test(focused)) {
    return { error: `${focused} Nothing was sent — the keys would have gone to whatever happened to have focus.` };
  }
  await new Promise((r) => setTimeout(r, 150));
  return {};
}

async function landedIn(): Promise<string> {
  const active = await activeWindowName();
  return active ? ` — focus: ${active.slice(0, 60)}` : "";
}

/** Every process on a Linux machine, read from /proc. Unreadable entries are skipped. */
function linuxProcs(): Proc[] {
  const out: Proc[] = [];
  for (const d of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${d}/stat`, "utf-8");
      // "pid (comm) state ppid …" — comm may hold spaces and brackets, so split on the last ")".
      const close = stat.lastIndexOf(")");
      const comm = stat.slice(stat.indexOf("(") + 1, close);
      const ppid = Number(stat.slice(close + 2).split(" ")[1]);
      const argv = fs.readFileSync(`/proc/${d}/cmdline`, "utf-8").split("\0").filter(Boolean);
      out.push({ pid: Number(d), ppid, comm, argv });
    } catch { /* gone, or not ours */ }
  }
  return out;
}

/**
 * Which coding agent, if any, the keystrokes are about to reach. Aims at the
 * named window first, exactly as the send will, then reads the focused
 * window's title and, on Linux, every process under it. Where neither can be
 * read (Windows; macOS reports only the app's name) the title is all there
 * is, so an agent there is caught only when its window's title names it.
 */
export async function agentTarget(window?: string): Promise<{ agent: string | null; title: string | null; error?: string }> {
  if (host() === "other") return { agent: null, title: null };
  const aim = await aimWindow(window);
  if (aim.error) return { agent: null, title: null, error: aim.error };
  const title = await activeWindowName();
  const byTitle = agentFromTitle(title);
  if (byTitle || host() !== "linux" || !(await hasBin("xdotool"))) return { agent: byTitle, title };
  try {
    const { stdout } = await execFileAsync("xdotool", ["getactivewindow", "getwindowpid"], { timeout: 5000 });
    const pid = Number(stdout.trim());
    if (pid > 0) return { agent: agentInTree(pid, linuxProcs()), title };
  } catch { /* no pid on this window */ }
  return { agent: null, title };
}

export async function pressKeys(keys: string, window?: string): Promise<string> {
  if (host() === "other") return unsupportedDesktop();
  const aim = await aimWindow(window);
  if (aim.error) return aim.error;
  if (host() === "win32") {
    try { return await win.pressKeys(keys); } catch (err) { return (err as Error).message; }
  }
  const chords = keys.trim().split(/\s+/).filter(Boolean);
  if (host() === "darwin") {
    try {
      await runOsa(keysToDarwinScript(keys));
      return `Pressed: ${chords.join(" ")}${await landedIn()}`;
    } catch (err) {
      return `Could not send keystrokes: ${(err as Error).message}`;
    }
  }
  if (!(await hasBin("xdotool"))) return missing("xdotool");
  await execFileAsync("xdotool", ["key", "--clearmodifiers", ...chords], { timeout: 10000 });
  return `Pressed: ${chords.join(" ")}${await landedIn()}`;
}

export async function typeOnDesktop(text: string, window?: string): Promise<string> {
  if (host() === "other") return unsupportedDesktop();
  const aim = await aimWindow(window);
  if (aim.error) return aim.error;
  if (host() === "win32") {
    try { return await win.typeText(text); } catch (err) { return (err as Error).message; }
  }
  if (host() === "darwin") {
    try {
      await runOsa(textToDarwinScript(text));
      return `Typed ${text.length} characters${await landedIn()}`;
    } catch (err) {
      return `Could not type: ${(err as Error).message}`;
    }
  }
  if (!(await hasBin("xdotool"))) return missing("xdotool");
  await execFileAsync("xdotool", ["type", "--clearmodifiers", "--delay", "12", text], { timeout: 30000 });
  return `Typed ${text.length} characters${await landedIn()}`;
}

/**
 * Scroll the focused window (or the named one) by about a screenful, for
 * read_screen. On X11 it is the mouse wheel over the window's centre, which
 * scrolls the conversation in a chat app where Page Up would only move the
 * caret in the box you type in; on macOS it is Page Up or Page Down. A wheel
 * turn changes nothing in the app, so it needs no card. False where it cannot
 * be done, so the caller reads one view and says so.
 */
export async function scrollWindow(direction: "up" | "down", window?: string, notches = 5): Promise<boolean> {
  if (host() === "other" || host() === "win32") return false;
  const aim = await aimWindow(window);
  if (aim.error) return false;
  if (host() === "darwin") {
    try {
      await runOsa(`tell application "System Events" to key code ${direction === "up" ? 116 : 121}`);
      return true;
    } catch {
      return false;
    }
  }
  if (!(await hasBin("xdotool"))) return false;
  try {
    const { stdout } = await execFileAsync("xdotool", ["getactivewindow", "getwindowgeometry", "--shell"], { timeout: 5000 });
    const g = Object.fromEntries(stdout.trim().split("\n").map((l) => l.split("=")).map(([k, v]) => [k, Number(v)]));
    if (![g.X, g.Y, g.WIDTH, g.HEIGHT].every(Number.isFinite)) return false;
    const x = Math.round(g.X + g.WIDTH / 2);
    const y = Math.round(g.Y + g.HEIGHT / 2);
    // Five notches unless told otherwise. Ten was meant to be a little under
    // a screenful, and in the Claude desktop app (7 Dec 2026) it was more than
    // one; on a shorter window (8 Dec) five were nearly one too. read_screen
    // measures each scroll and fits the next (screen-read.ts, keptShare).
    const turns = Math.max(1, Math.min(20, Math.floor(notches) || 5));
    await execFileAsync("xdotool", ["mousemove", String(x), String(y), "click", "--repeat", String(turns), "--delay", "15", direction === "up" ? "4" : "5"], { timeout: 10000 });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Notifications, clipboard, media, volume
// ---------------------------------------------------------------------------

export async function notify(title: string, body: string): Promise<string> {
  if (host() === "other") return unsupportedDesktop();
  if (host() === "win32") {
    try { return await win.notify(title, body); } catch (err) { return (err as Error).message; }
  }
  if (host() === "darwin") {
    try {
      await runOsa(`display notification ${appleString(body)} with title ${appleString(title)}`);
      return `Notification shown: ${title}`;
    } catch (err) {
      return `Could not show a notification: ${(err as Error).message}`;
    }
  }
  if (!(await hasBin("notify-send"))) return missing("notify-send");
  await execFileAsync("notify-send", ["-a", "CUNNING CLAW", "-i", "dialog-information", title, body]);
  return `Notification shown: ${title}`;
}

export async function clipboardRead(): Promise<string> {
  if (host() === "other") return unsupportedDesktop();
  if (host() === "win32") {
    try { return await win.clipboardRead(); } catch (err) { return (err as Error).message; }
  }
  if (host() === "darwin") {
    if (!(await hasBin("pbpaste"))) return missing("pbpaste");
    try {
      const { stdout } = await execFileAsync("pbpaste", [], { timeout: 5000 });
      return stdout ? `Clipboard:\n${stdout.slice(0, 6000)}` : "Clipboard is empty.";
    } catch {
      return "Clipboard is empty or holds non-text data.";
    }
  }
  if (!(await hasBin("xclip"))) return missing("xclip");
  try {
    const { stdout } = await execFileAsync("bash", ["-c", "xclip -selection clipboard -o"], { timeout: 5000 });
    return stdout ? `Clipboard:\n${stdout.slice(0, 6000)}` : "Clipboard is empty.";
  } catch {
    return "Clipboard is empty or holds non-text data.";
  }
}

export async function clipboardWrite(text: string): Promise<string> {
  if (host() === "other") return unsupportedDesktop();
  if (host() === "win32") {
    try { return await win.clipboardWrite(text); } catch (err) { return (err as Error).message; }
  }
  const write = (bin: string, args: string[]) => new Promise<void>((resolve, reject) => {
    const child = execFile(bin, args, (err) => err ? reject(err) : resolve());
    child.stdin?.end(text);
  });
  if (host() === "darwin") {
    if (!(await hasBin("pbcopy"))) return missing("pbcopy");
    await write("pbcopy", []);
    return `Copied ${text.length} characters to the clipboard.`;
  }
  // Under Wayland, wl-copy speaks to the compositor directly; xclip reaches it
  // only through XWayland's bridge, which a Wayland-native app may not see.
  if (process.env.WAYLAND_DISPLAY && (await hasBin("wl-copy"))) {
    await write("wl-copy", []);
    return `Copied ${text.length} characters to the clipboard.`;
  }
  if (!(await hasBin("xclip"))) return missing("xclip");
  await write("xclip", ["-selection", "clipboard"]);
  return `Copied ${text.length} characters to the clipboard.`;
}

const MEDIA_KEYS: Record<string, string> = {
  play: "XF86AudioPlay", pause: "XF86AudioPlay", playpause: "XF86AudioPlay",
  next: "XF86AudioNext", previous: "XF86AudioPrev", stop: "XF86AudioStop",
};

const MEDIA_OSA: Record<string, string> = {
  play: "play",
  pause: "pause",
  playpause: "playpause",
  next: "next track",
  previous: "previous track",
  stop: "pause",
};

export async function media(action: string): Promise<string> {
  if (host() === "other") return unsupportedDesktop();
  if (host() === "win32") {
    try { return await win.media(action); } catch (err) { return (err as Error).message; }
  }
  const key = MEDIA_KEYS[action.toLowerCase()];
  if (!key) return `Unknown media action "${action}".`;

  if (await hasBin("playerctl")) {
    const cmd = action === "previous" ? "previous" : action === "next" ? "next" : "play-pause";
    try {
      await execFileAsync("playerctl", [cmd], { timeout: 5000 });
      return `Media: ${action}`;
    } catch { /* fall through */ }
  }

  if (host() === "darwin") {
    const osa = MEDIA_OSA[action.toLowerCase()];
    const script = `
set acted to ""
if application "Spotify" is running then
  tell application "Spotify" to ${osa}
  set acted to "Spotify"
else if application "Music" is running then
  tell application "Music" to ${osa}
  set acted to "Music"
end if
if acted is "" then error "no player"
return acted
`.trim();
    try {
      const via = await runOsa(script);
      return `Media: ${action} (via ${via})`;
    } catch (err) {
      const msg = (err as Error).message;
      if (/osascript is not installed/i.test(msg)) return msg;
      if (/no player/i.test(msg)) {
        return `No media player is running. Open Music or Spotify, or ${installOr("playerctl")}.`;
      }
      return `Could not control media: ${msg}`;
    }
  }

  if (!(await hasBin("xdotool"))) return `No media control available. ${missing("playerctl")}`;
  await execFileAsync("xdotool", ["key", key], { timeout: 5000 });
  return `Media: ${action} (via ${key})`;
}

export async function setVolume(input: { level?: number; adjust?: number; mute?: boolean }): Promise<string> {
  if (host() === "other") return unsupportedDesktop();
  if (host() === "darwin") return setVolumeDarwin(input);
  if (host() === "win32") return setVolumeWindows(input);
  if (!(await hasBin("pactl"))) return missing("pactl");
  try {
    if (typeof input.mute === "boolean") {
      await execFileAsync("pactl", ["set-sink-mute", "@DEFAULT_SINK@", input.mute ? "1" : "0"]);
      return input.mute ? "Muted." : "Unmuted.";
    }
    if (typeof input.level === "number") {
      const lvl = Math.max(0, Math.min(150, input.level));
      await execFileAsync("pactl", ["set-sink-volume", "@DEFAULT_SINK@", `${lvl}%`]);
      return `Volume set to ${lvl}%.`;
    }
    if (typeof input.adjust === "number") {
      const sign = input.adjust >= 0 ? "+" : "-";
      await execFileAsync("pactl", ["set-sink-volume", "@DEFAULT_SINK@", `${sign}${Math.abs(input.adjust)}%`]);
      return `Volume adjusted by ${input.adjust}%.`;
    }
    const { stdout } = await execFileAsync("pactl", ["get-sink-volume", "@DEFAULT_SINK@"]);
    return stdout.trim();
  } catch (err: any) {
    return `Volume control failed: ${err.message}`;
  }
}

/**
 * Windows exposes no volume CLI, so this drives the media keys. An absolute
 * level cannot be set that way — say so rather than pretending it worked.
 */
async function setVolumeWindows(input: { level?: number; adjust?: number; mute?: boolean }): Promise<string> {
  try {
    if (typeof input.mute === "boolean") return await win.adjustVolume("mute");
    if (typeof input.adjust === "number") {
      const steps = Math.round(Math.abs(input.adjust) / 2); // each key press is ~2%
      return await win.adjustVolume(input.adjust >= 0 ? "up" : "down", steps || 1);
    }
    if (typeof input.level === "number") {
      return "Windows cannot set an absolute volume without extra tooling. " +
        "Use adjust (e.g. -10 or +10) instead, or install nircmd from nirsoft.net.";
    }
    return "Give a level, an adjust, or mute.";
  } catch (err) {
    return (err as Error).message;
  }
}

async function setVolumeDarwin(input: { level?: number; adjust?: number; mute?: boolean }): Promise<string> {
  try {
    if (typeof input.mute === "boolean") {
      await runOsa(`set volume ${input.mute ? "with" : "without"} output muted`);
      return input.mute ? "Muted." : "Unmuted.";
    }
    const currentRaw = await runOsa("output volume of (get volume settings)");
    const current = Number.parseInt(currentRaw, 10);
    const now = Number.isFinite(current) ? current : 50;
    if (typeof input.level === "number") {
      const lvl = Math.max(0, Math.min(100, Math.round(input.level)));
      await runOsa(`set volume output volume ${lvl}`);
      return `Volume set to ${lvl}%.`;
    }
    if (typeof input.adjust === "number") {
      const lvl = Math.max(0, Math.min(100, Math.round(now + input.adjust)));
      await runOsa(`set volume output volume ${lvl}`);
      return `Volume adjusted by ${input.adjust}% (now ${lvl}%).`;
    }
    return `Volume is ${now}%.`;
  } catch (err) {
    return `Volume control failed: ${(err as Error).message}`;
  }
}

/**
 * The window in front, photographed into `dir`, for push-to-talk's "look at
 * what I am looking at" (src/ptt.ts). Taken the moment the hotkey is pressed,
 * before anything else can take focus; downscaled like any screenshot, and
 * checked to be a real PNG before it is offered to anyone.
 */
export async function captureFront(dir: string, name: string, target: "screen" | "window" = "window"): Promise<{ ok: true; file: string } | { ok: false; error: string }> {
  const raw = path.join(tmp(), `front-${process.pid}.png`);
  // "screen" is for the HUD's own 📸 button (src/screen-attach.ts): pressed in
  // the claw's window, so the window in front would be the claw.
  const cap = await captureRaw(raw, target);
  if (!cap.ok) return cap;
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, name);
  const final = await downscale(raw, out);
  if (final !== out) fs.copyFileSync(final, out);
  try { fs.unlinkSync(raw); } catch { /* already gone */ }
  const bytes = fs.existsSync(out) ? fs.statSync(out).size : 0;
  if (!imageSize(out) || bytes < 1024) {
    try { fs.unlinkSync(out); } catch { /* nothing to remove */ }
    return { ok: false, error: "the screenshot came back broken" };
  }
  return { ok: true, file: out };
}

/**
 * A picture of the whole screen for the HUD to draw on (show_where in
 * tools.ts): the bytes, downscaled like any screenshot, and the size the
 * screen really is, so a position on the screen maps onto the picture
 * whatever it was scaled to.
 */
export async function captureScreenPicture(): Promise<{ ok: true; data: string; screen: { w: number; h: number } } | { ok: false; error: string }> {
  const dir = tmp();
  const raw = path.join(dir, `where-raw-${process.pid}.png`);
  const out = path.join(dir, `where-${process.pid}.png`);
  const cap = await captureRaw(raw, "screen");
  if (!cap.ok) return cap;
  const screen = imageSize(raw);
  if (!screen) return { ok: false, error: "the screenshot came back broken" };
  const final = await downscale(raw, out);
  try {
    const bytes = fs.readFileSync(final);
    if (bytes.length < 1024 || !imageSize(final)) return { ok: false, error: "the screenshot came back broken" };
    return { ok: true, data: bytes.toString("base64"), screen };
  } finally {
    for (const f of [raw, out]) { try { fs.unlinkSync(f); } catch { /* already gone */ } }
  }
}
