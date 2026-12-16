#!/usr/bin/env node
// Push-to-talk, for the desktop's keyboard shortcut (src/ptt.ts says why).
//
//   node bin/ptt.mjs <the claw's home folder> <port>
//
// The Keys page shows the exact line to paste, with both filled in. It reads
// the claw's own token from <home>/.env, which only the operator's account
// can read and the sandbox hides, and asks the running claw to start or stop
// listening. Plain JavaScript and Node's own fetch: no build, no packages, so
// it starts fast enough for a key press.
import fs from "node:fs";
import path from "node:path";

const [home, portArg] = process.argv.slice(2);
const port = Number(portArg) || 3900;
if (!home) {
  console.error("Usage: node bin/ptt.mjs <the claw's home folder> <port>. The Keys page shows the line to use.");
  process.exit(2);
}

let token = "";
try {
  for (const line of fs.readFileSync(path.join(home, ".env"), "utf-8").split("\n")) {
    const m = line.trim().replace(/^export\s+/, "").match(/^CLAW_TOKEN\s*=\s*(.*)$/);
    if (m) token = m[1].trim().replace(/^(['"])(.*)\1$/, "$2");
  }
} catch {
  console.error(`Cannot read ${path.join(home, ".env")}. Is that the claw's folder?`);
  process.exit(1);
}
if (!token) {
  console.error("No CLAW_TOKEN in the claw's .env yet. Start the claw once and it makes one.");
  process.exit(1);
}

try {
  const res = await fetch(`http://127.0.0.1:${port}/api/ptt`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(`The claw said ${res.status}: ${out.error ?? out.message ?? "no reason given"}`);
    process.exit(1);
  }
  console.log(out.message ?? out.state ?? "ok");
} catch {
  console.error(`The claw is not answering on port ${port}. Is it running?`);
  process.exit(1);
}
