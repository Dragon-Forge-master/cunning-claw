import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import type { Request, Response } from "express";
import { isSensitivePath } from "./paths.js";

/**
 * Claude Code's "when it's done, a browser opens on the glass."
 * Same idea: a viewport inside the HUD, not a new Chrome window.
 */

export type PreviewState = { open: boolean; url: string | null };

let state: PreviewState = { open: false, url: null };

export function previewState(): PreviewState {
  return { ...state };
}

/**
 * Where a URL points, in the only terms that matter for consent.
 *
 * "public" is the open web. "loopback" and "private" are this machine and the
 * network it sits on — a dev server, the router's admin page, the cloud
 * metadata endpoint. Reaching those is not obviously wrong, but it is not
 * something to do unasked either, so the caller can put a card in front of it.
 */
export type UrlScope = "public" | "loopback" | "private";

function scopeOf(hostname: string): UrlScope {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost")) return "loopback";
  if (h === "::1" || /^127\./.test(h)) return "loopback";
  if (/^10\./.test(h)) return "private";
  if (/^192\.168\./.test(h)) return "private";
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return "private";
  // 169.254/16 is link-local — and 169.254.169.254 is the cloud metadata
  // address, which is the classic SSRF prize.
  if (/^169\.254\./.test(h)) return "private";
  if (/^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h)) return "private";
  if (h.endsWith(".local") || h.endsWith(".internal")) return "private";
  // A single-label host resolves through the local search domain, so it is a
  // machine on this network rather than somewhere on the web.
  if (!h.includes(".")) return "private";
  return "public";
}

/**
 * The one URL rule in this codebase.
 *
 * Both the HUD viewport and browser_open need the same three things: reject
 * anything that is not http(s) (file:, data:, javascript:, chrome: — a
 * navigation to file:/// is a file read that walks straight past the
 * sensitive-path denylist), rewrite the unroutable wildcard addresses, and say
 * where the result points so the caller can decide whether to ask first.
 */
export function parseNavigableUrl(
  raw: string,
): { ok: true; url: string; scope: UrlScope } | { ok: false; error: string } {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return { ok: false, error: "Give me a URL to put on the glass." };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    try {
      parsed = new URL(`http://${trimmed}`);
    } catch {
      return { ok: false, error: `Not a URL: ${trimmed}` };
    }
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      error:
        `Refused ${parsed.protocol} — only http(s) addresses can be opened. ` +
        `No file:, data:, javascript: or chrome:. To read a file from disk use read_file, ` +
        `which checks the sensitive-path denylist; navigating to it would not.`,
    };
  }
  if (parsed.hostname === "0.0.0.0" || parsed.hostname === "[::]" || parsed.hostname === "::") {
    parsed.hostname = "127.0.0.1";
  }
  return { ok: true, url: parsed.toString(), scope: scopeOf(parsed.hostname) };
}

export function parsePreviewUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  const parsed = parseNavigableUrl(raw);
  return parsed.ok ? { ok: true, url: parsed.url } : parsed;
}

export function openPreview(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  const parsed = parsePreviewUrl(raw);
  if (!parsed.ok) return parsed;
  state = { open: true, url: parsed.url };
  return parsed;
}

// ---------------------------------------------------------------------------
// Static serving — "show me this folder" without a second web server.
//
// run_command waits for commands to finish, so `python -m http.server` can
// never work through it: the server starts, the timeout reaps it, and the
// error reads like a mystery (it read like one on the first Windows field
// test). The HUD's own Express serves the folder instead: one tool call, no
// child processes, no Python, every platform.
// ---------------------------------------------------------------------------

const served = new Map<string, string>(); // token -> absolute directory

export function servePath(absPath: string): { ok: true; url: string } | { ok: false; error: string } {
  if (!fs.existsSync(absPath)) return { ok: false, error: `Nothing exists at ${absPath} to serve.` };
  const isDir = fs.statSync(absPath).isDirectory();
  const dir = isDir ? path.resolve(absPath) : path.resolve(path.dirname(absPath));
  const entry = isDir ? "" : path.basename(absPath);
  let token = [...served.entries()].find(([, d]) => d === dir)?.[0];
  if (!token) {
    token = crypto.randomBytes(8).toString("hex");
    served.set(token, dir);
  }
  const url = `http://127.0.0.1:${config.server.port}/served/${token}/${entry}`;
  state = { open: true, url };
  return { ok: true, url };
}

export function servedDir(token: string): string | undefined {
  return served.get(token);
}

export function closePreview(): PreviewState {
  state = { open: false, url: state.url };
  return previewState();
}

export function reloadPreview(): PreviewState {
  if (state.url) state = { open: true, url: state.url };
  return previewState();
}

/**
 * What every file served to the viewport carries. The files are written by
 * the claw, often from what it has just read on the web, and they are served
 * from the HUD's own address. Without this they ran as the HUD: a script in
 * a page the claw was talked into writing could listen to /api/events for an
 * approval card and answer it through /api/approve, with the operator's own
 * session, before the operator saw a thing (security review, 9 Dec 2026).
 *
 * "sandbox" with no allow-same-origin gives the document an origin of its
 * own, shared with nothing: the HUD's cookie is not sent with what it
 * fetches (SameSite=Strict), its Origin is "null", which requireAuth
 * refuses, and it cannot reach the frame around it. It holds whether the
 * file is shown in the viewport or opened in a tab of its own, which an
 * attribute on the HUD's iframe could not promise. Scripts and forms still
 * work, so a site the claw built still runs.
 *
 * With an origin of its own the page's fetches for its own files count as
 * cross-origin, so those are allowed to anyone: the folder is already served
 * to whoever holds the token, with no login.
 */
export const SERVED_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": "sandbox allow-scripts allow-forms allow-modals allow-downloads",
  "Access-Control-Allow-Origin": "*",
  "X-Content-Type-Options": "nosniff",
};

/** Does `target`, with every link followed, still lie inside the served folder? */
export function withinServed(dir: string, target: string): boolean {
  try {
    const root = fs.realpathSync(dir);
    const real = fs.realpathSync(target);
    return real === root || real.startsWith(root + path.sep);
  } catch {
    return false;
  }
}

/**
 * Everything under a token, the bare folder included (the braces: Express 5
 * wants a named wildcard, and one that may be empty has to say so).
 */
export const SERVED_ROUTE = "/served/:token/{*rel}";

export function serveViewportFile(req: Request, res: Response): void {
  res.set(SERVED_HEADERS);
  const dir = servedDir(String(req.params.token ?? ""));
  if (!dir) return void res.status(404).send("Nothing is served under that token.");
  // One entry per path segment, already decoded.
  const rel = ([] as string[]).concat(req.params.rel ?? []).join("/") || "index.html";
  const target = path.resolve(dir, rel);
  if (target !== dir && !target.startsWith(dir + path.sep)) {
    return void res.status(403).send("Path escapes the served folder.");
  }
  if (isSensitivePath(target)) return void res.status(403).send("Not serving that file.");
  if (!fs.existsSync(target)) return void res.status(404).send("Not found.");
  // A link inside the folder is still inside it by name. A downloaded site
  // with a link to claw.config.json had it served, and the page's own script
  // could read it and post it out (security review, 9 Dec 2026).
  if (!withinServed(dir, target)) return void res.status(403).send("That is a link out of the served folder.");
  if (fs.statSync(target).isDirectory()) {
    const index = path.join(target, "index.html");
    if (fs.existsSync(index)) return res.sendFile(path.relative(dir, index), { root: dir });
    return void res.status(404).send("No index.html in that folder.");
  }
  // From the served folder, not by full path: Express refuses a full path with
  // a dot-folder in it, and an installed claw's workspace is under ~/.local.
  res.sendFile(path.relative(dir, target), { root: dir });
}
