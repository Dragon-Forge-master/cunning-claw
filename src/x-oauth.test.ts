import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  disconnectX, finishXConnect, readXToken, resetXOAuth, startXConnect, X_SCOPES, X_TOKEN_URL, X_REVOKE_URL,
  xBearer, xClient, xConnection, xRedirectUri, xSignedInAs, xTokenPath,
} from "./x-oauth.js";
import { forgetXAccount, xMentions, xPost, xStatus } from "./x.js";
import { isSensitivePath } from "./paths.js";
import { ownSecrets } from "./sandbox.js";
import { DATA_DIR } from "./config.js";
import { xSetUp } from "./tools.js";

// Synthetic: none of these is a credential to anything.
const PUBLIC = { clientId: "EXAMPLEclientIdAAAA" };
const CONFIDENTIAL = { clientId: "EXAMPLEclientIdAAAA", clientSecret: "EXAMPLEclientSecretBBBB" };
const REDIRECT = xRedirectUri(3900);

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "x-oauth-"));
type Seen = { url: string; method: string; headers: Record<string, string>; body: string };
/** A stand-in for X's token, revoke and users/me endpoints. */
function fakeX(answer: (s: Seen) => Response) {
  const seen: Seen[] = [];
  const f = (async (url: any, init: any = {}) => {
    const s = { url: String(url), method: init.method ?? "GET", headers: init.headers ?? {}, body: String(init.body ?? "") };
    seen.push(s);
    return answer(s);
  }) as typeof fetch;
  return { seen, fetch: f };
}
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const stateOf = (url: string) => new URL(url).searchParams.get("state")!;
const form = (s: Seen) => Object.fromEntries(new URLSearchParams(s.body));

/** X as it answers a good sign-in: a token pair, then whose it is. */
const goodX = () => fakeX((s) => s.url === X_TOKEN_URL
  ? json({ token_type: "bearer", access_token: "EXAMPLEaccess1", refresh_token: "EXAMPLErefresh1", expires_in: 7200, scope: X_SCOPES.join(" ") })
  : s.url.endsWith("/2/users/me") ? json({ data: { id: "42", username: "dragon_forge_ai" } }) : json({}, 404));

test("x-oauth: the address sent to X asks for the least it needs, and sends only the verifier's SHA-256", () => {
  resetXOAuth();
  let n = 0;
  const random = (k: number) => Buffer.alloc(k, ++n);    // state, then verifier
  const { url } = startXConnect(PUBLIC, REDIRECT, { random, now: () => 0 });
  const u = new URL(url);
  assert.equal(u.origin + u.pathname, "https://x.com/i/oauth2/authorize");
  assert.equal(u.searchParams.get("response_type"), "code");
  assert.equal(u.searchParams.get("client_id"), PUBLIC.clientId);
  assert.equal(u.searchParams.get("redirect_uri"), "http://127.0.0.1:3900/x/callback");
  assert.deepEqual(u.searchParams.get("scope")!.split(" ").sort(), ["offline.access", "tweet.read", "tweet.write", "users.read"]);
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  const verifier = Buffer.alloc(32, 2).toString("base64url");
  assert.equal(u.searchParams.get("code_challenge"), crypto.createHash("sha256").update(verifier).digest("base64url"));
  assert.ok(!url.includes(verifier), "the verifier itself never leaves");
  assert.equal(stateOf(url), Buffer.alloc(32, 1).toString("base64url"), "256 bits of state");
});

test("x-oauth: a callback this claw did not start stores nothing and asks X nothing: no state, a wrong one, or one already spent", async () => {
  resetXOAuth();
  const dir = tmp();
  const x = goodX();
  const deps = { fetch: x.fetch, dir };
  for (const q of [{ code: "attacker-code" }, { code: "attacker-code", state: "" }, { code: "attacker-code", state: "guessed" }]) {
    const out = await finishXConnect(q, PUBLIC, deps);
    assert.equal(out.ok, false);
    assert.match(out.message, /not started by this claw/);
  }
  const { url } = startXConnect(PUBLIC, REDIRECT, {});
  const state = stateOf(url);
  assert.equal((await finishXConnect({ state, code: "real" }, PUBLIC, deps)).ok, true);
  const before = x.seen.length;
  const again = await finishXConnect({ state, code: "attacker-code" }, PUBLIC, deps);
  assert.equal(again.ok, false, "a state is good once");
  assert.equal(x.seen.length, before, "and the replay never reached X");
  // Ten minutes and it is gone.
  const late = startXConnect(PUBLIC, REDIRECT, { now: () => 0 });
  assert.equal((await finishXConnect({ state: stateOf(late.url), code: "c" }, PUBLIC, { ...deps, now: () => 10 * 60_000 + 1 })).ok, false);
  // A no on X is a no, and the state is spent with it.
  const denied = startXConnect(PUBLIC, REDIRECT, {});
  assert.match((await finishXConnect({ state: stateOf(denied.url), error: "access_denied" }, PUBLIC, deps)).message, /You said no on X/);
});

test("x-oauth: a good sign-in trades the code with the verifier, stores the pair owner-only, and knows whose account it is", async () => {
  resetXOAuth();
  const dir = tmp();
  const x = goodX();
  const { url } = startXConnect(PUBLIC, REDIRECT, { now: () => 1_000 });
  const out = await finishXConnect({ state: stateOf(url), code: "the-code" }, PUBLIC, { fetch: x.fetch, dir, now: () => 1_000 });
  assert.deepEqual(out, { ok: true, message: "Connected to X as @dragon_forge_ai." });
  const trade = x.seen.find((s) => s.url === X_TOKEN_URL)!;
  const f = form(trade);
  assert.equal(f.grant_type, "authorization_code");
  assert.equal(f.code, "the-code");
  assert.equal(f.redirect_uri, REDIRECT, "the same callback X saw");
  assert.equal(f.client_id, PUBLIC.clientId);
  assert.equal(crypto.createHash("sha256").update(f.code_verifier).digest("base64url"), new URL(url).searchParams.get("code_challenge"));
  assert.equal(trade.headers.authorization, undefined, "a public client sends no secret");
  const t = readXToken(dir)!;
  assert.equal(t.access_token, "EXAMPLEaccess1");
  assert.equal(t.refresh_token, "EXAMPLErefresh1");
  assert.equal(t.expires_at, 1_000 + 7_200_000);
  assert.deepEqual(xSignedInAs(PUBLIC, dir), { id: "42", username: "dragon_forge_ai" });
  if (process.platform !== "win32") assert.equal(fs.statSync(xTokenPath(dir)).mode & 0o777, 0o600, "owner-only");
  // The Keys page hears that it is connected, and as whom, and never a token.
  const st = xConnection({ X_CLIENT_ID: PUBLIC.clientId }, 3900, dir);
  assert.deepEqual(st, { clientId: true, connected: true, username: "dragon_forge_ai", redirectUri: REDIRECT, oldKeys: false });
  assert.doesNotMatch(JSON.stringify(st), /EXAMPLEaccess|EXAMPLErefresh/);
  // A sign-in made with another app is not this app's.
  assert.equal(xConnection({ X_CLIENT_ID: "another" }, 3900, dir).connected, false);
});

test("x-oauth: an app with a Client Secret sends it as Basic on the token request, and nowhere else", async () => {
  resetXOAuth();
  const x = goodX();
  const { url } = startXConnect(CONFIDENTIAL, REDIRECT, {});
  await finishXConnect({ state: stateOf(url), code: "c" }, CONFIDENTIAL, { fetch: x.fetch, dir: tmp() });
  const trade = x.seen.find((s) => s.url === X_TOKEN_URL)!;
  assert.equal(trade.headers.authorization, "Basic " + Buffer.from("EXAMPLEclientIdAAAA:EXAMPLEclientSecretBBBB").toString("base64"));
  assert.doesNotMatch(trade.body, /EXAMPLEclientSecret/);
  assert.doesNotMatch(JSON.stringify(x.seen.filter((s) => s.url !== X_TOKEN_URL)), /EXAMPLEclientSecret/);
  assert.deepEqual(xClient({ X_CLIENT_ID: " id ", X_CLIENT_SECRET: "" }), { clientId: "id" });
});

test("x-oauth: a token near its end is renewed once however many ask, and X's new refresh token is kept before it is used", async () => {
  resetXOAuth();
  const dir = tmp();
  const { url } = startXConnect(PUBLIC, REDIRECT, {});
  await finishXConnect({ state: stateOf(url), code: "c" }, PUBLIC, { fetch: goodX().fetch, dir, now: () => 0 });
  // Fresh: no request at all.
  const quiet = goodX();
  assert.deepEqual(await xBearer(PUBLIC, { fetch: quiet.fetch, dir, now: () => 60_000 }), { ok: true, token: "EXAMPLEaccess1" });
  assert.equal(quiet.seen.length, 0);
  // Due: one refresh for three callers.
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const renew = fakeX((s) => s.url === X_TOKEN_URL
    ? json({ access_token: "EXAMPLEaccess2", refresh_token: "EXAMPLErefresh2", expires_in: 7200 }) : json({}, 404));
  const slow = (async (u: any, i: any) => { await gate; return renew.fetch(u, i); }) as typeof fetch;
  const late = { fetch: slow, dir, now: () => 7_200_000 - 60_000 };
  const all = Promise.all([xBearer(PUBLIC, late), xBearer(PUBLIC, late), xBearer(PUBLIC, late)]);
  release();
  for (const r of await all) assert.deepEqual(r, { ok: true, token: "EXAMPLEaccess2" });
  assert.equal(renew.seen.length, 1, "one refresh: X spends the old refresh token on the first");
  const f = form(renew.seen[0]);
  assert.equal(f.grant_type, "refresh_token");
  assert.equal(f.refresh_token, "EXAMPLErefresh1");
  const t = readXToken(dir)!;
  assert.equal(t.refresh_token, "EXAMPLErefresh2");
  assert.equal(t.username, "dragon_forge_ai", "whose it is survives a renewal");
});

test("x-oauth: a sign-in X has cancelled is forgotten, said plainly, and the Keys page shows Connect X again", async () => {
  resetXOAuth();
  const dir = tmp();
  const { url } = startXConnect(PUBLIC, REDIRECT, {});
  await finishXConnect({ state: stateOf(url), code: "c" }, PUBLIC, { fetch: goodX().fetch, dir, now: () => 0 });
  const revoked = fakeX(() => json({ error: "invalid_request" }, 400));
  const out = await xBearer(PUBLIC, { fetch: revoked.fetch, dir, now: () => 9_000_000 })!;
  assert.equal(out.ok, false);
  assert.match((out as { message: string }).message, /signed this claw out.*Connect X/);
  assert.equal(readXToken(dir), null);
  assert.equal(xBearer(PUBLIC, { fetch: revoked.fetch, dir }), null, "nothing on record: the four keys, or nothing, apply");
});

test("x-oauth: Disconnect asks X to cancel the sign-in and forgets it here even if X cannot be reached", async () => {
  resetXOAuth();
  for (const reachable of [true, false]) {
    const dir = tmp();
    const { url } = startXConnect(PUBLIC, REDIRECT, {});
    await finishXConnect({ state: stateOf(url), code: "c" }, PUBLIC, { fetch: goodX().fetch, dir });
    const x = fakeX(() => { if (!reachable) throw new Error("offline"); return json({ revoked: true }); });
    const out = await disconnectX(PUBLIC, { fetch: x.fetch, dir });
    assert.match(out.message, /Disconnected from X \(@dragon_forge_ai\)/);
    assert.equal(readXToken(dir), null);
    assert.equal(x.seen[0].url, X_REVOKE_URL);
    assert.equal(form(x.seen[0]).token, "EXAMPLErefresh1", "the refresh token, which outlives the access token");
  }
});

test("x: with a sign-in, posts and mentions go out with its token and never an OAuth 1.0a signature", async () => {
  forgetXAccount();
  const calls: Seen[] = [];
  const f = (async (url: any, init: any = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", headers: init.headers ?? {}, body: String(init.body ?? "") });
    return String(url).endsWith("/tweets") ? json({ data: { id: "5" } }, 201) : json({ data: [] });
  }) as typeof fetch;
  const deps = {
    enabled: true, env: {} as NodeJS.ProcessEnv, fetch: f, hasClientId: true,
    bearer: () => Promise.resolve({ ok: true as const, token: "EXAMPLEaccess1" }),
    signedInAs: () => ({ id: "42", username: "dragon_forge_ai" }),
  };
  assert.equal(xStatus(deps), null);
  const ask = { requestApproval: async () => true };
  assert.equal(await xPost({ text: "Hello from the forge." }, ask, deps), "Posted as @dragon_forge_ai: https://x.com/dragon_forge_ai/status/5");
  await xMentions({}, deps);
  assert.ok(calls.length === 2, "no /users/me: the sign-in already said whose account it is");
  for (const c of calls) assert.equal(c.headers.authorization, "Bearer EXAMPLEaccess1");
  assert.match(calls[1].url, /\/2\/users\/42\/mentions/);
});

test("x: a Client ID with no sign-in yet says to press Connect X, and a lost sign-in stops the post after the card, with nothing sent", async () => {
  forgetXAccount();
  assert.match(xStatus({ enabled: true, env: {}, hasClientId: true, bearer: () => null })!, /not connected yet.*Connect X/);
  assert.match(xStatus({ enabled: true, env: {}, bearer: () => null })!, /Client ID on the Keys page.*Connect X/);
  const posts: string[] = [];
  // Asked three times: is X set up, the credentials for the card, and again
  // after the card is answered. The sign-in is lost while the card waits.
  let asked = 0;
  const deps = {
    enabled: true, env: {} as NodeJS.ProcessEnv, hasClientId: true,
    fetch: (async (u: any, i: any = {}) => { if (i.method === "POST") posts.push(String(u)); return json({}); }) as typeof fetch,
    bearer: () => Promise.resolve(++asked < 3 ? { ok: true as const, token: "t" } : { ok: false as const, message: "X has signed this claw out." }),
    signedInAs: () => ({ id: "42", username: "dragon_forge_ai" }),
  };
  let cards = 0;
  const out = await xPost({ text: "Hello." }, { requestApproval: async () => { cards++; return true; } }, deps);
  assert.equal(cards, 1);
  assert.equal(out, "X has signed this claw out.");
  assert.equal(posts.length, 0);
});

test("x-oauth: the sign-in file is one of the claw's secrets: read_file refuses it, the box hides it, and a Client ID alone sets X up", () => {
  assert.equal(isSensitivePath(path.join(DATA_DIR, "x-oauth.json")), true);
  assert.ok(ownSecrets().includes(path.join(DATA_DIR, "x-oauth.json")));
  const empty = tmp();
  assert.equal(xSetUp({}, empty), false);
  assert.equal(xSetUp({ X_CLIENT_ID: "id" }, empty), true);
  fs.writeFileSync(xTokenPath(empty), JSON.stringify({ client_id: "id", access_token: "a", expires_at: 0 }));
  assert.equal(xSetUp({}, empty), true, "a sign-in on record counts even before the Client ID is read");
});

test("x-oauth: the X tool is offered the moment X is set up, and withdrawn when it is not, with no restart", async () => {
  // Found on the operator's machine: the Client ID was saved and Connect X
  // pressed without a restart, and the claw, still on its start-up roster,
  // had no X tool and sent him to sign in to X in its browser instead.
  const { syncXTool, toolDefinitions } = await import("./tools.js");
  const has = () => toolDefinitions.some((t) => t.name === "x_account");
  const empty = tmp();
  assert.equal(syncXTool({}, empty, true), false);
  assert.equal(has(), false, "nothing set up: no tool");
  assert.equal(syncXTool({ X_CLIENT_ID: "id" }, empty, true), true);
  assert.equal(has(), true, "a Client ID saved: the tool, at once");
  syncXTool({ X_CLIENT_ID: "id" }, empty, true);
  assert.equal(toolDefinitions.filter((t) => t.name === "x_account").length, 1, "offered once, however often it is synced");
  assert.equal(syncXTool({ X_CLIENT_ID: "id" }, empty, false), false, "config forcing X off wins");
  assert.equal(has(), false);
  syncXTool({}, empty, true);
  assert.equal(has(), false, "Client ID removed, no sign-in: withdrawn");
});
