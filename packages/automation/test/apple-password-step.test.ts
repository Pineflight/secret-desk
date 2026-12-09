import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { FakeDriver, LoginError, RecipeSchema, loadRecipeFile, signIn, type LoginEvent, type Recipe } from "../src/index.js";
import { sampleRecipe } from "./helpers.js";

// The Apple sign-in widget keeps the password field in the page before it is shown. The recipes therefore name the visible
// element (`:visible`), and Enter continues the form after the Apple ID. The fake page below models that order of events:
// the password field exists from the start but only becomes visible after Enter in the Apple ID field.

const EMAIL = "alice.example@example.test";
const TYPED_PW = "fake-typed-value-3";
const IDP_FRAME = 'iframe[src*="idmsa.apple.com"]';
const APP = "https://example.test/app/home";
const RECIPES = resolve(import.meta.dirname, "../../../recipes");

const EMAIL_SEL = '#account_name_text_field:visible, input[type="email"]:visible';
const PASSWORD_SEL = '#password_text_field:visible, input[type="password"]:visible';
const inFrame = (css: string) => `css ${css} in frame ${IDP_FRAME}`;

/** The steps of the Apple sign-in form as the recipes write them (email, Enter, password, Enter). */
const APPLE_FORM = {
  start: "https://example.test/login",
  steps: [
    { waitFor: { visible: { frame: IDP_FRAME, css: EMAIL_SEL, first: true }, timeoutSeconds: 0.2 } },
    { fill: { frame: IDP_FRAME, css: EMAIL_SEL, first: true, value: "{{login.username}}" } },
    { press: { frame: IDP_FRAME, css: EMAIL_SEL, first: true, key: "Enter" } },
    { waitFor: { visible: { frame: IDP_FRAME, css: PASSWORD_SEL, first: true }, timeoutSeconds: 0.2 } },
    { fill: { frame: IDP_FRAME, css: PASSWORD_SEL, first: true, value: "{{login.password}}" } },
    { press: { frame: IDP_FRAME, css: PASSWORD_SEL, first: true, key: "Enter" } },
  ],
};

function appleRecipe(form: Record<string, unknown> = APPLE_FORM): Recipe {
  return sampleRecipe({ login: { expect: { url: "^https://example\\.test/app" }, form } });
}

/** A page where the password field is in the DOM but hidden until Enter was pressed in the Apple ID field. */
function appleLikePage(opts: { passwordAfterEnter: boolean }): FakeDriver {
  return new FakeDriver({
    pollMs: 2,
    visible: [inFrame(EMAIL_SEL)],
    on: (e, d) => {
      if (e.action === "goto") d.url = e.key;
      if (e.action === "press" && e.key === "Enter" && d.filled.has(inFrame(EMAIL_SEL)) && opts.passwordAfterEnter) {
        d.visible.add(inFrame(PASSWORD_SEL));
      }
      if (e.action === "press" && e.key === "Enter" && d.filled.has(inFrame(PASSWORD_SEL))) d.url = APP;
    },
  });
}

const creds = () => ({ username: EMAIL, password: TYPED_PW });
const fast = { pollMs: 2, settleMs: 5, landingMs: 20 };

async function failure(p: Promise<unknown>): Promise<LoginError> {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(LoginError);
  return e as LoginError;
}

describe("Apple-style sign-in: email, Enter, then the password field", () => {
  it("continues with Enter after the Apple ID and types the password once it is visible", async () => {
    const driver = appleLikePage({ passwordAfterEnter: true });
    const events: LoginEvent[] = [];
    const result = await signIn(appleRecipe(), creds(), driver, { onEvent: (e) => events.push(e) }, fast);
    expect(result.url).toBe(APP);
    expect(driver.filled.get(inFrame(EMAIL_SEL))).toBe(EMAIL);
    expect(driver.filled.get(inFrame(PASSWORD_SEL))).toBe(TYPED_PW);
    expect(driver.calls).toContain(`press Enter ${inFrame(EMAIL_SEL)}`);
    expect(driver.calls).toContain(`press Enter ${inFrame(PASSWORD_SEL)}`);
    expect(driver.calls.some((c) => c.startsWith("click"))).toBe(false);
    expect(events.map((e) => (e.type === "entered" ? `entered:${e.field}` : e.type))).toEqual(["opening", "entered:username", "submitted", "entered:password", "submitted", "signed-in"]);
    expect(JSON.stringify({ events, calls: driver.calls })).not.toContain(TYPED_PW);
  });

  it("fails as the password step, after its own limit, when the password field never becomes visible", async () => {
    const driver = appleLikePage({ passwordAfterEnter: false });
    const started = Date.now();
    const e = await failure(signIn(appleRecipe(), creds(), driver, {}, { ...fast, stepGraceMs: 20 }));
    expect(e).toMatchObject({ kind: "step", message: `Sign-in step 4 (waitFor) failed: the page did not look as expected.` });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(driver.filled.has(inFrame(PASSWORD_SEL))).toBe(false);
    expect(e.message).not.toContain(TYPED_PW);
  });
});

describe("sign-in steps end as their own failure", () => {
  it("honors the timeoutSeconds of a wait", async () => {
    const driver = new FakeDriver({ pollMs: 2, visible: [], on: (e, d) => void (e.action === "goto" && (d.url = e.key)) });
    const started = Date.now();
    const e = await failure(signIn(appleRecipe(), creds(), driver, {}, { ...fast, landingMs: 1 }));
    expect(e.kind).toBe("step");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("stops a step that hangs beyond its limit, even when the driver ignores its own timeout", async () => {
    class Hanging extends FakeDriver {
      override async waitFor(): Promise<void> {
        await new Promise<never>(() => undefined);
      }
    }
    const driver = new Hanging({ url: "https://example.test/login", visible: [] });
    const started = Date.now();
    const e = await failure(signIn(appleRecipe(), creds(), driver, {}, { ...fast, landingMs: 1, stepGraceMs: 20 }));
    expect(e).toMatchObject({ kind: "step", message: "Sign-in step 1 (waitFor) failed: the page did not look as expected." });
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("login.form press step", () => {
  it("names a press that fails by its field, without the typed value", async () => {
    class RefusingPress extends FakeDriver {
      override async press(): Promise<void> {
        throw new Error(`refused ${TYPED_PW}`);
      }
    }
    const driver = new RefusingPress({ pollMs: 2, visible: [inFrame(EMAIL_SEL)], on: (e, d) => void (e.action === "goto" && (d.url = e.key)) });
    const e = await failure(signIn(appleRecipe(), creds(), driver, {}, { ...fast, landingMs: 1 }));
    expect(e).toMatchObject({ kind: "step", message: `Sign-in step 3 (press css ${EMAIL_SEL} in frame ${IDP_FRAME}) failed: the action was not possible.` });
    expect(e.message).not.toContain(TYPED_PW);
  });


  const parse = (form: Record<string, unknown>) => RecipeSchema.safeParse({ ...sampleRecipe(), login: { expect: { url: "^https://example\\.test/" }, form } });

  it("accepts a press that names its field", () => {
    expect(parse(APPLE_FORM).success).toBe(true);
  });

  it("refuses a press without a field, since the key would go to whatever has the focus", () => {
    const r = parse({ ...APPLE_FORM, steps: [...APPLE_FORM.steps, { press: { key: "Enter" } }] });
    expect(r.success).toBe(false);
    expect(r.error?.issues.map((i) => i.message).join("; ")).toContain("A sign-in press names its field");
  });

  it("refuses a press with a variable in the key or the field", () => {
    const r = parse({ ...APPLE_FORM, steps: [...APPLE_FORM.steps, { press: { css: "#{{login.password}}", key: "Enter" } }] });
    expect(r.success).toBe(false);
  });
});

/** Every css selector in a value, at any depth. */
function cssOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(cssOf);
  if (value && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => (k === "css" && typeof v === "string" ? [v] : cssOf(v)));
  return [];
}

describe("Apple recipes: the guided sign-in waits for visible fields and continues with Enter", () => {
  const RECIPE_FILES = ["apple-push-key.yaml", "apple-sign-in-key.yaml", "app-store-connect-team-key.yaml", "app-store-connect-in-app-purchase-key.yaml"];

  for (const file of RECIPE_FILES) {
    it(`${file} names only visible fields, clicks Continue after the Apple ID, presses Enter after the password, and has no button id`, async () => {
      const recipe = await loadRecipeFile(resolve(RECIPES, file));
      const steps = recipe.login?.form?.steps ?? [];
      const kinds = steps.map((s) => Object.keys(s).find((k) => k !== "each" && k !== "when"));
      expect(kinds).toEqual(["waitFor", "fill", "click", "waitFor", "waitFor", "fill", "press"]);
      // Stage 2 (button Sign In) is awaited before the password is typed; the password field is already visible in stage 1 (SD-151).
      const stage2Wait = steps.findIndex((s) => "waitFor" in s && JSON.stringify(s).includes('"role":"button"'));
      const passwordFill = steps.findIndex((s) => "fill" in s && JSON.stringify(s).includes("login.password"));
      expect(stage2Wait).toBeGreaterThan(-1);
      expect(stage2Wait).toBeLessThan(passwordFill);
      const selectors = cssOf(steps);
      expect(selectors).toHaveLength(5);
      for (const css of selectors) {
        for (const part of css.split(",")) expect(part.trim()).toMatch(/:visible$/);
      }
      expect(JSON.stringify(steps)).not.toContain("#sign-in");
      const presses = steps.filter((s) => "press" in s);
      // Enter in the Apple ID field only asks Apple for a passkey challenge and never continues (SD-152, live probe 2026-12-03):
      // the Apple ID step is submitted with a click on the button Continue, only the password is submitted with Enter.
      expect(presses).toHaveLength(1);
      for (const p of presses) expect((p as { press: { key: string } }).press.key).toBe("Enter");
      const click = steps.find((s) => "click" in s) as { click: { role: string; name: string; first: boolean } };
      expect(click.click).toMatchObject({ role: "button", name: "/^(Fortfahren|Continue)$/i", first: true });
      expect(steps.findIndex((s) => "click" in s)).toBeLessThan(stage2Wait);
    });
  }
});
