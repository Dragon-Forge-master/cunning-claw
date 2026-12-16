import fs from "node:fs";
import path from "node:path";

/**
 * Trusted mode: the operator's standing "stop asking me about ordinary work".
 *
 * Asked for on 16 December 2026: the operator found the claw asking about
 * every step of ordinary work, while other agents just did it. The answer
 * is a switch the operator holds, not a quieter default:
 *
 *   - It is the task grant ("Allow for this task"), standing until switched
 *     off, instead of dying when the operator next speaks; and one thing
 *     more, an ordinary shell command that runs INSIDE the sandbox, where
 *     the keys are hidden and writes are confined (sandbox.ts).
 *   - Everything the grant never covers still asks, every time: a send, a
 *     post, a payment, a delete, keystrokes into a messenger or a shell
 *     window, the camera, a command outside the sandbox, a connector's
 *     write, the claw's own config, identity and policy files. HARD_DENY
 *     is untouched; nothing reaches it.
 *   - It is suspended while the injection alarm is up (taskGrantActive in
 *     consequence.ts), so a page that tries to give orders does not inherit
 *     the operator's trust.
 *   - Only the HUD can switch it (POST /api/trusted, behind the HUD's
 *     session): no tool, no phone line, no Pocket. STOP switches it off.
 *   - Every step it lets through without a card is shown in the transcript.
 *
 * The switch is kept in data/trusted-mode.json so a restart does not undo
 * the operator's choice. The data folder is not writable from the sandbox,
 * and the file is a policy file (tools.ts isPolicyFile), so the claw cannot
 * switch itself on.
 */

export interface TrustedState {
  on: boolean;
  /** When it was last switched, ms since the epoch; for the HUD. */
  since: number;
}

export const trustedPath = (dataDir: string) => path.join(dataDir, "trusted-mode.json");

export function loadTrusted(dataDir: string): TrustedState {
  try {
    const raw = JSON.parse(fs.readFileSync(trustedPath(dataDir), "utf-8")) as Partial<TrustedState>;
    // Only a literal true is on: a damaged file is off, never on.
    return { on: raw?.on === true, since: Number(raw?.since) || 0 };
  } catch {
    return { on: false, since: 0 };
  }
}

export function saveTrusted(dataDir: string, on: boolean, now: number = Date.now()): TrustedState {
  const state = { on, since: now };
  fs.mkdirSync(dataDir, { recursive: true });
  const tmp = trustedPath(dataDir) + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, trustedPath(dataDir));
  return state;
}
