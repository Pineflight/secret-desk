#!/usr/bin/env node
// Smoke test of the browser sidecar: do sign-in sessions survive a restart of the container? (SD-136)
//
//   docker build -t secret-desk-browser docker/browser     (once, or set SECRET_DESK_BROWSER_IMAGE)
//   pnpm install                                             (playwright-core)
//   node scripts/browser-session-smoke.mjs
//
// What it does: starts the sidecar image on a throw-away volume, publishes the DevTools port on 127.0.0.1 only, adds two made-up
// cookies (one session cookie without an expiry date, one with an expiry date) over CDP, restarts the container like
// `docker restart` does (SIGTERM, then start), connects again and checks that both cookies are still there. It prints only cookie
// names and counts, never a value of a real session, and removes the container and the volume at the end. Needs Docker, no accounts,
// no network access. Exit code 0 = both cookies survived, 1 = lost, 2 = the test could not run.
//
// Environment: SECRET_DESK_BROWSER_IMAGE (default secret-desk-browser), SECRET_DESK_SMOKE_PORT (default 19222),
// SECRET_DESK_SMOKE_SETTLE_SECONDS (wait between adding the cookies and the restart, default 2: a restart right after a sign-in is
// the hard case, because Chromium writes new cookies to disk only every 30 seconds; use 40 to test the session cookie alone).
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const requireFromAutomation = createRequire(join(root, "packages", "automation", "package.json"));
const image = process.env.SECRET_DESK_BROWSER_IMAGE || "secret-desk-browser";
const port = Number(process.env.SECRET_DESK_SMOKE_PORT || 19222);
const name = `secret-desk-smoke-${randomBytes(4).toString("hex")}`;
const volume = `${name}-profile`;
const COOKIE_URL = "https://session-smoke.example/";
const STOP_SECONDS = 10;
const SETTLE_SECONDS = Number(process.env.SECRET_DESK_SMOKE_SETTLE_SECONDS || 2);

function docker(args, { allowFail = false } = {}) {
  const r = spawnSync("docker", args, { encoding: "utf8", timeout: 120_000 });
  if (r.status !== 0 && !allowFail) throw new Error(`docker ${args[0]} failed: ${(r.stderr || "").split("\n")[0]}`);
  return r;
}

async function waitForCdp(timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("the DevTools endpoint did not answer in time");
}

async function withContext(chromium, work) {
  await waitForCdp();
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 30_000 });
  try {
    const context = browser.contexts()[0];
    if (!context) throw new Error("the browser has no default context");
    return await work(context);
  } finally {
    await browser.close().catch(() => undefined);
  }
}

function cleanup(secretDir) {
  docker(["rm", "-f", name], { allowFail: true });
  docker(["volume", "rm", "-f", volume], { allowFail: true });
  rmSync(secretDir, { recursive: true, force: true });
}

async function main() {
  let chromium;
  try {
    ({ chromium } = requireFromAutomation("playwright-core"));
  } catch {
    console.error("playwright-core is not installed (pnpm install).");
    return 2;
  }
  const secretDir = mkdtempSync(join(tmpdir(), "secret-desk-smoke-"));
  const passwordFile = join(secretDir, "vnc-password");
  // Made-up throw-away value for the VNC login of this test container (at least 8 characters).
  writeFileSync(passwordFile, `${randomBytes(9).toString("hex")}\n`, { mode: 0o644 });
  chmodSync(passwordFile, 0o644);
  try {
    docker(["volume", "create", volume]);
    // The volume is owned by root at first; the browser user (uid 10001) must be able to write to it.
    docker(["run", "--rm", "-v", `${volume}:/profile`, "--user", "0", "--entrypoint", "chown", image, "-R", "10001:10001", "/profile"]);
    docker(["run", "-d", "--name", name, "-p", `127.0.0.1:${port}:9222`, "-v", `${volume}:/profile`, "-v", `${passwordFile}:/run/secrets/vnc-password:ro`, "--stop-timeout", String(STOP_SECONDS), image]);

    const expires = Math.floor(Date.now() / 1000) + 3600;
    await withContext(chromium, async (context) => {
      await context.addCookies([
        { name: "smoke_session", value: "made-up-1", url: COOKIE_URL },
        { name: "smoke_persistent", value: "made-up-2", url: COOKIE_URL, expires },
      ]);
      await new Promise((r) => setTimeout(r, SETTLE_SECONDS * 1000));
    });

    docker(["restart", "-t", String(STOP_SECONDS), name]);

    const found = await withContext(chromium, async (context) => (await context.cookies(COOKIE_URL)).map((c) => c.name).sort());
    const missing = ["smoke_persistent", "smoke_session"].filter((n) => !found.includes(n));
    console.log(`cookies after restart: ${found.length} (${found.join(", ") || "none"})`);
    if (missing.length === 0) {
      console.log("OK: session cookie and persistent cookie survived the restart.");
      return 0;
    }
    console.log(`LOST: ${missing.join(", ")}`);
    return 1;
  } catch (err) {
    console.error(`could not run the test: ${err.message}`);
    return 2;
  } finally {
    cleanup(secretDir);
  }
}

process.exitCode = await main();
