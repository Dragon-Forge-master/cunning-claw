/* LIVE: the mic left open, and a claw that waits until he is spoken to.
 *
 * Each stretch of speech in the room is cut out by the same voice detector
 * the mic button uses, turned into words on this machine (local ears only —
 * an open mic is never streamed to a cloud recogniser), and handed to
 * /api/heard, where src/addressed.ts decides whether it was said to him. If
 * it was not, nothing happens: the words are dropped here and there, never
 * shown, never kept. Off every time the page loads — an open mic is something
 * the operator switches on, not something that is found still running.
 *
 * Uses app.js's own mic helpers (openTap, createVad, encodeWav16 …) rather
 * than a second copy of them, and its rule that he never hears himself.
 */
(function () {
  const $ = (id) => document.getElementById(id);
  const button = $("live-toggle");
  const chip = $("live-chip");
  if (!button || !chip) return;

  const WAITING = "LIVE MIC — say “Claw”, or just answer him";
  let on = false, stream = null, ac = null, source = null, node = null;
  let seg = null;
  let line = Promise.resolve();   // one clip at a time, in the order they were said
  let chipTimer = null;

  function paint(text, cls) {
    button.classList.toggle("active", on);
    chip.textContent = on ? (text || WAITING) : "";
    chip.className = on ? (cls || "") : "";
  }
  function flash(text) {
    clearTimeout(chipTimer);
    paint(text, "heard");
    chipTimer = setTimeout(() => paint(), 3500);
  }

  function fresh() {
    // Short hangover: in conversation a pause for breath ends the sentence.
    seg = { chunks: [], samples: 0, vad: createVad({ hangoverMs: 900, noSpeechMs: 6000, maxMs: 20000 }) };
  }

  function onFrame(f32) {
    if (!on) return;
    // His own voice, the quiet tail after it, and the mic button's own
    // recording are none of this mode's business: start again after them.
    if (mustNotHear() || localRecording()) { if (seg.samples) fresh(); return; }
    const rms = frameRms(f32);
    const verdict = seg.vad.feed(rms, (f32.length / ac.sampleRate) * 1000);
    seg.chunks.push(f32);
    seg.samples += f32.length;
    if (!seg.vad.started) {
      // Keep half a second before speech starts, so the first word is whole.
      while (seg.chunks.length > 1 && seg.samples - seg.chunks[0].length > ac.sampleRate * 0.5) seg.samples -= seg.chunks.shift().length;
    } else {
      micLevel = Math.max(micLevel, Math.min(1, Math.sqrt(rms * 5)));
      if (state === "STANDBY") setState("LISTENING");
    }
    if (verdict === "end") { const done = seg; fresh(); line = line.then(() => hear(done)).catch(() => {}); }
    else if (verdict === "none") fresh();
  }

  async function hear(done) {
    if (state === "LISTENING" && !localRecording()) setState("STANDBY");
    if (!on) return;
    const all = new Float32Array(done.samples);
    let off = 0;
    for (const c of done.chunks) { all.set(c, off); off += c.length; }
    const wav = encodeWav16(downsampleTo16k(all, ac ? ac.sampleRate : 48000), EARS_RATE);
    let text = "";
    try {
      const res = await fetch("/api/listen", { method: "POST", headers: { "Content-Type": "audio/wav" }, body: wav });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
      text = String(out.text || "").trim();
    } catch (err) {
      return flash(`LIVE MIC — could not make that out (${String(err.message || err).slice(0, 60)})`);
    }
    if (!text || !on || isOwnEcho(text, lastSpoken)) return;
    const verdict = await fetch("/api/heard", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    }).then((r) => r.json()).catch(() => null);
    // Taken: the server shows the words as the operator's message. Not taken:
    // say only that something was heard — never what.
    if (verdict && verdict.taken === false && verdict.why !== "nothing") flash("HEARD TALKING — NOT FOR ME");
  }

  async function start() {
    if (ears.engine !== "whisper") {
      return addMsg("system", "LIVE leaves the mic open, so it only runs with local ears: the room is never sent to a cloud recogniser. Set up local ears first (the ears line under the reactor says which is in use).");
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      ac = new AudioContext();
      await ac.resume();
    } catch (err) {
      stop();
      return addMsg("system", `⚠ Microphone: ${err && err.message ? err.message : err}`);
    }
    source = ac.createMediaStreamSource(stream);
    fresh();
    on = true;
    node = await openTap(ac, source, onFrame);
    // A tap only runs while connected to the speakers; through a muted gain.
    const mute = ac.createGain();
    mute.gain.value = 0;
    node.connect(mute);
    mute.connect(ac.destination);
    if (!on) return stop(); // switched off while the tap was opening
    paint();
  }

  function stop() {
    on = false;
    clearTimeout(chipTimer);
    try { node && node.disconnect(); } catch { /* gone */ }
    try { source && source.disconnect(); } catch { /* gone */ }
    if (stream) for (const t of stream.getTracks()) t.stop();
    if (ac) ac.close().catch(() => {});
    stream = ac = source = node = null;
    if (state === "LISTENING" && !localRecording()) setState("STANDBY");
    paint();
  }

  button.addEventListener("click", () => { if (on) stop(); else void start(); });
  window.addEventListener("pagehide", stop);
})();
