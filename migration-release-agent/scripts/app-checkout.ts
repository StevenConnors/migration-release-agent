import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appCheckout } from "../bot/lib/app-root.js";
import { appSource } from "../bot/lib/app-source.js";

// Check out the reviewed application at the pinned base commit. A checkout
// with local edits is refused: the runner starts its services.
const url = `https://github.com/${appSource.repository}.git`;
const git = (...args: string[]) =>
  execFileSync("git", ["-C", appCheckout, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const has = (rev: string) => {
  try { git("cat-file", "-e", rev); return true; } catch { return false; }
};

if (!existsSync(`${appCheckout}/.git`)) execFileSync("git", ["clone", "--quiet", url, appCheckout], { stdio: "inherit" });
if (git("config", "--get", "remote.origin.url") !== url) {
  throw new Error(`${appCheckout} is not a checkout of ${appSource.repository}. Remove it and rerun.`);
}
if (!has(`${appSource.baseSha}^{commit}`)) git("fetch", "--quiet", "origin", appSource.baseSha);
if (git("rev-parse", "HEAD") !== appSource.baseSha) git("checkout", "--quiet", "--detach", appSource.baseSha);
if (git("status", "--porcelain")) {
  throw new Error(`${appCheckout} has local changes. Remove it and rerun to restore ${appSource.baseSha.slice(0, 12)}.`);
}
