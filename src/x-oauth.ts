import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * X's OAuth 2.0 sign-in (Authorization Code with PKCE), for the operator's own
 * X developer app.
 *
 * Why it exists: X disabled OAuth 1.0a for newly created apps and retires it
 * for every app on 31 March 2027 (docs.x.com/fundamentals/authentication/
 * overview, read 15 December 2026). The four-key path in x.ts works for an
 * app made before that, and for nobody who downloads the claw today. This is
 * the path that does.
 *
 * The shape, and why each part is as it is:
 *
 *   - Started only by the operator, from the Keys page (POST /api/x/connect,
 *     behind the HUD's session). No tool can start it: a model that could
 *     begin a sign-in could be talked into signing the claw in to someone
 *     else's account.
 *   - The callback is a fixed address on this claw, http://127.0.0.1:<port>/
 *     x/callback, because X matches it exactly against the one registered on
 *     the app; a random port, as the MCP sign-in uses, cannot be registered.
 *     The route sits outside the HUD's session (X's redirect may land in a
 *     browser that has none), so the state is the whole of its guard: minted
 *     here, 256 bits, kept ten minutes, spent once, and an absent state is a
 *     mismatch (callbackStateOk in mcp-oauth.ts says why that matters). A page
 *     that sends a browser to the callback with a code of its own gets nothing
 *     stored.
 *   - Scopes are the least that posting (with a picture) and reading mentions
 *     need, plus offline.access, without which the sign-in lasts two hours.
 *   - Tokens live in data/x-oauth.json, owner-only, and are listed with the
 *     claw's other secrets (paths.ts for read_file, sandbox.ts for the box).
 *     They never enter a transcript: no tool returns them, and a refusal from
 *     X is summarised, never echoed (its body can quote the request).
 *   - X rotates the refresh token on every refresh and the old one stops
 *     working, so a refresh is single-flight and the new pair is written
 *     before it is used. Two refreshes racing would sign the claw out.
 *
 * fetch, the clock, the data folder and the randomness are parameters, so the
 * whole flow is tested against a stand-in for X (x-oauth.test.ts).
 */

export const X_AUTHORIZE_URL = "https://x.com/i/oauth2/authorize";
export const X_TOKEN_URL = "https://api.x.com/2/oauth2/token";
export const X_REVOKE_URL = "https://api.x.com/2/oauth2/revoke";
// "media" is X's permission to upload a picture for a post (it replaced
// media.write). Added after the first release of Connect X: a sign-in made
// before it lacks the scope, which xHasScope lets x.ts say plainly.
export const X_SCOPES = ["tweet.read", "tweet.write", "users.read", "offline.access", "media"] as const;
export const X_CALLBACK_PATH = "/x/callback";
/** How long a started sign-in waits for X to send the browser back. */
const PENDING_MS = 10 * 60_000;
/** Refresh this long before X's stated expiry, so a post never races it. */
const EARLY_MS = 2 * 60_000;

export interface XOAuthDeps {
  fetch: typeof fetch;
  /** The folder that holds x-oauth.json (DATA_DIR in the product). */
  dir: string;
  now?: () => number;
  /** Bytes of randomness; injected so a test can pin the state and verifier. */
  random?: (n: number) => Buffer;
}

export interface XClient {
  clientId: string;
  /** Only for an app X calls a confidential client (Web App, Automated App or bot). */
  clientSecret?: string;
}

export interface XTokenFile {
  client_id: string;
  access_token: string;
  refresh_token?: string;
  /** Milliseconds since the epoch. */
  expires_at: number;
  scope?: string;
  username?: string;
  id?: string;
}

/** The address X sends the browser back to, which the operator registers on the app. */
export function xRedirectUri(port: number): string {
  return `http://127.0.0.1:${port}${X_CALLBACK_PATH}`;
}

/** The app's client id and optional secret from the environment, or null. */
export function xClient(env: NodeJS.ProcessEnv): XClient | null {
  const id = String(env.X_CLIENT_ID ?? "").trim();
  if (!id) return null;
  const secret = String(env.X_CLIENT_SECRET ?? "").trim();
  return secret ? { clientId: id, clientSecret: secret } : { clientId: id };
}

export const xTokenPath = (dir: string) => path.join(dir, "x-oauth.json");

export function readXToken(dir: string): XTokenFile | null {
  try {
    const t = JSON.parse(fs.readFileSync(xTokenPath(dir), "utf-8")) as XTokenFile;
    return t && typeof t.access_token === "string" && t.access_token && typeof t.client_id === "string" ? t : null;
  } catch {
    return null;
  }
}

function writeXToken(dir: string, t: XTokenFile): void {
  fs.mkdirSync(dir, { recursive: true });
  // Written beside, then renamed over: a crash mid-write must not leave half a
  // refresh token, which X has already invalidated the old one for.
  const tmp = xTokenPath(dir) + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(t, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, xTokenPath(dir));
}

function forgetXToken(dir: string): void {
  try { fs.unlinkSync(xTokenPath(dir)); } catch { /* already gone */ }
}

/** The stored sign-in, if it belongs to the app now configured. */
function storedFor(client: XClient | null, dir: string): XTokenFile | null {
  const t = readXToken(dir);
  return t && client && t.client_id === client.clientId ? t : null;
}

const b64url = (b: Buffer) => b.toString("base64url");

/** Started sign-ins, by state. Module state, as the agent's is: one claw, one process. */
const pending = new Map<string, { verifier: string; redirectUri: string; until: number }>();

/**
 * Begin a sign-in: the address to open in a browser. The verifier stays here;
 * only its SHA-256 goes to X.
 */
export function startXConnect(client: XClient, redirectUri: string, deps: Pick<XOAuthDeps, "now" | "random">): { url: string } {
  const now = deps.now?.() ?? Date.now();
  const rnd = deps.random ?? crypto.randomBytes;
  for (const [s, p] of pending) if (p.until <= now) pending.delete(s);
  const state = b64url(rnd(32));
  const verifier = b64url(rnd(32));
  pending.set(state, { verifier, redirectUri, until: now + PENDING_MS });
  const u = new URL(X_AUTHORIZE_URL);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", client.clientId);
  u.searchParams.set("redirect_uri", redirectUri);
  u.searchParams.set("scope", X_SCOPES.join(" "));
  u.searchParams.set("state", state);
  u.searchParams.set("code_challenge", b64url(crypto.createHash("sha256").update(verifier).digest()));
  u.searchParams.set("code_challenge_method", "S256");
  return { url: u.toString() };
}

function tokenHeaders(client: XClient): Record<string, string> {
  const h: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (client.clientSecret) h.authorization = "Basic " + Buffer.from(`${client.clientId}:${client.clientSecret}`).toString("base64");
  return h;
}

/** What X's token endpoint said, in words to act on. Never the body itself. */
async function tokenRefusal(res: Response, doing: string): Promise<string> {
  let code = "";
  try { code = String(((await res.json()) as { error?: string })?.error ?? "").replace(/[^a-z_]/g, "").slice(0, 40); } catch { /* not JSON */ }
  if (res.status === 401 || code === "unauthorized_client" || code === "invalid_client") {
    return `X refused the app while ${doing} (${res.status}${code ? `, ${code}` : ""}). Check the X Client ID on the Keys page, and the X Client Secret if X gave the app one (Web App type).`;
  }
  return `X said no while ${doing} (${res.status}${code ? `, ${code}` : ""}).`;
}

function tokenFromResponse(json: any, client: XClient, now: number, previous?: XTokenFile | null): XTokenFile | null {
  const access = String(json?.access_token ?? "");
  if (!access) return null;
  const life = Number(json?.expires_in);
  return {
    client_id: client.clientId,
    access_token: access,
    // X sends a new refresh token each time; keep the old one only if it sent none.
    refresh_token: String(json?.refresh_token ?? "") || previous?.refresh_token,
    expires_at: now + (Number.isFinite(life) && life > 0 ? life : 7200) * 1000,
    scope: typeof json?.scope === "string" ? json.scope : previous?.scope,
    username: previous?.username,
    id: previous?.id,
  };
}

/**
 * The callback: check the state, trade the code for tokens, ask X whose they
 * are, store them. Returns words for the page the browser lands on.
 */
export async function finishXConnect(
  query: { state?: unknown; code?: unknown; error?: unknown },
  client: XClient | null,
  deps: XOAuthDeps,
): Promise<{ ok: boolean; message: string }> {
  const now = deps.now?.() ?? Date.now();
  const state = typeof query.state === "string" ? query.state : "";
  const started = state ? pending.get(state) : undefined;
  // Spent whatever happens next: a state is good for one try.
  if (state) pending.delete(state);
  if (!started || started.until <= now) {
    return { ok: false, message: "This sign-in was not started by this claw, or it is more than ten minutes old. Nothing was connected. Press Connect X on the Keys page to start again." };
  }
  if (query.error !== undefined) {
    return { ok: false, message: String(query.error) === "access_denied" ? "You said no on X. Nothing was connected." : "X did not finish the sign-in. Nothing was connected." };
  }
  if (!client) return { ok: false, message: "The X Client ID is no longer set on the Keys page. Nothing was connected." };
  const code = typeof query.code === "string" ? query.code : "";
  if (!code) return { ok: false, message: "X sent the browser back without a code. Nothing was connected." };

  const body = new URLSearchParams({ code, grant_type: "authorization_code", redirect_uri: started.redirectUri, code_verifier: started.verifier, client_id: client.clientId });
  let res: Response;
  try {
    res = await deps.fetch(X_TOKEN_URL, { method: "POST", headers: tokenHeaders(client), body: body.toString(), redirect: "manual" });
  } catch (err: any) {
    return { ok: false, message: `Could not reach X to finish the sign-in (${String(err?.message ?? err).slice(0, 120)}). Nothing was connected.` };
  }
  if (!res.ok) return { ok: false, message: (await tokenRefusal(res, "finishing the sign-in")) + " Nothing was connected." };
  let token: XTokenFile | null = null;
  try { token = tokenFromResponse(await res.json(), client, now); } catch { /* below */ }
  if (!token) return { ok: false, message: "X answered the sign-in, but not with a token. Nothing was connected." };

  // Whose account this is, for the Keys page and the card. Not a secret.
  try {
    const me = await deps.fetch("https://api.x.com/2/users/me", { headers: { authorization: `Bearer ${token.access_token}` }, redirect: "manual" });
    if (me.ok) {
      const j = (await me.json()) as any;
      const id = String(j?.data?.id ?? "");
      const username = String(j?.data?.username ?? "");
      if (/^\d+$/.test(id) && /^[A-Za-z0-9_]{1,15}$/.test(username)) { token.id = id; token.username = username; }
    }
  } catch { /* the sign-in stands; the name is filled in at first use */ }
  writeXToken(deps.dir, token);
  return { ok: true, message: token.username ? `Connected to X as @${token.username}.` : "Connected to X." };
}

let refreshing: Promise<{ ok: true; token: string } | { ok: false; message: string }> | null = null;

/**
 * A usable access token for the stored sign-in, refreshed when it is due.
 * Null when there is no sign-in for this app (the four keys, or nothing, apply).
 */
export function xBearer(client: XClient | null, deps: XOAuthDeps): Promise<{ ok: true; token: string } | { ok: false; message: string }> | null {
  const t = storedFor(client, deps.dir);
  if (!t || !client) return null;
  const now = deps.now?.() ?? Date.now();
  if (t.expires_at - EARLY_MS > now) return Promise.resolve({ ok: true, token: t.access_token });
  if (!refreshing) {
    refreshing = refresh(t, client, deps).finally(() => { refreshing = null; });
  }
  return refreshing;
}

async function refresh(t: XTokenFile, client: XClient, deps: XOAuthDeps): Promise<{ ok: true; token: string } | { ok: false; message: string }> {
  if (!t.refresh_token) {
    return { ok: false, message: "The X sign-in has run out (it was made without staying signed in). Press Connect X on the Keys page again." };
  }
  const body = new URLSearchParams({ refresh_token: t.refresh_token, grant_type: "refresh_token", client_id: client.clientId });
  let res: Response;
  try {
    res = await deps.fetch(X_TOKEN_URL, { method: "POST", headers: tokenHeaders(client), body: body.toString(), redirect: "manual" });
  } catch (err: any) {
    return { ok: false, message: `Could not reach X to renew the sign-in (${String(err?.message ?? err).slice(0, 120)}). Nothing was sent.` };
  }
  if (res.status === 400 || res.status === 401) {
    // invalid_grant: revoked on X, or a refresh token already spent. It will
    // not work again, so it goes, and the Keys page says Connect X.
    forgetXToken(deps.dir);
    return { ok: false, message: "X has signed this claw out (the sign-in was revoked on X or has expired). Nothing was sent. The operator presses Connect X on the Keys page to sign in again." };
  }
  if (!res.ok) return { ok: false, message: (await tokenRefusal(res, "renewing the sign-in")) + " Nothing was sent." };
  let next: XTokenFile | null = null;
  try { next = tokenFromResponse(await res.json(), client, deps.now?.() ?? Date.now(), t); } catch { /* below */ }
  if (!next) return { ok: false, message: "X answered the renewal, but not with a token. Nothing was sent." };
  writeXToken(deps.dir, next);
  return { ok: true, token: next.access_token };
}

/** Sign out: ask X to revoke the token, then forget it whatever X says. */
export async function disconnectX(client: XClient | null, deps: XOAuthDeps): Promise<{ ok: true; message: string }> {
  const t = readXToken(deps.dir);
  forgetXToken(deps.dir);
  if (!t) return { ok: true, message: "X was not connected." };
  if (client && client.clientId === t.client_id) {
    const token = t.refresh_token ?? t.access_token;
    const body = new URLSearchParams({ token, token_type_hint: t.refresh_token ? "refresh_token" : "access_token", client_id: client.clientId });
    try {
      await deps.fetch(X_REVOKE_URL, { method: "POST", headers: tokenHeaders(client), body: body.toString(), redirect: "manual" });
    } catch { /* forgotten here regardless; it can also be removed at x.com/settings/connected_apps */ }
  }
  return { ok: true, message: t.username ? `Disconnected from X (@${t.username}). The sign-in is forgotten on this machine.` : "Disconnected from X. The sign-in is forgotten on this machine." };
}

/** For the Keys page: whether it can connect, whether it is, and as whom. Never a token. */
export function xConnection(env: NodeJS.ProcessEnv, port: number, dir: string): {
  clientId: boolean; connected: boolean; username: string | null; redirectUri: string; oldKeys: boolean;
} {
  const client = xClient(env);
  const t = storedFor(client, dir);
  const oldKeys = ["X_API_KEY", "X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_SECRET"].every((n) => String(env[n] ?? "").trim());
  return { clientId: Boolean(client), connected: Boolean(t), username: t?.username ?? null, redirectUri: xRedirectUri(port), oldKeys };
}

/** The account the stored sign-in belongs to, if X told us at sign-in. */
export function xSignedInAs(client: XClient | null, dir: string): { id: string; username: string } | null {
  const t = storedFor(client, dir);
  return t?.id && t.username ? { id: t.id, username: t.username } : null;
}

/**
 * Whether the stored sign-in carries a scope. X lists what it granted in the
 * token response; a sign-in with no list on record is taken at its word.
 */
export function xHasScope(client: XClient | null, dir: string, scope: string): boolean {
  const t = storedFor(client, dir);
  if (!t) return false;
  return typeof t.scope !== "string" || t.scope.split(/\s+/).includes(scope);
}

/** Test seam: forget started sign-ins and any refresh in flight. */
export function resetXOAuth(): void {
  pending.clear();
  refreshing = null;
}
