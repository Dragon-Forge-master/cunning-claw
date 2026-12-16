import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { HOME_ROOT } from "./config.js";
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
  /** True when the caller must raise an approval card before continuing. */
  needsCard?: boolean;
  cardSummary?: string;
  cardDetail?: string;
}

/**
 * Phrases that mean "copy someone else's world". Checked as whole-word-ish
 * substrings so "halo light" still trips and "halogen" does not need to —
 * better to over-refuse a showpiece than ship a knock-off.
 */
const FORBIDDEN: { re: RegExp; why: string }[] = [
  { re: /\bdeath\s*star\b/i, why: "Star Wars" },
  { re: /\bstar\s*wars\b|\bx[-\s]?wing\b|\btie\s*fighter\b|\bmillennium\s*falcon\b/i, why: "Star Wars" },
  { re: /\bhalo\b|\bcovenant\b|\bmaster\s*chief\b/i, why: "Halo" },
  { re: /\bstarkiller\b|\bempire\b.*\b(destroy|fleet)\b/i, why: "Star Wars" },
  { re: /\buss\s+enterprise\b|\bstar\s*trek\b|\bklingon\b/i, why: "Star Trek" },
  { re: /\bminecraft\b|\bcreeper\b/i, why: "Minecraft" },
  { re: /\bdisney\b|\bmarvel\b|\bpixar\b|\bstudio\s*ghibli\b/i, why: "another studio's brand" },
  { re: /\bgundam\b|\bevangelion\b|\bwarhammer\b/i, why: "another franchise" },
  { re: /\bnapoleon\s*dynamite\b/i, why: "another work" },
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
  if (host() === "win32" && binOnPath("blender")) return "blender";
  return null;
}

export async function findBlender(
  probe: (bin: string) => Promise<boolean> = hasBin,
): Promise<string | null> {
  for (const c of BLENDER_CANDIDATES) {
    if (c.includes("/") || c.endsWith("Blender")) {
      if (fs.existsSync(c)) return c;
      continue;
    }
    if (await probe(c)) return c;
  }
  // Windows: Blender often lands under Program Files; PATH "blender" is enough.
  if (host() === "win32" && (await probe("blender"))) return "blender";
  return null;
}

/**
 * Whether a render path exists. Soft needs ffmpeg; hard needs Blender.
 * Used by syncForgeSceneTool so the schema stays off the roster until the
 * claw can actually forge (roster budget, tool-diet.ts).
 */
export function forgeRenderAvailable(opts?: { ffmpeg?: boolean; blender?: boolean }): boolean {
  const ffmpeg = opts?.ffmpeg ?? binOnPath("ffmpeg");
  const blender = opts?.blender ?? Boolean(findBlenderSync());
  return ffmpeg || blender;
}

export function blenderInstallHint(): string {
  if (host() === "darwin") return "Install Blender from blender.org, or: brew install --cask blender";
  if (host() === "win32") return "Install Blender from blender.org, or: winget install BlenderFoundation.Blender";
  return "Install Blender from blender.org (or your distro's blender package) and put it on PATH.";
}

/**
 * Blender Python that builds the Forge Ring — an original annular orbital
 * workshop: a torus hull, three anvil-shaped modules, a cyan reactor spark,
 * and a triskele-ish solar triad. Not a copy of anything on screen.
 */
export function blenderScript(outDir: string, frames: number, film: boolean): string {
  const still = path.join(outDir, "still.png").replace(/\\/g, "/");
  const framePat = path.join(outDir, "frame-####.png").replace(/\\/g, "/");
  return `
import bpy, math
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = "CYCLES"
scene.cycles.samples = 32
scene.render.resolution_x = 960
scene.render.resolution_y = 540
scene.render.image_settings.file_format = "PNG"
scene.render.filepath = r"${still}"

# Hull — annular station
bpy.ops.mesh.primitive_torus_add(major_radius=4.0, minor_radius=0.55, location=(0, 0, 0))
hull = bpy.context.object
hull.name = "ForgeHull"
mat_hull = bpy.data.materials.new("Hull")
mat_hull.use_nodes = True
nt = mat_hull.node_tree
nt.nodes["Principled BSDF"].inputs["Base Color"].default_value = (0.08, 0.12, 0.18, 1)
nt.nodes["Principled BSDF"].inputs["Metallic"].default_value = 0.85
nt.nodes["Principled BSDF"].inputs["Roughness"].default_value = 0.35
hull.data.materials.append(mat_hull)

# Central spark (reactor)
bpy.ops.mesh.primitive_uv_sphere_add(radius=0.45, location=(0, 0, 0))
spark = bpy.context.object
spark.name = "ReactorSpark"
mat_s = bpy.data.materials.new("Spark")
mat_s.use_nodes = True
bsdf = mat_s.node_tree.nodes["Principled BSDF"]
bsdf.inputs["Base Color"].default_value = (0.21, 0.84, 0.93, 1)
bsdf.inputs["Emission Color"].default_value = (0.21, 0.84, 0.93, 1)
bsdf.inputs["Emission Strength"].default_value = 12.0
spark.data.materials.append(mat_s)

# Three anvil-ish modules on the ring
for i, ang in enumerate((0.0, 2.094, 4.189)):
    x, y = 4.0 * math.cos(ang), 4.0 * math.sin(ang)
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(x, y, 0.0))
    m = bpy.context.object
    m.name = f"AnvilModule{i}"
    m.scale = (1.2, 0.45, 0.7)
    m.rotation_euler = (0, 0, ang)
    mat_a = bpy.data.materials.new(f"Anvil{i}")
    mat_a.use_nodes = True
    mat_a.node_tree.nodes["Principled BSDF"].inputs["Base Color"].default_value = (0.55, 0.58, 0.62, 1)
    mat_a.node_tree.nodes["Principled BSDF"].inputs["Metallic"].default_value = 0.7
    m.data.materials.append(mat_a)

# Soft key light + rim
bpy.ops.object.light_add(type="AREA", location=(6, -4, 5))
key = bpy.context.object
key.data.energy = 800
key.data.size = 4
bpy.ops.object.light_add(type="AREA", location=(-5, 5, 3))
rim = bpy.context.object
rim.data.energy = 200
rim.data.size = 3

# World — deep ink
world = bpy.data.worlds.new("Ink")
scene.world = world
world.use_nodes = True
world.node_tree.nodes["Background"].inputs["Color"].default_value = (0.04, 0.07, 0.11, 1)
world.node_tree.nodes["Background"].inputs["Strength"].default_value = 0.4

# Camera
bpy.ops.object.camera_add(location=(7.5, -6.5, 3.2))
cam = bpy.context.object
cam.rotation_euler = (1.1, 0.0, 0.85)
scene.camera = cam

bpy.ops.render.render(write_still=True)

film = ${film ? "True" : "False"}
frames = ${Math.max(1, frames)}
if film and frames > 1:
    scene.frame_start = 1
    scene.frame_end = frames
    scene.render.filepath = r"${framePat}"
    for f in range(1, frames + 1):
        t = (f - 1) / max(1, frames)
        ang = t * math.tau
        cam.location = (7.5 * math.cos(ang), -7.5 * math.sin(ang), 3.2)
        # Look at origin
        direction = cam.location
        cam.rotation_euler = (
            1.1,
            0.0,
            math.atan2(cam.location.y, cam.location.x) + math.pi / 2,
        )
        scene.frame_set(f)
        bpy.ops.render.render(write_still=True)
`.trim();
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
    input.film ? "Film: turntable yes" : "Film: still only",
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

  if (planned.engine === "soft") {
    const soft = deps.softRender
      ? await deps.softRender({ outDir, width, height, frames, film: Boolean(input.film), recipe })
      : await softRenderForgeRing({ outDir, width, height, frames, film: Boolean(input.film), recipe }, run);
    stills = soft.stills;
    film = soft.film;
  } else {
    const blender = (await (deps.findBlender ?? (() => findBlender(deps.hasBin ?? hasBin)))())!;
    const scriptPath = path.join(outDir, "forge_ring.py");
    fs.writeFileSync(scriptPath, blenderScript(outDir, frames, Boolean(input.film)));
    try {
      await run(blender, ["--background", "--python", scriptPath], { timeout: 600_000 });
    } catch (err: any) {
      return {
        ok: false,
        message: `Blender failed: ${String(err?.message ?? err).slice(0, 400)}`,
        dir: outDir,
        engine: "blender",
      };
    }
    const still = path.join(outDir, "still.png");
    if (!fs.existsSync(still)) {
      return { ok: false, message: "Blender finished but left no still.png.", dir: outDir, engine: "blender" };
    }
    stills = [still];
    if (input.film) {
      // Collect frame-####.png Blender wrote
      const frameFiles = fs.readdirSync(outDir).filter((f) => /^frame-\d+\.png$/.test(f)).sort();
      if (frameFiles.length >= 2 && (await (deps.hasBin ?? hasBin)("ffmpeg"))) {
        film = path.join(outDir, "turntable.mp4");
        try {
          await run(
            "ffmpeg",
            [
              "-y", "-loglevel", "error",
              "-framerate", "12",
              "-i", path.join(outDir, "frame-%04d.png"),
              "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "20",
              film,
            ],
            { timeout: 120_000 },
          );
        } catch (err: any) {
          film = undefined;
          return {
            ok: false,
            message: `Stills are ready, but the turntable encode failed: ${String(err?.message ?? err).slice(0, 300)}`,
            dir: outDir,
            stills,
            engine: "blender",
          };
        }
        stills.push(...frameFiles.map((f) => path.join(outDir, f)));
      }
    }
  }

  const gallery = writeGallery(outDir, stills, film, input.brief.trim());
  const lines = [
    `Forged with ${planned.engine === "blender" ? "Blender" : "the soft raytracer"}: ${collapseHome(outDir)}`,
    `Still: ${collapseHome(stills.find((s) => path.basename(s) === "still.png") ?? stills[0]!)}`,
  ];
  if (film) lines.push(`Turntable: ${collapseHome(film)}`);
  lines.push(`Gallery: ${collapseHome(gallery)}`);
  lines.push("Open it on the glass with preview (path → the gallery folder), or say so and the tool will.");

  return {
    ok: true,
    message: lines.join("\n"),
    dir: outDir,
    stills,
    film,
    gallery,
    engine: planned.engine,
  };
}
