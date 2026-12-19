import test from "node:test";
import assert from "node:assert/strict";
import { buildLinks, type LinkFacts } from "./links.js";

const facts = (over: Partial<LinkFacts> = {}): LinkFacts => ({
  brains: [
    { id: "flash", label: "Flash", ready: true, active: true, local: false },
    { id: "local", label: "Offline", ready: true, active: false, local: true },
    { id: "opus", label: "Opus", ready: false, active: false, local: false },
  ],
  telegram: { enabled: true, chats: 2 },
  discord: { enabled: false, users: 0 },
  ntfy: { enabled: false },
  pocket: { paired: true },
  home: { enabled: false, link: "off" },
  mail: { accounts: 0 },
  boxes: [{ id: "forge-box", label: "Forge box" }],
  connectors: [
    { id: "canva", label: "Canva", category: "Design", status: "connected", tools: 31, configured: true, popular: true, held: 0 },
    { id: "cloudflare", label: "Cloudflare", category: "Developer", status: "needs_auth", tools: 0, configured: true, popular: false, held: 0 },
    { id: "notion", label: "Notion", category: "Productivity", status: "not_connected", tools: 0, configured: false, popular: true, held: 0 },
    { id: "obscure", label: "Obscure", category: "Other", status: "not_connected", tools: 0, configured: false, popular: false, held: 0 },
  ],
  ...over,
});

const byId = (f: LinkFacts) => new Map(buildLinks(f).nodes.map((n) => [n.id, n]));

test("each thing the claw is attached to is one node with an honest state", () => {
  const n = byId(facts());
  assert.equal(n.get("brain:flash")!.state, "live");
  assert.equal(n.get("brain:local")!.state, "ready");
  assert.equal(n.get("brain:opus")!.state, "off");
  assert.equal(n.get("line:telegram")!.state, "live");
  assert.equal(n.get("line:discord")!.state, "off");
  assert.equal(n.get("line:pocket")!.state, "live");
  assert.equal(n.get("connector:canva")!.state, "live");
  assert.equal(n.get("connector:cloudflare")!.state, "needs");
  assert.equal(n.get("machine:box:forge-box")!.state, "ready");
});

test("a connector that is not set up is a ghost only if it is a popular one, and is never counted", () => {
  const out = buildLinks(facts());
  const n = new Map(out.nodes.map((x) => [x.id, x]));
  assert.equal(n.get("connector:notion")!.state, "ghost");
  assert.equal(n.has("connector:obscure"), false, "the whole catalogue would bury what is real");
  // Counted: 3 brains, 4 lines, 1 box, 2 connectors. Live: flash, telegram, pocket, canva.
  assert.equal(out.total, 10);
  assert.equal(out.live, 4);
});

test("tools that changed since approval show as needing the operator, not as connected", () => {
  const f = facts();
  f.connectors[0].held = 2;
  const canva = byId(f).get("connector:canva")!;
  assert.equal(canva.state, "needs");
  assert.ok(canva.detail.includes("2 tools changed"));
});

test("nothing personal reaches the picture: counts, never ids, hosts or commands", () => {
  // The facts type has no field for a chat id, a host or a command, and what
  // free text there is (a box label, a connector label from mcp.json) is cut
  // down to plain characters before it is drawn.
  const f = facts({ boxes: [{ id: "box1", label: "chris@192.168.1.20:/home/chris <script>" }] });
  const out = buildLinks(f);
  const text = JSON.stringify(out);
  assert.ok(!text.includes("@"));
  assert.ok(!text.includes("<"));
  assert.ok(text.includes("2 chats allowed"));
  assert.ok(out.nodes.every((n) => n.label.length <= 28));
});

test("a second mailbox and the house appear only when they are set up", () => {
  assert.equal(byId(facts()).has("line:mail"), false);
  assert.equal(byId(facts()).has("machine:home"), false);
  const n = byId(facts({ mail: { accounts: 2 }, home: { enabled: true, link: "live" } }));
  assert.equal(n.get("line:mail")!.detail, "2 named accounts.");
  assert.equal(n.get("machine:home")!.state, "live");
});
