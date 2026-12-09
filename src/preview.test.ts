import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { servePath, serveViewportFile } from "./preview.js";

/** A stand-in for the HUD's server with only the viewport's route on it. */
async function serving(files: Record<string, string>): Promise<{ get: (rel: string) => Promise<Response>; close: () => void }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-preview-test-"));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  const served = servePath(dir);
  assert.ok(served.ok);
  const token = new URL(served.url).pathname.split("/")[2];
  const app = express();
  app.get("/served/:token/*", serveViewportFile);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as AddressInfo).port;
  return { get: (rel) => fetch(`http://127.0.0.1:${port}/served/${token}/${rel}`), close: () => server.close() };
}

test("a page the claw serves to the viewport never runs as the HUD", async () => {
  const s = await serving({ "index.html": "<script>fetch('/api/approve')</script>", "pic.svg": "<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>" });
  try {
    for (const rel of ["index.html", "", "pic.svg", "missing.html"]) {
      const res = await s.get(rel);
      const csp = res.headers.get("content-security-policy") ?? "";
      // "sandbox" without allow-same-origin: an origin of its own, so no HUD
      // cookie, an Origin of "null", and no reach into the frame around it.
      assert.match(csp, /(^|;)\s*sandbox\b/, `${rel || "/"} is boxed`);
      assert.doesNotMatch(csp, /allow-same-origin/, `${rel || "/"} keeps no part of the HUD's origin`);
      assert.doesNotMatch(csp, /allow-top-navigation|allow-popups/, `${rel || "/"} cannot leave the box`);
      await res.arrayBuffer();
    }
    // The page still works as a site: with its own origin, fetching its own
    // files is cross-origin, so they are readable by anyone holding the token.
    const res = await s.get("index.html");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    await res.arrayBuffer();
  } finally {
    s.close();
  }
});

test("a link out of the served folder is not served", { skip: process.platform === "win32" }, async () => {
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "claw-preview-out-")), "private.txt");
  fs.writeFileSync(outside, "not for the page");
  const s = await serving({ "index.html": "<p>hello</p>" });
  try {
    const first = await s.get("index.html");
    await first.arrayBuffer();
    // Plant the link beside the page, as a downloaded site would carry it.
    const { withinServed } = await import("./preview.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-preview-link-"));
    fs.symlinkSync(outside, path.join(dir, "link.txt"));
    fs.writeFileSync(path.join(dir, "real.txt"), "x");
    assert.equal(withinServed(dir, path.join(dir, "link.txt")), false);
    assert.equal(withinServed(dir, path.join(dir, "real.txt")), true);
  } finally {
    s.close();
  }
});
