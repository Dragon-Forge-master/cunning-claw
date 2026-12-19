import fs from "node:fs";
import path from "node:path";
import { ROOT } from "./config.js";

export type LandscapeSystem = {
  id: string;
  name: string;
  url: string;
  class: string;
  take: string;
  refuse: string;
};

export type Landscape = {
  updated: string;
  note: string;
  systems: LandscapeSystem[];
};

/**
 * The field map is reading matter, and the status poll carries its date and
 * count. It must never be the reason the poll fails: on 19 Dec an installed
 * claw (Windows, v0.7.1) threw ENOENT here on every /api/status, because the
 * bundle shipped no docs/ folder — the request hung, and the HUD's telemetry,
 * brain picker and ears line never filled in. The bundle carries the file now
 * (scripts/bundle.mjs TRACKED_FILES); this is the second lock: a missing or
 * damaged map is an empty map.
 */
const FIELD_MAP = path.join(ROOT, "docs", "landscape.json");

export function loadLandscape(file: string = FIELD_MAP): Landscape {
  const empty: Landscape = { updated: "", note: "", systems: [] };
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (!data || typeof data !== "object" || !Array.isArray(data.systems)) return empty;
    return { updated: String(data.updated ?? ""), note: String(data.note ?? ""), systems: data.systems };
  } catch {
    return empty;
  }
}

export function landscapeSummary(): string {
  const data = loadLandscape();
  if (!data.systems.length) return "The field map is not in this install.";
  const lines = [
    `Field map updated ${data.updated}. ${data.systems.length} systems tracked.`,
    data.note,
    ...data.systems.map((s) => `- ${s.name} [${s.class}] — take: ${s.take}`),
  ];
  return lines.join("\n");
}
