import test from "node:test";
import assert from "node:assert/strict";
import { readSelection, SELECTION_MAX } from "./selection.js";

const rig = (bins: string[], out: Record<string, string | null>, env: NodeJS.ProcessEnv = {}) => {
  const ran: string[] = [];
  return {
    ran,
    deps: {
      env,
      has: async (b: string) => bins.includes(b),
      run: async (bin: string, args: string[]) => { ran.push(`${bin} ${args.join(" ")}`); return out[bin] ?? null; },
    },
  };
};

test("selection: under Wayland wl-paste reads the highlight with fixed arguments; without Wayland it is not tried", async () => {
  const w = rig(["wl-paste", "xclip"], { "wl-paste": "Dear Sir,\r\nplease pay." }, { WAYLAND_DISPLAY: "wayland-0" });
  assert.deepEqual(await readSelection(w.deps), { text: "Dear Sir,\nplease pay.", cut: false });
  assert.deepEqual(w.ran, ["wl-paste --primary --no-newline"]);
  const x = rig(["wl-paste", "xclip"], { xclip: "from an X11 app" });
  assert.deepEqual(await readSelection(x.deps), { text: "from an X11 app", cut: false });
  assert.deepEqual(x.ran, ["xclip -o -selection primary"]);
});

test("selection: an empty or failed reader falls through to the next; nothing highlighted or no tool is null; a huge highlight is cut and says so", async () => {
  const fall = rig(["wl-paste", "xclip", "xsel"], { "wl-paste": "", xclip: null, xsel: "third time lucky" }, { WAYLAND_DISPLAY: "w" });
  assert.equal((await readSelection(fall.deps))?.text, "third time lucky");
  assert.equal(fall.ran.length, 3);
  assert.equal(await readSelection(rig(["xclip"], { xclip: "   \n" }).deps), null);
  assert.equal(await readSelection(rig([], {}).deps), null);
  const big = await readSelection(rig(["xclip"], { xclip: "a".repeat(SELECTION_MAX + 5) }).deps);
  assert.equal(big?.text.length, SELECTION_MAX);
  assert.equal(big?.cut, true);
});
