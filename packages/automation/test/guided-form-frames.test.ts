import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { FakeDriver, RecipeSchema, describeSelector, loadRecipeFile, selectorProblem, signIn, type Recipe } from "../src/index.js";
import { sampleRecipe } from "./helpers.js";

const EMAIL = "alice.example@example.test";
const TYPED_PW = "fake-typed-value-2";
const CODE = "313131";
const APP = "https://example.test/app/home";
const IDP_FRAME = 'iframe[src*="idmsa.example.test"]';
const RECIPES = resolve(import.meta.dirname, "../../../recipes");

/** A guided sign-in whose fields sit in an iframe, with a code in single-digit boxes and a trust prompt after it. */
const FRAMED_FORM = {
  start: "https://example.test/login",
  steps: [
    { fill: { frame: IDP_FRAME, css: "#email", value: "{{login.username}}" } },
    { click: { frame: IDP_FRAME, role: "button", name: "Next" } },
    { waitFor: { visible: { frame: IDP_FRAME, css: "#pw" }, timeoutSeconds: 0.05 } },
    { fill: { frame: IDP_FRAME, css: "#pw", value: "{{login.password}}" } },
    { click: { frame: IDP_FRAME, role: "button", name: "Log in" } },
  ],
  mfa: { detect: { visible: { frame: IDP_FRAME, css: "#code" } }, field: { frame: IDP_FRAME, css: "#code", first: true }, split: true },
  trust: { frame: IDP_FRAME, role: "button", name: "Trust", first: true },
};

function recipeWith(form: Record<string, unknown>): Recipe {
  return sampleRecipe({ login: { expect: { url: "^https://example\\.test/app" }, message: "Bitte anmelden", form } });
}

/** Fake sign-in page: the code goes into the boxes one digit at a time; the trust prompt appears once the code is in. */
function framedSite(opts: { trustShown: boolean }): { driver: FakeDriver; digits: string[] } {
  const digits: string[] = [];
  const driver = new FakeDriver({
    pollMs: 2,
    visible: [`css #email in frame ${IDP_FRAME}`, `button "Next" in frame ${IDP_FRAME}`, `button "Log in" in frame ${IDP_FRAME}`],
    on: (e, d) => {
      if (e.action === "goto") return;
      if (e.key === `button "Next" in frame ${IDP_FRAME}`) d.visible.add(`css #pw in frame ${IDP_FRAME}`);
      if (e.key === `button "Log in" in frame ${IDP_FRAME}`) d.visible.add(`css #code in frame ${IDP_FRAME}`);
      if (e.action === "press") {
        digits.push(e.key);
        if (digits.length === 6) {
          d.visible.delete(`css #code in frame ${IDP_FRAME}`);
          if (opts.trustShown) d.visible.add(`button "Trust" in frame ${IDP_FRAME}`);
          else d.url = APP;
        }
      }
      if (e.key === `button "Trust" in frame ${IDP_FRAME}`) {
        d.visible.delete(`button "Trust" in frame ${IDP_FRAME}`);
        d.url = APP;
      }
    },
  });
  return { driver, digits };
}

describe("selector frame", () => {
  it("accepts a frame on any kind of search and describes it in the message", () => {
    expect(selectorProblem({ frame: IDP_FRAME, css: "#a" })).toBeUndefined();
    expect(describeSelector({ frame: "iframe", css: "#a" })).toBe("css #a in frame iframe");
    expect(describeSelector({ frame: "iframe", role: "button", name: "Go" })).toBe('button "Go" in frame iframe');
    expect(describeSelector({ frame: "iframe", role: "button" })).toBe("button in frame iframe");
    expect(describeSelector({ frame: "iframe", label: "Mail" })).toBe('Feld "Mail" in frame iframe');
    expect(describeSelector({ frame: "iframe", text: "Hi" })).toBe('Text "Hi" in frame iframe');
    expect(describeSelector({ frame: "iframe", placeholder: "Search" })).toBe('Platzhalter "Search" in frame iframe');
    expect(describeSelector({ frame: "iframe", testid: "t" })).toBe("testid t in frame iframe");
    expect(describeSelector({ role: "button", name: "Go" })).toBe('button "Go"');
  });

  it("does not count the frame as a second way to search", () => {
    expect(selectorProblem({ frame: "iframe" } as never)).toBe("Genau eines von role, label, text, placeholder, testid oder css angeben");
  });
});

describe("login.form with trust, split code and frames", () => {
  it("accepts the form with a split code, an optional submit and a trust prompt", () => {
    const parsed = RecipeSchema.safeParse(recipeWith(FRAMED_FORM));
    expect(parsed.success).toBe(true);
  });

  it("refuses variables in the trust prompt", () => {
    const form = { ...FRAMED_FORM, trust: { role: "button", name: "{{login.password}}" } };
    expect(() => recipeWith(form)).toThrow("No variables allowed here");
  });

  it("types the code key by key into the boxes, never as a fill, and does not press a submit button", async () => {
    const { driver, digits } = framedSite({ trustShown: false });
    const events: string[] = [];
    const creds = { username: EMAIL, password: TYPED_PW };
    const result = await signIn(recipeWith(FRAMED_FORM), creds, driver, { requestCode: async () => CODE, onEvent: (e) => events.push(e.type) }, { pollMs: 2, settleMs: 5, landingMs: 50 });
    expect(result.url).toBe(APP);
    expect(digits.join("")).toBe(CODE);
    expect(driver.filled.get(`css #code in frame ${IDP_FRAME}`)).toBeUndefined();
    expect(driver.calls).toContain(`click css #code in frame ${IDP_FRAME}`);
    expect(events).toContain("needs");
    expect(JSON.stringify({ events, calls: driver.calls })).not.toContain(CODE);
  });

  it("clicks the trust prompt once it shows after the code", async () => {
    const { driver, digits } = framedSite({ trustShown: true });
    const creds = { username: EMAIL, password: TYPED_PW };
    const result = await signIn(recipeWith(FRAMED_FORM), creds, driver, { requestCode: async () => CODE }, { pollMs: 2, settleMs: 5, landingMs: 50 });
    expect(result.url).toBe(APP);
    expect(digits).toHaveLength(6);
    expect(driver.calls).toContain(`click button "Trust" in frame ${IDP_FRAME}`);
  });

  it("loads the three Apple recipes with their guided sign-in", async () => {
    for (const file of ["apple-push-key.yaml", "apple-sign-in-key.yaml", "app-store-connect-team-key.yaml", "app-store-connect-in-app-purchase-key.yaml"]) {
      const recipe = await loadRecipeFile(resolve(RECIPES, file));
      const form = recipe.login?.form;
      expect(form, file).toBeDefined();
      expect(form?.mfa?.split, file).toBe(true);
      expect(form?.mfa?.submit, file).toBeUndefined();
      expect(form?.trust, file).toBeDefined();
      expect(recipe.login?.checkUrl, file).toBeDefined();
      const values = JSON.stringify(form?.steps);
      expect(values, file).toContain("{{login.username}}");
      expect(values, file).toContain("{{login.password}}");
      expect(values, file).toContain('iframe[src*=\\"idmsa.apple.com\\"]');
    }
  });
});
