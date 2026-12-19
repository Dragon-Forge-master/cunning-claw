import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { elevenFault, elevenRequest, elevenSpeed, listElevenVoices, streamEleven, validVoiceId, ELEVEN_MAX_CHARS } from "./voice-cloud.js";

const VOICE = "AbCdEfGhIjKlMnOpQrSt";
/** Built here so no key-shaped literal sits in the source. */
const fakeKey = () => "sk_" + "0123456789abcdef".repeat(3);

test("the request is the documented one: stream endpoint, key in xi-api-key, raw 24 kHz PCM", () => {
  const { url, init } = elevenRequest({ key: "k", voiceId: VOICE, text: "Good morning.", speed: 1.4 });
  assert.equal(url, `https://api.elevenlabs.io/v1/text-to-speech/${VOICE}/stream?output_format=pcm_24000`);
  assert.equal(init.headers["xi-api-key"], "k");
  const body = JSON.parse(init.body);
  assert.equal(body.text, "Good morning.");
  assert.equal(body.model_id, "eleven_flash_v2_5");
  assert.equal(body.voice_settings.speed, 1.2, "the HUD's 1.4 is held inside ElevenLabs' 0.7 to 1.2");
  assert.equal(elevenSpeed(0.5), 0.7);
});

test("a secret in what he was about to say is not read to a third party", () => {
  const { init } = elevenRequest({ key: "k", voiceId: VOICE, text: `Your key is ${fakeKey()}, sir.` });
  const text = JSON.parse(init.body).text as string;
  assert.ok(!text.includes(fakeKey()));
  assert.ok(text.includes("REDACTED"));
});

test("one utterance is capped, so a runaway reply is not a bill", () => {
  const { init } = elevenRequest({ key: "k", voiceId: VOICE, text: "word ".repeat(4000) });
  assert.equal(JSON.parse(init.body).text.length, ELEVEN_MAX_CHARS);
});

test("a voice id goes into a URL path, so only ElevenLabs' own shape is accepted", () => {
  assert.equal(validVoiceId(VOICE), true);
  for (const bad of ["", "abc", "../../v1/user", "AbCdEfGhIj?x=1", "AbCdEfGhIj/stream", 42, null]) {
    assert.equal(validVoiceId(bad), false, String(bad));
  }
  assert.throws(() => elevenRequest({ key: "k", voiceId: "../../v1/user", text: "hi" }));
});

test("refusals are told in the operator's terms, in both body shapes ElevenLabs uses", () => {
  assert.match(elevenFault(401, JSON.stringify({ detail: { type: "authentication_error", code: "invalid_api_key" } })), /Keys page/);
  assert.match(elevenFault(402, JSON.stringify({ detail: { code: "insufficient_credits" } })), /out of credits/);
  assert.match(elevenFault(401, JSON.stringify({ detail: { status: "quota_exceeded", message: "…" } })), /out of credits|Keys page/);
  assert.match(elevenFault(400, JSON.stringify({ detail: { status: "quota_exceeded" } })), /out of credits/);
  assert.match(elevenFault(429, "slow down"), /rate-limiting/);
  assert.match(elevenFault(500, "<html>"), /answered 500/);
});

/** A stand-in for api.elevenlabs.io. */
async function standIn(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const fetchFn = (url: string, init?: any) => fetch(url.replace("https://api.elevenlabs.io", base), init);
  return { fetchFn, close: () => server.close() };
}

test("the sound is handed over as it arrives, and a refusal throws before any of it", async () => {
  const srv = await standIn((req, res) => {
    if (req.headers["xi-api-key"] !== "good") {
      res.writeHead(401, { "Content-Type": "application/json" });
      return void res.end(JSON.stringify({ detail: { code: "invalid_api_key" } }));
    }
    res.writeHead(200, { "Content-Type": "audio/pcm" });
    res.write(Buffer.alloc(4800, 1));
    setTimeout(() => res.end(Buffer.alloc(4800, 2)), 30);
  });
  try {
    const got: Buffer[] = [];
    for await (const c of streamEleven({ key: "good", voiceId: VOICE, text: "hello" }, srv.fetchFn)) got.push(c);
    assert.equal(Buffer.concat(got).length, 9600);
    assert.ok(got.length >= 2, "two chunks, not one buffered whole");
    await assert.rejects(async () => {
      for await (const _ of streamEleven({ key: "bad", voiceId: VOICE, text: "hello" }, srv.fetchFn)) { /* none */ }
    }, /did not accept the key/);
  } finally {
    srv.close();
  }
});

test("the voice list is the account's own, with names cut down to plain text", async () => {
  const srv = await standIn((req, res) => {
    assert.ok(req.url!.startsWith("/v2/voices"));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ voices: [
      { voice_id: VOICE, name: "Eldrin <b>bold</b>" },
      { voice_id: "bad id", name: "Dropped" },
      { voice_id: "ZyXwVuTsRqPoNmLkJiHg", name: "" },
    ] }));
  });
  try {
    assert.deepEqual(await listElevenVoices("good", srv.fetchFn), [{ id: VOICE, name: "Eldrin bboldb" }]);
  } finally {
    srv.close();
  }
});
