import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PlaywrightDriver, WaitTimeoutError, findChrome, loadRecipeFile, type Recipe } from "../src/index.js";

// The code step of the three Apple recipes: which code boxes the recipe looks for, in which frame, and what a real browser
// finds on pages with the same kinds of markup in a frame nested in another frame.

const RECIPES = resolve(import.meta.dirname, "../../../recipes");
const APPLE_RECIPES = ["apple-push-key.yaml", "apple-sign-in-key.yaml", "app-store-connect-team-key.yaml", "app-store-connect-in-app-purchase-key.yaml"];
const CODE_CSS =
  'input.form-security-code-input:visible, input[id^="char"]:visible, input[autocomplete="one-time-code"]:visible, input[name="securityCode"]:visible, input[type="tel"][maxlength="1"]:visible, input[inputmode="numeric"]:visible, .sms-code input:visible, .verify-device input[type="tel"]:visible';
const IDMSA = 'iframe[src*="idmsa.apple.com"]';
const NESTED = 'iframe[src*="appleid.apple.com"] >> iframe[src*="idmsa.apple.com"]';

const fixtureHtml = readFileSync(resolve(import.meta.dirname, "fixtures/apple-code-page.html"), "utf8");

// Variants: six single-digit tel boxes in a container named sms-code; a device screen without any box.
const SMS_HTML = `<!doctype html><html><body><h1>Enter the code</h1><div class="sms-code">${'<input type="tel" maxlength="1" inputmode="numeric">'.repeat(6)}</div><a href="#">Didn't get a code?</a></body></html>`;
const VERIFY_HTML = `<!doctype html><html><body><h1>Sign in with your Apple Account</h1><div class="verify-device"><p>Tap Allow on your iPhone.</p></div></body></html>`;

/** The page's own detection alternatives (the same three places the recipes check), as the recipe writes them. */
function codeAlternatives(recipe: Recipe) {
  const form = recipe.login?.form;
  const detect = form?.mfa?.detect as { any?: { visible: { frame?: string; css: string } }[] };
  return detect.any ?? [];
}

describe("Apple recipes: code step", () => {
  it.each(APPLE_RECIPES)("%s looks for the code boxes in the idmsa frame, the nested frame and the page", async (file) => {
    const recipe = await loadRecipeFile(resolve(RECIPES, file));
    const alternatives = codeAlternatives(recipe);
    expect(alternatives.map((a) => a.visible.frame ?? null)).toEqual([IDMSA, NESTED, null]);
    for (const a of alternatives) expect(a.visible.css).toBe(CODE_CSS);
    const fields = recipe.login?.form?.mfa?.field;
    expect(Array.isArray(fields) ? fields.length : 0).toBe(3);
  });

  it.each(APPLE_RECIPES)("%s types the code key by key, answers the 'continue with password' page and waits five minutes", async (file) => {
    const recipe = await loadRecipeFile(resolve(RECIPES, file));
    const form = recipe.login!.form!;
    expect(form.mfa?.split).toBe(true);
    expect(form.prompts.length).toBe(2);
    expect(form.prompts[0]!.click).toMatchObject({ frame: IDMSA, role: "button" });
    expect(form.resultSeconds).toBe(300);
  });

  it("the fixture has six code boxes with the class the recipes look for", () => {
    expect(fixtureHtml.match(/class="form-security-code-input"/g)).toHaveLength(6);
  });
});

const chrome = (() => {
  try {
    return findChrome();
  } catch {
    return undefined;
  }
})();

let server: Server;
let port = 0;

/** The code frames a test can open: `code` shows the boxes (after the password), `hidden` has them hidden, the others are variants. */
const FRAMES: Record<string, string> = {
  code: "/idmsa.apple.com/signin#code",
  hidden: "/idmsa.apple.com/signin",
  sms: "/idmsa.apple.com/sms",
  verify: "/idmsa.apple.com/verify",
};

/** Outer page with the Apple ID frame, which holds the idmsa frame (the code step). */
function outerPage(inner: string): string {
  return `<!doctype html><html><body><h1>Sign in</h1><iframe src="/appleid.apple.com/widget?inner=${encodeURIComponent(inner)}"></iframe></body></html>`;
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (url.pathname === "/") res.end(outerPage(FRAMES[url.searchParams.get("frame") ?? "hidden"] ?? FRAMES["hidden"]!));
    else if (url.pathname === "/appleid.apple.com/widget") res.end(`<!doctype html><html><body><iframe src="${url.searchParams.get("inner") ?? ""}"></iframe></body></html>`);
    else if (url.pathname === "/idmsa.apple.com/signin") res.end(fixtureHtml);
    else if (url.pathname === "/idmsa.apple.com/sms") res.end(SMS_HTML);
    else if (url.pathname === "/idmsa.apple.com/verify") res.end(VERIFY_HTML);
    else {
      res.statusCode = 404;
      res.end("");
    }
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((ok) => (server ? server.close(() => ok()) : ok())));

describe.skipIf(!chrome)("Apple code step in a real browser (fixtures, nested frame)", () => {
  async function openPage(frame: keyof typeof FRAMES): Promise<PlaywrightDriver> {
    const profileDir = join(await mkdtemp(join(tmpdir(), "sd-apple-code-")), "p");
    const driver = new PlaywrightDriver({ headless: true, profileDir, ...(chrome ? { chromePath: chrome } : {}) });
    await driver.open();
    await driver.goto(`http://127.0.0.1:${port}/?frame=${frame}`);
    return driver;
  }

  it("finds the six boxes in the nested frame once they are shown, and nowhere else", async () => {
    const driver = await openPage("code");
    try {
      const nested = { frame: NESTED, css: CODE_CSS, first: true };
      await driver.waitFor({ visible: nested }, 10_000);
      expect(await driver.isVisible(nested)).toBe(true);
      expect(await driver.isVisible({ frame: IDMSA, css: CODE_CSS, first: true })).toBe(false);
      expect(await driver.isVisible({ css: CODE_CSS, first: true })).toBe(false);
      // The first box is what the field alternatives pick.
      expect(await driver.isVisible({ frame: NESTED, css: 'input[id^="char0"]', first: true })).toBe(true);
    } finally {
      await driver.close();
    }
  }, 60_000);

  it("finds nothing while the boxes are hidden (before the password)", async () => {
    const driver = await openPage("hidden");
    try {
      const alternatives = [{ frame: NESTED, css: CODE_CSS, first: true }, { css: CODE_CSS, first: true }];
      await expect(driver.waitFor({ any: alternatives.map((visible) => ({ visible })) }, 500)).rejects.toBeInstanceOf(WaitTimeoutError);
    } finally {
      await driver.close();
    }
  }, 60_000);

  it("finds the tel boxes of an sms-code container in the nested frame", async () => {
    const driver = await openPage("sms");
    try {
      await driver.waitFor({ visible: { frame: NESTED, css: CODE_CSS, first: true } }, 10_000);
      expect(await driver.isVisible({ frame: NESTED, css: 'input[type="tel"][maxlength="1"]', first: true })).toBe(true);
    } finally {
      await driver.close();
    }
  }, 60_000);

  it("does not take the device screen (no code box) for the code step", async () => {
    const driver = await openPage("verify");
    try {
      await expect(driver.waitFor({ visible: { frame: NESTED, css: CODE_CSS, first: true } }, 500)).rejects.toBeInstanceOf(WaitTimeoutError);
    } finally {
      await driver.close();
    }
  }, 60_000);
});
