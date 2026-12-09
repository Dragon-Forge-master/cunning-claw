import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { NextFunction, Request, Response } from "express";
import { config, DATA_DIR, HOME_ROOT } from "./config.js";

/**
 * Local API authentication.
 *
 * Binding to loopback keeps CUNNING CLAW off the network, but it does not keep it
 * away from *this* machine: any process running as this user — a postinstall
 * script, a rogue dependency, a page in a browser — could POST to /api/chat and
 * get a shell, a file write, or the contents of an inbox. Loopback is not a
 * permission boundary.
 *
 * Three checks, because no single one covers every caller:
 *   1. A bearer token, for scripts and the CLI.
 *   2. A same-site cookie, because EventSource cannot set headers and the HUD's
 *      event stream needs to authenticate somehow.
 *   3. An Origin check on state-changing requests, so a page the user happens to
 *      be visiting cannot ride that cookie (CSRF).
 */

const ENV_FILE = path.join(HOME_ROOT, ".env");
export const COOKIE = "cunningclaw_session";

let token = "";

/** Read the token, generating and persisting one on first run. */
export function ensureToken(): { token: string; generated: boolean } {
  const existing = process.env.CLAW_TOKEN?.trim();
  if (existing) {
    token = existing;
    return { token, generated: false };
  }

  token = crypto.randomBytes(32).toString("base64url");
  process.env.CLAW_TOKEN = token;
  try {
    const line = `\nCLAW_TOKEN=${token}\n`;
    fs.appendFileSync(ENV_FILE, line, { mode: 0o600 });
    fs.chmodSync(ENV_FILE, 0o600);
  } catch {
    // A read-only checkout still works; the token just lives for this process.
  }
  return { token, generated: true };
}

export function currentToken(): string {
  return token;
}

/** Length-independent comparison, so a wrong guess reveals nothing by timing. */
function tokenMatches(candidate: string | undefined): boolean {
  if (!candidate || !token) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(token);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return decodeURIComponent(rest.join("="));
  }
  return undefined;
}

/** A bearer token or header, for scripts and the CLI. Never the cookie: that is a session, below. */
function presentedToken(req: Request): string | undefined {
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) return auth.slice(7).trim();
  const header = req.headers["x-cunningclaw-token"];
  if (typeof header === "string") return header.trim();
  return undefined;
}

/**
 * A browser attaches Origin to cross-site requests. Anything that changes state
 * must either carry no Origin (curl, a script) or one of our own.
 */
function originAllowed(req: Request): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // not a browser-initiated cross-site request
  try {
    const host = new URL(origin).host;
    return host === req.headers.host;
  } catch {
    return false;
  }
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (!tokenMatches(presentedToken(req)) && !sessionValid(readCookie(req.headers.cookie, COOKIE))) {
    res.status(401).json({
      error: "Unauthorised. Send Authorization: Bearer $CLAW_TOKEN, or open the HUD with its key (npm run hud).",
    });
    return;
  }
  if (!SAFE_METHODS.has(req.method) && !originAllowed(req)) {
    res.status(403).json({ error: "Cross-site request refused." });
    return;
  }
  next();
}

// ---------------------------------------------------------------------------
// The HUD's sessions, and the key that starts one.
//
// Loading the HUD used to hand whoever asked a cookie, and the cookie was
// CLAW_TOKEN itself. "Whoever asked" includes every program on the machine,
// and one in particular: a command in the sandbox, which is denied .env
// precisely so it cannot have that token, could fetch the front page, read
// the token out of the Set-Cookie header, and then approve its own cards or
// add a connector that runs outside the box (security review, 9 Dec 2026).
//
// Now a browser gets a session only by presenting a key: a one-time random
// value in the address the claw opens for the operator (the launcher, or
// `npm run hud`). The key is kept in a file the sandbox hides, beside .env.
// A session is a random value of its own, never the token, and only its hash
// is stored, so reading the sessions file gives nothing to present. Sessions
// outlive a restart: a browser that has been let in once stays in, and the
// key is needed again only for a new browser or after a year.
// ---------------------------------------------------------------------------

const SESSIONS_FILE = path.join(DATA_DIR, "hud-sessions.json");
export const HUD_KEY_FILE = path.join(DATA_DIR, "hud-key");
const MAX_SESSIONS = 12;
const SESSION_SECONDS = 31536000;

/** Session hashes, oldest first. */
let sessions: string[] | null = null;
let hudKey = "";

const sha = (v: string): string => crypto.createHash("sha256").update(v).digest("hex");

function writePrivate(file: string, body: string): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    // A read-only data folder: sessions and the key live for this process only.
  }
}

function loadSessions(): string[] {
  if (sessions) return sessions;
  try {
    const raw = JSON.parse(fs.readFileSync(SESSIONS_FILE, "utf-8"));
    sessions = Array.isArray(raw) ? raw.filter((h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h)).slice(-MAX_SESSIONS) : [];
  } catch {
    sessions = [];
  }
  return sessions;
}

export function sessionValid(cookie: string | undefined): boolean {
  if (!cookie) return false;
  const h = Buffer.from(sha(cookie));
  return loadSessions().some((known) => crypto.timingSafeEqual(Buffer.from(known), h));
}

/** Make a new one-time key and write it where the launcher and `npm run hud` read it. */
function rotateKey(): string {
  hudKey = crypto.randomBytes(24).toString("base64url");
  writePrivate(HUD_KEY_FILE, `${hudKey}\n`);
  return hudKey;
}

/** The address that lets one browser in, once. Called at boot and by whoever opens the HUD for the operator. */
export function hudLink(pathname = "/", base = `http://${["0.0.0.0", "::", ""].includes(config.server.host) ? "127.0.0.1" : config.server.host}:${config.server.port}`): string {
  const key = hudKey || rotateKey();
  return `${base}${pathname}${pathname.includes("?") ? "&" : "?"}key=${key}`;
}

/**
 * The same address, built by another process from the key file: the launcher
 * started a second time, or `npm run hud`. Null when there is no key to read
 * (no claw running from this data folder, or a file we cannot read).
 */
export function runningHudLink(base: string, pathname = "/"): string | null {
  try {
    const key = fs.readFileSync(HUD_KEY_FILE, "utf-8").trim();
    return /^[A-Za-z0-9_-]{20,}$/.test(key) ? `${base}${pathname}?key=${key}` : null;
  } catch {
    return null;
  }
}

function keyMatches(candidate: unknown): boolean {
  if (typeof candidate !== "string" || !candidate || !hudKey) return false;
  const a = Buffer.from(sha(candidate));
  const b = Buffer.from(sha(hudKey));
  return crypto.timingSafeEqual(a, b);
}

/** Where this system keeps the thing an owner clicks to start the claw. */
function whereTheIconIs(platform: string = process.platform): string {
  if (platform === "win32") return "Open the Start menu and choose <b>Cunning Claw</b>.";
  if (platform === "darwin") return "Open <b>Cunning Claw</b> from your Applications folder.";
  return "Open <b>Cunning Claw</b> from your applications menu, or double-click its launcher.";
}

/**
 * What a browser with no session is shown. Its reader is an owner who has
 * done nothing wrong (a new browser, cleared history) and may never have
 * seen a terminal, so the first thing it says is where to click on this
 * system; the terminal line is for an install run from its folder.
 */
export function needsKeyPage(platform: string = process.platform): string {
  return `<!doctype html><html lang="en-GB"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Cunning Claw</title><body style="font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:15vh auto;padding:0 1rem;background:#0b1220;color:#e6edf7">
<h1 style="font-size:1.3rem">This browser has not been let in yet</h1>
<p>Cunning Claw is running. It opens with a one-time key, so that no other program on this computer can open it for itself.</p>
<p><b>To come in:</b> ${whereTheIconIs(platform)} It is already running, so that only opens this page again with the key.</p>
<p>You do this once for each browser. After that, this address works by itself.</p>
<p style="color:#9fb0c8;font-size:.9rem">Running it from its folder instead? In a terminal there: <code style="background:#131c2e;padding:.15rem .4rem;border-radius:4px">npm run hud</code></p></body></html>`;
}

/**
 * The door to every HUD page. True when the browser may have the page. When
 * it may not, the answer has already been sent: a redirect that drops the
 * key from the address once it has been spent, or the page that says how to
 * get one.
 */
export function admitToHud(req: Request, res: Response): boolean {
  if (sessionValid(readCookie(req.headers.cookie, COOKIE))) return true;
  if (keyMatches(req.query?.key)) {
    const session = crypto.randomBytes(32).toString("base64url");
    const all = loadSessions();
    all.push(sha(session));
    sessions = all.slice(-MAX_SESSIONS);
    writePrivate(SESSIONS_FILE, JSON.stringify(sessions));
    rotateKey(); // one browser per key
    res.setHeader("Set-Cookie", `${COOKIE}=${encodeURIComponent(session)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_SECONDS}`);
    const rest = new URLSearchParams(req.query as Record<string, string>);
    rest.delete("key");
    const q = rest.toString();
    res.redirect(302, `${req.path}${q ? `?${q}` : ""}`);
    return false;
  }
  res.status(401).type("html").set("Cache-Control", "no-store").send(needsKeyPage());
  return false;
}

/** For tests: forget every session and key held in memory. */
export function resetHudSessionsForTests(): void {
  sessions = [];
  hudKey = "";
}
