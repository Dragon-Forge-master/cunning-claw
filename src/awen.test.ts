import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BLENDER_SCENE,
  blenderArgs,
  findBlender,
  forgeRenderAvailable,
  planForgeScene,
  refusedBrief,
  renderForgeFilm,
  renderForgeRingPpm,
  resolveRecipe,
  runForgeScene,
  sceneDirName,
  softRenderForgeRing,
  writeGallery,
} from "./awen.js";
import { toolDefinitions, executeTool, setForgeSceneDepsForTests, syncForgeSceneTool, type ToolContext } from "./tools.js";
import { ROOT } from "./config.js";

function ctx(over: Partial<ToolContext> = {}): ToolContext {
  return {
    requestApproval: async () => true,
    emit: () => {},
    ...over,
  };
}

test("a brief that names a franchise is refused before any render", () => {
  assert.match(refusedBrief("build the Death Star")!, /Star Wars/);
  assert.match(refusedBrief("a Halo ringworld")!, /Halo/);
  assert.match(refusedBrief("USS Enterprise bridge")!, /Star Trek/);
  assert.match(refusedBrief("disney castle in orbit")!, /brand/);
  assert.equal(refusedBrief("a moon-sized forge station with a cyan reactor"), null);
  assert.match(refusedBrief("")!, /Say what/);
});

test("only the built-in original recipe resolves in this slice", () => {
  assert.equal(resolveRecipe(undefined), "forge-ring");
  assert.equal(resolveRecipe("forge-ring"), "forge-ring");
  assert.equal(resolveRecipe("death-star"), null);
});

test("scene folder names are shell-safe slugs", () => {
  const n = sceneDirName("Forge Ring!! Orbital", new Date("2026-12-16T13:00:00Z"));
  assert.match(n, /^forge-ring-orbital-2026-12-16T13-00-00$/);
});

test("the soft raytracer writes a real PPM of the Forge Ring", () => {
  const ppm = renderForgeRingPpm(48, 27, 0.9);
  assert.match(ppm.subarray(0, 20).toString("ascii"), /^P6\n48 27\n/);
  // Not a flat colour: a station in ink has both dark sky and lit metal.
  const headerEnd = ppm.indexOf("\n255\n");
  assert.ok(headerEnd > 0);
  const body = ppm.subarray(headerEnd + 5);
  let dark = 0, lit = 0;
  for (let i = 0; i < body.length; i += 3) {
    const v = body[i]! + body[i + 1]! + body[i + 2]!;
    if (v < 80) dark++;
    if (v > 150) lit++;
  }
  assert.ok(dark > 100, "sky / ink ground present");
  assert.ok(lit > 5, "lit metal or spark present");
});

test("planForgeScene asks for a card when Blender or a film is involved, not for a soft still", async () => {
  const softStill = await planForgeScene(
    { brief: "orbital forge workshop", engine: "soft", film: false },
    { hasBin: async (b) => b === "ffmpeg" },
  );
  assert.equal(softStill.ok, true);
  assert.equal(softStill.needsCard, false);
  assert.equal(softStill.engine, "soft");

  const film = await planForgeScene(
    { brief: "orbital forge workshop", engine: "soft", film: true },
    { hasBin: async (b) => b === "ffmpeg" },
  );
  assert.equal(film.needsCard, true);
  assert.match(film.cardSummary!, /turntable/);

  const blender = await planForgeScene(
    { brief: "orbital forge workshop", engine: "blender" },
    { hasBin: async () => true, findBlender: async () => "/usr/bin/blender" },
  );
  assert.equal(blender.needsCard, true);
  assert.match(blender.cardSummary!, /blender/i);

  const missing = await planForgeScene(
    { brief: "orbital forge workshop", engine: "blender" },
    { findBlender: async () => null, hasBin: async () => false },
  );
  assert.equal(missing.ok, false);
  assert.match(missing.message, /Blender is not/);
});

test("auto engine prefers Blender when found, else soft", async () => {
  const withB = await planForgeScene(
    { brief: "forge station" },
    { findBlender: async () => "/opt/blender", hasBin: async () => true },
  );
  assert.equal(withB.engine, "blender");
  const without = await planForgeScene(
    { brief: "forge station" },
    { findBlender: async () => null, hasBin: async (b) => b === "ffmpeg" },
  );
  assert.equal(without.engine, "soft");
});

test("runForgeScene soft path writes still, gallery, and opens nothing itself", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "awen-"));
  const fakePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]); // PNG magic only — enough for existence checks
  const r = await runForgeScene(
    { brief: "moon-sized forge station", engine: "soft", film: false, width: 32, height: 18 },
    {
      outRoot: dir,
      now: new Date("2026-12-16T14:00:00Z"),
      hasBin: async (b) => b === "ffmpeg",
      softRender: async (opts) => {
        const still = path.join(opts.outDir, "still.png");
        fs.mkdirSync(opts.outDir, { recursive: true });
        fs.writeFileSync(still, fakePng);
        return { stills: [still] };
      },
    },
  );
  assert.equal(r.ok, true);
  assert.ok(r.dir && fs.existsSync(path.join(r.dir, "still.png")));
  assert.ok(r.gallery && fs.existsSync(r.gallery));
  const html = fs.readFileSync(r.gallery!, "utf-8");
  assert.match(html, /Forge Ring/);
  assert.match(html, /awen/);
  assert.match(html, /still\.png/);
  assert.doesNotMatch(html, /Death Star|Halo|Enterprise/i);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("writeGallery escapes the brief so a sneaky prompt cannot break out of the page", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "awen-gal-"));
  fs.writeFileSync(path.join(dir, "still.png"), Buffer.from([0]));
  const g = writeGallery(dir, [path.join(dir, "still.png")], undefined, `<script>alert(1)</script>`);
  const html = fs.readFileSync(g, "utf-8");
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;script&gt;/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the Blender scene is a file in the install, told what to do by numbers after --, never a script written beside the pictures", () => {
  assert.equal(BLENDER_SCENE(), path.join(ROOT, "bin", "awen-forge-ring.py"));
  const src = fs.readFileSync(BLENDER_SCENE(), "utf-8");
  assert.match(src, /primitive_torus_add/);
  assert.doesNotMatch(src, /death.?star|enterprise|halo/i, "an original design");
  // The crash on Ubuntu's own Blender package: the denoiser is asked for only where the build has it.
  assert.match(src, /use_denoising = bool\(getattr\(bpy\.app\.build_options, "openimagedenoise", False\)\)/);
  assert.deepEqual(
    blenderArgs("/claw/bin/awen-forge-ring.py", "/scenes/a/still.png", { width: 1280, height: 720, samples: 128 }),
    ["--background", "-noaudio", "--python", "/claw/bin/awen-forge-ring.py", "--", "/scenes/a/still.png", "1280", "720", "128", "0", "0"],
  );
  // Sizes are held to sane bounds whatever is asked.
  assert.deepEqual(blenderArgs("s", "o", { width: 99999, height: 1, samples: 0, spin: 12.34567, camera: -3 }).slice(6), ["3840", "90", "4", "12.346", "-3"]);
});

test("findBlender says nothing is installed when nothing is, whatever this machine has", async () => {
  // It read the real disk, so this test failed on the first machine with Blender on it.
  assert.equal(await findBlender(async () => false, () => false), null);
  assert.equal(await findBlender(async () => false, (p) => p === "/snap/bin/blender"), "/snap/bin/blender");
  assert.equal(await findBlender(async (b) => b === "blender", () => false), "blender");
});

test("only works and studios are refused: a halo of light, a covenant chapel and a creeper on a wall are ordinary words", () => {
  for (const ok of ["a halo of light round a lighthouse", "a covenant chapel in the hills", "a creeper plant on a cottage wall", "an empire of glass towers"]) {
    assert.equal(refusedBrief(ok), null, ok);
  }
  for (const no of ["the Death Star", "a Halo ring", "Master Chief's helmet", "the USS Enterprise", "a Minecraft village", "a Star Destroyer"]) {
    assert.match(String(refusedBrief(no)), /^Refused/, no);
  }
});

/** A stand-in for Blender and ffmpeg: writes the file each was asked for, and records the call. */
function fakeRun() {
  const calls: { bin: string; args: string[] }[] = [];
  const run = (async (bin: string, args: string[]) => {
    calls.push({ bin, args });
    const out = bin === "ffmpeg" ? args[args.length - 1] : args[args.indexOf("--") + 1];
    fs.writeFileSync(out, "x");
    return { stdout: "", stderr: "" };
  }) as any;
  return { calls, run };
}

test("a Blender still is rendered and returned at once; its turntable is left for a job, not waited for", async () => {
  const outRoot = fs.mkdtempSync(path.join(os.tmpdir(), "awen-b-"));
  const { calls, run } = fakeRun();
  const deps = { outRoot, execFile: run, findBlender: async () => "/usr/bin/blender", hasBin: async () => true, sceneScript: "/claw/bin/awen-forge-ring.py" };
  const r = await runForgeScene({ brief: "a ring station", engine: "blender", film: true }, deps);
  assert.equal(r.ok, true);
  assert.equal(calls.length, 1, "one Blender run: the still. No frames inside the call");
  assert.deepEqual(calls[0].args.slice(0, 5), ["--background", "-noaudio", "--python", "/claw/bin/awen-forge-ring.py", "--"]);
  assert.equal(calls[0].args[5], path.join(r.dir!, "still.png"));
  assert.deepEqual(r.pendingFilm, { blender: "/usr/bin/blender", frames: 72 });
  assert.match(r.message, /72 frames still to render, in the background/);
  assert.equal(fs.readdirSync(r.dir!).some((f) => f.endsWith(".py")), false, "no script is written into the scene folder");
  fs.rmSync(outRoot, { recursive: true, force: true });
});

test("the turntable job renders frame by frame, turning the station and the camera, can be stopped between frames, and puts the film in the gallery", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "awen-f-"));
  fs.writeFileSync(path.join(dir, "still.png"), "x");
  const { calls, run } = fakeRun();
  const seen: number[] = [];
  const out = await renderForgeFilm({ dir, blender: "/usr/bin/blender", frames: 8, brief: "a ring station" }, { execFile: run, sceneScript: "s.py" }, { progress: (d) => seen.push(d) });
  assert.equal(out.ok, true);
  assert.deepEqual(seen, [1, 2, 3, 4, 5, 6, 7, 8]);
  const frames = calls.filter((c) => c.bin === "/usr/bin/blender");
  assert.equal(frames.length, 8);
  assert.equal(frames[0].args[5], path.join(dir, "frame-0001.png"));
  assert.deepEqual(frames[4].args.slice(6), ["854", "480", "64", "18", "7"], "half way: half the spin and half the drift");
  const ff = calls.find((c) => c.bin === "ffmpeg")!;
  assert.equal(ff.args[ff.args.length - 1], path.join(dir, "turntable.mp4"));
  assert.match(fs.readFileSync(path.join(dir, "index.html"), "utf-8"), /<video src="turntable\.mp4"/);
  // Stopped after two frames: no more Blender runs, no film, and it says how far it got.
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "awen-f-"));
  const two = fakeRun();
  let done = 0;
  const stopped = await renderForgeFilm({ dir: dir2, blender: "b", frames: 8, brief: "x" }, { execFile: two.run, sceneScript: "s.py" }, { progress: (d) => { done = d; }, cancelled: () => done >= 2 });
  assert.equal(stopped.ok, false);
  assert.match(stopped.message, /Stopped after 2 of 8 frames/);
  assert.equal(two.calls.length, 2);
  for (const d of [dir, dir2]) fs.rmSync(d, { recursive: true, force: true });
});

test("whether a render path exists is looked up once a minute, not on every request", () => {
  // Explicit answers (tests, the roster gate's stand-ins) are never remembered.
  assert.equal(forgeRenderAvailable({ ffmpeg: false, blender: false }), false);
  assert.equal(forgeRenderAvailable({ ffmpeg: true, blender: false }), true);
  const t0 = Date.now();
  const first = forgeRenderAvailable(undefined, 1_000_000);
  for (let i = 0; i < 200; i++) assert.equal(forgeRenderAvailable(undefined, 1_000_000 + i), first);
  assert.ok(Date.now() - t0 < 1500, "two hundred asks cost one look");
});

test("the real Blender renders the real scene (skipped if Blender is missing)", async (t) => {
  // The test the first version lacked: its Blender path had never met a Blender,
  // and stopped dead on Ubuntu's own package for want of a denoiser.
  const blender = await findBlender();
  if (!blender) return t.skip("no Blender on this machine");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "awen-real-"));
  const out = path.join(dir, "tiny.png");
  const { execFile } = await import("node:child_process");
  await new Promise<void>((resolve, reject) => execFile(blender, blenderArgs(BLENDER_SCENE(), out, { width: 160, height: 90, samples: 4 }), { timeout: 180_000 }, (err) => (err ? reject(err) : resolve())));
  const png = fs.readFileSync(out);
  assert.equal(png.subarray(1, 4).toString("latin1"), "PNG");
  assert.ok(png.length > 2000, "a picture, not an empty file");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("forge_scene joins the roster only when a render path exists", () => {
  assert.equal(syncForgeSceneTool({ ffmpeg: false, blender: false }), false);
  assert.ok(!toolDefinitions.some((t) => t.name === "forge_scene"));
  assert.equal(syncForgeSceneTool({ ffmpeg: true, blender: false }), true);
  assert.ok(toolDefinitions.some((t) => t.name === "forge_scene"));
  assert.equal(syncForgeSceneTool({ ffmpeg: false, blender: true }), true);
  // Leave it off so the diet budget test is not poisoned by this file's order.
  assert.equal(syncForgeSceneTool({ ffmpeg: false, blender: false }), false);
});

test("forge_scene refuses a franchise through the tool", async () => {
  const out = await executeTool(
    "forge_scene",
    { brief: "the Death Star, full scale", engine: "soft" },
    ctx(),
  );
  assert.match(String(out), /Refused/);
  assert.match(String(out), /Star Wars/);
});

test("forge_scene raises a card for film and stops when declined", async () => {
  // CI runners often have no ffmpeg; stand in so the card path is reached
  // (without this, planForgeScene refuses before asking — correct on a bare box).
  setForgeSceneDepsForTests({ hasBin: async (b) => b === "ffmpeg" });
  let asked = false;
  try {
    const out = await executeTool(
      "forge_scene",
      { brief: "orbital forge workshop", engine: "soft", film: true, frames: 2, width: 32, height: 18 },
      ctx({
        requestApproval: async () => {
          asked = true;
          return false;
        },
      }),
    );
    assert.equal(asked, true);
    assert.match(String(out), /declined/i);
  } finally {
    setForgeSceneDepsForTests(null);
  }
});

test("softRenderForgeRing end-to-end with real ffmpeg produces a PNG (skipped if ffmpeg missing)", async (t) => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  try {
    await run("ffmpeg", ["-version"]);
  } catch {
    t.skip("ffmpeg not on PATH in this environment");
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "awen-soft-"));
  const r = await softRenderForgeRing(
    { outDir: dir, width: 96, height: 54, frames: 1, film: false, recipe: "forge-ring" },
    run,
  );
  assert.equal(r.stills.length, 1);
  const still = r.stills[0]!;
  assert.ok(fs.existsSync(still));
  const head = fs.readFileSync(still).subarray(0, 8);
  assert.deepEqual(head, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  fs.rmSync(dir, { recursive: true, force: true });
});
