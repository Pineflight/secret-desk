import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { FakeDriver, LoginError, describeSelector, loadRecipeFile, signIn } from "../src/index.js";

// The four Apple recipes share one sign-in widget (iframe idmsa.apple.com). Apple's error texts were observed live on 2026-12-03
// (SD-152): after a rejected password the widget shows ".form-message" inside ".idms-error". The recipes' `failure` patterns turn that
// into a clear message instead of a silent stall. The fake driver cannot evaluate CSS, so the test checks the patterns themselves:
// each pattern's regex against Apple's real wording, and that signIn ends as "rejected" when a pattern's selector is visible.

const RECIPES = ["app-store-connect-in-app-purchase-key", "app-store-connect-team-key", "apple-push-key", "apple-sign-in-key"];
const IDMSA = 'iframe[src*="idmsa.apple.com"]';
const fast = { pollMs: 2, settleMs: 5, landingMs: 20, stepGraceMs: 200, resultMs: 300 };

const regexOf = (css: unknown): RegExp => {
  const m = /:text-matches\("([^"]+)", "i"\)/.exec(String(css));
  if (!m) throw new Error("no text-matches in " + String(css));
  return new RegExp(m[1]!, "i");
};

describe.each(RECIPES)("Apple failure patterns in %s", (id) => {
  it("has the three patterns, most specific first, each with a German and an English message", async () => {
    const recipe = await loadRecipeFile(resolve(import.meta.dirname, "../../../recipes", `${id}.yaml`));
    const failure = recipe.login!.form!.failure;
    expect(failure.map((f) => f.messageEn)).toEqual([
      "Apple says the Apple Account is locked or disabled. Unlock it at Apple (iforgot.apple.com).",
      "Apple says there were too many sign-in attempts. Try again later.",
      "Apple says the Apple ID or password is wrong.",
    ]);
    expect(failure[2]!.message).toBe("Apple meldet: Apple-ID oder Passwort falsch.");
  });

  it("matches Apple's observed wrong-password wording (de and en) and not the code page", async () => {
    const recipe = await loadRecipeFile(resolve(import.meta.dirname, "../../../recipes", `${id}.yaml`));
    const wrong = regexOf((recipe.login!.form!.failure[2]!.detect as { visible: { css: string } }).visible.css);
    expect(wrong.test("Überprüfe die von dir eingegebenen Accountinformationen und versuche es erneut. Passwort vergessen?")).toBe(true);
    expect(wrong.test("Check the account information you entered and try again. Forgot password?")).toBe(true);
    expect(wrong.test("Falscher Code. Versuche es erneut.")).toBe(false);
    const locked = regexOf((recipe.login!.form!.failure[0]!.detect as { visible: { css: string } }).visible.css);
    expect(locked.test("Dieser Apple Account wurde aus Sicherheitsgründen gesperrt.")).toBe(true);
    expect(locked.test("This Apple Account has been locked for security reasons.")).toBe(true);
    expect(locked.test("Überprüfe die von dir eingegebenen Accountinformationen")).toBe(false);
  });

  it("ends the sign-in as rejected with the German message when Apple's error shows after the password", async () => {
    const recipe = await loadRecipeFile(resolve(import.meta.dirname, "../../../recipes", `${id}.yaml`));
    const wrongCondition = recipe.login!.form!.failure[2]!.detect as { visible: Record<string, unknown> };
    const driver = new FakeDriver({
      pollMs: 2,
      visible: [describeSelector({ frame: IDMSA, css: '#account_name_text_field:visible, input[type="email"]:visible' }), describeSelector({ frame: IDMSA, css: '#password_text_field:visible, input[type="password"]:visible' }), describeSelector({ frame: IDMSA, role: "button", name: "Anmelden" }), describeSelector({ frame: IDMSA, role: "button", name: "Fortfahren" })],
      on: (e, d) => {
        if (e.action === "goto") d.url = e.key;
        if (e.action === "press" && e.key === "Enter") d.visible.add(describeSelector(wrongCondition.visible as never));
      },
    });
    const error = await signIn(recipe, { username: "someone@example.test", password: "dummy-value-1" }, driver, {}, fast).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(LoginError);
    expect((error as LoginError).kind).toBe("rejected");
    expect((error as LoginError).message).toBe("Apple meldet: Apple-ID oder Passwort falsch.");
    expect((error as LoginError).messageEn).toBe("Apple says the Apple ID or password is wrong.");
  });
});
