/**
 * `npm run hud`: open the HUD in the operator's browser, with the one-time key
 * that lets a browser in (auth.ts). Run by the operator, in a terminal of
 * their own, so it can read the key file that the sandbox hides from every
 * command the claw runs.
 */
import { config } from "./config.js";
import { runningHudLink } from "./auth.js";
import { openInBrowser } from "./first-run.js";

const host = ["0.0.0.0", "::", ""].includes(config.server.host) ? "127.0.0.1" : config.server.host;
const base = `http://${host}:${config.server.port}`;
const link = runningHudLink(base);
if (!link) {
  console.error("\n  No HUD key found. Is Cunning Claw running from this folder? Start it (npm run dev), then try again.\n");
  process.exit(1);
}
openInBrowser(link);
console.log(`\n  Opening the HUD. If no browser opens, paste this into one (it works once):\n\n  ${link}\n`);
