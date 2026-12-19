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
