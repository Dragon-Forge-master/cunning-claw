import { fenceUntrusted } from "./browser-ax.js";

/**
 * The owner's calendar, read from the private address their calendar gives
 * out (Google: "Secret address in iCal format"; Outlook: "Publish a calendar";
 * Apple: a public calendar link). Reading only: nothing here can add, move or
 * delete anything, and no sign-in is held.
 *
 * The address is the key to the whole calendar, so it lives in .env like one
 * and is never put in a result or an error. An invitation is written by
 * whoever sent it, so what comes back is fenced and the tool is in
 * UNTRUSTED_TOOLS.
 *
 * It says when it could not read something. A missed appointment is worse
 * than an apology, so a repeat rule it does not know, a time zone it cannot
 * name or a calendar that did not answer is said in the reply, not skipped.
 */

export const CALENDAR_ENV = "CALENDAR_ICS_URL";
const MAX_BYTES = 8 * 1024 * 1024;
const CACHE_MS = 5 * 60_000;
export const MAX_DAYS = 31;

/** A clock reading with no zone: day number since 1970 and seconds into the day. */
interface Wall { day: number; sec: number }
interface When extends Wall { allDay: boolean; zone: string | null; strange?: string }
interface Raw { uid: string; start: When; end: When | null; duration: number | null; summary: string; location: string; rule: Record<string, string> | null; except: When[]; replaces: When | null; cancelled: boolean; extraDates: When[]; garbled: boolean }

export interface Entry { start: number; end: number; allDay: boolean; summary: string; location: string; calendar: string }
export interface Reading { entries: Entry[]; warnings: string[] }

const DAY = 86_400;

// ── Time ───────────────────────────────────────────────────────────────────

const formats = new Map<string, Intl.DateTimeFormat>();
function wallIn(ms: number, zone: string): Wall {
  let f = formats.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    formats.set(zone, f);
  }
  const p: Record<string, number> = {};
  for (const x of f.formatToParts(ms)) if (x.type !== "literal") p[x.type] = Number(x.value);
  return { day: Date.UTC(p.year, p.month - 1, p.day) / 86_400_000, sec: p.hour * 3600 + p.minute * 60 + p.second };
}

/** The moment a clock in `zone` reads this. In the hour the clocks skip, the time after the change. */
export function instant(w: Wall, zone: string): number {
  const asUtc = (w.day * DAY + w.sec) * 1000;
  const offset = (ms: number): number => { const at = wallIn(ms, zone); return (at.day * DAY + at.sec) * 1000 - Math.floor(ms / 1000) * 1000; };
  const before = offset(asUtc - DAY * 1000), after = offset(asUtc + DAY * 1000);
  // Before a change and after it are the only two candidates; the first that reads back right is it.
  for (const o of [before, after]) if (offset(asUtc - o) === o) return asUtc - o;
  return asUtc - before;
}

/** Outlook writes Windows' own names. The common ones; anything else is said to be unknown. */
const WINDOWS_ZONES: Record<string, string> = {
  "GMT Standard Time": "Europe/London", "Greenwich Standard Time": "Atlantic/Reykjavik", UTC: "UTC",
  "W. Europe Standard Time": "Europe/Berlin", "Romance Standard Time": "Europe/Paris", "Central Europe Standard Time": "Europe/Budapest",
  "Central European Standard Time": "Europe/Warsaw", "GTB Standard Time": "Europe/Bucharest", "FLE Standard Time": "Europe/Kiev",
  "Eastern Standard Time": "America/New_York", "Central Standard Time": "America/Chicago", "Mountain Standard Time": "America/Denver",
  "Pacific Standard Time": "America/Los_Angeles", "India Standard Time": "Asia/Kolkata", "AUS Eastern Standard Time": "Australia/Sydney",
  "China Standard Time": "Asia/Shanghai", "Tokyo Standard Time": "Asia/Tokyo", "Arabian Standard Time": "Asia/Dubai",
};

function knownZone(name: string): string | null {
  const z = WINDOWS_ZONES[name] ?? name;
  try { new Intl.DateTimeFormat("en", { timeZone: z }); return z; } catch { return null; }
}

// ── Reading the file ───────────────────────────────────────────────────────

interface Line { name: string; params: Record<string, string>; value: string }

function parseLine(l: string): Line | null {
  // The colon that ends the parameters is the first one outside quotes.
  let quoted = false, at = -1;
  for (let i = 0; i < l.length; i++) {
    if (l[i] === '"') quoted = !quoted;
    else if (l[i] === ":" && !quoted) { at = i; break; }
  }
  if (at < 0) return null;
  const [name, ...rest] = l.slice(0, at).split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/);
  const params: Record<string, string> = {};
  for (const r of rest) { const e = r.indexOf("="); if (e > 0) params[r.slice(0, e).toUpperCase()] = r.slice(e + 1).replace(/^"|"$/g, ""); }
  return { name: name.toUpperCase(), params, value: l.slice(at + 1) };
}

const words = (v: string): string => v.replace(/\\n/gi, " ").replace(/\\([,;\\])/g, "$1").replace(/\s+/g, " ").trim().slice(0, 200);

function parseWhen(l: Line, value = l.value): When | null {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(value.trim());
  if (!m) return null;
  const day = Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86_400_000;
  // Date.UTC turns the 45th of month 13 into a day next year. It is not a date.
  if (ymd(day).join() !== [+m[1], +m[2] - 1, +m[3]].join() || Number(m[4] ?? 0) > 23 || Number(m[5] ?? 0) > 59) return null;
  if (m[4] === undefined) return { day, sec: 0, allDay: true, zone: null };
  const sec = +m[4] * 3600 + +m[5] * 60 + +(m[6] ?? 0);
  if (m[7]) return { day, sec, allDay: false, zone: "UTC" };
  const named = l.params.TZID;
  if (!named) return { day, sec, allDay: false, zone: null };
  const zone = knownZone(named);
  return { day, sec, allDay: false, zone, ...(zone ? {} : { strange: named.slice(0, 60) }) };
}

function parseDuration(v: string): number | null {
  const m = /^([+-]?)P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v.trim());
  if (!m) return null;
  const n = (i: number) => Number(m[i] ?? 0);
  return (m[1] === "-" ? -1 : 1) * (n(2) * 7 * DAY + n(3) * DAY + n(4) * 3600 + n(5) * 60 + n(6));
}

/** `lost` is told of each event with no start that can be read: it cannot be placed on any day. */
export function parseIcs(text: string, lost: () => void = () => {}): Raw[] {
  const lines = text.replace(/\r\n?/g, "\n").replace(/\n[ \t]/g, "").split("\n");
  const out: Raw[] = [];
  let cur: Raw | null = null;
  let hasStart = false, inner = 0;
  for (const raw of lines) {
    const l = parseLine(raw);
    if (!l) continue;
    if (l.name === "BEGIN" && l.value === "VEVENT") {
      cur = { uid: "", start: { day: 0, sec: 0, allDay: false, zone: null }, end: null, duration: null, summary: "", location: "", rule: null, except: [], replaces: null, cancelled: false, extraDates: [], garbled: false };
      hasStart = false; inner = 0;
      continue;
    }
    if (!cur) continue;
    // An alarm inside the event has fields of the same names.
    if (l.name === "BEGIN") { inner++; continue; }
    if (l.name === "END" && l.value !== "VEVENT") { inner--; continue; }
    if (inner > 0) continue;
    switch (l.name) {
      case "END": if (hasStart) out.push(cur); else if (!cur.cancelled) lost(); cur = null; break;
      case "UID": cur.uid = l.value.trim(); break;
      case "DTSTART": { const w = parseWhen(l); if (w) { cur.start = w; hasStart = true; } break; }
      case "DTEND": cur.end = parseWhen(l); break;
      case "DURATION": cur.duration = parseDuration(l.value); break;
      case "SUMMARY": cur.summary = words(l.value); break;
      case "LOCATION": cur.location = words(l.value); break;
      case "STATUS": cur.cancelled = /^cancelled$/i.test(l.value.trim()); break;
      case "RRULE": cur.rule = Object.fromEntries(l.value.trim().toUpperCase().split(";").map((p) => p.split("=") as [string, string])); break;
      case "EXDATE": for (const v of l.value.split(",")) { const w = parseWhen(l, v); if (w) cur.except.push(w); else cur.garbled = true; } break;
      case "RDATE": // A PERIOD is a start and an end; the start is the date.
        for (const v of l.value.split(",")) { const w = parseWhen(l, v.split("/")[0]); if (w) cur.extraDates.push(w); else cur.garbled = true; } break;
      case "RECURRENCE-ID": cur.replaces = parseWhen(l); break;
    }
  }
  return out;
}

// ── Repeats ────────────────────────────────────────────────────────────────

const DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const dow = (day: number): number => (((day + 4) % 7) + 7) % 7;
const ymd = (day: number): [number, number, number] => { const d = new Date(day * 86_400_000); return [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()]; };
const dayOf = (y: number, m: number, d: number): number => Date.UTC(y, m, d) / 86_400_000;
const KNOWN = new Set(["FREQ", "INTERVAL", "COUNT", "UNTIL", "BYDAY", "BYMONTHDAY", "BYMONTH", "BYSETPOS", "WKST"]);

/**
 * The days a rule lands on, from the first to `last` inclusive. Null when the
 * rule says something this does not know: guessing would put an appointment
 * on the wrong day.
 */
export function repeatDays(rule: Record<string, string>, first: number, last: number, until: number | null): number[] | null {
  if (Object.keys(rule).some((k) => !KNOWN.has(k))) return null;
  const every = Math.max(1, Number(rule.INTERVAL ?? 1) || 1);
  const count = rule.COUNT ? Number(rule.COUNT) : Infinity;
  const by = (rule.BYDAY ?? "").split(",").filter(Boolean).map((x) => /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(x));
  if (by.some((x) => !x)) return null;
  const weekdays = by.map((x) => ({ nth: x![1] ? Number(x![1]) : 0, d: DAYS.indexOf(x![2]) }));
  const monthDays = (rule.BYMONTHDAY ?? "").split(",").filter(Boolean).map(Number);
  const months = (rule.BYMONTH ?? "").split(",").filter(Boolean).map((x) => Number(x) - 1);
  const setpos = (rule.BYSETPOS ?? "").split(",").filter(Boolean).map(Number);
  const [y0, m0, d0] = ymd(first);

  const inMonth = (y: number, m: number): number[] => {
    const one = dayOf(y, m, 1), len = dayOf(y, m + 1, 1) - one;
    let days = Array.from({ length: len }, (_, i) => one + i);
    if (monthDays.length) days = days.filter((d) => { const n = d - one + 1; return monthDays.includes(n) || monthDays.includes(n - len - 1); });
    if (weekdays.length) {
      days = days.filter((d) => weekdays.some((w) => {
        if (w.d !== dow(d)) return false;
        const n = d - one;
        return !w.nth || w.nth === Math.floor(n / 7) + 1 || w.nth === -(Math.floor((len - 1 - n) / 7) + 1);
      }));
    }
    if (!monthDays.length && !weekdays.length) days = days.filter((d) => d - one + 1 === d0);
    return setpos.length ? setpos.map((p) => days[p > 0 ? p - 1 : days.length + p]).filter((d) => d !== undefined).sort((a, b) => a - b) : days;
  };

  const period = (i: number): { days: number[]; from: number } | null => {
    switch (rule.FREQ) {
      case "DAILY": {
        const d = first + i * every;
        const [, m, n] = ymd(d);
        if (setpos.length || weekdays.some((w) => w.nth)) return null;
        const ok = (!weekdays.length || weekdays.some((w) => w.d === dow(d))) && (!months.length || months.includes(m)) && (!monthDays.length || monthDays.includes(n));
        return { days: ok ? [d] : [], from: d };
      }
      case "WEEKLY": {
        if (setpos.length || monthDays.length || weekdays.some((w) => w.nth)) return null;
        const wkst = Math.max(0, DAYS.indexOf(rule.WKST ?? "MO"));
        const week = first - ((dow(first) - wkst + 7) % 7) + i * every * 7;
        const on = weekdays.length ? weekdays.map((w) => w.d) : [dow(first)];
        const days = on.map((d) => week + ((d - wkst + 7) % 7)).sort((a, b) => a - b).filter((d) => !months.length || months.includes(ymd(d)[1]));
        return { days, from: week };
      }
      case "MONTHLY": {
        const m = m0 + i * every;
        const at = dayOf(y0, m, 1);
        return { days: months.length && !months.includes(ymd(at)[1]) ? [] : inMonth(y0, m), from: at };
      }
      case "YEARLY": {
        // "The 20th Monday of the year" counts across months; not one people make.
        if (weekdays.length && !months.length) return null;
        const y = y0 + i * every;
        return { days: (months.length ? [...months].sort((a, b) => a - b) : [m0]).flatMap((m) => inMonth(y, m)), from: dayOf(y, 0, 1) };
      }
      default: return null;
    }
  };

  const out: number[] = [];
  let n = 0;
  for (let i = 0; i < 40_000; i++) {
    const p = period(i);
    if (!p) return null;
    if (p.from > last || (until !== null && p.from > until)) break;
    for (const d of p.days) {
      if (d < first) continue;
      if (n >= count || (until !== null && d > until)) return out;
      n++;
      if (d <= last) out.push(d);
    }
    if (n >= count) break;
  }
  return out;
}

// ── One calendar, one stretch of days ──────────────────────────────────────

export function readCalendar(text: string, opts: { fromDay: number; days: number; zone: string; calendar?: string }): Reading {
  const { fromDay, days, zone } = opts;
  const winStart = instant({ day: fromDay, sec: 0 }, zone), winEnd = instant({ day: fromDay + days, sec: 0 }, zone);
  let lost = 0;
  const events = parseIcs(text, () => { lost++; });
  const entries: Entry[] = [];
  const warnings = new Set<string>();
  // An all-day event is a day on the owner's wall, wherever they are.
  const ms = (w: When, at: Wall = w): number => instant(at, w.allDay ? zone : w.zone ?? zone);
  const replaced = new Set(events.filter((e) => e.replaces).map((e) => `${e.uid}@${ms(e.replaces!)}`));

  for (const e of events) {
    if (e.cancelled) continue;
    const span = e.end
      ? e.start.allDay ? (e.end.day - e.start.day) * DAY : Math.max(0, (ms(e.end) - ms(e.start)) / 1000)
      : e.duration ?? (e.start.allDay ? DAY : 0);
    const add = (at: Wall, start = ms(e.start, at)): boolean => {
      // A day is not always 24 hours long, so an all-day event ends on a day, not after so many seconds.
      const end = e.start.allDay ? instant({ day: at.day + Math.max(1, Math.round(span / DAY)), sec: 0 }, zone) : start + span * 1000;
      if (start >= winEnd || (end <= winStart && !(end === start && start >= winStart))) return false;
      entries.push({ start, end, allDay: e.start.allDay, summary: e.summary || "(no title)", location: e.location, calendar: opts.calendar ?? "" });
      return true;
    };
    const strange = () => { if (e.start.strange) warnings.add(`"${e.summary}" is in a time zone I do not know (${e.start.strange}); its time is shown as written.`); };
    if (e.replaces) {
      if (add(e.start)) strange();
      continue;
    }
    if (e.garbled) warnings.add(`"${e.summary}" has a date I cannot read among its extra or skipped ones, so it may be missing here or shown by mistake.`);
    let until: number | null = null;
    if (e.rule?.UNTIL) {
      const u = parseWhen({ name: "UNTIL", params: {}, value: e.rule.UNTIL });
      if (u) {
        const at = u.zone === "UTC" && !e.start.allDay ? wallIn(ms(u), e.start.zone ?? zone) : u;
        // The last day counts only if the event's own time on it is not past the limit.
        until = !u.allDay && !e.start.allDay && e.start.sec > at.sec ? at.day - 1 : at.day;
      }
    }
    const reach = Math.ceil(span / DAY) + 2;
    // Extra dates (RDATE) can stand alone: some clinics' and schools' calendars list every date and give no rule.
    let on = e.rule ? repeatDays(e.rule, e.start.day, fromDay + days + 2, until) : [e.start.day];
    if (!on) {
      on = [e.start.day];
      if (ms(e.start) < winEnd) warnings.add(`"${e.summary}" repeats by a rule I cannot read, so it may be missing here. Check it in the calendar itself.`);
    }
    const skip = new Set(e.except.map((x) => ms(x.allDay && !e.start.allDay ? { ...e.start, day: x.day } : x)));
    const seen = new Set<number>();
    const once = (at: Wall, start: number) => {
      if (seen.has(start) || skip.has(start) || replaced.has(`${e.uid}@${start}`)) return;
      seen.add(start);
      if (add(at, start)) strange();
    };
    for (const day of on) if (day >= fromDay - reach) once({ day, sec: e.start.sec }, ms(e.start, { day, sec: e.start.sec }));
    // Each extra date is read in its own zone, which need not be the event's.
    for (const x of e.extraDates) once(x, x.allDay && !e.start.allDay ? ms(e.start, { ...e.start, day: x.day }) : ms(x));
  }
  entries.sort((a, b) => a.start - b.start || Number(b.allDay) - Number(a.allDay));
  const notes = [...warnings].slice(0, 5);
  if (lost) notes.unshift(`${lost} event${lost === 1 ? " has" : "s have"} no start date I can read, so I cannot say what day ${lost === 1 ? "it is" : "they are"} on.`);
  return { entries, warnings: notes };
}

// ── The tool ───────────────────────────────────────────────────────────────

export function calendarAddresses(env: Record<string, string | undefined> = process.env): string[] {
  return String(env[CALENDAR_ENV] ?? "").split(/\s+/).filter(Boolean).map((u) => u.replace(/^webcals?:\/\//i, "https://"));
}

/** For the Keys page: said before it is saved. */
export function refuseAddress(value: string): string | null {
  return calendarAddresses({ [CALENDAR_ENV]: value }).every((u) => /^https:\/\/[^/]+\/./i.test(u))
    ? null : "That is not a calendar address: it should start with https:// or webcal://. Copy the private iCal address from your calendar's settings.";
}

/** Said in our own words; anything else that is thrown is not repeated. */
class Unreadable extends Error {}

const cache = new Map<string, { at: number; text: string }>();
export function forgetCalendars(): void { cache.clear(); }

async function fetchIcs(url: string, fetchFn: typeof fetch, now: number): Promise<string> {
  const had = cache.get(url);
  if (had && now - had.at < CACHE_MS) return had.text;
  const res = await fetchFn(url, { signal: AbortSignal.timeout(20_000), headers: { Accept: "text/calendar" } });
  if (!res.ok) throw new Unreadable(res.status === 404 || res.status === 403 ? `it answered HTTP ${res.status}, so the private address has probably been reset` : `it answered HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_BYTES) throw new Unreadable("it is too big to read");
  if (!/^\uFEFF?\s*BEGIN:VCALENDAR/i.test(text)) throw new Unreadable("what is there is not a calendar: it may be the link to the web page, not the iCal address");
  cache.set(url, { at: now, text });
  return text;
}

export async function calendarTool(
  input: { from?: unknown; days?: unknown } | undefined,
  deps: { fetchFn?: typeof fetch; env?: Record<string, string | undefined>; now?: Date; zone?: string } = {},
): Promise<string> {
  const urls = calendarAddresses(deps.env);
  if (!urls.length) return `No calendar is connected. The operator can paste their calendar's private iCal address on the Keys page ("Calendar address").`;
  const zone = deps.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const now = deps.now ?? new Date();
  const from = String(input?.from ?? "").trim();
  const given = parseWhen({ name: "", params: {}, value: from.replace(/-/g, "") });
  if (from && !given?.allDay) return "calendar: from must be a date like 2027-01-04.";
  const fromDay = given?.day ?? wallIn(now.getTime(), zone).day;
  const days = Math.min(MAX_DAYS, Math.max(1, Math.floor(Number(input?.days ?? 7)) || 7));

  const all: Entry[] = [];
  /** About the calendars, in our words. */
  const notes: string[] = [];
  /** About events, quoting them: a stranger's words, so they stay inside the fence. */
  const doubts: string[] = [];
  let read = 0;
  for (const [i, url] of urls.entries()) {
    const calendar = urls.length > 1 ? `calendar ${i + 1}` : "";
    try {
      const got = readCalendar(await fetchIcs(url, deps.fetchFn ?? fetch, now.getTime()), { fromDay, days, zone, calendar });
      read++;
      all.push(...got.entries);
      doubts.push(...got.warnings);
    } catch (err: any) {
      const why = err?.name === "TimeoutError" ? "no answer in 20 seconds" : err?.cause?.code ?? (err instanceof Unreadable ? err.message : "it could not be reached");
      // Never the address: it opens the calendar to anyone who has it.
      notes.push(`${calendar || "The calendar"} could not be read (${String(why).replace(/https?:\/\/\S+/g, "its address")}).`);
    }
  }
  if (!read) return `${notes.join(" ")} Say so; do not say the days are free.`;

  all.sort((a, b) => a.start - b.start || Number(b.allDay) - Number(a.allDay));
  const dayName = new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "long", day: "numeric", month: "long", year: "numeric" });
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const lines: string[] = [];
  for (let d = fromDay; d < fromDay + days; d++) {
    const s = instant({ day: d, sec: 0 }, zone), t = instant({ day: d + 1, sec: 0 }, zone);
    const on = all.filter((e) => e.start < t && (e.end > s || e.start >= s));
    if (!on.length) continue;
    lines.push(dayName.format(s + 12 * 3_600_000));
    for (const e of on) {
      const time = e.allDay || (e.start <= s && e.end >= t) ? "all day"
        : `${e.start < s ? "…" : clock.format(e.start)}${e.end > e.start ? `–${e.end > t ? "…" : clock.format(e.end)}` : ""}`;
      lines.push(`  ${time}  ${e.summary}${e.location ? ` — ${e.location}` : ""}${e.calendar ? ` [${e.calendar}]` : ""}`);
    }
  }
  const span = `${dayName.format(instant({ day: fromDay, sec: 43_200 }, zone))}, ${days} day${days === 1 ? "" : "s"}, ${zone}`;
  const body = (lines.length ? lines.join("\n") : "Nothing in the calendar on these days.") +
    (doubts.length ? `\n\nNot certain:\n${doubts.map((d) => `- ${d}`).join("\n")}` : "");
  const said = [...notes, ...(doubts.length ? [`${doubts.length} thing${doubts.length === 1 ? "" : "s"} in the calendar could not be read fully; see "Not certain" in the block.`] : [])];
  return `${fenceUntrusted(`calendar: ${span}`, body)}${said.length ? `\n${said.join(" ")} Tell the operator.` : ""}`;
}
