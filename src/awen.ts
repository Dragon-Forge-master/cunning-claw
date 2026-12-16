import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { HOME_ROOT, ROOT } from "./config.js";
import { collapseHome } from "./paths.js";
import { hasBin, host, missing } from "./platform.js";

const execFileAsync = promisify(execFile);

/**
 * Awen — the creative pipeline for things you can look at.
 *
 * The Swyn already named it (docs/SWYN.md): images, films, music. generate_image
 * covers flat pictures through Gemini. This module is the 3D path: invent an
 * original scene, drive Blender when it is on the machine, fall back to a soft
 * raytracer that needs only Node and ffmpeg, write stills (and an optional
 * turntable) under workspace/scenes/, and hand the folder to preview so the
 * HUD viewport shows it.
 *
 * Nothing here is an npm package. Blender and ffmpeg are external programs the
 * claw finds and drives — same posture as Piper and whisper.cpp.
 *
 * Original designs only. A brief that names a film, game or someone else's
 * brand is refused before any render starts. That is the floor for showpieces.
 */

export const SCENES_DIR = () => path.join(HOME_ROOT, "workspace", "scenes");

/** Built-in recipes. Each is an original Dragon Forge design, not a franchise. */
export type SceneRecipe = "forge-ring";

export const RECIPES: readonly SceneRecipe[] = ["forge-ring"];

export type ForgeEngine = "auto" | "soft" | "blender";

export interface ForgeSceneInput {
  brief: string;
  recipe?: string;
  film?: boolean;
  engine?: ForgeEngine;
  /** Soft-path resolution; keep small in tests. */
  width?: number;
  height?: number;
  /** Turntable frame count when film is true. */
  frames?: number;
}

export interface ForgeSceneDeps {
  hasBin?: (bin: string) => Promise<boolean>;
  findBlender?: () => Promise<string | null>;
  execFile?: typeof execFileAsync;
  outRoot?: string;
  now?: Date;
  /** The Blender scene script; the tracked one by default. */
  sceneScript?: string;
  /** Injected soft render — tests stand in without waiting on pixels. */
  softRender?: (opts: SoftRenderOpts) => Promise<SoftRenderResult>;
}

export interface SoftRenderOpts {
  outDir: string;
  width: number;
  height: number;
  frames: number;
  film: boolean;
  recipe: SceneRecipe;
}

export interface SoftRenderResult {
  stills: string[];
  film?: string;
}

export interface ForgeSceneResult {
  ok: boolean;
  message: string;
  dir?: string;
  stills?: string[];
  film?: string;
  gallery?: string;
  engine?: "soft" | "blender";
  /** A Blender turntable still to render: the caller starts renderForgeFilm as a job. */
  pendingFilm?: { blender: string; frames: number };
  /** True when the caller must raise an approval card before continuing. */
  needsCard?: boolean;
  cardSummary?: string;
  cardDetail?: string;
}

/**
 * Phrases that mean "copy someone else's world": the names of works and
 * studios, not ordinary words. The first list refused "a halo of light
 * round a lighthouse", "a covenant chapel" and "a creeper on a cottage wall"
 * (review, 16 Dec 2026): a refusal that catches innocent briefs teaches the
 * operator to ignore refusals. It is a courtesy check, not a legal one; the
 * recipes themselves are the guarantee, because only original ones exist.
 */
const FORBIDDEN: { re: RegExp; why: string }[] = [
  { re: /\bdeath\s*star\b|\bstarkiller\b/i, why: "Star Wars" },
  { re: /\bstar\s*wars\b|\bx[-\s]?wing\b|\btie\s*fighter\b|\bmillennium\s*falcon\b|\bstar\s*destroyer\b/i, why: "Star Wars" },
  // "a halo of light" is a halo; the game is named by what goes with it.
  { re: /\bhalo\s+(ring(world)?|array|installation|infinite|reach)\b|\bmaster\s*chief\b|\bcovenant\s+(fleet|cruiser|ship)\b/i, why: "Halo" },
  { re: /\buss\s+enterprise\b|\bstar\s*trek\b|\bklingon\b|\bborg\s+cube\b/i, why: "Star Trek" },
  { re: /\bminecraft\b/i, why: "Minecraft" },
  { re: /\bdisney\b|\bmarvel\b|\bpixar\b|\bstudio\s*ghibli\b/i, why: "another studio's brand" },
  { re: /\bgundam\b|\bevangelion\b|\bwarhammer\b/i, why: "another franchise" },
];

/** Refuse a brief that asks for someone else's design. Null means clear. */
export function refusedBrief(brief: string): string | null {
  const text = String(brief ?? "").trim();
  if (!text) return "Say what to forge — a short brief in plain words.";
  for (const f of FORBIDDEN) {
    if (f.re.test(text)) {
      return (
        `Refused: that brief asks for ${f.why}. Awen only forges original designs — ` +
        `nothing from a film, game or anyone else's brand. Rename the idea in your own words.`
      );
    }
  }
  return null;
}

export function resolveRecipe(name: string | undefined): SceneRecipe | null {
  const n = String(name ?? "forge-ring").trim().toLowerCase() || "forge-ring";
  return (RECIPES as readonly string[]).includes(n) ? (n as SceneRecipe) : null;
}

/** Shell-safe folder name from the brief, stamped. */
export function sceneDirName(brief: string, now: Date): string {
  const slug =
    brief
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) || "scene";
  const stamp = now.toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return `${slug}-${stamp}`;
}

const BLENDER_CANDIDATES = [
  "blender",
  "/usr/bin/blender",
  "/usr/local/bin/blender",
  "/snap/bin/blender",
  "/Applications/Blender.app/Contents/MacOS/Blender",
];

/** Sync PATH probe — for the roster gate, which must not be async. */
function binOnPath(bin: string): boolean {
  try {
    execFileSync(host() === "win32" ? "where" : "which", [bin], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Sync Blender find for syncForgeSceneTool; same candidates as findBlender. */
export function findBlenderSync(): string | null {
  for (const c of BLENDER_CANDIDATES) {
    if (c.includes("/") || c.endsWith("Blender")) {
      if (fs.existsSync(c)) return c;
      continue;
    }
    if (binOnPath(c)) return c;
  }
  return null;
}

/**
 * `exists` is a parameter so a test can say "nothing is installed" on a
 * machine where Blender is: the first version of this read the real disk, and
 * its own test failed on the first machine that had Blender.
 */
export async function findBlender(
  probe: (bin: string) => Promise<boolean> = hasBin,
  exists: (p: string) => boolean = fs.existsSync,
): Promise<string | null> {
  for (const c of BLENDER_CANDIDATES) {
    if (c.includes("/") || c.endsWith("Blender")) {
      if (exists(c)) return c;
      continue;
    }
    if (await probe(c)) return c;
  }
  return null;
}

/**
 * Whether a render path exists. Soft needs ffmpeg; hard needs Blender.
 * Used by syncForgeSceneTool so the schema stays off the roster until the
 * claw can actually forge (roster budget, tool-diet.ts).
 *
 * Remembered for a minute: this runs as every request's tool list is built,
 * and the probe starts two programs and waits for them. Installing Blender
 * is noticed within the minute, without a restart.
 */
let availability: { at: number; value: boolean } | null = null;
export function forgeRenderAvailable(opts?: { ffmpeg?: boolean; blender?: boolean }, now: number = Date.now()): boolean {
  if (opts?.ffmpeg !== undefined || opts?.blender !== undefined) {
    return (opts.ffmpeg ?? binOnPath("ffmpeg")) || (opts.blender ?? Boolean(findBlenderSync()));
  }
  if (availability && now - availability.at < 60_000) return availability.value;
  availability = { at: now, value: binOnPath("ffmpeg") || Boolean(findBlenderSync()) };
  return availability.value;
}

export function blenderInstallHint(): string {
  if (host() === "darwin") return "Install Blender from blender.org, or: brew install --cask blender";
  if (host() === "win32") return "Install Blender from blender.org, or: winget install BlenderFoundation.Blender";
  return "Install Blender from blender.org (or your distro's blender package) and put it on PATH.";
}

/**
 * The Forge Ring in Blender: bin/awen-forge-ring.py, an original orbital
 * station (a habitat ring with lit windows, a forge at the hub, spokes,
 * docking modules, solar wings, over a planet), built and lit by script.
 *
 * It is a file in the install, run where it lies, and told what to do by
 * arguments after "--". The first version wrote a generated script into the
 * scene folder and ran that: the folder is one the sandboxed shell may write
 * to, and Blender runs outside the sandbox, so anything able to swap the file
 * between the write and the run would have had a program run unboxed. It also
 * put paths into Python source by string. Neither is needed.
 */
export const BLENDER_SCENE = (): string => path.join(ROOT, "bin", "awen-forge-ring.py");

/** How a still and a film frame are rendered. A film trades size and samples for time. */
export const BLENDER_STILL = { width: 1280, height: 720, samples: 128 } as const;
export const BLENDER_FILM = { width: 854, height: 480, samples: 64, frames: 72, fps: 16, spinDegrees: 36, cameraDegrees: 14 } as const;

/** The whole command line for one picture. Numbers only after the paths: nothing here is the model's text. */
export function blenderArgs(script: string, out: string, o: { width: number; height: number; samples: number; spin?: number; camera?: number }): string[] {
  const n = (v: number, lo: number, hi: number) => String(Math.min(hi, Math.max(lo, Math.round(Number(v) * 1000) / 1000 || lo)));
  return [
    "--background", "-noaudio", "--python", script, "--",
    out, n(o.width, 160, 3840), n(o.height, 90, 2160), n(o.samples, 4, 1024),
    String(Math.round((Number(o.spin) || 0) * 1000) / 1000), String(Math.round((Number(o.camera) || 0) * 1000) / 1000),
  ];
}

// ---------------------------------------------------------------------------
// Soft raytracer — Forge Ring without Blender. Pure Node, PPM out, ffmpeg PNG.
// ---------------------------------------------------------------------------

type Vec = [number, number, number];

function add(a: Vec, b: Vec): Vec { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
function sub(a: Vec, b: Vec): Vec { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function mul(a: Vec, s: number): Vec { return [a[0] * s, a[1] * s, a[2] * s]; }
function dot(a: Vec, b: Vec): number { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function len(a: Vec): number { return Math.sqrt(dot(a, a)); }
function norm(a: Vec): Vec { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; }
function clamp01(x: number): number { return x < 0 ? 0 : x > 1 ? 1 : x; }

/** Signed distance: torus in XY, major R, minor r. */
function sdTorus(p: Vec, R: number, r: number): number {
  const q: Vec = [Math.hypot(p[0], p[1]) - R, p[2], 0];
  return Math.hypot(q[0], q[1]) - r;
}

function sdSphere(p: Vec, c: Vec, r: number): number {
  return len(sub(p, c)) - r;
}

/** Cheap anvil stand-in: elongated box. */
function sdBox(p: Vec, b: Vec): number {
  const q: Vec = [Math.abs(p[0]) - b[0], Math.abs(p[1]) - b[1], Math.abs(p[2]) - b[2]];
  return len([Math.max(q[0], 0), Math.max(q[1], 0), Math.max(q[2], 0)]) +
    Math.min(Math.max(q[0], Math.max(q[1], q[2])), 0);
}

function mapScene(p: Vec): { d: number; id: number } {
  let best = { d: sdTorus(p, 4, 0.55), id: 1 };
  const spark = { d: sdSphere(p, [0, 0, 0], 0.45), id: 2 };
  if (spark.d < best.d) best = spark;
  for (let i = 0; i < 3; i++) {
    const ang = (i * Math.PI * 2) / 3;
    const c: Vec = [4 * Math.cos(ang), 4 * Math.sin(ang), 0];
    // Rotate p into module frame (yaw by -ang)
    const q = sub(p, c);
    const ca = Math.cos(-ang), sa = Math.sin(-ang);
    const local: Vec = [q[0] * ca - q[1] * sa, q[0] * sa + q[1] * ca, q[2]];
    const box = { d: sdBox(local, [0.6, 0.22, 0.35]), id: 3 };
    if (box.d < best.d) best = box;
  }
  return best;
}

function normalAt(p: Vec): Vec {
  const e = 0.002;
  const dx = mapScene([p[0] + e, p[1], p[2]]).d - mapScene([p[0] - e, p[1], p[2]]).d;
  const dy = mapScene([p[0], p[1] + e, p[2]]).d - mapScene([p[0], p[1] - e, p[2]]).d;
  const dz = mapScene([p[0], p[1], p[2] + e]).d - mapScene([p[0], p[1], p[2] - e]).d;
  return norm([dx, dy, dz]);
}

function shade(p: Vec, n: Vec, id: number, view: Vec): Vec {
  const light = norm([-0.4, -0.6, 0.7]);
  const diff = clamp01(dot(n, light));
  const h = norm(add(light, view));
  const spec = Math.pow(clamp01(dot(n, h)), 32);
  let base: Vec =
    id === 2 ? [0.21, 0.84, 0.93] :
    id === 3 ? [0.55, 0.58, 0.62] :
    [0.10, 0.16, 0.24];
  const emissive = id === 2 ? 0.85 : 0;
  return [
    clamp01(base[0] * (0.12 + 0.75 * diff) + spec * 0.4 + emissive * base[0]),
    clamp01(base[1] * (0.12 + 0.75 * diff) + spec * 0.4 + emissive * base[1]),
    clamp01(base[2] * (0.12 + 0.75 * diff) + spec * 0.4 + emissive * base[2]),
  ];
}

function sky(rd: Vec): Vec {
  const t = clamp01(rd[2] * 0.5 + 0.5);
  // Ink → deep cyan wash; a few "stars" from a hash of direction
  const star = (Math.abs(Math.sin(rd[0] * 80.1) * Math.sin(rd[1] * 60.7)) > 0.995) ? 0.7 : 0;
  return [
    0.04 * (1 - t) + 0.06 * t + star,
    0.07 * (1 - t) + 0.12 * t + star,
    0.11 * (1 - t) + 0.18 * t + star,
  ];
}

function march(ro: Vec, rd: Vec): Vec {
  let t = 0;
  for (let i = 0; i < 96; i++) {
    const p = add(ro, mul(rd, t));
    const hit = mapScene(p);
    if (hit.d < 0.002) {
      const n = normalAt(p);
      return shade(p, n, hit.id, mul(rd, -1));
    }
    t += Math.max(hit.d, 0.01);
    if (t > 40) break;
  }
  return sky(rd);
}

/** Render one frame of the Forge Ring into a PPM buffer. */
export function renderForgeRingPpm(
  width: number,
  height: number,
  azimuth = 0.85,
): Buffer {
  const w = Math.max(16, Math.floor(width));
  const h = Math.max(16, Math.floor(height));
  const pixels = Buffer.alloc(w * h * 3);
  const camDist = 11;
  const camH = 3.2;
  const ro: Vec = [camDist * Math.cos(azimuth), -camDist * Math.sin(azimuth), camH];
  const target: Vec = [0, 0, 0];
  const forward = norm(sub(target, ro));
  const right = norm([forward[1], -forward[0], 0]);
  const up = norm([
    right[1] * forward[2] - right[2] * forward[1],
    right[2] * forward[0] - right[0] * forward[2],
    right[0] * forward[1] - right[1] * forward[0],
  ]);
  const fov = 0.9;
  let o = 0;
  for (let y = 0; y < h; y++) {
    const v = 1 - (y + 0.5) / h;
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w;
      const px = (u * 2 - 1) * fov * (w / h);
      const py = (v * 2 - 1) * fov;
      const rd = norm(add(add(forward, mul(right, px)), mul(up, py)));
      const col = march(ro, rd);
      pixels[o++] = Math.round(Math.pow(col[0], 0.9) * 255);
      pixels[o++] = Math.round(Math.pow(col[1], 0.9) * 255);
      pixels[o++] = Math.round(Math.pow(col[2], 0.9) * 255);
    }
  }
  return Buffer.concat([Buffer.from(`P6\n${w} ${h}\n255\n`), pixels]);
}

async function ppmToPng(
  ppm: string,
  png: string,
  run: typeof execFileAsync,
): Promise<void> {
  await run("ffmpeg", ["-y", "-loglevel", "error", "-i", ppm, png], { timeout: 60_000 });
}

export async function softRenderForgeRing(
  opts: SoftRenderOpts,
  run: typeof execFileAsync = execFileAsync,
): Promise<SoftRenderResult> {
  fs.mkdirSync(opts.outDir, { recursive: true });
  const stills: string[] = [];
  const n = opts.film ? Math.max(2, opts.frames) : 1;
  for (let i = 0; i < n; i++) {
    const az = 0.85 + (i / n) * Math.PI * 2;
    const ppmPath = path.join(opts.outDir, `frame-${String(i + 1).padStart(4, "0")}.ppm`);
    const pngPath = path.join(opts.outDir, i === 0 ? "still.png" : `frame-${String(i + 1).padStart(4, "0")}.png`);
    fs.writeFileSync(ppmPath, renderForgeRingPpm(opts.width, opts.height, az));
    await ppmToPng(ppmPath, pngPath, run);
    fs.unlinkSync(ppmPath);
    stills.push(pngPath);
    // frame-0001 matches still for the film sequence
    if (i === 0 && opts.film) {
      const f1 = path.join(opts.outDir, "frame-0001.png");
      fs.copyFileSync(pngPath, f1);
    }
  }
  let film: string | undefined;
  if (opts.film && n > 1) {
    film = path.join(opts.outDir, "turntable.mp4");
    await run(
      "ffmpeg",
      [
        "-y", "-loglevel", "error",
        "-framerate", "12",
        "-i", path.join(opts.outDir, "frame-%04d.png"),
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "20",
        film,
      ],
      { timeout: 120_000 },
    );
  }
  return { stills, film };
}

export function writeGallery(outDir: string, stills: string[], film?: string, brief = ""): string {
  const imgs = stills
    .filter((s) => path.basename(s) === "still.png" || /frame-\d+\.png$/.test(path.basename(s)))
    // Gallery shows the hero still and up to three orbit frames, not every frame.
    .filter((s, i, arr) => path.basename(s) === "still.png" || i === 1 || i === Math.floor(arr.length / 2) || i === arr.length - 1)
    .map((s) => path.basename(s));
  const unique = [...new Set(imgs)];
  const filmTag = film
    ? `<video src="${path.basename(film)}" controls autoplay loop muted playsinline></video>`
    : "";
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Awen — Forge Ring</title>
  <style>
    html, body { margin: 0; min-height: 100%; background: #0a111c; color: #dfe9f2;
      font-family: "Public Sans", system-ui, sans-serif; }
    main { max-width: 960px; margin: 0 auto; padding: 28px 20px 48px; }
    h1 { font-family: "Fraunces", Georgia, serif; font-weight: 600; font-size: 1.6rem;
      color: #35d6ed; letter-spacing: 0.02em; margin: 0 0 6px; }
    .swyn { font-family: "IBM Plex Mono", ui-monospace, monospace; color: #8496a8;
      font-size: 0.75rem; letter-spacing: 0.12em; text-transform: uppercase; margin-bottom: 18px; }
    .brief { color: #8496a8; font-size: 0.95rem; margin-bottom: 22px; max-width: 36rem; line-height: 1.5; }
    .hero { width: 100%; border-radius: 0; display: block; background: #061018; }
    video { width: 100%; margin-top: 18px; background: #061018; }
    .strip { display: flex; gap: 10px; margin-top: 14px; overflow-x: auto; }
    .strip img { height: 96px; background: #061018; }
    footer { margin-top: 28px; color: #8496a8; font-size: 0.8rem; }
  </style>
</head>
<body>
  <main>
    <div class="swyn">awen · original design</div>
    <h1>Forge Ring</h1>
    <p class="brief">${escapeHtml(brief || "An annular orbital workshop — hull, anvil modules, cyan reactor spark.")}</p>
    <img class="hero" src="still.png" alt="Forge Ring still">
    ${filmTag}
    <div class="strip">
      ${unique.filter((u) => u !== "still.png").map((u) => `<img src="${u}" alt="">`).join("\n      ")}
    </div>
    <footer>Forged on this machine. Not a film, game or brand — an original Dragon Forge design.</footer>
  </main>
</body>
</html>
`;
  const file = path.join(outDir, "index.html");
  fs.writeFileSync(file, html);
  return file;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * Plan a forge: validate, pick engine, say whether a card is needed.
 * The tool raises the card, then calls `runForgeScene`.
 */
export async function planForgeScene(
  input: ForgeSceneInput,
  deps: ForgeSceneDeps = {},
): Promise<ForgeSceneResult> {
  const no = refusedBrief(input.brief);
  if (no) return { ok: false, message: no };

  const recipe = resolveRecipe(input.recipe);
  if (!recipe) {
    return {
      ok: false,
      message: `Unknown recipe "${input.recipe}". Built-in for this slice: ${RECIPES.join(", ")}.`,
    };
  }

  const want = input.engine ?? "auto";
  const probe = deps.hasBin ?? hasBin;
  const blenderPath = deps.findBlender
    ? await deps.findBlender()
    : want === "soft"
      ? null
      : await findBlender(probe);

  let engine: "soft" | "blender";
  if (want === "blender") {
    if (!blenderPath) {
      return {
        ok: false,
        message: `Blender is not on this machine. ${blenderInstallHint()} Or pass engine soft for the built-in raytracer.`,
      };
    }
    engine = "blender";
  } else if (want === "soft") {
    engine = "soft";
  } else {
    engine = blenderPath ? "blender" : "soft";
  }

  if (engine === "soft" && !(await (deps.hasBin ?? hasBin)("ffmpeg"))) {
    return { ok: false, message: missing("ffmpeg") + " Awen's soft path needs it to write PNG and film." };
  }
  if (input.film && !(await (deps.hasBin ?? hasBin)("ffmpeg"))) {
    return { ok: false, message: missing("ffmpeg") + " Needed for a turntable film." };
  }

  const detail = [
    `Brief: ${input.brief.trim()}`,
    `Recipe: ${recipe} (original Dragon Forge design)`,
    `Engine: ${engine}${engine === "blender" ? ` (${blenderPath})` : " (built-in raytracer)"}`,
    input.film
      ? (engine === "blender"
        ? `Film: a turntable of ${BLENDER_FILM.frames} frames, rendered in the background as a job you can stop. A few minutes with a graphics card; up to an hour or so without one.`
        : "Film: turntable yes")
      : "Film: still only",
    `Writes under: ${collapseHome(deps.outRoot ?? SCENES_DIR())}/`,
    "",
    "Nothing is posted or sent. The viewport will show what is forged.",
  ].join("\n");

  // Soft stills are cheap, like generate_image. Blender or a film costs real
  // CPU/GPU time and asks first — same posture as a long shell command.
  const needsCard = engine === "blender" || Boolean(input.film);

  return {
    ok: true,
    message: needsCard ? "Card required before forging." : "Ready.",
    engine,
    needsCard,
    cardSummary: needsCard
      ? `Forge a 3D scene (${engine}${input.film ? ", turntable" : ""})`
      : undefined,
    cardDetail: needsCard ? detail : undefined,
  };
}

export async function runForgeScene(
  input: ForgeSceneInput,
  deps: ForgeSceneDeps = {},
): Promise<ForgeSceneResult> {
  const planned = await planForgeScene(input, deps);
  if (!planned.ok || !planned.engine) return planned;

  const recipe = resolveRecipe(input.recipe)!;
  const now = deps.now ?? new Date();
  const root = deps.outRoot ?? SCENES_DIR();
  const outDir = path.join(root, sceneDirName(input.brief, now));
  fs.mkdirSync(outDir, { recursive: true });

  const width = input.width ?? (planned.engine === "soft" ? 640 : 960);
  const height = input.height ?? (planned.engine === "soft" ? 360 : 540);
  const frames = input.frames ?? (input.film ? 24 : 1);
  const run = deps.execFile ?? execFileAsync;

  let stills: string[] = [];
  let film: string | undefined;
  let pendingFilm: { blender: string; frames: number } | undefined;

  if (planned.engine === "soft") {
    const soft = deps.softRender
      ? await deps.softRender({ outDir, width, height, frames, film: Boolean(input.film), recipe })
      : await softRenderForgeRing({ outDir, width, height, frames, film: Boolean(input.film), recipe }, run);
    stills = soft.stills;
    film = soft.film;
  } else {
    const blender = (await (deps.findBlender ?? (() => findBlender(deps.hasBin ?? hasBin)))())!;
    const still = path.join(outDir, "still.png");
    try {
      await run(blender, blenderArgs(deps.sceneScript ?? BLENDER_SCENE(), still, BLENDER_STILL), { timeout: 30 * 60_000 });
    } catch (err: any) {
      return {
        ok: false,
        message: `Blender failed: ${String(err?.message ?? err).slice(0, 400)}`,
        dir: outDir,
        engine: "blender",
      };
    }
    if (!fs.existsSync(still)) {
      return { ok: false, message: "Blender finished but left no still.png.", dir: outDir, engine: "blender" };
    }
    stills = [still];
    // A film is many pictures, minutes to an hour of rendering without a
    // graphics card: it is not waited for here. The caller starts
    // renderForgeFilm as a job once the still is on the glass.
    if (input.film) pendingFilm = { blender, frames: Math.min(240, Math.max(8, Math.round(input.frames ?? BLENDER_FILM.frames))) };
  }

  const gallery = writeGallery(outDir, stills, film, input.brief.trim());
  const lines = [
    `Forged with ${planned.engine === "blender" ? "Blender" : "the soft raytracer"}: ${collapseHome(outDir)}`,
    `Still: ${collapseHome(stills.find((s) => path.basename(s) === "still.png") ?? stills[0]!)}`,
  ];
  if (film) lines.push(`Turntable: ${collapseHome(film)}`);
  if (pendingFilm) lines.push(`Turntable: ${pendingFilm.frames} frames still to render, in the background.`);
  lines.push(`Gallery: ${collapseHome(gallery)}`);

  return {
    ok: true,
    message: lines.join("\n"),
    dir: outDir,
    stills,
    film,
    gallery,
    engine: planned.engine,
    pendingFilm,
  };
}

/**
 * Render a Blender turntable, one frame at a time, and put it in the gallery.
 *
 * Its own function, run as a job (tools.ts registers it with mission
 * control), because the first version rendered every frame inside the tool
 * call with a ten-minute limit: a real scene takes about a minute a frame on
 * a processor, so a film was killed part-way, and the conversation was held
 * for as long as it lasted. Here each frame is its own Blender run, so it can
 * be stopped between frames and a slow machine is slow, not wrong.
 */
export async function renderForgeFilm(
  o: { dir: string; blender: string; frames: number; brief: string },
  deps: ForgeSceneDeps = {},
  hooks: { progress?: (done: number, of: number) => void; cancelled?: () => boolean } = {},
): Promise<{ ok: boolean; message: string; film?: string }> {
  const run = deps.execFile ?? execFileAsync;
  const script = deps.sceneScript ?? BLENDER_SCENE();
  const made: string[] = [];
  for (let i = 0; i < o.frames; i++) {
    if (hooks.cancelled?.()) return { ok: false, message: `Stopped after ${made.length} of ${o.frames} frames. The still is kept.` };
    const out = path.join(o.dir, `frame-${String(i + 1).padStart(4, "0")}.png`);
    try {
      await run(o.blender, blenderArgs(script, out, {
        width: BLENDER_FILM.width, height: BLENDER_FILM.height, samples: BLENDER_FILM.samples,
        spin: (i / o.frames) * BLENDER_FILM.spinDegrees, camera: (i / o.frames) * BLENDER_FILM.cameraDegrees,
      }), { timeout: 20 * 60_000 });
    } catch (err: any) {
      return { ok: false, message: `Blender failed on frame ${i + 1} of ${o.frames}: ${String(err?.message ?? err).slice(0, 300)}` };
    }
    if (!fs.existsSync(out)) return { ok: false, message: `Blender left no picture for frame ${i + 1} of ${o.frames}.` };
    made.push(out);
    hooks.progress?.(made.length, o.frames);
  }
  const film = path.join(o.dir, "turntable.mp4");
  try {
    await run("ffmpeg", [
      "-y", "-loglevel", "error", "-framerate", String(BLENDER_FILM.fps),
      "-i", path.join(o.dir, "frame-%04d.png"),
      // A light temporal clean: without a denoiser each frame's grain is different, and it shimmers.
      "-vf", "hqdn3d=1.5:1.5:6:6,format=yuv420p", "-c:v", "libx264", "-crf", "17", "-movflags", "+faststart",
      film,
    ], { timeout: 10 * 60_000 });
  } catch (err: any) {
    return { ok: false, message: `The frames are ready, but the film would not encode: ${String(err?.message ?? err).slice(0, 300)}` };
  }
  writeGallery(o.dir, [path.join(o.dir, "still.png"), ...made], film, o.brief);
  return { ok: true, message: `Turntable ready: ${collapseHome(film)} (${o.frames} frames).`, film };
}
