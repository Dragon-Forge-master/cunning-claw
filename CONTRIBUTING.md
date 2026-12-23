# Contributing to CUNNING CLAW

This is a local assistant that can run a shell, see the screen, and drive a browser. A careless change is not a UI bug — it is someone else's machine. Read this before the code.

## Layout

```
public/            HUD (vanilla JS)
src/server.ts      HTTP + SSE, the Desk document API; wires the approval registry, the host gate, Pocket, Learn
src/approvals.ts   the approval registry: real cards to the HUD and phones, practice cards to the HUD only
src/boot.ts        First-run gate, then loads the server
src/first-run.ts   what boot needs; the setup page decides the rest (public/welcome.html)
src/home-root.ts   code root vs the owner's folder: which folder per OS, first-run seeding, --import
src/port-clash.ts  the port is taken: is it another Cunning Claw (/cunningclaw.json), and what to say
src/agent.ts       Streaming tool loop
src/brain.ts       Named brains, failover, spend
src/tools.ts       Tool schemas + dispatcher + HARD_DENY
src/browser.ts     Chrome via CDP; fences page/email as <untrusted>; finds the Gmail or Outlook tab
src/gmail.ts       Gmail search language, list/thread scrapers, compose helpers
src/outlook.ts     Outlook on the web: ARIA roles and button names, shortcut fallback, the driver over a MailPage
src/mail-provider.ts which mailbox the email tools drive (email.provider), and each mailbox's action words
src/outlook-fixture.ts a stand-in Outlook page for the driven tests; the server never imports it
src/desktop.ts     Screen, keys, clipboard — per-platform paths via src/platform.ts
src/windows.ts     The Windows half: PowerShell, SendKeys, System.Drawing
src/paths.ts       expandHome + the sensitive-file denylist every file tool obeys
src/documents.ts   read_document: PDF/Office/OpenDocument/HTML/images to fenced text; a bounded zip reader
src/sandbox.ts     the shell's box: bubblewrap / sandbox-exec argv, writable folders, hidden key stores, scrubbed env
src/workorder.ts   approve a plan once instead of every step of it
src/injection.ts   scans fenced text for orders aimed at the model; warns, flags, alarms the turn
src/tool-diet.ts   which MCP schemas go to the model this call; the roster; fence-aware result trimming
src/remote.ts      ssh to another machine: boxes, detached jobs, file transfer
src/foreman.ts     delegate_code: a coding job for Claude Code, headless, in a fresh worktree; card, taint refusal, stripped env
src/jobs.ts        mission control: the registry of long work the HUD's JOBS sheet and the jobs tool show
src/aside.ts       talking while he works: a tool-less answer beside a running turn, or the message queued behind it
src/links.ts       the map: one list of everything he is attached to, cut to names, states and counts (public/links.js draws it)
src/voice-cloud.ts the optional ElevenLabs voice: the request, the refusals in plain words, the account's own voice list
src/voice-level.ts how loud the voice is, 25 values a second, so the reactor moves with it (numbers only, never sound)
src/addressed.ts   the open mic's "was that said to him?": his name, or a judged reply while in conversation; the rest dropped
src/marketing.ts   the consent register and the guard on every marketing send (marketing_audience, send_email, vendor MCP sends)
src/wall.ts        site_wall: the site's "ask the forge" wall — fenced reads, every publish behind a card
src/connector-guide.ts connector_guide: how each catalogue connector signs in, and the steps, from the catalogue
src/search.ts      web_search on an OpenRouter or paid Gemini key: the question cleaned, the answer fenced, no answer without a search
src/calendar.ts    the calendar tool: an iCal address read, repeats and time zones worked out, read-only
src/undo.ts        the bytes a file had before the claw wrote it; refuses when the file has changed since (a leaf)
src/actions.ts     the record: a chained line per tool used and card answered, and the check that none has changed
src/conversations.ts conversations set aside by RESET, and opening one again
src/skill-check.ts holds a skill whose wording reads as orders until the operator accepts those exact words
src/retirements.ts the dates models and Node lines end, and what follows each; brain.ts hands over on the day (a leaf)
src/claude-call.ts the direct Claude client for the key in force, and which settings a model takes
src/embed.ts       embeddings client (Gemini, OpenRouter, Ollama) for memory search by meaning
src/memory.ts      memory facts, hybrid keyword + meaning search, testimony stamps
src/ears.ts        local speech-to-text through whisper.cpp (POST /api/listen)
src/voice.ts       Piper / spd-say / say
src/voice-notes.ts Telegram voice notes: ffmpeg between OGG/Opus and WAV/PCM, the reply-in-voice setting, what is missing
src/receipts.ts    receipt photos (Telegram or Pocket) read into a ledger under data/receipts (integer pence), the Desk's Receipts page, CSV/JSON export, corrections
src/ntfy.ts        outbound-only push alerts; redacted, group-safe, never an approve button
src/pocket-host.ts which host a request named: loopback gets the HUD, the tailnet name gets /pocket/ only, anything else 421
src/pocket.ts      Pocket Claw, the phone app: pairing, device tokens, biometric unlock and approvals, its event feed (docs/POCKET-CLAW.md)
src/webauthn.ts    WebAuthn registration and assertion checks on node:crypto (CBOR, authData, ES256/RS256)
src/webauthn-soft.ts a software authenticator for the tests; the server never imports it
src/webpush.ts     Web Push on node:crypto: RFC 8291 encryption, RFC 8292 VAPID; counts only, never a card's text
src/qr.ts          the pairing QR, byte mode, drawn on the HUD's own glass
public/pocket/     the phone's front end, manifest and service worker (shell cache only)
src/home-policy.ts what HA may be asked: per-service data allow-list, comfort vs security (pure, no imports)
src/home.ts        the home_assistant tool: validate, read the entity, classify, then ask; home status
src/home-events.ts HA WebSocket (injected socket and timers), watch rules, debounce, alerts — tells, never acts
src/visitor-log.ts the Desk's visitor log and data/visitors stills; retention
src/home-vision.ts the optional one-line visitor caption; the prompt forbids identifying anyone
src/learn.ts       Learn mode's lesson engine; only the HUD's /api/learn routes drive it (docs/LEARN-MODE.md)
src/learn-sim.ts   the practice ground: a simulator at executeTool, fixture inboxes, nothing real runs
src/learn-format.ts lesson files, grading, Leitner review, data/learn/progress.json (a leaf)
learn/             the course: en/ lessons, cy/ the Welsh slot (needs a Welsh-speaking author), scenarios/
src/owner.ts       the operator's name, address and town, kept in data/owner.json
src/keys.ts        the Keys page: saving keys to .env, and checking them with the provider for free
src/doctor.ts      npm run doctor
src/workspace.ts   SOUL.md / MEMORY.md / skills
workspace/skills/  agentskills.io SKILL.md files
site/              cunningclaw.com; site/functions/ is the wall's Pages Function (site/README.md)
packaging/         systemd --user unit; npm/ is the `npx cunningclaw` installer
scripts/bundle.mjs the download-and-double-click bundles and the installers (npm run bundle; docs/INSTALLERS.md)
```

Tune behaviour in `claw.config.json`, not with new constants.

## Checks

```bash
npm test        # must pass
npm run check   # tsc --noEmit
npm run doctor  # optional; names what to install
```

Assert *inclusion*, not exclusive arrays. The brain roster and the skill list grow; pinning the exact set is how two tests already broke.

Never commit `.env`, keys, or `data/history.json`.

## Safety invariants — do not weaken these

1. **The hard denylist floor cannot be switched off from JSON.** `HARD_DENY` in `src/tools.ts` is checked before `commandPolicy.denyPatterns`. An empty deny list, or `autoApprovePatterns: [".*"]`, must still block `rm -rf /`, pipe-to-shell, and disk wipes. Add patterns to the floor in code if you find a new shape. Do not move the floor into config.

2. **Untrusted content stays fenced.** Anything from a web page, an email, HTTP, or MCP is wrapped in `<untrusted>` (see `src/browser.ts`, `src/http.ts`, `src/mcp.ts`). Fence tokens inside the payload are stripped so a page cannot close the tag and impersonate the operator. New sources of stranger-written text must go through the same fence. Routing (`src/routing.ts`) pins those turns to a trusted brain; do not add a bypass.

3. **Agent-written files are data, never instructions.** `MEMORY.md`, the journal, and `data/memory.json` are rendered with `<recorded>` via `wrapRecorded`. Human-authored workspace files (`SOUL.md`, `USER.md`, `AGENTS.md`, …) are not. If you add a file CUNNING CLAW writes at runtime, fence it. `defuse()` must keep stripping `</recorded>` / `</untrusted>` so a stored note cannot escape.

4. **State-changing tools stay approval-gated.** Clicks, typing, keystrokes, non-GET HTTP, Home Assistant `call`, file writes/edits, and shell commands that are not on the auto-approve list must call `ctx.requestApproval` and stop if the user declines. Do not add a write/click/send tool that runs freely because “it is convenient.” Read-only tools (screenshot, `browser_read`, `check_email`) may run without a prompt; their *results* are still untrusted. `draft_email` types into an unsent compose window; `send_email` is the gate, and it always asks.

   **Opening the home always asks, and nobody is identified.** `classifyHomeAction` in `src/home-policy.ts` decides what is security — unlock, open, arm/disarm, garage doors and gates, sirens, automations, anything named to open the home — and `src/home.ts` gives those a fresh `ctx.requestApproval` every time, never `gate()`, so no task grant or work order covers them, and refuses them with no card while `injectionAlarm()` is up. A new home domain is added to `SERVICES` with every key and its range, and classified. House events (`src/home-events.ts`) are told to the operator and never run a tool or a turn. No face recognition and no identifying visitors, ever: biometric identification is special-category data, and a doorbell sees the street.

Defence in depth, not a guarantee. The approval card is the real boundary.

## Adding a tool

1. Append a schema to `toolDefinitions` in `src/tools.ts`.
2. Handle it in `executeTool`. If it can send, buy, delete, overwrite, or type, ask for approval first.
3. If the result is stranger-written, fence it.
4. Add a test that would have failed before your change. Prefer one behaviour (deny this command, fence this string) over a snapshot of every tool name.

The HUD learns tool names from the schema the server already sends. You should not need `public/app.js` for a new tool.

## Adding a skill

Drop `workspace/skills/<slug>/SKILL.md`:

```markdown
---
name: my-skill
label: Short name on the HUD
category: machine   # machine | forge | craft | projects | general
description: One line for the skill index. When to use it.
---

1. Concrete steps CUNNING CLAW should follow.
2. Name the tools, do not invent new ones.
```

`listSkills()` picks up any folder with valid frontmatter. No registry file to edit. The HUD **SKILLS** button lists them; click to arm, and the next send tells CUNNING CLAW to `skill_read` them first. After a novel multi-step success in a live session, `skill_write` is the same path.

## Adding a lesson

Lessons live in `learn/en/<module>/`, practice scenarios in `learn/scenarios/`. Every fact a lesson states about the claw is listed under `claims:` and checked against the code by `src/learn.test.ts` — a claim with no checker, or one that has stopped being true, fails the run. The practice ground's simulator answers only the tools it has fixtures for; anything else is refused, never run. `docs/LEARN-MODE.md` has the format and the reasons.

## Pull requests

Small, one reason each. Say *why* in the commit message, not just what changed. Run `npm test` and `npm run check` before you push.

## Running a second claw on one machine

`DATA_DIR` and the config file are overridable, so two installs can coexist —
this is what a worker will be built on:

```bash
CLAW_DATA_DIR=~/claw-worker/data \
CLAW_CONFIG=~/claw-worker/worker.json \
npm run dev
```

Give the second one its own port, and turn its voice off unless you enjoy two
of them talking over each other. `CLAW_ROOT` moves the install directory too,
but you rarely want that — the code is the code.
`CLAW_HOME` moves `.env`, the config, `data/` and `workspace/` together — the
same split the installers make, where the code is read-only and the owner's
things live in a per-user folder (`src/home-root.ts`).

## Where this is heading

`docs/OFFICE-BLOCK.md` is the live design for the multi-machine work: what is built,
what is deliberately not, and why each safety decision went the way it did. Read it
before extending `src/remote.ts` — several of its choices look arbitrary until you
know what they are defending against.
