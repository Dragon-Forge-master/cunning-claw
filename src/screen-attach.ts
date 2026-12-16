// The 📸 button beside the message box: a picture of the whole screen, saved
// in the Desk's uploads folder and named in the message the way a pasted
// picture is (public/app.js `attachFile`), so the claw opens it with
// read_file and sees it.
//
// The whole screen, not the window in front as push-to-talk takes: the button
// is pressed in the claw's own window, so the window in front would be a
// picture of the claw. The capture is passed in, so this is tested without a
// desktop; it imports nothing of the claw's and must stay a leaf.

import fs from "node:fs";
import path from "node:path";

export type ScreenCapture = (dir: string, name: string) => Promise<{ ok: true; file: string } | { ok: false; error: string }>;

export type ScreenAttached =
  | { ok: true; path: string; name: string; bytes: number; data: string }
  | { ok: false; error: string };

const two = (n: number) => String(n).padStart(2, "0");

/** screen-YYYYMMDD-HHMMSS.png — sorts by time, and says nothing of what was on the screen. */
export function screenName(d: Date): string {
  return `screen-${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}.png`;
}

/**
 * Take the picture and hand back where it is, with its bytes for the HUD's
 * preview. A picture over `max` is deleted and refused here: read_file will
 * not show the model a larger one (READ_PICTURE_MAX in tools.ts), and a
 * message naming a picture he cannot open is worse than no picture.
 */
export async function attachScreen(deps: { capture: ScreenCapture; dir: string; max: number; now?: () => Date }): Promise<ScreenAttached> {
  const name = screenName((deps.now ?? (() => new Date()))());
  const shot = await deps.capture(deps.dir, name);
  if (!shot.ok) return { ok: false, error: `No picture of the screen: ${shot.error}` };
  const buf = fs.readFileSync(shot.file);
  if (buf.length > deps.max) {
    try { fs.unlinkSync(shot.file); } catch { /* already gone */ }
    return { ok: false, error: `The picture of the screen came to ${(buf.length / 1048576).toFixed(1)}MB, more than he can look at. Paste a screenshot of part of it instead.` };
  }
  return { ok: true, path: shot.file, name: path.basename(shot.file), bytes: buf.length, data: buf.toString("base64") };
}
