/**
 * Which offline model to use: the one the config names if the machine has it,
 * otherwise one the machine does have.
 *
 * The roster names llama3.2:latest because setup tells the operator to pull
 * it. But people pull what they have read about — on 19 Dec the operator had
 * Gemma and not llama3.2 — and the claw then asked Ollama for a model that was
 * not there and failed every turn with a 404, on the one brain that was meant
 * to "just work" offline. The runtime knows what it has; ask it.
 *
 * A leaf: fetch is a parameter. The list is kept for half a minute so a turn
 * of twenty brain calls asks once.
 */

type FetchLike = (url: string, init?: any) => Promise<Response>;

/** "llama3.2" and "llama3.2:latest" are the same model to Ollama. */
const bare = (name: string) => name.trim().toLowerCase().replace(/:latest$/, "");

/** Embedding models answer /chat/completions with an error; never choose one to talk with. */
const NOT_FOR_CHAT = /embed|bge-|minilm|rerank|whisper|clip/i;

/**
 * Ollama lists its cloud models beside the ones on the disc ("gpt-oss:120b-cloud"),
 * newest first, so one tried this morning came top. They run on somebody
 * else's computer: this brain is the one that says nothing leaves the machine,
 * so it never picks one by itself. Naming one in the config is a choice.
 */
const RUNS_ELSEWHERE = /[:-]cloud$/i;

/**
 * The model to ask for. The configured one wins whenever the machine has it
 * (or when the machine will not say what it has); otherwise the first chat
 * model in the runtime's own order.
 */
export function pickLocalModel(wanted: string, installed: string[]): string {
  if (!installed.length) return wanted;
  const hit = installed.find((m) => bare(m) === bare(wanted));
  if (hit) return hit;
  return installed.find((m) => !NOT_FOR_CHAT.test(m) && !RUNS_ELSEWHERE.test(m)) ?? wanted;
}

const cache = new Map<string, { at: number; models: string[] }>();
const KEEP_MS = 30_000;
/** "Nothing there" is believed only briefly: the operator is told to start it, and does. */
const KEEP_EMPTY_MS = 2_000;
const isFresh = (kept: { at: number; models: string[] } | undefined, now: number) =>
  !!kept && now - kept.at < (kept.models.length ? KEEP_MS : KEEP_EMPTY_MS);

/** What the runtime at `baseUrl` (…/v1) has installed; empty if it will not say. */
export async function installedModels(baseUrl: string, fetchFn: FetchLike = fetch, now: () => number = Date.now): Promise<string[]> {
  const kept = cache.get(baseUrl);
  if (kept && isFresh(kept, now())) return kept.models;
  let models: string[] = [];
  try {
    const res = await fetchFn(`${baseUrl.replace(/\/+$/, "")}/models`, { signal: AbortSignal.timeout(2500) });
    if (res.ok) {
      const data = (await res.json()) as { data?: { id?: unknown }[] };
      models = (Array.isArray(data?.data) ? data.data : [])
        .map((m) => (typeof m?.id === "string" ? m.id : ""))
        .filter((id) => /^[\w.:/@-]{1,120}$/.test(id));
    }
  } catch { /* not running, or not an OpenAI-shaped runtime: the configured name stands */ }
  cache.set(baseUrl, { at: now(), models });
  return models;
}

const inFlight = new Set<string>();

/**
 * The model that will be used, as far as is known without waiting: for the
 * glass, which shows a brain's model in a dozen places and cannot await any
 * of them. Before this, the picker and telemetry went on showing the name in
 * the config (llama3.2:latest) while every turn ran on the model that was
 * actually installed — so on 19 Dec the operator, looking at the HUD,
 * reasonably concluded it was "not looking for Gemma". Asking refreshes the
 * list in the background when it is stale, so the next look is right.
 */
export function knownLocalModel(baseUrl: string, wanted: string, fetchFn: FetchLike = fetch, now: () => number = Date.now): string {
  const kept = cache.get(baseUrl);
  if (!isFresh(kept, now()) && !inFlight.has(baseUrl)) {
    inFlight.add(baseUrl);
    void installedModels(baseUrl, fetchFn, now).catch(() => []).finally(() => inFlight.delete(baseUrl));
  }
  return kept ? pickLocalModel(wanted, kept.models) : wanted;
}

export async function resolveLocalModel(baseUrl: string, wanted: string, fetchFn: FetchLike = fetch): Promise<string> {
  return pickLocalModel(wanted, await installedModels(baseUrl, fetchFn));
}

export function forgetLocalModelsForTests(): void {
  cache.clear();
  inFlight.clear();
}
