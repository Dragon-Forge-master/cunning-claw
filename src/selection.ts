import { execFile } from "node:child_process";

/**
 * The text highlighted on the desktop right now, for push-to-talk's "do this
 * to what I have selected" (src/ptt.ts).
 *
 * On Linux a highlight is already readable without a copy: it is the PRIMARY
 * selection, the one a middle click pastes. So the operator highlights text
 * in any window, presses the hotkey and says "make this more polite", and
 * nothing has to be copied first or typed into the app afterwards: the claw
 * puts its answer on the clipboard and the operator pastes it. No synthetic
 * keystrokes, so nothing here can press Send in a messenger.
 *
 * Two honest limits. PRIMARY keeps the last highlight until another replaces
 * it, so it may be from earlier; the message says so and the claw is told to
 * ignore it when the words are not about it. And it is whatever was on the
 * screen, which may be a stranger's words: ptt.ts hands it over as a file the
 * claw opens with read_file, an untrusted read, never as part of the
 * operator's own message.
 *
 * The tool is tried in an order that suits the session: wl-paste under
 * Wayland, then xclip and xsel, which also see X11 apps under XWayland.
 * Fixed arguments; nothing here comes from a request. `run` and `has` are
 * parameters so this is tested without a desktop.
 */

/** As much highlighted text as is worth handing over; the rest is cut and said to be. */
export const SELECTION_MAX = 20_000;

export interface SelectionDeps {
  env: NodeJS.ProcessEnv;
  has(bin: string): Promise<boolean>;
  /** Run a reader; resolves its stdout, or null if it failed. */
  run?(bin: string, args: string[]): Promise<string | null>;
}

const READERS: { bin: string; args: string[]; wayland?: boolean }[] = [
  { bin: "wl-paste", args: ["--primary", "--no-newline"], wayland: true },
  { bin: "xclip", args: ["-o", "-selection", "primary"] },
  { bin: "xsel", args: ["--primary", "--output"] },
];

function defaultRun(bin: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: 2500, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => resolve(err ? null : String(stdout)));
  });
}

/** The highlighted text, or null when there is none or no tool can read it. */
export async function readSelection(deps: SelectionDeps): Promise<{ text: string; cut: boolean } | null> {
  const run = deps.run ?? defaultRun;
  const wayland = Boolean(deps.env.WAYLAND_DISPLAY);
  for (const r of READERS) {
    if (r.wayland && !wayland) continue;
    if (!(await deps.has(r.bin))) continue;
    const out = await run(r.bin, r.args);
    const text = (out ?? "").replace(/\r\n/g, "\n");
    if (text.trim()) return { text: text.slice(0, SELECTION_MAX), cut: text.length > SELECTION_MAX };
  }
  return null;
}
