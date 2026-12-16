import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  blenderScript,
  findBlender,
  planForgeScene,
  refusedBrief,
  renderForgeRingPpm,
  resolveRecipe,
  runForgeScene,
  sceneDirName,
  softRenderForgeRing,
  writeGallery,
} from "./awen.js";
import { toolDefinitions, executeTool, setForgeSceneDepsForTests, syncForgeSceneTool, type ToolContext } from "./tools.js";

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

test("the Blender script is original geometry and writes a still path", () => {
  const s = blenderScript("/tmp/scene", 12, true);
  assert.match(s, /primitive_torus_add/);
  assert.match(s, /ReactorSpark/);
  assert.match(s, /AnvilModule/);
  assert.doesNotMatch(s, /death.?star|halo|enterprise/i);
  assert.match(s, /still\.png/);
});

test("findBlender returns null when nothing is installed", async () => {
  assert.equal(await findBlender(async () => false), null);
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
