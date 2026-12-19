/**
 * A cloud voice, for the operator who chooses one: ElevenLabs.
 *
 * Everything else the claw says is made on this machine (Piper, or the
 * system's own speech). This is the one voice that is not: the words he is
 * about to say are sent to ElevenLabs and the sound comes back. So it is never
 * on by default, the HUD says plainly when it is on, and nothing here decides
 * to use it — voice.ts asks, and only when the operator has both saved a key
 * and picked a voice.
 *
 * Facts below were read from ElevenLabs' API reference on 19 Dec 2026:
 *   - POST /v1/text-to-speech/{voice_id}/stream, header xi-api-key.
 *   - output_format pcm_24000 is signed 16-bit little-endian mono and is
 *     offered on every tier, the free one included (44.1 kHz PCM is not).
 *   - eleven_flash_v2_5 is the low-latency model; voice_settings.speed runs
 *     0.7 to 1.2.
 *   - The stock "default" voices are withdrawn on 31 Dec 2026, so there is no
 *     voice id safe to build in: the operator picks from their own list.
 *
 * A leaf: redact and nothing else. fetch is a parameter, so the tests stand a
 * server in for the real one.
 */
import { redact } from "./redact.js";

export const ELEVEN_KEY_ENV = "ELEVENLABS_API_KEY";
export const ELEVEN_MODEL = "eleven_flash_v2_5";
export const ELEVEN_RATE = 24000;
const API = "https://api.elevenlabs.io";

/**
 * One utterance, at most. The model takes far more, but every character is
 * paid for from the operator's credits, and a runaway reply read out in full
 * is a bill nobody chose. About five minutes of speech.
 */
export const ELEVEN_MAX_CHARS = 5000;

/** A voice id goes into a URL path: letters and digits only, as ElevenLabs issues them. */
export function validVoiceId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9]{10,40}$/.test(id);
}

/** The HUD's one speed number, held inside what ElevenLabs accepts. */
export function elevenSpeed(speed: number): number {
  const s = Number.isFinite(speed) ? speed : 1;
  return Math.round(Math.min(1.2, Math.max(0.7, s)) * 100) / 100;
}

export function elevenRequest(opts: { key: string; voiceId: string; text: string; speed?: number; model?: string }): {
  url: string;
  init: { method: "POST"; headers: Record<string, string>; body: string };
} {
  if (!validVoiceId(opts.voiceId)) throw new Error("That is not an ElevenLabs voice id.");
  // The last check before words leave the machine: a key or token that found
  // its way into a reply is not read to a third party.
  const text = redact(opts.text).slice(0, ELEVEN_MAX_CHARS);
  return {
    url: `${API}/v1/text-to-speech/${opts.voiceId}/stream?output_format=pcm_${ELEVEN_RATE}`,
    init: {
      method: "POST",
      headers: { "xi-api-key": opts.key, "Content-Type": "application/json", Accept: "audio/pcm" },
      body: JSON.stringify({
        text,
        model_id: opts.model || ELEVEN_MODEL,
        voice_settings: { speed: elevenSpeed(opts.speed ?? 1) },
      }),
    },
  };
}

/**
 * ElevenLabs' refusal in the operator's terms. Two body shapes are live: the
 * current {detail:{code,message}} and the older {detail:{status,message}}.
 */
export function elevenFault(status: number, body: string): string {
  let code = "";
  try {
    const d = JSON.parse(body)?.detail;
    code = String((d && typeof d === "object" ? d.code ?? d.status : "") ?? "");
  } catch { /* not JSON: the status alone decides */ }
  if (status === 401 || /invalid_api_key|missing_api_key/.test(code)) return "ElevenLabs did not accept the key. Check it on the Keys page.";
  if (status === 402 || /insufficient_credits|quota_exceeded/.test(code)) return "The ElevenLabs account is out of credits.";
  if (status === 429) return "ElevenLabs is rate-limiting this account just now.";
  if (status === 404 || /voice_not_found/.test(code)) return "ElevenLabs does not have that voice any more. Pick another from the voice menu.";
  if (status === 403) return "This ElevenLabs plan cannot use that voice through the API. Pick another from the voice menu.";
  return `ElevenLabs answered ${status}.`;
}

type FetchLike = (url: string, init?: any) => Promise<Response>;

/**
 * The sound, as it arrives: raw s16le mono at ELEVEN_RATE. Throws before the
 * first chunk if ElevenLabs refuses, so the caller can still speak locally.
 */
export async function* streamEleven(
  opts: { key: string; voiceId: string; text: string; speed?: number; model?: string; signal?: AbortSignal },
  fetchFn: FetchLike = fetch,
): AsyncGenerator<Buffer> {
  const { url, init } = elevenRequest(opts);
  let res: Response;
  try {
    res = await fetchFn(url, { ...init, signal: opts.signal });
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    throw new Error("ElevenLabs could not be reached. Check the network connection.");
  }
  if (!res.ok) throw new Error(elevenFault(res.status, await res.text().catch(() => "")));
  if (!res.body) throw new Error("ElevenLabs sent no sound.");
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value?.length) yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    }
  } finally {
    try { await reader.cancel(); } catch { /* already closed */ }
  }
}

export interface CloudVoice { id: string; name: string }

/** A name is ElevenLabs' or another customer's text, shown in a menu: plain characters, short. */
function plainName(raw: unknown): string {
  return String(raw ?? "").replace(/[^\p{L}\p{N} .,'&()-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 48);
}

/** The voices this account can speak with — its own list, first hundred. */
export async function listElevenVoices(key: string, fetchFn: FetchLike = fetch, signal?: AbortSignal): Promise<CloudVoice[]> {
  let res: Response;
  try {
    res = await fetchFn(`${API}/v2/voices?page_size=100`, { headers: { "xi-api-key": key }, signal });
  } catch {
    throw new Error("ElevenLabs could not be reached. Check the network connection.");
  }
  if (!res.ok) throw new Error(elevenFault(res.status, await res.text().catch(() => "")));
  const data = (await res.json().catch(() => ({}))) as { voices?: unknown };
  const out: CloudVoice[] = [];
  for (const v of Array.isArray(data.voices) ? data.voices : []) {
    const id = (v as any)?.voice_id;
    const name = plainName((v as any)?.name);
    if (validVoiceId(id) && name) out.push({ id, name });
  }
  return out;
}
