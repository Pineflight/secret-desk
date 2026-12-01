import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { FakeDriver, LoginError, loadRecipeFile, signIn, type LoginEvent } from "../src/index.js";
import { describeSelector } from "../src/selector.js";

// SD-127: when Apple rejects the credentials, the page stays on the sign-in form and shows an error in the idmsa frame. The
// run must end at once with the recipe's message and never ask for a code.

const RECIPES = resolve(import.meta.dirname, "../../../recipes");
const FILES = ["apple-push-key.yaml", "apple-sign-in-key.yaml", "app-store-connect-team-key.yaml"];
const IDP_FRAME = 'iframe[src*="idmsa.apple.com"]';
const EMAIL = "alice.example@example.test";
const PASSWORD = "fake-typed-value-7";

/** The visible entry the fake driver needs for a failure detect that looks for `text` in the Apple frame. */
const shown = (text: string): string => describeSelector({ frame: IDP_FRAME, text, first: true });

describe("Apple recipes: rejected credentials end the sign-in at once", () => {
  for (const file of FILES) {
    it(`${file} lists a rejected and a locked failure that look into the Apple frame`, async () => {
      const recipe = await loadRecipeFile(resolve(RECIPES, file));
      const failures = recipe.login?.form?.failure ?? [];
      expect(failures).toHaveLength(2);
      expect(failures.map((f) => f.messageEn)).toEqual(["Apple rejected the email or the password.", "Apple has locked the account. Try again later."]);
      for (const f of failures) expect((f.detect as { visible?: { frame?: string } }).visible?.frame).toBe(IDP_FRAME);
      expect(failures[0]!.message).not.toContain(PASSWORD);
    });

    it(`${file} fails as rejected without asking for a code when Apple shows the error`, async () => {
      const recipe = await loadRecipeFile(resolve(RECIPES, file));
      const events: LoginEvent[] = [];
      let codeAsked = false;
      // Selectors of the email and password fields as the recipe's own waitFor steps name them.
      const [emailEntry, passwordEntry] = recipe.login!.form!.steps.flatMap((s) => ("waitFor" in s && s.waitFor.visible ? [describeSelector(s.waitFor.visible as never)] : []));
      const driver = new FakeDriver({
        pollMs: 2,
        visible: [emailEntry!],
        on: (e, d) => {
          if (e.action === "goto") d.url = e.key;
          if (e.action === "press" && e.key === "Enter") {
            // The first Enter (Apple ID) shows the password field; the second one (password) shows Apple's error.
            if (d.filled.has(passwordEntry!)) d.visible.add(shown("Check the account information you entered and try again."));
            else d.visible.add(passwordEntry!);
          }
        },
      });
      const error = await signIn(recipe, { username: EMAIL, password: PASSWORD }, driver, { onEvent: (e) => events.push(e), requestCode: async () => ((codeAsked = true), "000000") }, { pollMs: 2, settleMs: 5, landingMs: 20 }).then(
        () => null,
        (x: unknown) => x,
      );
      expect(error).toBeInstanceOf(LoginError);
      expect((error as LoginError).kind).toBe("rejected");
      expect((error as LoginError).messageEn).toBe("Apple rejected the email or the password.");
      expect(codeAsked).toBe(false);
      expect(events.some((e) => e.type === "needs")).toBe(false);
      expect(JSON.stringify({ events, message: (error as LoginError).message })).not.toContain(PASSWORD);
    });
  }
});
