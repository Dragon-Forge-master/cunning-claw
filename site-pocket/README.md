# Pocket Claw's own address

`pocket.cunningclaw.com` serves the phone app for pairing through the Pocket
relay (docs/POCKET-RELAY.md), and nothing else. It is a Cloudflare Pages
project of its own, `cunningclaw-pocket`, so that the app shares its address,
and with it the phone's stored key and its passkey, with no other page.

`pocket/` is generated: never edit it here. Change `public/pocket/`, then run
`npm run site:pocket`, which copies it, marks the page as the site's copy and
writes `release.json` (the claw version and the SHA-256 of every file).
`src/site-pocket.test.ts` fails if this folder drifts from that output.

## Deploy

```bash
cd site-pocket
npx wrangler pages deploy . --project-name=cunningclaw-pocket
```

One-off, in the Cloudflare dashboard: create the Pages project
`cunningclaw-pocket` and give it the custom domain `pocket.cunningclaw.com`.

Three things name this address and must agree; the test holds them together:
`pocket.relay.appOrigin` in `claw.config.json`, `ALLOWED_ORIGINS` in
`relay/pocket/wrangler.toml` (redeploy the relay after changing it), and the
passkey's relying party, which is this host. Changing the address after phones
have paired means every phone pairs again.

`cunningclaw.com/pocket/` redirects here (`site/_redirects`).
