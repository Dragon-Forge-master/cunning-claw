/* The map: everything he is attached to, drawn as a space around him.
 *
 * One canvas, no library. The list comes from /api/links (src/links.ts), which
 * has already cut it down to names, states and counts, so nothing personal can
 * be drawn here. All text on the glass goes through fillText or textContent —
 * a connector's label comes from the operator's mcp.json and is never HTML.
 *
 * The layout is stable on purpose: where a light sits depends only on its
 * group and its place in the sorted list, so the picture is the same each
 * visit and a new connection is seen arriving, not shuffled in.
 */
(function () {
  const $ = (id) => document.getElementById(id);
  const overlay = $("links-overlay");
  const canvas = $("links-canvas");
  const toggle = $("links-toggle");
  if (!overlay || !canvas || !toggle) return;
  const ctx = canvas.getContext("2d");
  const calm = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const TAU = Math.PI * 2;

  // Each group has a shell of its own: a radius, a tilt, a colour and a pace.
  const SHELLS = {
    brain:     { r: 185, tiltX: 0.42,  tiltZ: 0.10,  speed: 0.060,  rgb: [53, 214, 237],  name: "Brains" },
    line:      { r: 300, tiltX: -0.50, tiltZ: 0.36,  speed: -0.038, rgb: [93, 242, 176],  name: "Phone lines" },
    machine:   { r: 405, tiltX: 0.95,  tiltZ: -0.30, speed: 0.026,  rgb: [154, 168, 255], name: "Machines" },
    connector: { r: 510, tiltX: 0.14,  tiltZ: 0.04,  speed: -0.018, rgb: [229, 139, 255], name: "Connectors" },
    ghost:     { r: 690, tiltX: 0.06,  tiltZ: -0.05, speed: 0.008,  rgb: [110, 150, 175], name: "Not set up" },
  };
  const AMBER = [255, 180, 84];
  const STATE_WORDS = { live: "LIVE", ready: "READY", needs: "NEEDS YOU", off: "OFF", ghost: "NOT SET UP" };

  const nodes = new Map(); // id -> { d, shell, slot, of, x, y, z, grow, flare, energy, sx, sy, sr, depth }
  const sparks = []; // { id, t, speed, bright }
  let stars = [];
  let counts = { live: 0, total: 0 };
  let yaw = 0.6, pitch = 0.48, zoom = 1, spin = 0, tilt = 0;
  let w = 0, h = 0, dpr = 1;
  let raf = 0, last = 0, clock = 0, orbit = 0, opened = 0, idleSince = 0;
  let hover = null, pinned = null, poll = 0;
  const pointers = new Map();
  let dragged = 0, pinch = 0;

  const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${Math.max(0, Math.min(1, a))})`;
  const mix = (a, b, t) => [0, 1, 2].map((i) => Math.round(a[i] + (b[i] - a[i]) * t));
  function hash(text) {
    let x = 2166136261;
    for (let i = 0; i < text.length; i++) x = Math.imul(x ^ text.charCodeAt(i), 16777619);
    return ((x >>> 0) % 100000) / 100000;
  }
  const shellOf = (d) => SHELLS[d.state === "ghost" ? "ghost" : d.group] || SHELLS.connector;

  // --- data -----------------------------------------------------------------

  function take(list) {
    const seen = new Set();
    const groups = {};
    for (const d of list) {
      const key = d.state === "ghost" ? "ghost" : d.group;
      (groups[key] = groups[key] || []).push(d);
    }
    for (const key of Object.keys(groups)) {
      const set = groups[key].sort((a, b) => (a.id < b.id ? -1 : 1));
      set.forEach((d, slot) => {
        seen.add(d.id);
        const old = nodes.get(d.id);
        if (old) {
          // Coming alive — a sign-in finished, a connector added — is the moment worth seeing.
          const woke = (old.d.state === "ghost" || old.d.state === "off" || old.d.state === "needs") && (d.state === "live" || d.state === "ready");
          if (woke) { old.flare = 1; burst(d.id, 5); }
          old.d = d; old.shell = shellOf(d); old.slot = slot; old.of = set.length;
        } else {
          const born = clock > opened + 2.5; // arrived while the map was open
          nodes.set(d.id, { d, shell: shellOf(d), slot, of: set.length, x: 0, y: 0, z: 0, grow: 0, flare: born ? 1 : 0, energy: 0, wait: born ? 0 : 0.25 + hash(d.id) * 0.9 });
          if (born) burst(d.id, 5);
        }
      });
    }
    for (const id of [...nodes.keys()]) if (!seen.has(id)) nodes.delete(id);
    if (pinned && !nodes.has(pinned)) pinned = null;
  }

  async function load() {
    try {
      const res = await fetch("/api/links");
      if (!res.ok) return;
      const data = await res.json();
      counts = { live: data.live || 0, total: data.total || 0 };
      take(Array.isArray(data.nodes) ? data.nodes : []);
      paintHead();
    } catch { /* the next poll tries again */ }
  }

  function paintHead() {
    $("links-count").textContent = `${counts.live} LIVE · ${counts.total} SET UP`;
    // The same picture in words, for a screen reader and for anyone who wants the list.
    const list = $("links-list");
    list.textContent = "";
    for (const n of [...nodes.values()].sort((a, b) => (a.d.id < b.d.id ? -1 : 1))) {
      const li = document.createElement("li");
      li.textContent = `${n.d.label} — ${STATE_WORDS[n.d.state] || n.d.state}. ${n.d.detail}`;
      li.dataset.id = n.d.id;
      li.dataset.state = n.d.state;
      list.appendChild(li);
    }
  }

  function burst(id, n) {
    for (let i = 0; i < n; i++) sparks.push({ id, t: -i * 0.12, speed: 0.9 + Math.random() * 0.5, bright: 1 });
  }

  /** Work really passing along a link: a tool call to that connector, the brain speaking. */
  function stir(id, amount) {
    const n = nodes.get(id);
    if (!n || n.d.state === "ghost") return;
    n.energy = Math.min(1, n.energy + amount);
    if (sparks.length < 160) sparks.push({ id, t: 0, speed: 1.1 + Math.random() * 0.6, bright: 1 });
  }

  // --- geometry -------------------------------------------------------------

  function place(n, t) {
    const s = n.shell;
    // Two rings for a crowded shell, so a dozen connectors are not a bead necklace.
    const outer = n.of > 12 && n.slot % 2 === 1;
    const r = (s.r + (outer ? 60 : 0)) * (1 + (hash(n.d.id + "r") - 0.5) * 0.06);
    const a = hash(s.name) * TAU + (n.slot / Math.max(1, n.of)) * TAU + (calm ? 0 : t * s.speed);
    const lift = (hash(n.d.id + "y") - 0.5) * (s === SHELLS.ghost ? 90 : 26);
    let x = Math.cos(a) * r, y = lift, z = Math.sin(a) * r;
    const y1 = y * Math.cos(s.tiltX) - z * Math.sin(s.tiltX), z1 = y * Math.sin(s.tiltX) + z * Math.cos(s.tiltX);
    const x2 = x * Math.cos(s.tiltZ) - y1 * Math.sin(s.tiltZ), y2 = x * Math.sin(s.tiltZ) + y1 * Math.cos(s.tiltZ);
    return [x2, y2, z1];
  }

  /** Screen pixels per unit at the centre: the connectors fit the height, the outer belt the width. */
  const unitNow = () => Math.min(w / (w < h ? 1080 : 1500), h / 1130) * zoom; // upright glass: fit what is set up, let the outer belt run off

  function project(x, y, z) {
    const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
    const x1 = x * cy + z * sy, z1 = -x * sy + z * cy;
    const y1 = y * cp - z1 * sp, z2 = y * sp + z1 * cp;
    const D = 1900;
    const s = unitNow() * D / (D + z2);
    return { x: w / 2 + x1 * s, y: h / 2 + y1 * s, s, z: z2 };
  }

  function shellPoint(s, a, r) {
    const x = Math.cos(a) * r, z = Math.sin(a) * r;
    const y1 = -z * Math.sin(s.tiltX), z1 = z * Math.cos(s.tiltX);
    return [x * Math.cos(s.tiltZ) - y1 * Math.sin(s.tiltZ), x * Math.sin(s.tiltZ) + y1 * Math.cos(s.tiltZ), z1];
  }

  /** The link's bend: off the orbital plane, so links read as arcs rather than spokes. */
  function bend(n) {
    const s = n.shell;
    const up = [-Math.sin(s.tiltZ) * Math.cos(s.tiltX), Math.cos(s.tiltZ) * Math.cos(s.tiltX), Math.sin(s.tiltX)];
    const k = Math.hypot(n.x, n.y, n.z) * 0.22 * (hash(n.d.id + "b") > 0.5 ? 1 : -1);
    return [n.x * 0.5 + up[0] * k, n.y * 0.5 + up[1] * k, n.z * 0.5 + up[2] * k];
  }

  const curve = (a, c, b, t) => ({
    x: (1 - t) * (1 - t) * a.x + 2 * (1 - t) * t * c.x + t * t * b.x,
    y: (1 - t) * (1 - t) * a.y + 2 * (1 - t) * t * c.y + t * t * b.y,
  });

  // --- drawing --------------------------------------------------------------

  function glow(x, y, r, c, a) {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, rgba(c, a));
    g.addColorStop(0.35, rgba(c, a * 0.35));
    g.addColorStop(1, rgba(c, 0));
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.fill();
  }

  function backdrop(t) {
    const g = ctx.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, Math.max(w, h) * 0.75);
    g.addColorStop(0, "#071626"); g.addColorStop(0.55, "#040a14"); g.addColorStop(1, "#01030a");
    ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = "lighter";
    // Two slow clouds that slide the other way as the view turns: cheap depth.
    const drift = yaw * 60;
    glow(w * 0.22 - drift, h * 0.28 + pitch * 40, Math.max(w, h) * 0.5, [40, 120, 200], 0.16);
    glow(w * 0.82 - drift * 0.6, h * 0.74 + pitch * 30, Math.max(w, h) * 0.46, [140, 70, 200], 0.13);
    glow(w * 0.62 - drift * 0.3, h * 0.12, Math.max(w, h) * 0.3, [30, 170, 160], 0.07);
    for (const s of stars) {
      const p = project(s.x, s.y, s.z);
      if (p.x < -5 || p.x > w + 5 || p.y < -5 || p.y > h + 5) continue;
      const tw = calm ? 0.8 : 0.62 + 0.38 * Math.sin(t * s.tw + s.ph);
      ctx.fillStyle = rgba(s.c, s.a * tw);
      ctx.fillRect(p.x, p.y, s.size, s.size);
    }
    ctx.globalCompositeOperation = "source-over";
  }

  function rings() {
    ctx.lineWidth = 1;
    for (const key of Object.keys(SHELLS)) {
      const s = SHELLS[key];
      if (![...nodes.values()].some((n) => n.shell === s)) continue;
      // Drawn in short runs so the far side of an orbit can fade behind the near side.
      for (let i = 0; i < 96; i++) {
        const a = project(...shellPoint(s, (i / 96) * TAU, s.r)), b = project(...shellPoint(s, ((i + 1) / 96) * TAU, s.r));
        const near = 1 - Math.max(0, Math.min(1, (a.z + s.r) / (2 * s.r)));
        if (key === "ghost" && i % 2) continue; // the belt of what is not set up is a dotted line
        ctx.strokeStyle = rgba(s.rgb, (key === "ghost" ? 0.07 : 0.10) + near * (key === "ghost" ? 0.08 : 0.2));
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      }
    }
  }

  function colourOf(n) {
    const base = n.shell.rgb;
    if (n.d.state === "needs") return AMBER;
    if (n.d.state === "off") return mix(base, [90, 110, 125], 0.75);
    return base;
  }

  function link(n, core, t) {
    if (n.d.state === "ghost") return;
    const end = { x: n.sx, y: n.sy }, c = project(...bend(n));
    const col = colourOf(n);
    const strength = n.d.state === "live" ? 0.8 : n.d.state === "ready" ? 0.36 : n.d.state === "needs" ? 0.5 : 0.14;
    const a = (strength + n.energy * 0.45) * n.grow * (pinned && pinned !== n.d.id ? 0.35 : 1);
    const g = ctx.createLinearGradient(core.x, core.y, end.x, end.y);
    g.addColorStop(0, rgba([200, 245, 255], a * 0.9)); g.addColorStop(0.25, rgba(col, a)); g.addColorStop(1, rgba(col, a * 0.55));
    ctx.strokeStyle = g;
    ctx.lineWidth = (n.d.state === "live" ? 1.8 : 1) + n.energy * 1.6;
    ctx.setLineDash(n.d.state === "needs" ? [5, 6] : n.d.state === "off" ? [2, 7] : []);
    ctx.lineDashOffset = n.d.state === "needs" && !calm ? -t * 14 : 0;
    ctx.beginPath(); ctx.moveTo(core.x, core.y); ctx.quadraticCurveTo(c.x, c.y, end.x, end.y); ctx.stroke();
    ctx.setLineDash([]);
    if (n.d.state === "live" || n.energy > 0.05) { // a soft wide pass underneath: light, not a hairline
      ctx.globalCompositeOperation = "lighter";
      ctx.strokeStyle = rgba(col, (0.10 + n.energy * 0.25) * n.grow); ctx.lineWidth = 7 * n.depth + n.energy * 6;
      ctx.beginPath(); ctx.moveTo(core.x, core.y); ctx.quadraticCurveTo(c.x, c.y, end.x, end.y); ctx.stroke();
      ctx.globalCompositeOperation = "source-over";
    }
    if (n.d.state !== "live" || calm) return;
    // A live link carries light both ways, slowly: it is open, not necessarily busy.
    ctx.globalCompositeOperation = "lighter";
    for (let i = 0; i < 2; i++) {
      const u = (t * (0.16 + hash(n.d.id + i) * 0.1) + hash(n.d.id + "p" + i)) % 1;
      const p = curve(core, c, end, i ? 1 - u : u);
      glow(p.x, p.y, 9 * n.depth + 3, mix(col, [255, 255, 255], 0.4), 0.9 * n.grow);
    }
    ctx.globalCompositeOperation = "source-over";
  }

  function monogram(label) {
    const words = String(label).trim().split(/[\s._/-]+/).filter(Boolean);
    return ((words[0] || "?")[0] + (words.length > 1 ? words[1][0] : "")).toUpperCase();
  }

  function drawNode(n, t, face) {
    const col = colourOf(n), ghost = n.d.state === "ghost";
    const focus = hover === n.d.id || pinned === n.d.id;
    const dim = pinned && !focus ? 0.4 : 1;
    const fog = Math.max(0.35, Math.min(1, n.depth * 1.05)) * dim * n.grow;
    const r = n.sr;
    ctx.globalCompositeOperation = "lighter";
    if (!ghost) {
      const beat = n.d.state === "live" && !calm ? 0.85 + 0.15 * Math.sin(t * 1.7 + hash(n.d.id) * 9) : 1;
      const power = (n.d.state === "live" ? 0.62 : n.d.state === "needs" ? 0.5 : n.d.state === "ready" ? 0.3 : 0.1) * beat + n.energy * 0.5 + (focus ? 0.2 : 0);
      glow(n.sx, n.sy, r * (3.4 + n.energy * 1.8), col, power * fog);
    }
    if (n.flare > 0) { // the shockwave of a link coming alive
      ctx.strokeStyle = rgba(col, n.flare * 0.8); ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(n.sx, n.sy, r * (1 + (1 - n.flare) * 6), 0, TAU); ctx.stroke();
    }
    ctx.globalCompositeOperation = "source-over";
    if (ghost) {
      ctx.strokeStyle = rgba(col, (focus ? 0.9 : 0.38) * fog); ctx.lineWidth = 1;
      ctx.setLineDash([2, 3]); ctx.beginPath(); ctx.arc(n.sx, n.sy, r, 0, TAU); ctx.stroke(); ctx.setLineDash([]);
    } else {
      const body = ctx.createRadialGradient(n.sx - r * 0.35, n.sy - r * 0.4, r * 0.1, n.sx, n.sy, r);
      body.addColorStop(0, rgba(mix(col, [255, 255, 255], 0.55), 0.95 * fog));
      body.addColorStop(0.6, rgba(mix(col, [6, 18, 30], 0.55), 0.95 * fog));
      body.addColorStop(1, rgba(mix(col, [4, 10, 18], 0.8), 0.95 * fog));
      ctx.fillStyle = body; ctx.beginPath(); ctx.arc(n.sx, n.sy, r, 0, TAU); ctx.fill();
      ctx.strokeStyle = rgba(col, (focus ? 1 : 0.8) * fog); ctx.lineWidth = focus ? 2 : 1.2;
      ctx.beginPath(); ctx.arc(n.sx, n.sy, r, 0, TAU); ctx.stroke();
      if (n.d.state === "needs") { // a second, breathing ring: this one is waiting on the operator
        const breathe = calm ? 0.7 : 0.45 + 0.4 * Math.sin(t * 3);
        ctx.strokeStyle = rgba(AMBER, breathe * fog); ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(n.sx, n.sy, r + 5 * n.depth + 2, 0, TAU); ctx.stroke();
      }
    }
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.font = `600 ${Math.max(8, r * 0.82)}px ${face}`;
    ctx.fillStyle = ghost ? rgba(col, (focus ? 0.9 : 0.4) * fog) : rgba([240, 252, 255], 0.95 * fog);
    ctx.fillText(monogram(n.d.label), n.sx, n.sy + r * 0.04);
  }

  /**
   * Names go on last, nearest light first, and a name that would sit on top of
   * one already written tries above its light and otherwise waits: turning the
   * view brings it round. Two names printed over each other read as neither.
   */
  function names(face) {
    // Every light's own disc is taken ground too: a name never sits across another light.
    const taken = [...nodes.values()].filter((n) => n.grow > 0.6 && n.d.state !== "ghost").map((n) => ({ x: n.sx - n.sr, y: n.sy - n.sr, w: n.sr * 2, h: n.sr * 2, of: n.d.id }));
    const clash = (r) => taken.some((o) => o.of !== r.of && r.x < o.x + o.w && o.x < r.x + r.w && r.y < o.y + o.h && o.y < r.y + r.h);
    const list = [...nodes.values()].filter((n) => n.grow > 0.6).sort((a, b) => {
      const fa = hover === a.d.id || pinned === a.d.id, fb = hover === b.d.id || pinned === b.d.id;
      return fa !== fb ? (fa ? -1 : 1) : a.pz - b.pz;
    });
    ctx.textAlign = "center"; ctx.textBaseline = "top";
    for (const n of list) {
      const focus = hover === n.d.id || pinned === n.d.id;
      if (n.d.state === "ghost" && !focus) continue; // a ghost is named only when looked at
      const col = colourOf(n);
      const fog = Math.max(0.35, Math.min(1, n.depth * 1.05)) * (pinned && !focus ? 0.4 : 1) * n.grow;
      const size = Math.max(10, Math.min(15, 12.5 * n.depth + 1));
      ctx.font = `${focus ? 600 : 400} ${size}px ${face}`;
      const text = n.d.label.toUpperCase();
      const tw = ctx.measureText(text).width + 10, th = size + 6;
      let box = { x: n.sx - tw / 2, y: n.sy + n.sr + 6, w: tw, h: th, of: n.d.id };
      if (clash(box) && !focus) {
        box = { x: n.sx - tw / 2, y: n.sy - n.sr - 6 - th, w: tw, h: th, of: n.d.id };
        if (clash(box)) continue;
      }
      taken.push({ ...box, of: "" });
      ctx.fillStyle = rgba([2, 8, 16], 0.62 * fog);
      ctx.fillRect(box.x, box.y, box.w, box.h);
      ctx.fillStyle = rgba(focus ? [240, 252, 255] : mix(col, [220, 240, 248], 0.5), (focus ? 1 : 0.88) * fog);
      ctx.fillText(text, n.sx, box.y + 3);
    }
  }

  function drawCore(core, t, face) {
    const r = 40 * core.s;
    const busy = Math.min(1, [...nodes.values()].reduce((a, n) => a + n.energy, 0));
    ctx.globalCompositeOperation = "lighter";
    glow(core.x, core.y, r * (4.6 + busy), [53, 214, 237], 0.42 + busy * 0.25);
    glow(core.x, core.y, r * 1.5, [215, 250, 255], 0.9);
    ctx.lineCap = "round";
    const arcs = [[1.25, 0.5, 0.9, 2.2], [1.6, -0.34, 1.6, 1.6], [2.0, 0.22, 0.6, 1.2], [2.0, 0.22, 0.6 + Math.PI, 1.2], [2.45, -0.14, 2.4, 1]];
    for (const [k, speed, len, width] of arcs) {
      const a0 = (calm ? 0 : t * speed) + k * 2;
      ctx.strokeStyle = rgba([53, 214, 237], 0.75); ctx.lineWidth = width * Math.max(1, core.s * 1.4);
      ctx.beginPath(); ctx.arc(core.x, core.y, r * k, a0, a0 + len); ctx.stroke();
    }
    ctx.globalCompositeOperation = "source-over";
    ctx.strokeStyle = rgba([53, 214, 237], 0.25); ctx.lineWidth = 1;
    for (const k of [1.25, 1.6, 2.0, 2.45]) { ctx.beginPath(); ctx.arc(core.x, core.y, r * k, 0, TAU); ctx.stroke(); }
    ctx.fillStyle = "#f3fdff"; ctx.beginPath(); ctx.arc(core.x, core.y, r * 0.22, 0, TAU); ctx.fill();
    ctx.font = `600 ${Math.max(9, 10 * core.s)}px ${face}`;
    ctx.textAlign = "center"; ctx.textBaseline = "top";
    ctx.fillStyle = rgba([53, 214, 237], 0.75);
    ctx.fillText("C U N N I N G   C L A W", core.x, core.y + r * 2.62);
  }

  function frame(now) {
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - last) / 1000 || 0);
    last = now; clock += dt;
    // The orbits hold still while a light is looked at or chosen: a card whose
    // button drifts away from the pointer is a button that cannot be pressed.
    if (!pinned && !hover) orbit += dt;
    const t = clock;
    // Left alone, it turns slowly; a hand on it stops that at once.
    if (!pointers.size) {
      yaw += spin * dt; pitch += tilt * dt;
      spin *= Math.pow(0.05, dt); tilt *= Math.pow(0.05, dt);
      if (!calm && !pinned && t - idleSince > 2.5) yaw += 0.045 * dt;
    }
    pitch = Math.max(-1.25, Math.min(1.25, pitch));
    const face = getComputedStyle(document.documentElement).getPropertyValue("--mono") || "monospace";

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    backdrop(t);
    rings();
    const core = project(0, 0, 0);
    const unit = unitNow();
    for (const n of nodes.values()) {
      const target = place(n, orbit);
      const since = t - opened;
      if (n.grow < 1 && since > n.wait) n.grow = Math.min(1, n.grow + dt * 1.6);
      const ease = 1 - Math.pow(1 - n.grow, 3);
      n.x = target[0] * ease; n.y = target[1] * ease; n.z = target[2] * ease;
      const p = project(n.x, n.y, n.z);
      n.sx = p.x; n.sy = p.y; n.pz = p.z; n.depth = p.s / unit;
      const size = n.d.state === "ghost" ? 11 : n.d.group === "brain" ? 21 : 25;
      n.sr = Math.max(4, size * p.s * (0.6 + 0.4 * ease) * (hover === n.d.id || pinned === n.d.id ? 1.15 : 1));
      n.energy = Math.max(0, n.energy - dt * 0.6);
      n.flare = Math.max(0, n.flare - dt * 0.8);
    }
    const order = [...nodes.values()].sort((a, b) => b.pz - a.pz);
    const behind = order.filter((n) => n.pz > 0), front = order.filter((n) => n.pz <= 0);
    for (const n of behind) link(n, core, t);
    for (const n of behind) drawNode(n, t, face);
    drawCore(core, t, face);
    for (const n of front) link(n, core, t);
    // Sparks: real work passing along a link (stir), or a link coming alive (burst).
    ctx.globalCompositeOperation = "lighter";
    for (let i = sparks.length - 1; i >= 0; i--) {
      const s = sparks[i], n = nodes.get(s.id);
      s.t += dt * s.speed;
      if (!n || s.t > 1) { sparks.splice(i, 1); continue; }
      if (s.t < 0) continue;
      const p = curve(core, project(...bend(n)), { x: n.sx, y: n.sy }, s.t);
      glow(p.x, p.y, 9 * n.depth + 3, [235, 252, 255], 0.95);
      glow(p.x, p.y, 20 * n.depth + 6, colourOf(n), 0.5);
    }
    ctx.globalCompositeOperation = "source-over";
    for (const n of front) drawNode(n, t, face);
    names(face);
    placeCard();
  }

  // --- the card: what a light is ---------------------------------------------

  function placeCard() {
    const card = $("links-card");
    const n = nodes.get(pinned || hover);
    if (!n) { card.hidden = true; card.dataset.id = ""; return; }
    if (card.dataset.id !== n.d.id + n.d.state) {
      card.dataset.id = n.d.id + n.d.state;
      card.textContent = "";
      const name = document.createElement("div"); name.className = "links-card-name"; name.textContent = n.d.label;
      const state = document.createElement("div"); state.className = "links-card-state"; state.dataset.state = n.d.state;
      state.textContent = `${n.shell === SHELLS.ghost ? "Connector" : n.shell.name.replace(/s$/, "")} · ${STATE_WORDS[n.d.state] || n.d.state}`;
      const detail = document.createElement("div"); detail.className = "links-card-detail"; detail.textContent = n.d.detail;
      card.append(name, state, detail);
      if (n.d.connector && pinned === n.d.id) {
        const go = document.createElement("button"); go.type = "button"; go.className = "ctl";
        go.textContent = n.d.state === "ghost" ? "SET IT UP" : "OPEN IN CONNECT";
        go.addEventListener("click", () => openConnector(n.d.label));
        card.appendChild(go);
      }
    }
    card.hidden = false;
    const cw = card.offsetWidth, ch = card.offsetHeight;
    let x = n.sx + n.sr + 16, y = n.sy - ch / 2;
    if (x + cw > w - 12) x = n.sx - n.sr - 16 - cw;
    card.style.left = `${Math.max(12, x)}px`;
    card.style.top = `${Math.max(70, Math.min(h - ch - 12, y))}px`;
  }

  function openConnector(label) {
    setOpen(false);
    if ($("mcp-overlay") && $("mcp-overlay").hidden) $("mcp-toggle")?.click();
    const search = $("mcp-search");
    if (search) { search.value = label; search.dispatchEvent(new Event("input", { bubbles: true })); }
  }

  function pick(x, y) {
    let best = null, bestD = Infinity;
    for (const n of nodes.values()) {
      const d = Math.hypot(n.sx - x, n.sy - y) - Math.max(n.sr, 14);
      if (d < 8 && d + n.pz * 0.01 < bestD) { best = n.d.id; bestD = d + n.pz * 0.01; }
    }
    return best;
  }

  // --- hands on it ------------------------------------------------------------

  function resize() {
    dpr = Math.min(2, window.devicePixelRatio || 1);
    w = overlay.clientWidth; h = overlay.clientHeight;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
  }

  function seedStars() {
    stars = [];
    for (let i = 0; i < 900; i++) {
      const a = hash("sa" + i) * TAU, b = Math.acos(2 * hash("sb" + i) - 1), r = 2200 + hash("sr" + i) * 1800;
      const warm = hash("sc" + i);
      stars.push({
        x: r * Math.sin(b) * Math.cos(a), y: r * Math.cos(b), z: r * Math.sin(b) * Math.sin(a),
        size: hash("ss" + i) > 0.9 ? 2 : 1, a: 0.35 + hash("sl" + i) * 0.65, tw: 0.6 + hash("st" + i) * 2.2, ph: hash("sp" + i) * TAU,
        c: warm > 0.85 ? [255, 214, 170] : warm < 0.2 ? [160, 200, 255] : [215, 235, 245],
      });
    }
  }

  const local = (e) => { const b = canvas.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; };

  canvas.addEventListener("pointerdown", (e) => {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, local(e));
    dragged = 0; spin = 0; tilt = 0;
    if (pointers.size === 2) { const [a, b] = [...pointers.values()]; pinch = Math.hypot(a[0] - b[0], a[1] - b[1]); }
  });
  canvas.addEventListener("pointermove", (e) => {
    const at = local(e), was = pointers.get(e.pointerId);
    if (!was) { hover = pick(at[0], at[1]); canvas.style.cursor = hover ? "pointer" : "grab"; return; }
    pointers.set(e.pointerId, at);
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      if (pinch) zoom = Math.max(0.55, Math.min(2.6, zoom * d / pinch));
      pinch = d; dragged = 9;
      return;
    }
    const dx = at[0] - was[0], dy = at[1] - was[1];
    dragged += Math.abs(dx) + Math.abs(dy);
    yaw += dx * 0.006; pitch += dy * 0.005;
    spin = dx * 0.006 * 40; tilt = dy * 0.005 * 40; // carried on as it is let go
    idleSince = clock; canvas.style.cursor = "grabbing";
  });
  const release = (e) => {
    const was = pointers.delete(e.pointerId);
    pinch = 0; idleSince = clock; canvas.style.cursor = "grab";
    if (!was || dragged > 5) return;
    const at = local(e), id = pick(at[0], at[1]);
    pinned = id && id !== pinned ? id : null; // a click on nothing, or the same light, lets go
    $("links-card").dataset.id = "";
  };
  canvas.addEventListener("pointerup", release);
  canvas.addEventListener("pointercancel", (e) => { pointers.delete(e.pointerId); pinch = 0; });
  canvas.addEventListener("pointerleave", () => { if (!pointers.size) hover = null; });
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    zoom = Math.max(0.55, Math.min(2.6, zoom * Math.exp(-e.deltaY * 0.0012)));
    idleSince = clock;
  }, { passive: false });
  canvas.addEventListener("dblclick", () => { yaw = 0.6; pitch = 0.48; zoom = 1; pinned = null; });
  // The same turns from the keyboard, for anyone not using a pointer.
  canvas.addEventListener("keydown", (e) => {
    const step = { ArrowLeft: [-0.12, 0], ArrowRight: [0.12, 0], ArrowUp: [0, -0.1], ArrowDown: [0, 0.1] }[e.key];
    if (step) { yaw += step[0]; pitch += step[1]; idleSince = clock; e.preventDefault(); }
    else if (e.key === "+" || e.key === "=") zoom = Math.min(2.6, zoom * 1.15);
    else if (e.key === "-") zoom = Math.max(0.55, zoom / 1.15);
  });

  function setOpen(open) {
    overlay.hidden = !open;
    toggle.classList.toggle("active", open);
    cancelAnimationFrame(raf); clearInterval(poll);
    if (!open) { pinned = null; hover = null; return; }
    resize();
    if (!stars.length) seedStars();
    // Every visit begins with the lights flying out to their orbits.
    for (const n of nodes.values()) { n.grow = 0; n.wait = 0.25 + hash(n.d.id) * 0.9; }
    opened = clock; idleSince = clock; last = performance.now();
    void load();
    // A sign-in finished in another tab, a connector added: seen within a few seconds.
    poll = setInterval(load, 4000);
    raf = requestAnimationFrame(frame);
    canvas.focus({ preventScroll: true });
  }

  toggle.addEventListener("click", () => setOpen(overlay.hidden));
  $("links-close").addEventListener("click", () => setOpen(false));
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !overlay.hidden) setOpen(false); });
  window.addEventListener("resize", () => { if (!overlay.hidden) resize(); });

  const legend = $("links-legend");
  for (const key of ["brain", "line", "machine", "connector"]) {
    const item = document.createElement("span");
    const dot = document.createElement("i"); dot.style.background = rgba(SHELLS[key].rgb, 1);
    item.append(dot, document.createTextNode(SHELLS[key].name));
    legend.appendChild(item);
  }
  { const item = document.createElement("span"); const dot = document.createElement("i"); dot.className = "ring";
    item.append(dot, document.createTextNode("Needs you")); legend.appendChild(item); }

  // Real traffic. app.js owns the event stream; this only listens to it. A tool
  // named mcp__<server>__… is a call to that connector; text is the brain talking.
  if (typeof es !== "undefined" && es && es.addEventListener) {
    const data = (e) => { try { return JSON.parse(e.data) || {}; } catch { return {}; } };
    let brain = "";
    es.addEventListener("brain", (e) => { brain = `brain:${data(e).id || ""}`; if (!overlay.hidden) stir(brain, 0.6); });
    es.addEventListener("text", () => { if (!overlay.hidden && brain && Math.random() < 0.25) stir(brain, 0.15); });
    es.addEventListener("tool_start", (e) => {
      if (overlay.hidden) return;
      const m = /^mcp__(.+?)__/.exec(String(data(e).name || ""));
      if (!m) return;
      for (const n of nodes.values()) {
        if (n.d.connector && n.d.connector.replace(/[^A-Za-z0-9_]/g, "_") === m[1]) { stir(n.d.id, 0.9); burst(n.d.id, 2); }
      }
    });
  }

  // For the tests that drive the page: where each light is on the glass right now.
  window.__links = { at: (id) => { const n = nodes.get(id); return n ? { x: n.sx, y: n.sy } : null; }, stir };
})();
