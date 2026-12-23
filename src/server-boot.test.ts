import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ROOT } from "./config.js";

/**
 * The real server, started as a second process. Two things only a real start
 * shows, both found moving to Express 5 (23 Dec 2026), and neither failed any
 * test we had:
 *  - its sendFile answers 404 for any file whose full path has a dot-folder in
 *    it, and an AppImage runs from /tmp/.mount_…, so the HUD would have been a
 *    "Not Found" page for everyone who downloaded one;
 *  - its listen() calls the "we are up" callback for a failed listen too, so a
 *    second copy would have written a new HUD key over the running claw's.
 */

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

const exited = (p: ChildProcess) =>
  new Promise<void>((r) => (p.exitCode !== null || p.signalCode !== null ? r() : p.once("exit", () => r())));

test("the pages open from an install under a dot-folder, and a second copy leaves the running claw's HUD key alone", { timeout: 90_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-boot-"));
  const root = path.join(dir, ".mount_claw", "app");
  const data = path.join(dir, "data");
  fs.mkdirSync(root, { recursive: true });
  for (const f of ["public", "workspace", "package.json"]) fs.cpSync(path.join(ROOT, f), path.join(root, f), { recursive: true });
  const port = await freePort();
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "claw.config.json"), "utf-8"));
  cfg.server.port = port;
  cfg.pocket.relay.enabled = false;
  fs.writeFileSync(path.join(root, "claw.config.json"), JSON.stringify(cfg));

  const running: ChildProcess[] = [];
  const start = () => {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, HOME: dir, CLAW_ROOT: root, CLAW_HOME: root, CLAW_DATA_DIR: data,
      CLAW_CONFIG: path.join(root, "claw.config.json"), CLAW_TOKEN: "synthetic-boot-test-token-0000000000",
    };
    // node itself, not npx: stopping npx leaves the server it started running.
    const p = spawn(process.execPath, ["--import", "tsx", path.join(ROOT, "src", "server.ts")], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout!.on("data", (c) => { out += c; });
    p.stderr!.on("data", (c) => { out += c; });
    running.push(p);
    return { p, out: () => out };
  };

  try {
    const first = start();
    const keyFile = path.join(data, "hud-key");
    const by = Date.now() + 40_000;
    while (!fs.existsSync(keyFile) && Date.now() < by && first.p.exitCode === null) await new Promise((r) => setTimeout(r, 100));
    assert.ok(fs.existsSync(keyFile), `the claw did not come up:\n${first.out().slice(-2000)}`);
    const key = fs.readFileSync(keyFile, "utf-8");

    const headers = { Cookie: "" };
    const base = `http://127.0.0.1:${port}`;
    const letIn = await fetch(`${base}/welcome?key=${key.trim()}`, { redirect: "manual" });
    headers.Cookie = (letIn.headers.get("set-cookie") ?? "").split(";")[0];
    assert.ok(headers.Cookie, "the key lets a browser in");
    for (const page of ["/welcome", "/?hud", "/board", "/docs", "/keys"]) {
      const res = await fetch(base + page, { headers });
      assert.equal(res.status, 200, `${page} opens`);
      assert.match(await res.text(), /<!doctype html>/i, `${page} is a page`);
    }

    // Read now, not above: the key is one-time, and letting a browser in made a new one.
    const inForce = fs.readFileSync(keyFile, "utf-8");
    const second = start();
    await exited(second.p);
    assert.match(second.out(), /already running on this computer/, "the second copy says why it stopped");
    assert.equal(fs.readFileSync(keyFile, "utf-8"), inForce, "the running claw's key is untouched");
  } finally {
    for (const p of running) if (p.exitCode === null) p.kill("SIGKILL");
    await Promise.all(running.map(exited));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
