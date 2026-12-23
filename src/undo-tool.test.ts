import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { executeTool, syncUndoTool, toolDefinitions, undoStore } from "./tools.js";
import { isSensitivePath } from "./paths.js";
import { ownSecrets } from "./sandbox.js";
import { DATA_DIR } from "./config.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-undo-tool-"));

function ctx(answer = true) {
  const cards: { summary: string; detail: string }[] = [];
  const events: { event: string; data: any }[] = [];
  return {
    cards, events,
    emit: (event: string, data: any) => { events.push({ event, data }); },
    requestApproval: async (summary: string, detail: string) => { cards.push({ summary, detail }); return answer; },
  } as any;
}

test("undo_change is offered once there is something to undo, and not before", () => {
  const there = () => toolDefinitions.some((t) => t.name === "undo_change");
  syncUndoTool(false);
  assert.equal(there(), false);
  syncUndoTool(true); syncUndoTool(true);
  assert.equal(toolDefinitions.filter((t) => t.name === "undo_change").length, 1);
  syncUndoTool();
});

test("a write and an edit each offer an undo, and the undo card shows what goes back", async () => {
  const file = path.join(dir, "quote.txt");
  fs.writeFileSync(file, "Respray: 400\nVAT: 80\n");
  const c = ctx();
  await executeTool("write_file", { path: file, content: "Respray: 4000\nVAT: 80\n" }, c);
  await executeTool("edit_file", { path: file, oldString: "VAT: 80", newString: "VAT: 800" }, c);
  const [wrote, edited] = c.events.filter((e: any) => e.event === "file_change").map((e: any) => e.data.undoId);
  assert.ok(wrote && edited && wrote !== edited);

  const listed = String(await executeTool("undo_change", {}, c));
  assert.ok(listed.indexOf(edited) < listed.indexOf(wrote), "newest first");
  assert.ok(!listed.includes("4000"), "the list names files, never what is in them");

  c.cards.length = 0;
  assert.match(String(await executeTool("undo_change", { id: edited }, c)), /Put quote\.txt back/);
  assert.equal(c.cards.length, 1, "the temp folder is a free-write zone, and an undo still asks");
  assert.match(c.cards[0].detail, /- VAT: 800\n\+ VAT: 80/);
  assert.equal(fs.readFileSync(file, "utf-8"), "Respray: 4000\nVAT: 80\n");
  assert.ok(c.events.some((e: any) => e.event === "file_undone"));
});

test("a declined undo changes nothing and keeps the offer", async () => {
  const file = path.join(dir, "b.txt");
  const c = ctx(false);
  await executeTool("write_file", { path: file, content: "x" }, c);
  const id = c.events.find((e: any) => e.event === "file_change").data.undoId;
  assert.match(String(await executeTool("undo_change", { id }, c)), /declined/);
  assert.equal(fs.readFileSync(file, "utf-8"), "x");
  assert.ok(undoStore.list().some((e) => e.id === id));
});

test("the kept copies are out of reach of his file tools and of boxed commands", () => {
  assert.equal(isSensitivePath(path.join(DATA_DIR, "undo", "index.json")), true);
  assert.ok(ownSecrets().includes(path.join(DATA_DIR, "undo")));
});
