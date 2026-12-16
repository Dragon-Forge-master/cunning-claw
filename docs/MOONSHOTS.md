# Moonshots

Ten ambitious bets for Cunning Claw — the kind that make someone say *it did
WHAT?* Ranked by how hard they hit that reaction relative to what this codebase
already has. Safety invariants are not negotiable: `HARD_DENY`, the approval
card for anything that sends/posts/pays/deletes, and "stranger text is data,
never instructions" stay. Every spectacular feature that needs one of those
switched off is not a feature.

These are design bets, not a roadmap. The smallest slice of **#1** lives on
the branch that landed this file.

---

## 1. Awen — things you can look at (forge a scene)

**The moment.** *"Build me a moon-sized forge station and fly round it."* The
claw invents an original design (never a film, game or brand), drives Blender
headless, drops stills and a turntable film into the HUD viewport, and talks
about the structure while the glass fills.

**Why it is hard, and why this codebase can do it.** Headless 3D is a whole
pipeline: scene authoring, render, encode, show. The claw already opens things
on the glass (`preview` / `src/preview.ts`), paints stills (`generate_image` /
`src/imagine.ts`), runs long work under mission control (`src/jobs.ts`), and
drives external binaries without new npm packages (`src/voice.ts`, `src/ears.ts`,
`src/platform.ts`). Awen is that pattern for geometry.

**How it stays safe.** Original-design denylist before any render (no borrowed
IP). Writes only under `workspace/scenes/`. Spawning Blender sits behind an
approval card (CPU/GPU, disk). Films ask again before ffmpeg encodes. The
viewport's CSP sandbox (`SERVED_HEADERS` in `preview.ts`) already boxes what
it shows. Blender is found and driven; never an npm package.

**Smallest slice.** Soft raytracer + Blender driver for one original scene
("Forge Ring"), still + optional turntable, gallery opened via `preview`.
Sixty-second film: ask → card → glass fills with a turntable of a ring station
that looks like nothing from a franchise.

**Honest cost.** Days for the soft proof; weeks for Blender recipes that look
real. Needs Blender on PATH for the hard path, ffmpeg for film, preferably a
GPU. Risks: long renders stall a turn (must be a job); models copy famous
designs (denylist + card text); Blender Python API churns between versions.

---

## 2. The workshop of claws (Bwrdd yr Efail)

**The moment.** *"Fix the receipts export and have someone review it."* Three
workers appear on the JOBS sheet: one builds on a branch, one writes tests,
one reviews the diff. The owner watches mission control and taps Approve Merge.

**Why hard / why here.** Coordination, taint, and merge consent. `src/foreman.ts`
already hands coding to Claude Code in a fresh worktree with a card and a
taint refusal; `src/jobs.ts` is the registry; `CLAW_DATA_DIR` / `CLAW_CONFIG`
already let two claws share a machine. The missing piece is a job board that
never lets a tainted turn start a worker, and never merges without a human.

**How it stays safe.** Foreman's existing card and "no foreman in a tainted
turn". Merge is a new committing card — never a plan step that clears it.
Workers inherit `HARD_DENY` and stripped env. No push from a worker; the
owner's claw pushes only after the merge card.

**Smallest slice.** Two workers on one repo: builder + reviewer; JOBS shows
both; merge card names the branch. Film: three panes — chat, JOBS, the PR
diff — and a single Approve.

**Honest cost.** Large: process orchestration, worktree lifecycle, review
prompts. Needs Claude Code (or equivalent) installed per worker. Risks:
workers talking to each other through files as a covert channel — fence every
report (`code_job_report` already untrusted).

---

## 3. Watch me once (gramadeg from the glass)

**The moment.** *"Watch me reconcile this Xero invoice."* The owner clicks
through once while the claw watches (`src/ptt.ts` already grabs the front
window; `src/screen-read.ts` reads panels). The claw writes a skill and, next
time, asks at each committing step.

**Why hard / why here.** Teaching from pixels without learning passwords.
Desktop capture, OCR panels, skill_write's card, Learn mode's practice cards
(`src/learn.ts`) are the bones. The hard part is a robust step model that
survives layout shifts — accessibility trees (#7) make this real.

**How it stays safe.** Never record or act on password fields. skill_write
already asks. Playback uses the same cards as a live turn: sends and clicks
that commit ask every time, practice cards stay HUD-only. Untrusted screen
text stays fenced (`read_screen` is in `UNTRUSTED_TOOLS`).

**Smallest slice.** Record a three-step HUD flow, write a skill, replay with
a card on step two. Film: owner does it; claw narrates the skill; second run
pauses on the card.

**Honest cost.** Medium for a scripted demo; hard for general apps. Needs a
display and OCR (tesseract). Risks: brittle selectors; leaking secrets into
SKILL.md (scan before write).

---

## 4. Eyes that keep watching (standing orders)

**The moment.** *"Tell me when the bay door camera sees a van, and draft a
WhatsApp to the yard."* Hours later the claw speaks up, shows the still, and
holds a draft behind a card.

**Why hard / why here.** `src/home-events.ts` already watches Home Assistant
and tells, never acts. `src/home-vision.ts` captions without identifying
anyone. Schedule (`y llyfr swynion`) and ntfy exist. The bet is generalising
watch rules to a page, an inbox query, a price — with the same "tell, then
card to act" shape.

**How it stays safe.** House cameras: no identification (existing law). Acts
that send always hit the card; watches never auto-send. Injection alarm blocks
security actions. Page watches fence every fetch.

**Smallest slice.** One watch rule on a house camera or a URL; ntfy + HUD
toast; optional draft behind a card. Film: change the page, phone buzzes,
card appears, nothing sent until Approve.

**Honest cost.** Medium. Needs the watched source. Risks: alert fatigue;
prompt injection via page content (fence + trusted brain pin).

---

## 5. A real second brain (cof that knows the business)

**The moment.** *"What did we promise Davies about the Volvo?"* Spoken on the
hotkey. The claw answers from email, Desk docs and memory — customer, job,
price, promise — with citations, not vibes.

**Why hard / why here.** `src/memory.ts` + `src/embed.ts` already do hybrid
search; Gmail/Outlook tools and `read_document` pull the raw material;
receipts show structured money. The bet is a living business graph built
continuously, voice-queryable, with testimony stamps so a promise is marked
as such.

**How it stays safe.** Ingested mail/docs stay fenced and taint the turn.
Nothing is sent from a memory hit. Customer data never leaves the machine
(local embeddings / local brain option). Redaction on every phone egress.

**Smallest slice.** Nightly ingest of one mailbox label into structured
facts; voice query returns three citations. Film: ask about Davies; claw
reads the promise and the email date.

**Honest cost.** Large data model + careful UX. Needs an embeddings key or
Ollama. Risks: wrong attributions; GDPR — keep it local, deletable, and
honest about confidence.

---

## 6. Fully offline on a good GPU

**The moment.** *"Go dark."* Ears, brain, eyes, voice — all local. The HUD
shows what was lost (which connectors, which vision quality) in one honest
strip.

**Why hard / why here.** Ollama brain, whisper.cpp ears, Piper voice already
exist as paths. The bet is one switch that pins every modality local and
refuses to quietly fall back to the cloud mid-turn.

**How it stays safe.** Same cards and fences; offline does not mean unsupervised.
Outbound connectors stay off or carded. No new telemetry.

**Smallest slice.** A "dark" brain profile: local chat + local STT + Piper;
status line names every cloud path that is now refused. Film: unplug the
network, still talk, still screenshot-read at reduced quality.

**Honest cost.** Needs a serious GPU and disk for weights. Quality drop is
real — the strip must not lie. Risks: operators thinking offline equals
"safer to auto-approve"; it does not.

---

## 7. Hands by name, not by pixel

**The moment.** *"Open FreeCAD, start a new part, save as bracket-04."* The
claw drives the accessibility tree (AT-SPI / UIA / AX) through a connector —
not click coordinates — and works on Linux and Windows the way Skydive hopes
to on Mac.

**Why hard / why here.** `src/desktop.ts` / `src/windows.ts` already send
keys and read windows; screen-read is the fallback. Upstream, Apache-2.0
`vercel-labs/agent-desktop` and MIT `agent-sh/computer-use-linux` speak the
trees. Drive them as MCP or as an external binary — never vendor their model.

**How it stays safe.** Password fields: refuse to read or type (hard rule in
our wrapper). Committing clicks still card. Stranger text from UI labels is
fenced. Read their code before trusting; pin versions.

**Smallest slice.** List named controls in one app; focus and activate Save
behind a card. Film: claw names the button, card shows the name, Approve,
file appears.

**Honest cost.** Hard across toolkits (Electron, Qt, GTK differ). Needs the
connector installed. Risks: fragile trees; acting on the wrong window —
always re-resolve by name before act.

---

## 8. Show me where (the teaching overlay)

**The moment.** *"Where's the damned export?"* A see-through overlay draws a
ring and an arrow on the owner's real screen — guiding, not clicking. Safer
than acting; films beautifully.

**Why hard / why here.** Once #7 can name a control's bounds, an overlay is a
compositor window (`src/desktop.ts` territory) or a transparent GTK/Qt layer.
PTT already knows the front window. Teaching is the product; acting stays
optional and carded.

**How it stays safe.** Overlay never clicks. It cannot read password fields
(no bounds from those nodes). Dismiss on any key. No recording of the overlay
session without a card.

**Smallest slice.** Ring one named control in the HUD itself. Film: hotkey,
voice ask, cyan ring pulses on Export, owner clicks.

**Honest cost.** Medium on Linux X11/Wayland; Windows needs a different
overlay. Risks: Wayland permissions; looking creepy if it lingers — auto-
fade is mandatory.

---

## 9. Live co-pilot you can interrupt mid-breath

**The moment.** Owner works in any app, holds the hotkey (`src/ptt.ts`),
starts "move the total to—" and the claw is already reading the window and
drafting before the sentence ends; a second tap cancels mid-tool.

**Why hard / why here.** PTT, ears, abortTurn, and the streaming tool loop
exist. The bet is speculative context (front window + partial transcript)
and cooperative cancellation that does not leave half a click done.

**How it stays safe.** Speculative reads only (screenshot / a11y), never
speculative sends. Abort rolls back uncommitted tool work; committing tools
still wait for the card, which a new utterance denies (existing rule).

**Smallest slice.** Partial transcript triggers a read_screen; final
transcript answers; second press aborts. Film: speak, glass shows the window
snippet mid-sentence, abort, nothing sent.

**Honest cost.** Streaming STT quality; careful abort semantics. Needs a mic.
Risks: acting on a half-heard "don't send" — committing tools wait for the
full utterance and the card.

---

## 10. The pocket forge (phone as a real hand, not a pager)

**The moment.** On the train: *"Photograph this quote, file it, and tell the
yard what changed."* Pocket Claw (`src/pocket.ts`) already pairs with
WebAuthn. The bet is a short loop — capture, structured file, carded outbound —
that feels like the desk, in a pocket.

**Why hard / why here.** Pocket, receipts photo path, WebAuthn assertions
bound to cards, and the relay (`docs/POCKET-RELAY.md`) exist. Missing: a
tight "capture → ledger/Desk → draft" skill with biometric approve on the
phone for the send.

**How it stays safe.** Same cards; phone settle only with a fresh assertion
bound to that card. Groups never get approve buttons. Relay is E2E; claw
dials only while paired.

**Smallest slice.** Photo → receipt_file or Desk note → WhatsApp draft →
biometric approve. Film: one take on a phone, yard gets one message.

**Honest cost.** Medium, mostly UX polish on existing rails. Needs a paired
phone. Risks: over-trusting the phone biometric as owner presence for
destructive home actions — those stay "always ask, never gate()" per
`home-policy.ts`.

---

## Ranking rationale

#1 wins because it is the showpiece strangers film, it maps onto named Swyn
(`awen`), and the viewport already exists. #2 compounds the foreman into
something no chatbot has. #3–#5 deepen the practitioner posture. #6 is the
privacy punchline. #7–#9 are the Skydive answer on Linux/Windows, split so
teaching (#8) ships before full acting. #10 takes the phone from pager to
hand.
