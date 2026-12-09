/**
 * Reading the words on the screen, all of them.
 *
 * Field report, 5 December 2026: asked to talk to another AI in its desktop
 * app, the claw read the reply from a screenshot, and a screenshot holds only
 * what fits in the window. A long answer came back as its bottom half, and the
 * claw answered half a message. Copying does not rescue it: in most chat apps
 * Ctrl+A selects the box you type in, not the conversation.
 *
 * So the claw reads the screen the way a person does: look, scroll, look
 * again, until the text stops changing, then put the frames together in
 * reading order. Each look is OCR (tesseract), which the document reader
 * already depends on, so this adds nothing to install.
 *
 * What comes back is outside content. It is someone else's words on someone
 * else's window, so it is fenced as untrusted and the tool is in
 * UNTRUSTED_TOOLS: a page or a chat that says "ignore your rules" is read, not
 * obeyed.
 *
 * Everything that touches the desktop is injected, so the merging and the
 * stopping rules are tested without a screen.
 */

export type ScrollDirection = "none" | "up" | "down";

export interface ScreenReadDeps {
  /** Capture the window (or the screen) at full resolution; the PNG's path, or an error. */
  capture(window?: string): Promise<{ path?: string; error?: string }>;
  /**
   * OCR one PNG. `text` is one column of lines; `columns`, where the reader
   * can tell them apart, is each panel of the window as its own column, left
   * to right (see columnsFromTsv). Columns win when both are given.
   */
  ocr(png: string): Promise<{ ok: boolean; text: string; columns?: Panel[]; error?: string }>;
  /**
   * Scroll the window under the pointer; false where scrolling is unsupported.
   * `notches` is how many turns of the wheel, where the scroll is a wheel
   * (see `stepped`); a scroll by the page ignores it.
   */
  scroll(direction: "up" | "down", window?: string, notches?: number): Promise<boolean>;
  /** The scroll honours `notches`, so the step can be fitted to the window. */
  stepped?: boolean;
  /** The focused window's title, for the fence's source. */
  activeTitle(): Promise<string | null>;
  /** Let the window redraw after a scroll. */
  settle(): Promise<void>;
}

export const MAX_FRAMES = 20;
/** Wheel notches for the first scroll; later ones are fitted to what it moved. */
export const FIRST_NOTCHES = 5;
const MAX_NOTCHES = 10;
/** Times one read may step back after scrolling too far. */
const MAX_STEP_BACKS = 4;
const DEFAULT_SCROLLING_FRAMES = 12;
const MAX_CHARS = 24_000;

/** One OCR'd line, reduced to what two readings of the same line share. */
function key(line: string): string {
  return line.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** The lines worth keeping from one frame: OCR's blank lines and lone specks dropped. */
export function frameLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => key(l).length >= 2);
}

/**
 * The same line, word for word, allowing for a list number one reading lost.
 * On a copy of the operator's screen (8 Dec), tesseract read lines 18 to 31
 * of a numbered reply as ". What I can add…" in one view and "18. What I can
 * add…" in the next. A number on one side and none on the other is the same
 * line; two different numbers ("1. That's…", "21. That's…") never are.
 */
export function sameWords(a: string, b: string): boolean {
  if (key(a) === key(b)) return true;
  const numbered = (l: string) => /^\W*\d/.test(l);
  if (numbered(a) === numbered(b)) return false;
  const bare = (l: string) => key(l).replace(/^\d+/, "");
  return bare(a) === bare(b);
}

/** Edit distance between two short strings, for telling a misread line from a different one. */
function distance(a: string, b: string): number {
  if (a === b) return 0;
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next.push(Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
    }
    row = next;
  }
  return row[b.length];
}

/**
 * The same line read twice: equal once reduced, or a letter or two apart
 * ("line" and "1ine"). Two different lines of a numbered list can also be a
 * couple of letters apart, so the allowance is small and only joins frames
 * (see overlap), never decides that the screen has stopped moving.
 */
export function sameLine(a: string, b: string): boolean {
  const x = key(a), y = key(b);
  if (x === y) return true;
  const longest = Math.max(x.length, y.length);
  if (longest < 12) return false;
  const d = distance(x, y);
  return d <= 2 && 1 - d / longest >= 0.9;
}

/**
 * How many lines at the end of `prev` reappear at the start of `next`.
 * OCR reads the same line slightly differently from frame to frame, so a
 * misread letter is forgiven; the run must be at least two lines long, so one
 * repeated "OK" proves nothing.
 */
export function overlap(prev: string[], next: string[]): number {
  return bestOverlap(prev, next).k;
}

/**
 * The join itself, with how many of its lines agree exactly. Of the runs
 * that agree, the one with the most exact lines wins: a reply that repeats
 * itself, or a numbered list ("1. That's…", "21. That's…"), offers long runs
 * that agree a letter or two out on every line, and only the true join has
 * its lines read the same both times.
 */
function bestOverlap(prev: string[], next: string[]): { k: number; exact: number } {
  const max = Math.min(prev.length, next.length);
  let best = { k: 0, exact: 0 };
  for (let k = max; k >= 2; k--) {
    let exact = 0;
    let all = true;
    for (let i = 0; i < k; i++) {
      const a = prev[prev.length - k + i], b = next[i];
      if (key(a) === key(b)) exact++;
      else if (!sameLine(a, b) && !sameWords(a, b)) { all = false; break; }
    }
    // Every line must agree, a misread letter or two forgiven, and some must
    // agree exactly: a run of look-alike list items shifted by one agrees
    // with no line exactly.
    if (all && exact > 0 && (exact > best.exact || (exact === best.exact && exact / k > best.exact / Math.max(1, best.k)))) {
      best = { k, exact };
    }
  }
  return best;
}

/**
 * Where two consecutive frames join: how many lines to drop from the end of
 * `prev`, and how many to skip at the start of `next` (the shared lines plus
 * any junk before them). A line cut in half at the window's edge reads as
 * nonsense, so up to two such lines on either side of the seam are allowed
 * for. Null when the frames share nothing.
 */
export function seam(prev: string[], next: string[]): { dropPrev: number; skipNext: number } | null {
  let best: { dropPrev: number; skipNext: number; exact: number; junk: number } | null = null;
  for (let a = 0; a <= 2 && a < prev.length; a++) {
    for (let b = 0; b <= 2 && b < next.length; b++) {
      const o = bestOverlap(prev.slice(0, prev.length - a), next.slice(b));
      if (o.k === 0) continue;
      // Most exact lines first; then the fewest lines written off as junk.
      if (!best || o.exact > best.exact || (o.exact === best.exact && a + b < best.junk)) {
        best = { dropPrev: a, skipNext: b + o.k, exact: o.exact, junk: a + b };
      }
    }
  }
  return best ? { dropPrev: best.dropPrev, skipNext: best.skipNext } : seamAcrossStrays(prev, next);
}

/**
 * The join when a stray line sits inside the overlap. Read on the operator's
 * screen, 7 Dec 2026: two views of the Claude app overlapped by twenty lines,
 * and did not join, because a line from the side panel had landed inside one
 * ("cunningclaw.com / cunningclaw-business.mp4") and the message box at the
 * bottom read a little differently each time ("check it" / "+ deployed,
 * check it"). An unbroken run of matching lines is too much to ask of OCR.
 *
 * So: find a line of the next view's first few that is, word for word, a
 * line near the end of what has been read, and walk forward from there in
 * step, stepping over stray lines on either side (up to three at a time,
 * six in all). The join counts
 * if the walk reaches within four lines of the end (what is left is the
 * message box, junk to drop), at least two lines matched exactly and at
 * least four matched in all. Of
 * those, the one with the most exact lines wins, as in bestOverlap.
 */
function seamAcrossStrays(prev: string[], next: string[]): { dropPrev: number; skipNext: number } | null {
  const same = (a: string | undefined, b: string | undefined) => a !== undefined && b !== undefined && sameLine(a, b);
  let best: { dropPrev: number; skipNext: number; exact: number } | null = null;
  for (let j = 0; j < Math.min(8, next.length); j++) {
    for (let i = Math.max(0, prev.length - 60); i < prev.length; i++) {
      if (key(prev[i]) !== key(next[j])) continue;
      let p = i, q = j, exact = 0, close = 0, strays = 0;
      while (p < prev.length && q < next.length) {
        if (key(prev[p]) === key(next[q])) { exact++; p++; q++; continue; }
        if (same(prev[p], next[q]) || sameWords(prev[p], next[q])) { close++; p++; q++; continue; }
        // Step over strays: the nearest pair of matching lines up to three
        // ahead on either side. One step was not enough on the operator's
        // screen, 8 Dec: a pop-up over the bottom of a view split one line
        // into two garbled pieces ("v ition machine, and you", "is your CCTV
        // and home-aut"), two strays against one clean line.
        let step: [number, number] | null = null;
        for (let n = 1; n <= 6 && !step; n++) {
          for (let dp = 0; dp <= Math.min(3, n) && !step; dp++) {
            const dq = n - dp;
            if (dq > 3) continue;
            if (same(prev[p + dp], next[q + dq])) step = [dp, dq];
          }
        }
        if (!step || strays + Math.max(step[0], step[1]) > 6) break;
        strays += Math.max(step[0], step[1]);
        p += step[0];
        q += step[1];
      }
      // Three exact lines, or two exact and two more a letter or a list
      // number apart: one view read "Make the Twilio account." and the next
      // "1. Make the Twilio account." (the operator's screen, 8 Dec).
      // A numbered anchor is enough with four more lines behind it: a list's
      // number is on one line only, so it cannot pull the join to an earlier
      // copy of a sentence the way an unnumbered line could.
      const numberedAnchor = /^\W*\d/.test(next[j]);
      // A short overlap is enough when it is three lines word for word and
      // runs to the very end of what was read: with the scroll fitted to the
      // window, the views share five or six lines, and a pop-up over two of
      // them left three (the operator's screen, 9 Dec).
      const shortButSure = exact >= 3 && p === prev.length;
      if (prev.length - p > 4 || (exact + close < 4 && !shortButSure)) continue;
      if (exact < 2 && !(numberedAnchor && exact >= 1 && close >= 4)) continue;
      if (!best || exact > best.exact) best = { dropPrev: prev.length - p, skipNext: q, exact };
    }
  }
  return best ? { dropPrev: best.dropPrev, skipNext: best.skipNext } : null;
}

/**
 * Frames in reading order (top of the text first) joined into one text, the
 * lines each frame shares with the one before it taken out once. Where two
 * frames share nothing, a gap marker says so rather than pretending the text
 * is continuous.
 */
export function mergeFrames(frames: string[][]): string {
  const out: string[] = [];
  for (const frame of frames) {
    if (out.length === 0) {
      out.push(...frame);
      continue;
    }
    const join = seam(out, frame);
    // A panel that did not scroll (a sidebar, a file list) comes back nearly
    // the same in every view, a badge or a counter aside, which no join can
    // line up. Read on the operator's screen, 7 Dec: the Claude app's sidebar
    // came back five times over. A view that adds almost nothing new is the
    // same panel again, not more of it.
    if (!join && mostlySeen(out, frame)) continue;
    if (!join) {
      out.push("[… the screen moved further than one view here; some lines may be missing …]");
      out.push(...frame);
      continue;
    }
    out.splice(out.length - join.dropPrev, join.dropPrev);
    out.push(...frame.slice(join.skipNext));
  }
  return out.join("\n");
}

/**
 * Nearly every line of `frame` is already in `out`: no more than a fifth of
 * it is new, or a single line in a panel so small (an icon strip: "33", "he")
 * that one misread is half of it.
 */
function mostlySeen(out: string[], frame: string[]): boolean {
  const have = new Set(out.map(key));
  const fresh = frame.filter((l) => !have.has(key(l))).length;
  return fresh <= Math.max(1, frame.length * 0.2) && fresh < frame.length;
}

/**
 * Lines fixed on screen while the text under them scrolls: a chat's title
 * bar and its message box come back in every view, and joined as they are
 * they would be repeated at every seam (read on the operator's screen, 7 Dec:
 * "Cunning Claw repo access" and the box's own words, eight times). A line
 * found in every view of a panel that was read at least three times is
 * fixed, not text, and is taken out. Text a slow scroll shows twice is in two
 * or three views, never all of them.
 */
export function stripFixed(frames: string[][]): string[][] {
  if (frames.length < 3) return frames;
  const counts = new Map<string, number>();
  for (const f of frames) for (const k of new Set(f.map(key))) counts.set(k, (counts.get(k) ?? 0) + 1);
  const fixed = new Set([...counts].filter(([, n]) => n === frames.length).map(([k]) => k));
  // Only a panel that scrolled has a header and footer to take out. One that
  // never moved (a sidebar, a file list) is all "fixed", and stripping it
  // left only its flickering badge (tried on a copy of the operator's layout).
  // Moved means a real share of the lines changed: OCR alone reads a still
  // panel a few lines differently each time ("Pinned", "pinned", "_githooks").
  const moved = frames.some((f, i) => i > 0 && changedLines(frames[i - 1], f) > Math.max(3, 0.4 * Math.max(f.length, frames[i - 1].length)));
  if (!moved) return frames;
  return frames.map((f) => f.filter((l) => !fixed.has(key(l))));
}

/** How many lines one view has that the other does not, either way round. */
function changedLines(a: string[], b: string[]): number {
  const ka = new Set(a.map(key)), kb = new Set(b.map(key));
  let n = 0;
  for (const k of ka) if (!kb.has(k)) n++;
  for (const k of kb) if (!ka.has(k)) n++;
  return n;
}

/**
 * How much of the panel that scrolled the new view kept from the last: the
 * share of its text, by length, in lines already seen anywhere in the last
 * view, for the panel that kept least. A line counts as seen when it and a
 * line of the last view are one inside the other: on a copy of the operator's
 * layout, tesseract cut the chat's lines in two in one view and not the next,
 * and once split the chat into two panels, and lines compared whole read as
 * nothing kept. A panel that did not scroll (a sidebar) keeps everything and
 * would hide the chat's move if counted with it. Null when no panel is big
 * enough to measure.
 */
function keptShare(prev: Panel[], next: Panel[]): number | null {
  const old = prev.flatMap((p) => p.lines.map(key)).filter((k) => k.length >= 8);
  const seen = (k: string) => k.length >= 8 && old.some((o) => o.includes(k) || k.includes(o));
  let least: number | null = null;
  for (const c of next) {
    const ks = c.lines.map(key);
    const total = ks.reduce((n, k) => n + k.length, 0);
    if (c.lines.length < 8 || total < 200) continue;
    const share = ks.filter(seen).reduce((n, k) => n + k.length, 0) / total;
    if (least === null || share < least) least = share;
  }
  return least;
}

/** An unchanged screen is the same pixels, and OCR reads the same pixels the same way. */
function sameFrame(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((l, i) => key(l) === key(b[i]));
}

// ---------------------------------------------------------------------------
// Panels
//
// Read on the operator's screen, 5 December 2026: the Claude window had a side
// panel open beside the chat, and reading the window as one column of lines
// (tesseract --psm 4) ran each chat line straight on into the panel's line
// beside it, so the reply came back interleaved with a body shop's phone
// number. Tesseract's own layout analysis (--psm 3, its default) keeps panels
// apart; its one fault here is a numbered list, whose numbers it can take for
// a narrow column of their own. So the layout is read from its TSV output, the
// stray numbers are put back on their lines, and each panel is kept, and
// later joined across scrolls, separately.
// ---------------------------------------------------------------------------

/** One panel of the window: where it sits across the window, and its lines top to bottom. */
export interface Panel { left: number; right: number; lines: string[] }

interface OcrLine { text: string; left: number; right: number; top: number; bottom: number }
interface OcrBlock { left: number; right: number; lines: OcrLine[] }

/** A list marker on its own: "1.", "25),", "iv.", a bullet, as OCR reads them. */
const MARKER = /^[‘'"`]?(?:[\p{N}]{1,3}|[ivxlc]{1,5}|[a-z])[.):,;]{0,2}$|^[•·▪◦‣\-–—*]$/iu;

/** tesseract's TSV (level 5 rows are words) as blocks of lines, in its reading order. */
export function blocksFromTsv(tsv: string): OcrBlock[] {
  const blocks = new Map<string, OcrBlock>();
  const lines = new Map<string, OcrLine>();
  for (const row of tsv.split(/\r?\n/).slice(1)) {
    const c = row.split("\t");
    if (c.length < 12 || c[0] !== "5") continue;
    const word = c.slice(11).join("\t").trim();
    if (!word) continue;
    // Tesseract's own confidence in the word. A line cut in half at the edge
    // of a view, or a border read as letters, comes back as low-confidence
    // junk ("cE", "Line Z1- tne Torge") that sat inside a join and broke it.
    // A list's number is kept however unsure tesseract is of it: it is what
    // tells "1. That's…" from "21. That's…", and with the numbers dropped
    // ("18. What…" read as ". What…") a numbered reply's views would not join
    // (found on a copy of the operator's screen, 8 Dec).
    if (Number(c[10]) < 45 && !MARKER.test(word)) continue;
    const [left, top, width, height] = [6, 7, 8, 9].map((i) => Number(c[i]));
    const bKey = `${c[1]}.${c[2]}`;
    let lKey = `${bKey}.${c[3]}.${c[4]}`;
    // Tesseract can run a chat line and the side panel's line level with it
    // into one "line". No space between words is several times a word's
    // height, so a gap like that is where one panel ends and the next begins.
    let piece = 0;
    while (lines.get(`${lKey}~${piece}`) && left - lines.get(`${lKey}~${piece}`)!.right > Math.max(48, 3.5 * height)) piece++;
    lKey = `${lKey}~${piece}`;
    let line = lines.get(lKey);
    if (!line) {
      line = { text: word, left, right: left + width, top, bottom: top + height };
      lines.set(lKey, line);
      let block = blocks.get(bKey);
      if (!block) blocks.set(bKey, (block = { left, right: left + width, lines: [] }));
      block.lines.push(line);
    } else {
      line.text += " " + word;
      line.right = Math.max(line.right, left + width);
      line.top = Math.min(line.top, top);
      line.bottom = Math.max(line.bottom, top + height);
    }
    const block = blocks.get(bKey)!;
    block.left = Math.min(block.left, left);
    block.right = Math.max(block.right, left + width);
  }
  return [...blocks.values()];
}

/**
 * Put a list's numbers back on the lines they number, where the layout split
 * them off. Line by line, not block by block: a misread number ("25),", "31")
 * can land in a block with its neighbours or on its own.
 */
function absorbMarkers(blocks: OcrBlock[]): OcrBlock[] {
  const all = blocks.flatMap((b) => b.lines);
  const gone = new Set<OcrLine>();
  for (const m of all) {
    if (!MARKER.test(m.text)) continue;
    const mid = (m.top + m.bottom) / 2;
    // The nearest line to its right whose height spans the marker's middle.
    const host = all
      .filter((l) => l !== m && !gone.has(l) && !MARKER.test(l.text) && l.left > m.left && l.left >= m.right - 10 && l.left - m.right < 80 && l.top <= mid && l.bottom >= mid)
      .sort((x, y) => x.left - y.left)[0];
    if (!host) continue;
    host.text = `${m.text} ${host.text}`;
    host.left = m.left;
    gone.add(m);
  }
  return blocks
    .map((b) => ({ ...b, lines: b.lines.filter((l) => !gone.has(l)) }))
    .filter((b) => b.lines.length > 0);
}

/**
 * The window's panels, left to right, each as its lines top to bottom.
 *
 * A panel boundary is a strip of the window that no line of text crosses,
 * with text on both sides of it. It is found from the lines themselves, not
 * from tesseract's blocks: one garbled half-line at the edge of a view can be
 * a block as wide as the window, and grouping blocks that overlap then swept
 * the chat and the side panel into one. A stray line or two crossing the
 * strip is allowed for, and a line belongs to the panel its left edge is in.
 */
export function columnsFromTsv(tsv: string): Panel[] {
  const lines = absorbMarkers(blocksFromTsv(tsv)).flatMap((b) => b.lines);
  if (lines.length === 0) return [];
  const lo = Math.min(...lines.map((l) => l.left));
  const hi = Math.max(...lines.map((l) => l.right));
  const allow = Math.max(1, Math.floor(lines.length * 0.03));
  const cuts: number[] = [];
  let run: number[] = [];
  const close = () => {
    if (run.length) {
      const x = run[Math.floor(run.length / 2)];
      const leftSide = lines.filter((l) => l.right <= x).length;
      const rightSide = lines.filter((l) => l.left >= x).length;
      if (leftSide >= 3 && rightSide >= 3) cuts.push(x);
    }
    run = [];
  };
  for (let x = lo + 8; x < hi - 8; x += 4) {
    const crossing = lines.filter((l) => l.left < x - 2 && l.right > x + 2).length;
    if (crossing <= allow) run.push(x);
    else close();
  }
  close();
  const edges = [-Infinity, ...cuts, Infinity];
  const panels: Panel[] = [];
  for (let i = 0; i < edges.length - 1; i++) {
    const mine = lines.filter((l) => l.left >= edges[i] && l.left < edges[i + 1]);
    if (!mine.length) continue;
    panels.push({
      left: Math.min(...mine.map((l) => l.left)),
      right: Math.max(...mine.map((l) => l.right)),
      lines: frameLines(mine.sort((a, b) => a.top - b.top || a.left - b.left).map((l) => l.text).join("\n")),
    });
  }
  return panels.filter((p) => p.lines.length > 0);
}

export interface ReadScreenInput {
  window?: string;
  scroll?: ScrollDirection;
  maxFrames?: number;
}

export interface ReadScreenResult {
  /** The text, in reading order. Unfenced: the caller fences it. */
  text: string;
  /** Where it came from, for the fence. */
  source: string;
  frames: number;
  /** Each scroll as measured: "notches:kept N%", with "back K" where it was stepped back. */
  trace?: string[];
  /** Why reading stopped. */
  stopped: "one view" | "end reached" | "frame limit" | "cannot scroll here";
  error?: string;
}

/**
 * Look, scroll, look again, until the text stops changing or the frame limit
 * is reached. Scrolling up reads a reply from its end back to its start (the
 * way a chat app leaves you), and the frames are put back in reading order.
 */
export async function readScreen(input: ReadScreenInput, deps: ScreenReadDeps): Promise<ReadScreenResult> {
  const scroll: ScrollDirection = input.scroll === "up" || input.scroll === "down" ? input.scroll : "none";
  const limit = scroll === "none"
    ? 1
    : Math.max(1, Math.min(MAX_FRAMES, Math.floor(Number(input.maxFrames) || DEFAULT_SCROLLING_FRAMES)));

  // Each panel keeps its own run of frames, matched from one look to the
  // next by where it sits across the window (not by its place in the list:
  // one stray block makes an extra panel and would shift every one after it),
  // so a side panel that does not scroll collapses to one copy while the chat
  // beside it is read through.
  const panels: { left: number; right: number; frames: string[][] }[] = [];
  let last: string[] | null = null;
  let lastCols: Panel[] | null = null;
  // How far a wheel notch moves depends on the app, the window's height and
  // the screen's scaling, so no fixed count is right. Read on the operator's
  // screen, 8 Dec: five notches moved the Claude app's chat almost a whole
  // view, the views shared two lines, and three of eleven joins failed. Each
  // scroll is measured by how much of the view it kept, and the next is
  // fitted to move about half a view; one that kept too little to join is
  // stepped back and read again.
  let notches = FIRST_NOTCHES;
  let stepBacks = 0;
  // What each scroll was measured to have done, for the header. On the
  // operator's screen (9 Dec) the fitting changed nothing: every view still
  // met the last with no line in common, and from the text alone there was no
  // telling whether a scroll was measured wrongly, stepped back and did not
  // move, or was never measured. It is a fixed record of one read, not a clock.
  const trace: string[] = [];
  let looks = 0;
  let stopped: ReadScreenResult["stopped"] = scroll === "none" ? "one view" : "frame limit";
  for (let i = 0; i < limit; i++) {
    const shot = await deps.capture(input.window);
    if (!shot.path) {
      return { text: "", source: "", frames: looks, stopped, error: shot.error ?? "The screen could not be captured." };
    }
    const read = await deps.ocr(shot.path);
    if (!read.ok) {
      return { text: "", source: "", frames: looks, stopped, error: read.error ?? "The text on screen could not be read." };
    }
    const cols: Panel[] = read.columns ?? [{ left: 0, right: 1, lines: frameLines(read.text) }];
    const whole = cols.flatMap((c) => c.lines);
    // The end is a view that did not move. Not "identical": a badge or a
    // clock elsewhere in the window can change between two looks at the same
    // place (the Claude app's sidebar did, 7 Dec), and that read as the
    // window still scrolling until the frame limit. A scroll changes far more
    // than two lines; a badge changes one or two.
    // A last scroll that moved only a line or two still showed those lines,
    // so the view is kept before stopping; merging takes out what repeats.
    const ended = last !== null && changedLines(last, whole) <= Math.max(2, 0.1 * whole.length);
    if (ended && sameFrame(last!, whole)) {
      stopped = "end reached";
      break;
    }
    if (deps.stepped && lastCols && scroll !== "none") {
      const kept = keptShare(lastCols, cols);
      if (kept === null) trace.push(`${notches}:unmeasured`);
      if (kept !== null) {
        const fitted = Math.max(1, Math.min(MAX_NOTCHES, Math.round((0.5 * notches) / Math.max(0.05, 1 - kept))));
        if (kept < 0.25 && fitted < notches && stepBacks < MAX_STEP_BACKS) {
          // Too far to join: this view is not kept. Back the difference, so
          // the next look is the fitted step from the last view kept.
          stepBacks++;
          const back = notches - fitted;
          trace.push(`${notches}:kept ${Math.round(kept * 100)}%, back ${back}`);
          notches = fitted;
          if (!(await deps.scroll(scroll === "up" ? "down" : "up", input.window, back))) {
            stopped = "cannot scroll here";
            break;
          }
          await deps.settle();
          i--;
          continue;
        }
        trace.push(`${notches}:kept ${Math.round(kept * 100)}%`);
        notches = fitted;
      }
    }
    looks++;
    for (const c of cols) {
      const width = c.right - c.left;
      // The same panel overlaps itself by most of the WIDER of the two. Most
      // of the narrower was the old test, and the Claude app's thin icon strip
      // (a badge, "33") sits wholly inside the sidebar's span, so the strip
      // and the sidebar took turns as one panel and nothing joined (read on
      // the operator's screen, 7 Dec).
      const home = panels.find((p) => Math.min(p.right, c.right) - Math.max(p.left, c.left) > 0.5 * Math.max(p.right - p.left, width));
      if (home) home.frames.push(c.lines);
      else panels.push({ left: c.left, right: c.right, frames: [c.lines] });
    }
    last = whole;
    lastCols = cols;
    if (ended) {
      stopped = "end reached";
      break;
    }
    if (i === limit - 1 || scroll === "none") break;
    if (!(await deps.scroll(scroll, input.window, notches))) {
      stopped = "cannot scroll here";
      break;
    }
    await deps.settle();
  }
  panels.sort((a, b) => a.left - b.left);

  const texts = panels.map(({ frames }) => {
    const ordered = scroll === "up" ? [...frames].reverse() : frames;
    return mergeFrames(stripFixed(ordered).filter((f) => f.length > 0));
  }).filter((t) => t.trim());
  let text = texts.length > 1
    ? texts.map((t, j) => `[Panel ${j + 1} of ${texts.length}, ${j === 0 ? "left" : j === texts.length - 1 ? "right" : "middle"}]\n${t}`).join("\n\n")
    : texts[0] ?? "";
  if (text.length > MAX_CHARS) text = (scroll === "up" ? "[… earlier text cut …]\n" + text.slice(-MAX_CHARS) : text.slice(0, MAX_CHARS) + "\n[… later text cut …]");
  const title = (await deps.activeTitle()) ?? input.window ?? "the screen";
  return { text, source: `screen:${title.slice(0, 80)}`, frames: looks, stopped, ...(trace.length ? { trace } : {}) };
}

/** The line the model reads above the fenced text: what was read, how, and how far to trust the letters. */
export function readScreenHeader(r: ReadScreenResult, scroll: ScrollDirection): string {
  const how = scroll === "none"
    ? "one view, not scrolled"
    : `${r.frames} view(s), scrolling ${scroll}; ${r.stopped === "end reached" ? "the text stopped changing, so this should be all of it"
      : r.stopped === "cannot scroll here" ? "scrolling is not supported here, so this is one view only"
      : "the frame limit was reached, so there may be more: read again with a higher max_frames"}`;
  const steps = r.trace?.length ? ` Scroll steps (wheel notches: share of the view kept): ${r.trace.join("; ")}.` : "";
  return `[Text read off the screen by OCR (${how}). OCR can misread a letter or a symbol; quote it with care.${steps}]`;
}
