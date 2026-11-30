import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PlaywrightDriver, WaitTimeoutError, findChrome, loadRecipeFile, type Recipe } from "../src/index.js";

// The code step of the three Apple recipes: which code boxes the recipe looks for, in which frame, and what a real browser
// finds on a page that has the same markup (six boxes, class form-security-code-input) in a frame nested in another frame.

const RECIPES = resolve(import.meta.dirname, "../../../recipes");
const APPLE_RECIPES = ["apple-push-key.yaml", "apple-sign-in-key.yaml", "app-store-connect-team-key.yaml"];
const CODE_CSS = 'input.form-security-code-input:visible, input[id^="char"]:visible, input[autocomplete="one-time-code"]:visible, input[name="securityCode"]:visible';
const IDMSA = 'iframe[src*="idmsa.apple.com"]';
const NESTED = 'iframe[src*="appleid.apple.com"] >> iframe[src*="idmsa.apple.com"]';

const fixtureHtml = readFileSync(resolve(import.meta.dirname, "fixtures/apple-code-page.html"), "utf8");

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

  it.each(APPLE_RECIPES)("%s types the code key by key and answers the 'continue with password' page", async (file) => {
    const recipe = await loadRecipeFile(resolve(RECIPES, file));
    const form = recipe.login!.form!;
    expect(form.mfa?.split).toBe(true);
    expect(form.prompts.length).toBe(2);
    expect(form.prompts[0]!.click).toMatchObject({ frame: IDMSA, role: "button" });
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

/** Outer page with the Apple ID frame, which holds the idmsa frame (the code boxes); `?code` opens the boxes. */
function outerPage(withCode: boolean): string {
  const inner = `/idmsa.apple.com/signin${withCode ? "#code" : ""}`;
  return `<!doctype html><html><body><h1>Sign in</h1><iframe src="/appleid.apple.com/widget?inner=${encodeURIComponent(inner)}"></iframe></body></html>`;
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (url.pathname === "/") res.end(outerPage(url.searchParams.has("code")));
    else if (url.pathname === "/appleid.apple.com/widget") res.end(`<!doctype html><html><body><iframe src="${url.searchParams.get("inner") ?? ""}"></iframe></body></html>`);
    else if (url.pathname === "/idmsa.apple.com/signin") res.end(fixtureHtml);
    else {
      res.statusCode = 404;
      res.end("");
    }
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((ok) => (server ? server.close(() => ok()) : ok())));

describe.skipIf(!chrome)("Apple code step in a real browser (fixture, nested frame)", () => {
  async function openPage(withCode: boolean): Promise<PlaywrightDriver> {
    const profileDir = join(await mkdtemp(join(tmpdir(), "sd-apple-code-")), "p");
    const driver = new PlaywrightDriver({ headless: true, profileDir, ...(chrome ? { chromePath: chrome } : {}) });
    await driver.open();
    await driver.goto(`http://127.0.0.1:${port}/${withCode ? "?code=1" : ""}`);
    return driver;
  }

  it("finds the six boxes in the nested frame once they are shown, and nowhere else", async () => {
    const driver = await openPage(true);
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
    const driver = await openPage(false);
    try {
      const alternatives = [{ frame: NESTED, css: CODE_CSS, first: true }, { css: CODE_CSS, first: true }];
      await expect(driver.waitFor({ any: alternatives.map((visible) => ({ visible })) }, 500)).rejects.toBeInstanceOf(WaitTimeoutError);
    } finally {
      await driver.close();
    }
  }, 60_000);
});
