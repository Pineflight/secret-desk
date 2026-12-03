import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { FakeDriver, LoginError, describeSelector, loadRecipeFile, signIn, type Recipe, type Selector } from "../src/index.js";

// Replays Apple's two-stage sign-in widget (iframe idmsa.apple.com) against the real login.form of the In-App Purchase recipe.
// Stage 1 shows the Apple ID field, the password field and the button "Fortfahren". Enter on the Apple ID starts a re-render:
// while it runs, Enter is ignored and the widget clears the password value; at its end stage 2 shows the button "Anmelden".
// Enter on the password with a value leads to the two-factor page; with an empty value nothing happens.
// The fake driver has no notion of a re-render, so the test models it with the public `visible` and `filled` sets.

const RECIPE = "app-store-connect-in-app-purchase-key.yaml";
const RECIPES = resolve(import.meta.dirname, "../../../recipes");

const EMAIL = "alice.example@example.test";
const TYPED_PW = "fake-typed-value-5";
const CODE = "424242";
const IDMSA = 'iframe[src*="idmsa.apple.com"]';
const EMAIL_SEL = '#account_name_text_field:visible, input[type="email"]:visible';
const PASSWORD_SEL = '#password_text_field:visible, input[type="password"]:visible';
const REDRAW_MS = 80;
const HOME = "https://appstoreconnect.apple.com/access/integrations/api/subs";

const inFrame = (css: string) => describeSelector({ frame: IDMSA, css });
const FORWARD = describeSelector({ frame: IDMSA, role: "button", name: "Fortfahren" });
const SIGN_IN = describeSelector({ frame: IDMSA, role: "button", name: "Anmelden" });
const SHELL_LINK = describeSelector({ role: "link", name: "Integrations" });
const EMAIL_KEY = inFrame(EMAIL_SEL);
const PASSWORD_KEY = inFrame(PASSWORD_SEL);

const creds = () => ({ username: EMAIL, password: TYPED_PW });
const fast = { pollMs: 2, settleMs: 5, landingMs: 20, stepGraceMs: 200, resultMs: 300 };

interface Log {
  /** Whether stage 2 was already on the page at each fill of the password field. */
  stage2AtPasswordFill: boolean[];
  /** Enter presses on the password field that the widget ignored because it was re-rendering. */
  ignoredEnters: number;
  /** The password value at the Enter press that the widget accepted. */
  acceptedValue?: string;
}

/** Apple's widget with the re-render: the password value is cleared when the re-render ends. */
function appleTwoStage(codeKey: string, log: Log): FakeDriver {
  let redrawing = false;
  return new FakeDriver({
    pollMs: 2,
    visible: [EMAIL_KEY, PASSWORD_KEY, FORWARD],
    on: (e, d) => {
      if (e.action === "goto") d.url = e.key;
      // The driver records the press (with its field) in `calls` before the event: the last call names the field.
      const target = d.calls.at(-1);
      if (e.action === "fill" && e.key === PASSWORD_KEY) log.stage2AtPasswordFill.push(d.visible.has(SIGN_IN));
      if (e.action === "press" && e.key === "Enter" && target === `press Enter ${EMAIL_KEY}`) {
        redrawing = true;
        setTimeout(() => {
          redrawing = false;
          d.filled.delete(PASSWORD_KEY);
          d.visible.delete(FORWARD);
          d.visible.add(SIGN_IN);
        }, REDRAW_MS);
      }
      if (e.action === "press" && e.key === "Enter" && target === `press Enter ${PASSWORD_KEY}`) {
        if (redrawing) {
          log.ignoredEnters += 1;
          return;
        }
        const value = d.filled.get(PASSWORD_KEY);
        if (value) {
          log.acceptedValue = value;
          d.visible.add(codeKey);
        }
      }
      // Typing the code (one press per digit) signs the browser in.
      if (e.action === "press" && /^\d$/.test(e.key)) {
        d.url = HOME;
        d.visible.add(SHELL_LINK);
      }
    },
  });
}

/** The real recipe, loaded the way the other recipe tests load it. */
async function loadAppleRecipe(): Promise<Recipe> {
  return loadRecipeFile(resolve(RECIPES, RECIPE));
}

/** The same recipe without its stage-2 wait: the state before SD-151. */
function withoutStage2Wait(recipe: Recipe): Recipe {
  const steps = recipe.login!.form!.steps;
  const kept = steps.filter((s) => !("waitFor" in s && JSON.stringify(s).includes('"role":"button"')));
  expect(kept).toHaveLength(steps.length - 1);
  return { ...recipe, login: { ...recipe.login!, form: { ...recipe.login!.form!, steps: kept } } } as Recipe;
}

/** The key of the first code box of the recipe's mfa field, as the driver names that element. */
function codeKeyOf(recipe: Recipe): string {
  const field = recipe.login!.form!.mfa!.field;
  const first = (Array.isArray(field) ? field[0] : field) as Selector;
  return describeSelector(first);
}

async function failure(p: Promise<unknown>): Promise<LoginError> {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(LoginError);
  return e as LoginError;
}

describe("Apple's two-stage sign-in, replayed against the In-App Purchase recipe (SD-151)", () => {
  it("types the password only after stage 2 appeared and reaches the code step", async () => {
    const recipe = await loadAppleRecipe();
    const log: Log = { stage2AtPasswordFill: [], ignoredEnters: 0 };
    const driver = appleTwoStage(codeKeyOf(recipe), log);
    const requestCode = vi.fn(async () => CODE);
    const r = await signIn(recipe, creds(), driver, { requestCode }, fast);
    expect(log.stage2AtPasswordFill).toEqual([true]);
    expect(log.ignoredEnters).toBe(0);
    expect(log.acceptedValue).toBe(TYPED_PW);
    expect(requestCode).toHaveBeenCalledTimes(1);
    expect(r.url).toBe(HOME);
  });

  it("loses the password and never reaches the code step when the stage-2 wait is missing", async () => {
    const recipe = withoutStage2Wait(await loadAppleRecipe());
    const log: Log = { stage2AtPasswordFill: [], ignoredEnters: 0 };
    const driver = appleTwoStage(codeKeyOf(recipe), log);
    const requestCode = vi.fn(async () => CODE);
    const e = await failure(signIn(recipe, creds(), driver, { requestCode }, fast));
    expect(log.stage2AtPasswordFill).toEqual([false]);
    expect(log.ignoredEnters).toBe(1);
    expect(log.acceptedValue).toBeUndefined();
    expect(requestCode).not.toHaveBeenCalled();
    expect(driver.filled.has(PASSWORD_KEY)).toBe(false);
    expect(e.message).not.toContain(TYPED_PW);
  });
});
