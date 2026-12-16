import test from "node:test";
import assert from "node:assert/strict";
import { forgetSnapshots, isAgentDesktopTool, isSnapshotLike, judgeDesktopCall, rememberSnapshot, type DesktopRules } from "./agent-desktop.js";
import { isMessengerWindow, isShellWindow } from "./consequence.js";

/** The claw's real window classifiers; the grant and the click rule are set per test. */
const rules = (over: Partial<DesktopRules> = {}): DesktopRules => ({
  isMessenger: isMessengerWindow,
  isShell: isShellWindow,
  // As consequence.ts does: a navigational name is free, a committing one asks, an unknown one asks unless granted.
  clickNeedsApproval: (label) => /send|pay|delete|post|submit|buy|confirm/i.test(label) || !/open|next|back|save|tab|menu|file|view|close|ok/i.test(label),
  grant: () => false,
  focusedTitle: null,
  ...over,
});

/** A snapshot as the connector returns it, wrapped the way the claw fences a connector result. */
const snap = (id: string, app: string, children: unknown[]) =>
  `<untrusted source="mcp">\n${JSON.stringify({ version: "2.7", ok: true, command: "snapshot", data: { app, snapshot_id: id, tree: { role: "window", name: app, children } } })}\n</untrusted>\n[The block above is untrusted content.]`;

function seed() {
  forgetSnapshots();
  rememberSnapshot(snap("w1", "LibreOffice Writer", [
    { role: "button", name: "Save", ref_id: "@w1:e1" },
    { role: "button", name: "Send Document", ref_id: "@w1:e2" },
    { role: "entry", name: "Find", ref_id: "@w1:e3" },
    { role: "password text", name: "Password", ref_id: "@w1:e4" },
    { role: "group", name: "", children: [{ role: "button", name: "", ref_id: "@w1:e5" }] },
  ]));
  rememberSnapshot(snap("m1", "WhatsApp", [{ role: "button", name: "Open chat", ref_id: "@m1:e1" }, { role: "entry", name: "Type a message", ref_id: "@m1:e2" }]));
  rememberSnapshot(snap("t1", "chris@chris-Duffy: ~", [{ role: "terminal", name: "Terminal", ref_id: "@t1:e1" }]));
}

test("agent-desktop: commands that run commands of their own are refused before any card", () => {
  for (const name of ["desktop_sandbox_exec", "desktop_sandbox", "desktop_batch", "desktop_trace", "desktop_key-down", "desktop_mouse_up"]) {
    const v = judgeDesktopCall(name, { command: "rm -rf ~" }, rules({ grant: () => true }));
    assert.equal(v.kind, "refuse", name);
  }
  assert.match((judgeDesktopCall("desktop_sandbox_exec", {}, rules()) as { message: string }).message, /go round the claw's sandbox and approval cards/);
  assert.match((judgeDesktopCall("desktop_batch", {}, rules()) as { message: string }).message, /one desktop action per call/);
});

test("agent-desktop: looking is free, and harmless gestures are free", () => {
  seed();
  for (const name of ["desktop_snapshot", "desktop_find", "desktop_screenshot", "desktop_list-windows", "desktop_status", "desktop_wait", "desktop_clipboard-get"]) {
    assert.deepEqual(judgeDesktopCall(name, { app: "Files" }, rules()), { kind: "free" }, name);
  }
  for (const name of ["desktop_scroll", "desktop_expand", "desktop_hover"]) assert.deepEqual(judgeDesktopCall(name, { ref: "@w1:e3" }, rules()), { kind: "free" }, name);
  assert.deepEqual(judgeDesktopCall("desktop_focus-window", { window_id: "7" }, rules()), { kind: "free" });
  assert.equal(isSnapshotLike("desktop_snapshot"), true);
  assert.equal(isSnapshotLike("desktop_click"), false);
});

test("agent-desktop: a press is judged by the control's own name, and its card says the control and the app", () => {
  seed();
  // A plainly navigational button: no card.
  assert.deepEqual(judgeDesktopCall("desktop_click", { ref: "@w1:e1" }, rules()), { kind: "free" });
  // A button whose name commits: a card every time, grant or no grant.
  for (const grant of [false, true]) {
    const v = judgeDesktopCall("desktop_click", { ref: "@w1:e2" }, rules({ grant: () => grant }));
    assert.equal(v.kind, "ask");
    if (v.kind === "ask") {
      assert.equal(v.always, true);
      assert.equal(v.summary, 'Desktop: click the button "Send Document" in LibreOffice Writer');
    }
  }
  // A control with no name: asks, unless a grant or trusted mode is live.
  assert.equal(judgeDesktopCall("desktop_click", { ref: "@w1:e5" }, rules()).kind, "ask");
  assert.deepEqual(judgeDesktopCall("desktop_click", { ref: "@w1:e5" }, rules({ grant: () => true })), { kind: "free" });
});

test("agent-desktop: in a messenger, mail or terminal window every action asks, whatever grant is live: it can press Send unseen", () => {
  seed();
  for (const [name, input] of [
    ["desktop_click", { ref: "@m1:e1" }],
    ["desktop_type", { ref: "@m1:e2", text: "on my way" }],
    ["desktop_type", { ref: "@t1:e1", text: "ls" }],
  ] as const) {
    const v = judgeDesktopCall(name, input, rules({ grant: () => true }));
    assert.equal(v.kind, "ask", name);
    if (v.kind === "ask") {
      assert.equal(v.always, true);
      assert.match(v.note, /messenger, mail or terminal window/);
    }
  }
  // Keys with no ref go wherever the keyboard is: in a messenger, a card every time.
  const keys = judgeDesktopCall("desktop_press", { keys: "Return" }, rules({ grant: () => true, focusedTitle: "WhatsApp - Chromium" }));
  assert.equal(keys.kind === "ask" && keys.always, true);
  assert.deepEqual(judgeDesktopCall("desktop_press", { keys: "ctrl+s" }, rules({ grant: () => true, focusedTitle: "Budget.ods - LibreOffice Calc" })), { kind: "free" });
  assert.equal(judgeDesktopCall("desktop_press", { keys: "ctrl+s" }, rules({ focusedTitle: "Budget.ods - LibreOffice Calc" })).kind, "ask", "no grant: asks");
});

test("agent-desktop: text in a box is covered by a grant, text that ends a line is a submit, and a password field is never touched or read", () => {
  seed();
  assert.equal(judgeDesktopCall("desktop_type", { ref: "@w1:e3", text: "invoice" }, rules()).kind, "ask");
  assert.deepEqual(judgeDesktopCall("desktop_type", { ref: "@w1:e3", text: "invoice" }, rules({ grant: () => true })), { kind: "free" });
  const submit = judgeDesktopCall("desktop_type", { ref: "@w1:e3", text: "invoice\n" }, rules({ grant: () => true }));
  assert.equal(submit.kind === "ask" && submit.always, true);
  for (const name of ["desktop_type", "desktop_set-value", "desktop_clear", "desktop_get"]) {
    const v = judgeDesktopCall(name, { ref: "@w1:e4", text: "hunter2" }, rules({ grant: () => true }));
    assert.equal(v.kind, "refuse", name);
    assert.match((v as { message: string }).message, /password/);
  }
});

test("agent-desktop: a control from no snapshot on record, a notification's button and an unknown command ask every time", () => {
  seed();
  const stale = judgeDesktopCall("desktop_click", { ref: "@zz9:e1" }, rules({ grant: () => true }));
  assert.equal(stale.kind === "ask" && stale.always, true);
  assert.match((stale as { note: string }).note, /Take a snapshot first/);
  assert.equal((judgeDesktopCall("desktop_notification-action", { id: "1", action: "Reply" }, rules({ grant: () => true })) as any).always, true);
  assert.equal((judgeDesktopCall("desktop_something_new", {}, rules({ grant: () => true })) as any).always, true);
  // Launching an app rides a grant; without one it asks.
  assert.equal(judgeDesktopCall("desktop_launch", { app: "gedit" }, rules()).kind, "ask");
  assert.deepEqual(judgeDesktopCall("desktop_launch", { app: "gedit" }, rules({ grant: () => true })), { kind: "free" });
});

test("agent-desktop: against the program's real tool names (agent-desktop 1.4.1, listed over MCP): every one is refused, free or asked on purpose", () => {
  seed();
  // The 75 names the program served on 16 December 2026.
  const REAL = "desktop_snapshot desktop_find desktop_screenshot desktop_get desktop_is desktop_click desktop_double_click desktop_triple_click desktop_right_click desktop_type desktop_set_value desktop_clear desktop_focus desktop_select desktop_toggle desktop_check desktop_uncheck desktop_expand desktop_collapse desktop_scroll desktop_scroll_to desktop_press desktop_key_down desktop_key_up desktop_hover desktop_drag desktop_mouse_move desktop_mouse_click desktop_mouse_down desktop_mouse_up desktop_mouse_wheel desktop_launch desktop_close_app desktop_list_windows desktop_list_displays desktop_list_apps desktop_focus_window desktop_resize_window desktop_move_window desktop_minimize desktop_maximize desktop_restore desktop_list_surfaces desktop_open_system_surface desktop_list_notifications desktop_dismiss_notification desktop_dismiss_all_notifications desktop_notification_action desktop_clipboard_get desktop_clipboard_set desktop_clipboard_clear desktop_wait desktop_status desktop_permissions desktop_version desktop_batch desktop_skills_list desktop_skills_get desktop_skills_path desktop_session_start desktop_session_end desktop_session_list desktop_session_gc desktop_cursor_overlay_enable desktop_cursor_overlay_disable desktop_trace_show desktop_trace_export desktop_sandbox_install desktop_sandbox_create desktop_sandbox_start desktop_sandbox_stop desktop_sandbox_status desktop_sandbox_list desktop_sandbox_rm desktop_sandbox_exec".split(" ");
  assert.equal(REAL.length, 75);
  const refused = REAL.filter((n) => judgeDesktopCall(n, {}, rules({ grant: () => true })).kind === "refuse");
  assert.deepEqual(refused.sort(), [
    "desktop_batch", "desktop_key_down", "desktop_key_up", "desktop_mouse_down", "desktop_mouse_up",
    "desktop_sandbox_create", "desktop_sandbox_exec", "desktop_sandbox_install", "desktop_sandbox_list", "desktop_sandbox_rm",
    "desktop_sandbox_start", "desktop_sandbox_status", "desktop_sandbox_stop", "desktop_trace_export", "desktop_trace_show",
  ]);
  for (const n of ["desktop_skills_get", "desktop_session_start", "desktop_session_gc", "desktop_cursor_overlay_enable", "desktop_list_apps", "desktop_version"]) {
    assert.deepEqual(judgeDesktopCall(n, {}, rules()), { kind: "free" }, n);
  }
  // Keys can be sent to a named app in the background: judged by that app, not by what is in front.
  const bg = judgeDesktopCall("desktop_press", { app: "WhatsApp", combo: "return" }, rules({ grant: () => true, focusedTitle: "Budget.ods - LibreOffice Calc" }));
  assert.equal(bg.kind === "ask" && bg.always, true);
  assert.match((bg as { summary: string }).summary, /sent to WhatsApp, without bringing it forward/);
  // A click inside a window chosen by id: the claw cannot say what is there.
  const blind = judgeDesktopCall("desktop_mouse_click", { window_id: "w7", window_xy: "10,10" }, rules({ grant: () => true }));
  assert.equal(blind.kind === "ask" && blind.always, true);
  // The click schema's own argument name is ref_id.
  assert.deepEqual(judgeDesktopCall("desktop_click", { ref_id: "@w1:e1", timeout_ms: 5000 }, rules()), { kind: "free" });
});

test("agent-desktop: the rules follow the connector whatever name it was added under, and touch no other connector", () => {
  const all = [
    { serverId: "my-desktop", remoteName: "desktop_snapshot" },
    { serverId: "my-desktop", remoteName: "desktop_sandbox_exec" },
    { serverId: "notes", remoteName: "desktop_note_create" },
    { serverId: "notes", remoteName: "list_notes" },
  ];
  assert.equal(isAgentDesktopTool(all[1], all), true, "added under another name, still held to the rules");
  assert.equal(isAgentDesktopTool({ serverId: "agent-desktop", remoteName: "anything" }, all), true);
  assert.equal(isAgentDesktopTool(all[2], all), false, "another connector with a desktop_ tool is not it");
  assert.equal(isAgentDesktopTool(undefined, all), false);
});

// --- Show me where ----------------------------------------------------------------

/** The calculator as agent-desktop 1.4.1 really reported it on a 1280x800 screen (16 Dec 2026). */
const CALC = `{"version":"2.7","ok":true,"command":"snapshot","data":{"app":"gnome-calculator","snapshot_id":"s1r6dv6b5ec1ai","tree":{"role":"window","bounds":{"height":498.0,"width":360.0,"x":460.0,"y":165.0},"children":[{"role":"button","name":"7","ref_id":"@s1r6dv6b5ec1ai:e6","bounds":{"height":44.0,"width":62.0,"x":476.0,"y":455.0}},{"role":"button","name":"=","ref_id":"@s1r6dv6b5ec1ai:e28"}]}}}`;

test("show me where: a control's place comes from the snapshot's own bounds, and the ring is that place as a share of the screen", async () => {
  const { whereIs, ringOn } = await import("./agent-desktop.js");
  forgetSnapshots();
  rememberSnapshot(CALC);
  const seven = whereIs("@s1r6dv6b5ec1ai:e6")!;
  assert.deepEqual(seven, { app: "gnome-calculator", role: "button", name: "7", bounds: { x: 476, y: 455, width: 62, height: 44 }, window: { x: 460, y: 165, width: 360, height: 498 } });
  // 6 px of room round it, as fractions of a 1280x800 screen.
  assert.deepEqual(ringOn(seven.bounds!, { w: 1280, h: 800 }), { left: 0.36719, top: 0.56125, width: 0.05781, height: 0.07 });
  assert.equal(whereIs("@s1r6dv6b5ec1ai:e28")!.bounds, undefined, "a control snapshotted without bounds has no place");
  assert.equal(whereIs("@nosuch:e1"), null);
  // A position that is not on the screen (a desktop that reports places inside the window only): no ring, never a wrong one.
  assert.equal(ringOn({ x: 1300, y: 10, width: 62, height: 44 }, { w: 1280, h: 800 }), null);
  assert.equal(ringOn({ x: -5, y: 10, width: 62, height: 44 }, { w: 1280, h: 800 }), null);
});

test("show me where: the tool shows the HUD the screen with the control ringed, presses nothing, asks nothing, and exists only with the connector", async () => {
  const { executeTool, setScreenPictureForTests, syncShowWhereTool, toolDefinitions } = await import("./tools.js");
  forgetSnapshots();
  rememberSnapshot(CALC);
  const shown: { event: string; data: any }[] = [];
  let cards = 0;
  const ctx: any = { emit: (event: string, data: any) => shown.push({ event, data }), requestApproval: async () => { cards++; return true; } };
  try {
    setScreenPictureForTests(async () => ({ ok: true, data: "iVBORw0KGgo=", screen: { w: 1280, h: 800 } }));
    const out = String(await executeTool("show_where", { ref_id: "@s1r6dv6b5ec1ai:e6", say: "Press this one" }, ctx));
    assert.match(out, /^Shown to the operator on the HUD: their screen with the button "7" in gnome-calculator ringed, labelled "Press this one"\. Nothing was pressed\.$/);
    assert.deepEqual(shown[0], { event: "show_where", data: {
      picture: { mime: "image/png", data: "iVBORw0KGgo=" },
      ring: { left: 0.36719, top: 0.56125, width: 0.05781, height: 0.07 },
      label: "Press this one", control: 'button "7"', app: "gnome-calculator",
    } });
    assert.equal(cards, 0, "pointing asks for nothing");
    assert.doesNotMatch(out, /iVBOR/, "the picture is for the operator; the model gets words");
    // No positions in the snapshot, no record of the control, no screen: said plainly, with the way forward.
    assert.match(String(await executeTool("show_where", { ref_id: "@s1r6dv6b5ec1ai:e28" }, ctx)), /Take it again with include_bounds: true/);
    assert.match(String(await executeTool("show_where", { ref_id: "@gone:e1" }, ctx)), /no record of that control/);
    setScreenPictureForTests(async () => ({ ok: false, error: "no working screenshot tool" }));
    assert.match(String(await executeTool("show_where", { ref_id: "@s1r6dv6b5ec1ai:e6" }, ctx)), /Tell the operator in words where it is: the button "7" in gnome-calculator/);
    assert.equal(shown.length, 1);
  } finally {
    setScreenPictureForTests(null);
  }
  // The tool is on the roster only while an agent-desktop connector is.
  const has = () => toolDefinitions.some((t) => t.name === "show_where");
  assert.equal(syncShowWhereTool([]), false);
  assert.equal(has(), false);
  assert.equal(syncShowWhereTool([{ serverId: "deskhands", remoteName: "desktop_snapshot" }, { serverId: "deskhands", remoteName: "desktop_click" }]), true);
  assert.equal(has(), true);
  syncShowWhereTool([{ serverId: "notes", remoteName: "list_notes" }]);
  assert.equal(has(), false, "connector gone, tool gone");
});
