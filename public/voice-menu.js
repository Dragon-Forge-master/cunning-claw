/* The voice menu: which voice he speaks with.
 *
 * "This machine" is the default and keeps every word here. The others are the
 * operator's own ElevenLabs voices (src/voice-cloud.ts), offered only once a
 * key is saved; choosing one sends what he says to ElevenLabs, and the chip
 * under the reactor says so for as long as it is on. Separate from app.js on
 * purpose — that file is crowded. Voice names are other people's text and go
 * on the glass through textContent only.
 */
(function () {
  const $ = (id) => document.getElementById(id);
  const button = $("voice-pick");
  if (!button) return;
  let menu = null;
  let current = { on: false, keySet: false, ready: false, voiceId: "", voiceName: "", systemVoice: "" };

  /** "Microsoft Hazel Desktop" is "Hazel" on a button. */
  const shortName = (name) => String(name || "").replace(/^Microsoft\s+/i, "").replace(/\s+Desktop$/i, "").trim();

  function paint(status) {
    if (status && typeof status === "object") current = { ...current, ...status };
    button.textContent = current.ready
      ? (current.voiceName || "ELEVENLABS").toUpperCase().slice(0, 14)
      : current.systemVoice ? shortName(current.systemVoice).toUpperCase().slice(0, 14) : "LOCAL";
    button.classList.toggle("cloud", Boolean(current.ready));
    button.title = current.ready
      ? "He is speaking with an ElevenLabs voice — his words are sent to ElevenLabs. Click to change."
      : "He speaks with this machine's own voice; nothing leaves it. Click for other voices.";
    const chip = $("voice-chip");
    if (chip) {
      chip.textContent = current.ready ? "ELEVENLABS VOICE — his words go to ElevenLabs" : "";
      chip.className = current.ready ? "cloud" : "";
    }
  }
  // app.js polls /api/status; it hands the cloud-voice part here.
  window.paintCloudVoice = paint;

  function close(focus) {
    if (!menu) return;
    menu.remove();
    menu = null;
    button.setAttribute("aria-expanded", "false");
    if (focus) button.focus();
    document.removeEventListener("mousedown", outside, true);
    document.removeEventListener("keydown", onKey, true);
  }
  function outside(e) { if (menu && !menu.contains(e.target) && e.target !== button) close(false); }
  function onKey(e) {
    if (!menu) return;
    if (e.key === "Escape") { e.preventDefault(); return close(true); }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...menu.querySelectorAll("button")];
    const at = items.indexOf(document.activeElement);
    items[(at + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
  }

  function item(label, checked, onPick) {
    const b = document.createElement("button");
    b.type = "button";
    b.setAttribute("role", "menuitemradio");
    b.setAttribute("aria-checked", checked ? "true" : "false");
    b.textContent = label;
    b.addEventListener("click", () => { close(true); onPick(); });
    return b;
  }
  function note(text) {
    const p = document.createElement("p");
    p.className = "voice-menu-note";
    p.textContent = text;
    return p;
  }

  async function choose(pref, line, system) {
    // A computer voice turns the cloud voice off; a cloud voice leaves the computer one chosen for later.
    const body = system === undefined ? { cloudVoice: pref } : { cloudVoice: pref, systemVoice: system };
    const saved = await fetch("/api/hud-prefs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const kept = saved && saved.cloudVoice;
    if (!kept || kept.on !== pref.on || kept.voiceId !== pref.voiceId || (system !== undefined && saved.systemVoice !== system)) {
      return window.addMsg && window.addMsg("system", "⚠ The voice could not be changed.");
    }
    paint({ on: kept.on, voiceId: kept.voiceId, voiceName: kept.voiceName, ready: kept.on && current.keySet, systemVoice: saved.systemVoice });
    // Heard at once, in the voice just chosen: the only real test of a voice.
    fetch("/api/voice/sample", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: line }),
    }).catch(() => {});
  }

  async function open() {
    menu = document.createElement("div");
    menu.className = "font-menu voice-menu";
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", "Voice");
    const off = () => ({ on: false, voiceId: current.voiceId, voiceName: current.voiceName });
    menu.appendChild(item("This machine — default voice", !current.ready && !current.systemVoice, () =>
      choose(off(), "Back to my own voice. Nothing I say leaves this machine.", "")));
    // The computer's own voices sit straight under it: free, and nothing leaves the machine.
    const ownSlot = document.createElement("div");
    menu.appendChild(ownSlot);
    const wait = note("Looking for your ElevenLabs voices…");
    menu.appendChild(wait);
    document.body.appendChild(menu);
    const r = button.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(r.left + window.scrollX, window.scrollX + document.documentElement.clientWidth - 300)) + "px";
    menu.style.top = (r.bottom + window.scrollY + 6) + "px";
    button.setAttribute("aria-expanded", "true");
    menu.querySelector("button").focus();
    document.addEventListener("mousedown", outside, true);
    document.addEventListener("keydown", onKey, true);

    const mine = menu;
    const [own, data] = await Promise.all([
      fetch("/api/voice/system").then((res) => res.json()).catch(() => ({ voices: [] })),
      fetch("/api/voice/cloud").then((res) => res.json()).catch(() => ({ error: "The claw did not answer." })),
    ]);
    if (menu !== mine) return;
    for (const v of Array.isArray(own.voices) ? own.voices : []) {
      const label = `This machine — ${shortName(v.name)}${v.culture ? ` (${v.culture})` : ""}`;
      ownSlot.appendChild(item(label, !current.ready && current.systemVoice === v.name, () =>
        choose(off(), "This is how I sound now. Nothing I say leaves this machine.", String(v.name))));
    }
    if (menu !== mine) return; // closed while it was looking
    wait.remove();
    current.keySet = Boolean(data.keySet);
    if (!data.keySet) {
      menu.appendChild(note("For a more natural voice, add an ElevenLabs key on the KEYS page, then come back here and choose a voice. It is optional, and it is theirs to charge for."));
      return;
    }
    if (data.error) return void menu.appendChild(note(data.error));
    const voices = Array.isArray(data.voices) ? data.voices : [];
    if (!voices.length) return void menu.appendChild(note("That ElevenLabs account has no voices yet. Add one at elevenlabs.io, under Voices."));
    menu.appendChild(note("ElevenLabs — what he says is sent to them to be spoken:"));
    for (const v of voices) {
      menu.appendChild(item(String(v.name), current.ready && current.voiceId === v.id, () =>
        choose({ on: true, voiceId: v.id, voiceName: String(v.name) }, "This is how I sound now.")));
    }
  }

  button.addEventListener("click", () => { if (menu) close(true); else void open(); });
  fetch("/api/status").then((r) => r.json()).then((s) => paint(s.cloudVoice)).catch(() => paint());
})();
