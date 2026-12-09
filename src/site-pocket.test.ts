import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildSitePocket, readSitePocket, SITE_MARK } from "../scripts/site-pocket.mjs";
import { onRequestPost } from "../site-pocket/functions/pocket/share.js";

/**
 * pocket.cunningclaw.com serves the phone app to anyone who pairs the easy
 * way, which makes the website part of the trust chain (docs/POCKET-RELAY.md,
 * "A compromised website"). These hold the line the repository can hold: the
 * site serves exactly the app in this repository, under a policy that lets
 * it load nothing else and talk to nothing but itself and the relay.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), "utf8");

test("site: site-pocket/pocket/ is public/pocket/ byte for byte, but for the one line that says it is the site and a release manifest of hashes", () => {
  const want = buildSitePocket();
  const have = readSitePocket();
  assert.deepEqual([...have.keys()].sort(), [...want.keys()].sort(), "the same files — run `npm run site:pocket`");
  for (const [rel, bytes] of want) assert.ok(bytes.equals(have.get(rel)!), `site-pocket/pocket/${rel} differs from public/pocket — run \`npm run site:pocket\``);
  // The release manifest names the version and pins every other file by hash.
  const release = JSON.parse(have.get("release.json")!.toString("utf8"));
  assert.equal(release.version, JSON.parse(read("package.json")).version);
  assert.deepEqual(Object.keys(release.sha256).sort(), [...have.keys()].filter((k) => k !== "release.json").sort());
  for (const [rel, hex] of Object.entries(release.sha256)) {
    assert.equal(crypto.createHash("sha256").update(have.get(rel)!).digest("hex"), hex, `release.json pins ${rel}`);
  }
  const html = have.get("index.html")!.toString("utf8");
  assert.ok(html.includes(SITE_MARK));
  assert.equal(html.replace(SITE_MARK, ""), read("public/pocket/index.html"));
});

test("site: the app's pages carry no inline script and load scripts from their own origin only", () => {
  for (const f of ["public/pocket/index.html", "site-pocket/pocket/index.html"]) {
    const html = read(f);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, `${f}: an inline <script>`);
    assert.doesNotMatch(html, /\son[a-z]+=/i, `${f}: an inline handler`);
    for (const m of html.matchAll(/<script[^>]*src="([^"]+)"/g)) assert.match(m[1], /^\/pocket\//, `${f}: ${m[1]}`);
  }
  // The transcript is model output and strangers' words: the phone sets text, never markup.
  for (const f of ["public/pocket/pocket.js", "public/pocket/relay.js", "public/pocket/e2e.js"]) {
    const code = read(f).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    assert.doesNotMatch(code, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, f);
  }
});

test("site: the phone app has an address of its own, a strict policy on every file, and reaches only the relay", () => {
  const headers = read("site-pocket/_headers");
  const block = headers.slice(headers.indexOf("/*\n"));
  const csp = /^\s+Content-Security-Policy: (.+)$/m.exec(block)![1];
  const dir = (name: string) => csp.split(";").map((s) => s.trim()).find((s) => s.startsWith(`${name} `)) ?? "";
  assert.equal(dir("default-src"), "default-src 'none'");
  assert.equal(dir("script-src"), "script-src 'self'");
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|\*/);
  assert.equal(dir("frame-ancestors"), "frame-ancestors 'none'");
  // The relay this CSP allows is the relay the claw is configured for and the Worker is deployed at.
  const relay = new URL(JSON.parse(read("claw.config.json")).pocket.relay.url);
  assert.equal(dir("connect-src"), `connect-src 'self' wss://${relay.host}`);
  assert.match(read("relay/pocket/wrangler.toml"), new RegExp(`pattern = "${relay.host.replace(/\./g, "\\.")}"`));
});

test("site: the app shares its address with no other page, and three places agree on what that address is", () => {
  // Security review, 9 Dec 2026: served as a folder of cunningclaw.com, the
  // phone's stored key and its passkey were within reach of every page of the
  // marketing site. A browser keeps both by the address, not the folder.
  const APP = "https://pocket.cunningclaw.com";
  assert.equal(new URL(JSON.parse(read("claw.config.json")).pocket.relay.appOrigin).origin, APP, "what the claw checks a phone's origin against");
  assert.match(read("relay/pocket/wrangler.toml"), /ALLOWED_ORIGINS = "https:\/\/pocket\.cunningclaw\.com"/, "what the relay lets connect");
  assert.match(read("src/pocket-relay.ts"), /raw\.appOrigin \|\| "https:\/\/pocket\.cunningclaw\.com"/, "the default when config names none");
  // Nothing of the app is left on the main site, which only sends people on.
  assert.equal(fs.existsSync(path.join(ROOT, "site", "pocket")), false, "site/pocket/ would put the app back on the marketing site's address");
  assert.equal(fs.existsSync(path.join(ROOT, "site", "functions", "pocket")), false);
  assert.doesNotMatch(read("site/_headers"), /^\/pocket/m);
  assert.match(read("site/_redirects"), /^\/pocket\/\* https:\/\/pocket\.cunningclaw\.com\/pocket\/:splat 302$/m);
  // The app's own site holds the app, its share function and nothing with a looser policy.
  const top = fs.readdirSync(path.join(ROOT, "site-pocket")).sort();
  assert.deepEqual(top, ["README.md", "_headers", "_redirects", "functions", "pocket", "wrangler.toml"]);
});

test("site: a share that reaches the site before the service worker is installed is sent back to the app, not read", async () => {
  const res = onRequestPost();
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/pocket/#share-unavailable");
});
