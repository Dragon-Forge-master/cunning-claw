/**
 * Models their makers have said they will switch off, and what follows each.
 *
 * On 1 December 2026 Google shut down the model behind the "Pro" brain, one
 * of those trusted to read email, and nothing here noticed for three weeks.
 * An install keeps its own claw.config.json, so a new version cannot fix the
 * name for it. So the dates are here: before one, the doctor and the boot
 * lines say what is coming; from the day itself the claw uses the replacement
 * and says so once. The owner's file is never edited.
 *
 * Only on the maker's own address or OpenRouter: anywhere else the same name
 * is somebody else's server, and theirs to run.
 *
 * Dates from the makers' own deprecation pages, read 23 Dec 2026. A maker can
 * give notice after this ships; a model not listed here is not a promise.
 * A leaf.
 */

export interface Retirement {
  model: string;
  /** The first day it can no longer be relied on, UTC. */
  on: string;
  next: string;
  /** Dollars per million tokens for `next`. */
  price: { in: number; out: number };
}

const FLASH_LITE = { next: "gemini-3.5-flash-lite", price: { in: 0.3, out: 2.5 } };
const LUNA = { next: "gpt-6-luna", price: { in: 0.1, out: 0.5 } };

export const RETIREMENTS: readonly Retirement[] = [
  // aistudio.google.com/docs/deprecations
  { model: "gemini-2.0-flash", on: "2026-06-01", ...FLASH_LITE },
  { model: "gemini-2.0-flash-lite", on: "2026-06-01", ...FLASH_LITE },
  { model: "gemini-2.5-flash", on: "2026-12-01", ...FLASH_LITE },
  // Google names 3.8 Flash; that is already the Flash brain, and Pro is pinned for more care.
  { model: "gemini-2.5-pro", on: "2026-12-01", next: "gemini-4-hydrogen", price: { in: 1.5, out: 7.5 } },
  { model: "gemini-3.1-flash-lite", on: "2027-05-07", ...FLASH_LITE },
  // developers.openai.com/api/docs/deprecations
  { model: "gpt-4.1-nano", on: "2026-10-23", ...LUNA },
  { model: "gpt-4o-mini", on: "2027-01-14", ...LUNA },
  { model: "gpt-4.1-mini", on: "2027-01-14", ...LUNA },
];

/** github.com/nodejs/release: the last day each line gets security fixes. */
export const NODE_ENDS: Readonly<Record<number, string>> = { 22: "2027-04-30", 24: "2028-04-30", 26: "2029-04-30" };

const MAKERS = /^https:\/\/(?:openrouter\.ai|api\.openai\.com|generativelanguage\.googleapis\.com)\//;

/** "google/gemini-2.5-pro" is the same model as "gemini-2.5-pro"; the prefix goes back on whatever follows. */
export function retirementOf(model: string, baseUrl: string | undefined): Retirement | null {
  if (!MAKERS.test(`${baseUrl ?? ""}/`)) return null;
  const [, prefix, bare] = /^((?:google|openai)\/)?(.+)$/.exec(model) ?? [];
  const r = RETIREMENTS.find((x) => x.model === bare);
  return r ? { ...r, model, next: `${prefix ?? ""}${r.next}` } : null;
}

const day = (d: Date): string => d.toISOString().slice(0, 10);

export function isOver(r: Pick<Retirement, "on">, now: Date): boolean {
  return day(now) >= r.on;
}

/** Whole days until `on`; none or fewer means it has come. */
export function daysTo(on: string, now: Date): number {
  return Math.ceil((Date.parse(`${on}T00:00:00Z`) - now.getTime()) / 86_400_000);
}

/** How far ahead is worth saying. */
export const NOTICE_DAYS = 60;

export function nodeWarning(major: number, now: Date): string | null {
  const ends = NODE_ENDS[major];
  if (!ends) return null;
  const left = daysTo(ends, now);
  if (left > NOTICE_DAYS) return null;
  return left <= 0
    ? `Node ${major} stopped getting security fixes on ${ends}. Install the newest even-numbered Node from https://nodejs.org`
    : `Node ${major} stops getting security fixes on ${ends}. Install the newest even-numbered Node from https://nodejs.org before then`;
}
