import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * A scratch folder under the system's temp folder that only this account can
 * open. Screenshots, camera stills and speech clips pass through here: a
 * picture of the whole desktop is the operator's mail and bank on one sheet,
 * and /tmp is shared by every account on the machine.
 *
 * A fixed name is kept where it is safe, so a crash leaves one folder and not
 * a litter of them. It is safe only if the folder is a real folder (not a
 * link), is ours, and is closed to everyone else. Another account can make
 * /tmp/<name> first, as its own folder or as a link to somewhere of ours; a
 * file then written to "raw.png" inside would be read by them, or would
 * overwrite whatever their link pointed at. In that case the name is not
 * used at all and a fresh folder with a random name takes its place.
 *
 * A leaf: imports nothing of ours.
 */
const made = new Map<string, string>();

export function privateTmp(name: string, base: string = os.tmpdir()): string {
  const key = `${base}\0${name}`;
  const known = made.get(key);
  if (known && fs.existsSync(known)) return known;
  const dir = path.join(base, name);
  let use = dir;
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST" || !oursAlone(dir)) {
      use = fs.mkdtempSync(path.join(base, `${name}-`)); // 0700 by definition
    }
  }
  made.set(key, use);
  return use;
}

/** True when `dir` is a real folder of this account's, and is (or has just been made) closed to others. */
function oursAlone(dir: string): boolean {
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory()) return false; // a link, or a file
    // Windows has no uid; its temp folder is per-user already.
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
    return true;
  } catch {
    return false;
  }
}
