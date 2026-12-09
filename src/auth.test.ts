import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { ensureToken, currentToken, requireAuth, admitToHud, hudLink, runningHudLink, sessionValid, HUD_KEY_FILE, COOKIE } from "./auth.js";

/**
 * Binding to loopback is not a permission boundary. Any process running as this
 * user could otherwise POST to /api/chat and get a shell through CUNNING CLAW.
 */

ensureToken();
const TOKEN = currentToken();

function call(headers: Record<string, string | undefined>, method = "POST") {
  let status = 0;
  let body: any = null;
  let nexted = false;
  const res: any = {
    status(s: number) { status = s; return res; },
    json(b: any) { body = b; return res; },
    setHeader() {},
  };
  requireAuth({ headers, method } as any, res, () => { nexted = true; });
  return { status, body, nexted };
}

/** Ask for a HUD page as a browser would. */
function page(query: Record<string, string>, cookie?: string) {
  const out = { status: 200, header: "", location: "", sent: "" };
  const res: any = {
    setHeader(_k: string, v: string) { out.header = v; },
    status(c: number) { out.status = c; return res; },
    type() { return res; },
    set() { return res; },
    send(b: string) { out.sent = b; return res; },
    redirect(c: number, to: string) { out.status = c; out.location = to; return res; },
  };
  const admitted = admitToHud({ headers: { cookie }, query, path: "/" } as any, res);
  return { ...out, admitted };
}

/** Come in with the one-time key, as the launcher's browser does, and keep the cookie. */
function enter() {
  const key = new URL(hudLink()).searchParams.get("key") ?? "";
  const r = page({ key });
  const session = decodeURIComponent(/=([^;]+)/.exec(r.header)?.[1] ?? "");
  return { ...r, key, session };
}

const SESSION = enter().session;

test("a token is generated and is not guessable", () => {
  assert.ok(TOKEN.length >= 32, "token must be long");
  assert.notEqual(TOKEN, "cunningclaw");
});

test("an unauthenticated request is refused", () => {
  const r = call({});
  assert.equal(r.nexted, false, "must not reach the handler");
  assert.equal(r.status, 401);
});

test("a wrong token is refused", () => {
  assert.equal(call({ authorization: "Bearer not-the-token" }).nexted, false);
});

test("a token of the wrong length is refused without throwing", () => {
  // timingSafeEqual throws on length mismatch if lengths are not checked first.
  assert.doesNotThrow(() => call({ authorization: "Bearer x" }));
  assert.equal(call({ authorization: "Bearer x" }).nexted, false);
});

test("a bearer token authenticates a script", () => {
  assert.equal(call({ authorization: `Bearer ${TOKEN}` }).nexted, true);
});

test("the session cookie authenticates the HUD's event stream", () => {
  // EventSource cannot set headers, so the cookie is the only way SSE authenticates.
  assert.equal(call({ cookie: `${COOKIE}=${encodeURIComponent(SESSION)}` }, "GET").nexted, true);
});

test("a cookie among others is still found", () => {
  const r = call({ cookie: `theme=dark; ${COOKIE}=${encodeURIComponent(SESSION)}; x=1` }, "GET");
  assert.equal(r.nexted, true);
});

test("a cross-site POST carrying our cookie is refused (CSRF)", () => {
  const r = call({
    cookie: `${COOKIE}=${encodeURIComponent(SESSION)}`,
    origin: "https://evil.example",
    host: "127.0.0.1:3900",
  });
  assert.equal(r.nexted, false, "another site must not ride the session cookie");
  assert.equal(r.status, 403);
});

test("a same-origin POST from the HUD is allowed", () => {
  const r = call({
    cookie: `${COOKIE}=${encodeURIComponent(SESSION)}`,
    origin: "http://127.0.0.1:3900",
    host: "127.0.0.1:3900",
  });
  assert.equal(r.nexted, true);
});

test("the session cookie is HttpOnly and SameSite=Strict", () => {
  const { header } = enter();
  assert.match(header, /HttpOnly/, "page scripts must not read it");
  assert.match(header, /SameSite=Strict/, "this is what blocks CSRF at the browser");
});

test("loading the HUD hands nothing to a caller with no key: the front page was giving out the master token", () => {
  // Security review, 9 Dec 2026: "curl -i http://127.0.0.1:3900/" from inside
  // the sandbox returned Set-Cookie with CLAW_TOKEN in it.
  const r = page({});
  assert.equal(r.admitted, false);
  assert.equal(r.status, 401);
  assert.equal(r.header, "", "no cookie for the asking");
  assert.doesNotMatch(r.sent, new RegExp(TOKEN.replace(/[^\w]/g, ".")));
  assert.equal(page({ key: "a-guess" }).admitted, false);
});

test("the key lets one browser in, once; the session is not the token and is stored only as a hash", () => {
  const first = enter();
  assert.equal(first.status, 302, "sent on to the page without the key in the address");
  assert.equal(first.location, "/");
  assert.ok(first.session.length >= 32);
  assert.notEqual(first.session, TOKEN, "a session of its own, never CLAW_TOKEN");
  assert.equal(page({}, `${COOKIE}=${encodeURIComponent(first.session)}`).admitted, true, "that browser is in");
  // The same key again, as another program replaying the address would.
  assert.equal(page({ key: first.key }).admitted, false, "spent");
  // The cookie is not the token, and the token is not a cookie.
  assert.equal(sessionValid(TOKEN), false);
  assert.equal(call({ cookie: `${COOKIE}=${encodeURIComponent(TOKEN)}` }, "GET").nexted, false, "the token in a cookie is no session");
  assert.equal(call({ authorization: `Bearer ${first.session}` }, "GET").nexted, false, "a session is not a bearer token");
  // What is on disk cannot be presented.
  const dir = HUD_KEY_FILE.replace(/hud-key$/, "");
  const stored = fs.readFileSync(`${dir}hud-sessions.json`, "utf-8");
  assert.doesNotMatch(stored, new RegExp(first.session.replace(/[^\w]/g, ".")));
  assert.equal(sessionValid(JSON.parse(stored)[0]), false, "a stored hash is not a session");
  // The other parts of the address survive the redirect.
  const key = new URL(hudLink()).searchParams.get("key") ?? "";
  assert.equal(page({ key, hud: "" }).location, "/?hud=");
});

test("the key file is what the launcher and npm run hud read, and it is private", { skip: process.platform === "win32" }, () => {
  const link = hudLink("/welcome");
  const viaFile = runningHudLink("http://127.0.0.1:3900", "/welcome");
  assert.equal(new URL(viaFile ?? "http://x/").searchParams.get("key"), new URL(link).searchParams.get("key"));
  assert.equal(fs.statSync(HUD_KEY_FILE).mode & 0o077, 0);
});

test("the page a new browser meets says where to click on this system, before any terminal", async () => {
  const { needsKeyPage } = await import("./auth.js");
  assert.match(needsKeyPage("win32"), /Start menu/);
  assert.match(needsKeyPage("darwin"), /Applications folder/);
  assert.match(needsKeyPage("linux"), /applications menu/);
  for (const os of ["win32", "darwin", "linux"]) {
    const page = needsKeyPage(os);
    assert.ok(page.indexOf("To come in") < page.indexOf("npm run hud"), `${os}: the click comes first`);
    assert.doesNotMatch(page, /<script/i, "nothing runs on this page");
  }
});
