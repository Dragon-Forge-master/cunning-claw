import fs from "node:fs";
import { knownLocalModel } from "./local-model.js";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { daysTo, isOver, NOTICE_DAYS, retirementOf } from "./retirements.js";
import { config, DATA_DIR } from "./config.js";

export type BrainProvider = "anthropic" | "openai";

export type BrainSpec = {
  id: string;
  label: string;
  provider: BrainProvider;
  model: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  maxTokens?: number;
  /** $ per million tokens, so the picker can show what a choice costs. */
  price?: { in: number; out: number };
  /** One line on what this brain is for. */
  note?: string;
  /** Anthropic adaptive thinking. Off for cheap/heartbeat brains. */
  thinking?: boolean;
  baseUrl?: string;
  apiKeyEnv?: string;
  /** The model the config names, when its maker has shut it down and `model` is what follows it (retirements.ts). */
  movedFrom?: string;
};

export type BrainKind = "user" | "heartbeat";

const PIN_FILE = path.join(DATA_DIR, "brain-pin.json");

let pinId: string | null = loadPin();

function loadPin(): string | null {
  try {
    const raw = JSON.parse(fs.readFileSync(PIN_FILE, "utf-8"));
    return typeof raw?.id === "string" ? raw.id : null;
  } catch {
    return null;
  }
}

function savePin(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!pinId) {
    try { fs.unlinkSync(PIN_FILE); } catch { /* absent */ }
    return;
  }
  fs.writeFileSync(PIN_FILE, JSON.stringify({ id: pinId }, null, 2));
}

function normalize(raw: any, fallbackId: string): BrainSpec {
  const provider: BrainProvider = raw?.provider === "openai" ? "openai" : "anthropic";
  const id = String(raw?.id ?? fallbackId).toLowerCase().replace(/[^a-z0-9-]/g, "") || fallbackId;
  return {
    id,
    label: String(raw?.label ?? id),
    provider,
    model: String(raw?.model ?? (provider === "openai" ? "gpt-6-luna" : config.model)),
    effort: raw?.effort,
    maxTokens: typeof raw?.maxTokens === "number" ? raw.maxTokens : undefined,
    thinking: raw?.thinking,
    price: raw?.price,
    note: raw?.note,
    baseUrl: raw?.baseUrl,
    apiKeyEnv: raw?.apiKeyEnv,
  };
}

/** What the reply limit is called: OpenAI's own endpoint has replaced max_tokens, and nobody else has followed. */
export function capName(baseUrl: string): "max_tokens" | "max_completion_tokens" {
  return /^https:\/\/api\.openai\.com\//.test(`${baseUrl}/`) ? "max_completion_tokens" : "max_tokens";
}

/** From the day a model is shut down, its replacement in its place. The config file is the owner's and is not touched. */
export function handOver(spec: BrainSpec, now: Date = new Date()): BrainSpec {
  if (spec.provider !== "openai") return spec;
  const r = retirementOf(spec.model, spec.baseUrl);
  if (!r || !isOver(r, now)) return spec;
  return { ...spec, model: r.next, price: r.price, movedFrom: spec.model };
}

/** What the owner should know about their models' futures: at boot, in the doctor and, for a move, once on the HUD. */
export function brainNotices(brains: BrainSpec[] = catalog(), now: Date = new Date()): string[] {
  return brains.flatMap((b) => {
    if (b.movedFrom) return [movedNotice(b)];
    const r = b.provider === "openai" ? retirementOf(b.model, b.baseUrl) : null;
    return r && daysTo(r.on, now) <= NOTICE_DAYS
      ? [`The ${b.label} brain's model, ${b.model}, will be shut down on ${r.on}. I will move to ${r.next} that day; nothing needs doing.`]
      : [];
  });
}

export function movedNotice(b: BrainSpec): string {
  return `The ${b.label} brain's model, ${b.movedFrom}, has been shut down by its maker, so I am using ${b.model} instead. To choose another, change that brain in claw.config.json.`;
}

/** Catalog from config, or a single brain synthesised from the legacy keys. */
export function catalog(): BrainSpec[] {
  const listed = config.brains?.catalog;
  if (Array.isArray(listed) && listed.length) {
    const seen = new Set<string>();
    const out: BrainSpec[] = [];
    for (const row of listed) {
      const spec = handOver(normalize(row, "brain"));
      if (seen.has(spec.id)) continue;
      seen.add(spec.id);
      out.push(spec);
    }
    if (out.length) return out;
  }
  const provider: BrainProvider = config.brain?.provider === "openai" ? "openai" : "anthropic";
  return [handOver(normalize({
    id: "core",
    label: "Core",
    provider,
    model: provider === "openai" ? (config.brain?.openai?.model ?? "gpt-6-luna") : config.model,
    effort: config.effort,
    maxTokens: config.maxTokens,
    thinking: provider === "anthropic",
    baseUrl: config.brain?.openai?.baseUrl,
    apiKeyEnv: config.brain?.openai?.apiKeyEnv,
  }, "core"))];
}

export function getBrain(id: string): BrainSpec | undefined {
  const want = id.trim().toLowerCase();
  return catalog().find((b) => b.id === want || b.label.toLowerCase() === want);
}

export function defaultBrainId(): string {
  return config.brains?.default ?? catalog()[0]?.id ?? "core";
}

export function heartbeatBrainId(): string {
  return config.brains?.heartbeat ?? defaultBrainId();
}

export function fallbackIds(): string[] {
  return config.brains?.fallbacks ?? [];
}

export function pinnedBrainId(): string | null {
  return pinId && getBrain(pinId) ? pinId : null;
}

export function pinBrain(id: string | null): string {
  if (!id) {
    pinId = null;
    savePin();
    return "Brain pin cleared. Routing is automatic again.";
  }
  const spec = getBrain(id);
  if (!spec) {
    return `No brain named "${id}". Known: ${catalog().map((b) => b.id).join(", ")}.`;
  }
  pinId = spec.id;
  savePin();
  return `Pinned to ${describeBrain(spec)}. Heartbeat still uses ${heartbeatBrainId()}. Fallbacks will not fire while pinned.`;
}

/**
 * Loopback and private-range hosts are local runtimes (Ollama, llama.cpp,
 * LM Studio) that serve the OpenAI API with no auth. Lives here rather than in
 * openai-compat.ts because that module already imports from this one, and the
 * reverse direction would make the cycle.
 */
export function isLocalEndpoint(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const h = new URL(baseUrl).hostname.toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "::1" ||
      h.endsWith(".local") || /^192\.168\./.test(h) || /^10\./.test(h);
  } catch {
    return false;
  }
}

export function envLooksSet(name: string): boolean {
  const v = process.env[name]?.trim() ?? "";
  if (!v) return false;
  if (/your-?key|placeholder|changeme/i.test(v)) return false;
  if (v === "sk-ant-..." || v === "sk-or-..." || v === "sk-your-key-here") return false;
  if (/\.\.\.$/.test(v) && v.length < 24) return false;
  return true;
}

export function brainKeyEnv(spec: BrainSpec): string {
  return spec.provider === "openai" ? (spec.apiKeyEnv ?? "OPENAI_API_KEY") : "ANTHROPIC_API_KEY";
}

export function brainHasKey(spec: BrainSpec): boolean {
  if (spec.provider === "openai") {
    // A local runtime serves the same API with no auth, so it is ready
    // whenever it is reachable — reporting NO KEY would hide it from
    // pickBrain and make an offline setup silently unselectable.
    if (isLocalEndpoint(spec.baseUrl)) return true;
    return envLooksSet(brainKeyEnv(spec));
  }
  return envLooksSet(brainKeyEnv(spec));
}

export function openAiEndpoint(spec: BrainSpec): { baseUrl: string; model: string; apiKeyEnv: string } {
  const envUrl = process.env.OPENAI_BASE_URL?.trim();
  return {
    baseUrl: (spec.baseUrl || envUrl || "https://api.openai.com/v1").replace(/\/$/, ""),
    model: spec.model,
    apiKeyEnv: spec.apiKeyEnv ?? "OPENAI_API_KEY",
  };
}

function uniqueSpecs(ids: string[]): BrainSpec[] {
  const seen = new Set<string>();
  const out: BrainSpec[] = [];
  for (const id of ids) {
    const spec = getBrain(id);
    if (!spec || seen.has(spec.id)) continue;
    seen.add(spec.id);
    out.push(spec);
  }
  return out;
}

/**
 * Ordered brains for a turn.
 * Heartbeat ignores the conversation pin (OpenClaw heartbeatModel).
 * A user pin is strict — no silent fallback.
 */
export function brainChain(kind: BrainKind): BrainSpec[] {
  if (kind === "user" && pinnedBrainId()) {
    return uniqueSpecs([pinnedBrainId()!]);
  }
  const primary = kind === "heartbeat" ? heartbeatBrainId() : defaultBrainId();
  return uniqueSpecs([primary, ...fallbackIds(), defaultBrainId()]);
}

export function pickBrain(kind: BrainKind): BrainSpec {
  const chain = brainChain(kind);
  const ready = chain.filter(brainHasKey);
  if (ready.length) return ready[0];
  if (chain.length) return chain[0];
  return catalog()[0];
}

export function nextBrain(current: BrainSpec, kind: BrainKind): BrainSpec | null {
  if (kind === "user" && pinnedBrainId()) return null;
  const chain = brainChain(kind).filter(brainHasKey);
  const idx = chain.findIndex((b) => b.id === current.id);
  if (idx < 0) return chain[0] ?? null;
  return chain[idx + 1] ?? null;
}

export function isFailoverError(err: unknown): boolean {
  if (err instanceof Anthropic.RateLimitError) return true;
  if (err instanceof Anthropic.APIError) {
    const s = err.status ?? 0;
    return s === 401 || s === 403 || s === 408 || s === 429 || s >= 500;
  }
  if (err instanceof Error) {
    const m = err.message;
    if (/rate limit|overloaded|ECONNRESET|ETIMEDOUT|fetch failed|socket hang up/i.test(m)) return true;
    if (/^(Nothing answered at|Could not reach) /.test(m)) return true;
    if (/OpenAI-compatible API (401|402|403|408|429|5\d\d)/.test(m)) return true;
    if (/Missing \S+ for the OpenAI/.test(m)) return true;
    if (/authentication method|invalid.*api.?key/i.test(m)) return true;
  }
  return false;
}

/**
 * Google's free plan answered 429: a per-minute or daily allowance is spent.
 * The free key is the path the setup page offers people who have never seen
 * an API key, so "OpenAI-compatible API 429: RESOURCE_EXHAUSTED…" is the
 * wrong thing to show them — they need to know it is a limit, not a fault,
 * and when it comes back.
 */
export function isGoogleAllowanceSpent(err: unknown, spec: Pick<BrainSpec, "baseUrl"> | undefined): boolean {
  if (!spec?.baseUrl || !/generativelanguage\.googleapis\.com/.test(spec.baseUrl)) return false;
  const m = err instanceof Error ? err.message : String(err ?? "");
  return /API 429\b|RESOURCE_EXHAUSTED|exceeded your current quota/i.test(m);
}

/**
 * The provider refused because the account's credit cannot cover the request
 * (OpenRouter answers 402, sometimes as "Prompt tokens limit exceeded" when a
 * smaller request would still fit). Every brain on the same key fails the same
 * way, so this is the operator's to fix, and worth saying in plain words.
 */
export function isCreditExhausted(err: unknown): boolean {
  const m = err instanceof Error ? err.message : String(err ?? "");
  if (err instanceof Anthropic.APIError && err.status === 402) return true;
  return /API 402\b|insufficient (credits|balance|quota)|add more credits|credit balance is too low/i.test(m);
}

/**
 * The provider would not take an image in the request. Field report, 5 Dec
 * 2026: a window screenshot of the Claude desktop app went to Gemini through
 * OpenRouter and came back "Unable to process input image" (400). The base64
 * was sound, so nothing upstream could have caught it; the turn simply died,
 * mid-job. The image is the problem, not the brain or the request.
 */
export function isImageRejected(err: unknown): boolean {
  const m = err instanceof Error ? err.message : String(err ?? "");
  if (!/\b400\b|INVALID_ARGUMENT|invalid_request/i.test(m)) return false;
  return /(unable to process|could not process|failed to decode|invalid|unsupported|cannot read|could not read)[^.]{0,40}\bimage|image[^.]{0,40}\b(invalid|not supported|unsupported|could not be (processed|decoded)|too (large|small|big))/i.test(m);
}

/**
 * Should this error move the turn to another brain?
 *
 * isFailoverError covers what any brain can hit — rate limits, outages, a bad
 * key. A brain the ROUTER chose (the capable brain for a making job, the cheap
 * one for a trivial turn) earns one more: a refusal of the request itself —
 * 400, 404 "no endpoints", 422. The operator never asked for that brain, so a
 * shape it will not take is the router's mistake to absorb, not a dead turn
 * for the operator to read. A pinned or default brain keeps the old rule: a
 * 400 there is a real bug and should be seen, not papered over.
 */
export function shouldFailOver(err: unknown, routed: boolean): boolean {
  if (isFailoverError(err)) return true;
  if (!routed) return false;
  if (err instanceof Anthropic.APIError) return [400, 404, 422].includes(err.status ?? 0);
  const m = err instanceof Error ? err.message : String(err);
  return /OpenAI-compatible API (400|404|422)\b/.test(m);
}

/**
 * The model a brain will really use, for everything that shows or says it.
 * A cloud brain's is the one in the roster. An offline brain's is whichever
 * model the runtime has (src/local-model.ts), which may not be the one the
 * roster names — and a screen that names a model he is not using is a lie.
 */
export function shownModel(spec: BrainSpec): string {
  if (spec.provider !== "openai") return spec.model;
  const { baseUrl, model } = openAiEndpoint(spec);
  return isLocalEndpoint(baseUrl) ? knownLocalModel(baseUrl, model) : spec.model;
}

export function describeBrain(spec: BrainSpec): string {
  return `${spec.label} (${spec.provider} / ${shownModel(spec)})`;
}

export function catalogStatus() {
  const active = pickBrain("user");
  return {
    pin: pinnedBrainId(),
    default: defaultBrainId(),
    heartbeat: heartbeatBrainId(),
    fallbacks: fallbackIds(),
    active: {
      id: active.id,
      label: active.label,
      provider: active.provider,
      model: shownModel(active),
      ready: brainHasKey(active),
      source: pinnedBrainId() ? "pin" : "auto",
    },
    catalog: catalog().map((b) => ({
      id: b.id,
      label: b.label,
      provider: b.provider,
      model: shownModel(b),
      ready: brainHasKey(b),
      // The picker shows what a choice costs, so the expensive one is a
      // deliberate decision rather than the nearest button.
      price: b.price,
      note: b.note,
    })),
  };
}

export function formatCatalog(): string {
  const pin = pinnedBrainId();
  const lines = catalog().map((b) => {
    const tags = [
      b.id === defaultBrainId() ? "default" : "",
      b.id === heartbeatBrainId() ? "heartbeat" : "",
      pin === b.id ? "PINNED" : "",
      brainHasKey(b) ? "key" : "NO KEY",
    ].filter(Boolean);
    return `- ${b.id}: ${describeBrain(b)} [${tags.join(", ")}]`;
  });
  return `Brains (same tools, different models):\n${lines.join("\n")}\n/brain <id> pins a conversation brain. /brain auto clears the pin. Heartbeat always uses ${heartbeatBrainId()}.`;
}

/** Intercept /brain commands so they never spend a model call. */
export function applyBrainCommand(text: string): string | null {
  const trimmed = text.trim();
  const m = /^\/brain(?:\s+(\S+))?$/i.exec(trimmed);
  if (!m) return null;
  const arg = (m[1] ?? "").toLowerCase();
  if (!arg || arg === "list" || arg === "status") return formatCatalog();
  if (arg === "auto" || arg === "clear" || arg === "off") return pinBrain(null);
  return pinBrain(arg);
}

export function bootBrainLines(): string[] {
  const pin = pinnedBrainId();
  const lines = catalog().map((b) => {
    const role = [
      b.id === pin ? "PINNED" : "",
      b.id === defaultBrainId() ? "default" : "",
      b.id === heartbeatBrainId() ? "heartbeat" : "",
    ].filter(Boolean).join("+") || "standby";
    return `  Brain ${b.id}: ${describeBrain(b)} — ${role} — ${brainHasKey(b) ? "key present" : "NO KEY"}`;
  });
  // A pin survives restarts, which is the point of it, and it overrides the
  // default and the routing: say so where the operator looks at boot. From
  // 9 to 25 Sept the live claw booted pinned to the cheapest brain while the
  // banner named another, and nothing anywhere said a pin was in force.
  for (const n of brainNotices()) lines.push(`  ⚠ ${n}`);
  if (pin) lines.unshift(`  Brain PIN in force: every turn uses ${pin} until /brain auto (or AUTO in the HUD picker)`);
  return lines;
}

/** The banner's brain field: the brain turns will actually use, and whether a pin chose it. */
export function bannerBrain(): string {
  const active = pickBrain("user");
  return `${active.id} · ${shownModel(active)}${pinnedBrainId() ? " (PINNED)" : ""}`;
}

// ---------------------------------------------------------------------------
// Back-compat shims used by older call sites / tests
// ---------------------------------------------------------------------------

export function activeProvider(): BrainProvider {
  return pickBrain("user").provider;
}

export function brainLabel(): string {
  return shownModel(pickBrain("user"));
}

export function brainReady(): boolean {
  return catalog().some(brainHasKey);
}

export function missingKeyHint(): string {
  const missing = catalog().filter((b) => !brainHasKey(b));
  if (!missing.length) return "A key is present but the provider refused it.";
  return missing.map((b) => `${b.id} needs ${brainKeyEnv(b)}`).join("; ") + ". Copy .env.example to .env.";
}

// ---------------------------------------------------------------------------
// Cost accounting. Other modules read this; the HUD is wired separately.
// ---------------------------------------------------------------------------

export type TokenUsage = { inputTokens: number; outputTokens: number };

export type TurnCost = {
  brainId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  usd: number;
  unpriced: boolean;
};

export type SessionSpend = {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  usd: number;
};

let lastCost: TurnCost | null = null;
let session: SessionSpend = { turns: 0, inputTokens: 0, outputTokens: 0, usd: 0 };

/** Longest prefix wins so `claude-haiku-4-5-20251001` hits `claude-haiku-4-5`. */
export function priceForModel(model: string): { inputPerMillion: number; outputPerMillion: number } | null {
  const table = config.pricing?.models ?? {};
  if (table[model]) return table[model];
  let best: string | null = null;
  for (const key of Object.keys(table)) {
    if (model.startsWith(key) && (!best || key.length > best.length)) best = key;
  }
  return best ? table[best] : null;
}

export function recordUsage(spec: BrainSpec, usage: TokenUsage): TurnCost {
  // The price lives with the brain. A separate lookup table drifts from the
  // roster — this one had Opus at $15/$75 against a real $5/$25, so every
  // figure shown to the operator was three times too high. The table stays as
  // a fallback for a brain added without a price.
  const price = spec.price
    ? { inputPerMillion: spec.price.in, outputPerMillion: spec.price.out }
    : priceForModel(spec.model);
  const inputUsd = price ? (usage.inputTokens / 1_000_000) * price.inputPerMillion : 0;
  const outputUsd = price ? (usage.outputTokens / 1_000_000) * price.outputPerMillion : 0;
  const cost: TurnCost = {
    brainId: spec.id,
    model: spec.model,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    usd: inputUsd + outputUsd,
    unpriced: !price,
  };
  lastCost = cost;
  session = {
    turns: session.turns + 1,
    inputTokens: session.inputTokens + usage.inputTokens,
    outputTokens: session.outputTokens + usage.outputTokens,
    usd: session.usd + cost.usd,
  };
  return cost;
}

export function lastTurnCost(): TurnCost | null {
  return lastCost;
}

export function sessionSpend(): SessionSpend {
  return { ...session };
}

export function formatCost(cost: TurnCost): string {
  const tokens = `${cost.inputTokens} in / ${cost.outputTokens} out`;
  if (cost.unpriced) {
    return `${cost.model}: ${tokens} (unpriced — add pricing.models in claw.config.json)`;
  }
  return `${cost.model}: ${tokens} · $${cost.usd.toFixed(4)}`;
}

export function resetSpendForTests(): void {
  lastCost = null;
  session = { turns: 0, inputTokens: 0, outputTokens: 0, usd: 0 };
}

/** @deprecated use openAiEndpoint(spec) */
export function openAiBrain() {
  const spec = catalog().find((b) => b.provider === "openai") ?? pickBrain("user");
  return openAiEndpoint(spec);
}
