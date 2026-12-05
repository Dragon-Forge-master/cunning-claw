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
  /** OCR one PNG. */
  ocr(png: string): Promise<{ ok: boolean; text: string; error?: string }>;
  /** Scroll the window under the pointer one screenful; false where scrolling is unsupported. */
  scroll(direction: "up" | "down", window?: string): Promise<boolean>;
  /** The focused window's title, for the fence's source. */
  activeTitle(): Promise<string | null>;
  /** Let the window redraw after a scroll. */
  settle(): Promise<void>;
}

export const MAX_FRAMES = 12;
const DEFAULT_SCROLLING_FRAMES = 8;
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
  const max = Math.min(prev.length, next.length);
  let best = 0;
  let bestExact = 0;
  for (let k = max; k >= 2; k--) {
    let exact = 0;
    let all = true;
    for (let i = 0; i < k; i++) {
      const a = prev[prev.length - k + i], b = next[i];
      if (key(a) === key(b)) exact++;
      else if (!sameLine(a, b)) { all = false; break; }
    }
    // Every line of the run must agree, a misread letter or two forgiven.
    // Look-alike list items ("1. Run the tests", "2. Run the tests") also
    // agree when shifted by one, but they agree with no line exactly, so of
    // the runs that agree the one with the most exact lines wins, and a run
    // with none does not count.
    if (all && exact > bestExact) {
      best = k;
      bestExact = exact;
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
  let best: { dropPrev: number; skipNext: number; k: number } | null = null;
  for (let a = 0; a <= 2 && a < prev.length; a++) {
    for (let b = 0; b <= 2 && b < next.length; b++) {
      const k = overlap(prev.slice(0, prev.length - a), next.slice(b));
      if (k > 0 && (!best || k > best.k)) best = { dropPrev: a, skipNext: b + k, k };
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

/** An unchanged screen is the same pixels, and OCR reads the same pixels the same way. */
function sameFrame(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((l, i) => key(l) === key(b[i]));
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

  const frames: string[][] = [];
  let stopped: ReadScreenResult["stopped"] = scroll === "none" ? "one view" : "frame limit";
  for (let i = 0; i < limit; i++) {
    const shot = await deps.capture(input.window);
    if (!shot.path) {
      return { text: "", source: "", frames: frames.length, stopped, error: shot.error ?? "The screen could not be captured." };
    }
    const read = await deps.ocr(shot.path);
    if (!read.ok) {
      return { text: "", source: "", frames: frames.length, stopped, error: read.error ?? "The text on screen could not be read." };
    }
    const lines = frameLines(read.text);
    if (frames.length && sameFrame(frames[frames.length - 1], lines)) {
      stopped = "end reached";
      break;
    }
    frames.push(lines);
    if (i === limit - 1 || scroll === "none") break;
    if (!(await deps.scroll(scroll, input.window))) {
      stopped = "cannot scroll here";
      break;
    }
    await deps.settle();
  }

  const ordered = scroll === "up" ? [...frames].reverse() : frames;
  let text = mergeFrames(ordered);
  if (text.length > MAX_CHARS) text = (scroll === "up" ? "[… earlier text cut …]\n" + text.slice(-MAX_CHARS) : text.slice(0, MAX_CHARS) + "\n[… later text cut …]");
  const title = (await deps.activeTitle()) ?? input.window ?? "the screen";
  return { text, source: `screen:${title.slice(0, 80)}`, frames: frames.length, stopped };
}

/** The line the model reads above the fenced text: what was read, how, and how far to trust the letters. */
export function readScreenHeader(r: ReadScreenResult, scroll: ScrollDirection): string {
  const how = scroll === "none"
    ? "one view, not scrolled"
    : `${r.frames} view(s), scrolling ${scroll}; ${r.stopped === "end reached" ? "the text stopped changing, so this should be all of it"
      : r.stopped === "cannot scroll here" ? "scrolling is not supported here, so this is one view only"
      : "the frame limit was reached, so there may be more: read again with a higher max_frames"}`;
  return `[Text read off the screen by OCR (${how}). OCR can misread a letter or a symbol; quote it with care.]`;
}
