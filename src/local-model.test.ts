import test from "node:test";
import assert from "node:assert/strict";
import { forgetLocalModelsForTests, installedModels, pickLocalModel } from "./local-model.js";

test("the configured model wins when the machine has it, with or without :latest", () => {
  assert.equal(pickLocalModel("llama3.2:latest", ["gemma4:latest", "llama3.2:latest"]), "llama3.2:latest");
  assert.equal(pickLocalModel("llama3.2", ["llama3.2:latest"]), "llama3.2:latest");
  assert.equal(pickLocalModel("Llama3.2:latest", ["llama3.2"]), "llama3.2");
});

test("otherwise the first model the machine has that can hold a conversation", () => {
  assert.equal(pickLocalModel("llama3.2:latest", ["gemma4:latest", "qwen3:8b"]), "gemma4:latest");
  assert.equal(pickLocalModel("llama3.2:latest", ["nomic-embed-text:latest", "bge-m3", "gemma4:12b"]), "gemma4:12b", "an embedding model is never chosen to talk with");
});

test("a runtime that will not say what it has leaves the configured name alone", () => {
  assert.equal(pickLocalModel("llama3.2:latest", []), "llama3.2:latest");
  assert.equal(pickLocalModel("llama3.2:latest", ["nomic-embed-text"]), "llama3.2:latest");
});

test("the list is asked for once and kept briefly; a dead runtime or odd names give an empty list", async () => {
  forgetLocalModelsForTests();
  let calls = 0;
  let clock = 1000;
  const good = async () => { calls++; return new Response(JSON.stringify({ data: [{ id: "gemma4:latest" }, { id: "bad name; rm -rf" }, { id: 7 }] })); };
  assert.deepEqual(await installedModels("http://127.0.0.1:1/v1", good as any, () => clock), ["gemma4:latest"]);
  assert.deepEqual(await installedModels("http://127.0.0.1:1/v1", good as any, () => clock + 5000), ["gemma4:latest"]);
  assert.equal(calls, 1);
  await installedModels("http://127.0.0.1:1/v1", good as any, () => clock + 40_000);
  assert.equal(calls, 2, "asked again once the half minute is up: a model pulled meanwhile is found");
  assert.deepEqual(await installedModels("http://127.0.0.1:2/v1", (async () => { throw new Error("ECONNREFUSED"); }) as any, () => clock), []);
});

test("the glass is told the model actually in use, without waiting, and catches up by itself", async () => {
  // Found 19 Dec: every turn ran on gemma4:12b while the picker and telemetry
  // still read llama3.2:latest, so the operator took it for "not looking for Gemma".
  forgetLocalModelsForTests();
  const { knownLocalModel } = await import("./local-model.js");
  let calls = 0;
  const ollama = (async () => { calls++; return new Response(JSON.stringify({ data: [{ id: "gemma4:12b" }] })); }) as any;
  const base = "http://127.0.0.1:9/v1";
  assert.equal(knownLocalModel(base, "llama3.2:latest", ollama), "llama3.2:latest", "nothing known yet: the configured name, and a look is started");
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(knownLocalModel(base, "llama3.2:latest", ollama), "gemma4:12b");
  assert.equal(calls, 1, "asked once, not once per place the name is shown");
});

test("a cloud model is never picked for the brain that says nothing leaves the machine", () => {
  assert.equal(pickLocalModel("llama3.2:latest", ["gpt-oss:120b-cloud", "gemma4:12b"]), "gemma4:12b");
  assert.equal(pickLocalModel("llama3.2:latest", ["qwen3:cloud"]), "llama3.2:latest");
  assert.equal(pickLocalModel("gpt-oss:120b-cloud", ["gpt-oss:120b-cloud", "gemma4:12b"]), "gpt-oss:120b-cloud", "named in the config, it is the owner's choice");
});

test("a runtime started a moment later is found at once, not after half a minute", async () => {
  forgetLocalModelsForTests();
  let up = false, clock = 1000;
  const f = (async () => { if (!up) throw new Error("ECONNREFUSED"); return new Response(JSON.stringify({ data: [{ id: "gemma4:12b" }] })); }) as any;
  assert.deepEqual(await installedModels("http://127.0.0.1:3/v1", f, () => clock), []);
  up = true; clock += 3000;
  assert.deepEqual(await installedModels("http://127.0.0.1:3/v1", f, () => clock), ["gemma4:12b"]);
});
