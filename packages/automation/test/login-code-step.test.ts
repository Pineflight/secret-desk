import { describe, expect, it, vi } from "vitest";
import { FakeDriver, LoginError, signIn, type LoginEvent, type Recipe } from "../src/index.js";
import { sampleRecipe } from "./helpers.js";

// The steps after the password, in the order Apple shows them: a "continue with password" page, then the code boxes. The
// code boxes sit in a nested frame, in the idmsa frame, or on the page itself; the fake driver names each element by its
// `describeSelector` text, so the keys below are the exact element names the recipe's selectors produce.

const EMAIL = "alice.example@example.test";
const TYPED_PW = "fake-typed-value-4";
const CODE = "424242";
const APP = "https://example.test/app/home";
const EMAIL_SEL = '#account_name_text_field:visible, input[type="email"]:visible';
const PASSWORD_SEL = '#password_text_field:visible, input[type="password"]:visible';
const CODE_SEL = 'input.form-security-code-input:visible, input[id^="char"]:visible, input[autocomplete="one-time-code"]:visible, input[name="securityCode"]:visible';
const IDMSA = 'iframe[src*="idmsa.apple.com"]';
const NESTED = 'iframe[src*="appleid.apple.com"] >> iframe[src*="idmsa.apple.com"]';
const PROMPT = "/^(Continue with Password|Mit Passwort fortfahren|Weiter|Continue)$/i";

const inFrame = (frame: string, css: string) => `css ${css} in frame ${frame}`;
const codeIn = (frame: string | null) => (frame === null ? `css ${CODE_SEL}` : inFrame(frame, CODE_SEL));

/** The recipe's form: email and password (Enter after each), the code detected in three places and typed key by key. */
function form(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    start: "https://example.test/login",
    steps: [
      { fill: { frame: IDMSA, css: EMAIL_SEL, first: true, value: "{{login.username}}" } },
      { press: { frame: IDMSA, css: EMAIL_SEL, first: true, key: "Enter" } },
      { fill: { frame: IDMSA, css: PASSWORD_SEL, first: true, value: "{{login.password}}" } },
      { press: { frame: IDMSA, css: PASSWORD_SEL, first: true, key: "Enter" } },
    ],
    mfa: {
      detect: {
        any: [
          { visible: { frame: IDMSA, css: CODE_SEL, first: true } },
          { visible: { frame: NESTED, css: CODE_SEL, first: true } },
          { visible: { css: CODE_SEL, first: true } },
        ],
      },
      field: [
        { frame: IDMSA, css: CODE_SEL, first: true },
        { frame: NESTED, css: CODE_SEL, first: true },
        { css: CODE_SEL, first: true },
      ],
      split: true,
    },
    ...extra,
  };
}

function recipeWith(f: Record<string, unknown>): Recipe {
  return sampleRecipe({ login: { expect: { url: "^https://example\\.test/app" }, message: "Bitte anmelden", form: f } });
}

const creds = () => ({ username: EMAIL, password: TYPED_PW });
const fast = { pollMs: 2, settleMs: 5, landingMs: 20, stepGraceMs: 200 };

/** A page where the password is accepted by Enter and the code boxes then show up in `codeFrame` (null: the page itself). */
function pageAfterPassword(opts: { codeFrame: string | null; prompt?: { visible: string } }): FakeDriver {
  const shown = codeIn(opts.codeFrame);
  return new FakeDriver({
    pollMs: 2,
    visible: [inFrame(IDMSA, EMAIL_SEL)],
    on: (e, d) => {
      if (e.action === "goto") d.url = e.key;
      if (e.action === "press" && e.key === "Enter" && d.filled.has(inFrame(IDMSA, EMAIL_SEL))) d.visible.add(inFrame(IDMSA, PASSWORD_SEL));
      if (e.action === "press" && e.key === "Enter" && d.filled.has(inFrame(IDMSA, PASSWORD_SEL))) {
        if (opts.prompt) d.visible.add(opts.prompt.visible);
        else d.visible.add(shown);
      }
      if (e.action === "click" && opts.prompt && e.key === opts.prompt.visible) {
        d.visible.delete(e.key);
        d.visible.add(shown);
      }
      if (e.action === "press" && d.visible.has(shown) && d.calls.filter((c) => c.startsWith("press ") && /^press \d$/.test(c)).length === 6) d.url = APP;
    },
  });
}

async function failure(p: Promise<unknown>): Promise<LoginError> {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(LoginError);
  return e as LoginError;
}

describe("sign-in after the password: checking, prompts, code fields", () => {
  it("reports checking once after the password, then the code request, and types the code into the frame it was found in", async () => {
    const events: LoginEvent[] = [];
    const driver = pageAfterPassword({ codeFrame: NESTED });
    const r = await signIn(recipeWith(form()), creds(), driver, { onEvent: (e) => events.push(e), requestCode: async () => CODE }, fast);
    expect(r.url).toBe("https://example.test/app/home");
    const types = events.map((e) => e.type);
    expect(types.filter((t) => t === "checking")).toHaveLength(1);
    expect(types.indexOf("checking")).toBeLessThan(types.indexOf("needs"));
    // Split code entry: the first box is clicked, then the six digits are typed.
    expect(driver.calls).toContain(`click ${inFrame(NESTED, CODE_SEL)}`);
    expect(driver.calls.filter((c) => /^press \d$/.test(c)).join(",")).toBe("press 4,press 2,press 4,press 2,press 4,press 2");
  });

  it("does not report checking when the password already signed the browser in", async () => {
    const events: LoginEvent[] = [];
    const driver = new FakeDriver({
      pollMs: 2,
      visible: [inFrame(IDMSA, EMAIL_SEL)],
      on: (e, d) => {
        if (e.action === "goto") d.url = e.key;
        if (e.action === "press" && e.key === "Enter" && d.filled.has(inFrame(IDMSA, EMAIL_SEL))) d.visible.add(inFrame(IDMSA, PASSWORD_SEL));
        if (e.action === "press" && e.key === "Enter" && d.filled.has(inFrame(IDMSA, PASSWORD_SEL))) d.url = APP;
      },
    });
    await signIn(recipeWith(form({ mfa: undefined })), creds(), driver, { onEvent: (e) => events.push(e) }, fast);
    expect(events.map((e) => e.type)).not.toContain("checking");
    expect(events.map((e) => e.type).at(-1)).toBe("signed-in");
  });

  it("signs in without a code when the page navigates to the signed-in shell later (a trusted browser)", async () => {
    const events: LoginEvent[] = [];
    const driver = new FakeDriver({
      pollMs: 2,
      visible: [inFrame(IDMSA, EMAIL_SEL)],
      on: (e, d) => {
        if (e.action === "goto") d.url = e.key;
        if (e.action === "press" && e.key === "Enter" && d.filled.has(inFrame(IDMSA, EMAIL_SEL))) d.visible.add(inFrame(IDMSA, PASSWORD_SEL));
        if (e.action === "press" && e.key === "Enter" && d.filled.has(inFrame(IDMSA, PASSWORD_SEL))) setTimeout(() => (d.url = APP), 30);
      },
    });
    const requestCode = vi.fn(async () => CODE);
    const r = await signIn(recipeWith(form()), creds(), driver, { onEvent: (e) => events.push(e), requestCode }, fast);
    expect(r.url).toBe("https://example.test/app/home");
    expect(requestCode).not.toHaveBeenCalled();
    expect(events.map((e) => e.type)).toContain("checking");
    expect(events.map((e) => e.type).at(-1)).toBe("signed-in");
  });

  it("clicks a 'continue with password' page once, then finds the code", async () => {
    const driver = pageAfterPassword({ codeFrame: IDMSA, prompt: { visible: `button "Continue with Password" in frame ${IDMSA}` } });
    const recipe = recipeWith(form({ prompts: [{ detect: { visible: { frame: IDMSA, role: "button", name: PROMPT, first: true } }, click: { frame: IDMSA, role: "button", name: PROMPT, first: true } }] }));
    await signIn(recipe, creds(), driver, { requestCode: async () => CODE }, fast);
    expect(driver.calls.filter((c) => c.startsWith("click button"))).toHaveLength(1);
    expect(driver.calls).toContain(`click ${inFrame(IDMSA, CODE_SEL)}`);
  });

  it("fails with a step error when a prompt cannot be clicked", async () => {
    // The prompt is detected, but the element to click is not visible: the click fails.
    const driver = pageAfterPassword({ codeFrame: IDMSA, prompt: { visible: `button "Continue with Password" in frame ${IDMSA}` } });
    const recipe = recipeWith(form({ prompts: [{ detect: { visible: { frame: IDMSA, role: "button", name: PROMPT, first: true } }, click: { frame: IDMSA, role: "button", name: "Nicht da", first: true } }] }));
    const e = await failure(signIn(recipe, creds(), driver, { requestCode: async () => CODE }, fast));
    expect(e.kind).toBe("step");
    expect(e.message).toBe("A sign-in prompt could not be answered.");
  });

  it("types the code into the first field that is visible, also when it sits in another frame", async () => {
    // The detect finds the code on the page itself; the frame alternatives are not visible, so the page's own field gets the code.
    const driver = pageAfterPassword({ codeFrame: null });
    await signIn(recipeWith(form()), creds(), driver, { requestCode: async () => CODE }, fast);
    expect(driver.calls.some((c) => c.includes(`css ${CODE_SEL}`) && !c.includes(" in frame "))).toBe(true);
    expect(driver.calls.some((c) => c.includes(`in frame ${IDMSA}`) && c.includes(CODE_SEL) && c.startsWith("click"))).toBe(false);
  });

  it("fails when no code field is visible for the typed code (fallback to the first alternative)", async () => {
    // The detect matches on the page, but the field alternatives are all in frames that do not show a box.
    const driver = new FakeDriver({
      pollMs: 2,
      visible: [inFrame(IDMSA, EMAIL_SEL), inFrame(IDMSA, PASSWORD_SEL), codeIn(null)],
      on: (e, d) => {
        if (e.action === "goto") d.url = e.key;
        if (e.action === "press" && e.key === "Enter" && d.filled.has(inFrame(IDMSA, EMAIL_SEL))) d.visible.add(inFrame(IDMSA, PASSWORD_SEL));
      },
    });
    const recipe = recipeWith(form({ mfa: { detect: { visible: { css: CODE_SEL, first: true } }, field: [{ frame: IDMSA, css: CODE_SEL, first: true }, { frame: NESTED, css: CODE_SEL, first: true }], split: false } }));
    const e = await failure(signIn(recipe, creds(), driver, { requestCode: async () => CODE }, fast));
    expect(e.kind).toBe("step");
    expect(e.message).toBe("The one-time code could not be entered.");
  });
});

describe("stalled sign-in after the password", () => {
  /** The provider stays on its password page: no code, no sign-in. */
  function stuckPage(extra: Partial<ConstructorParameters<typeof FakeDriver>[0]> = {}): FakeDriver {
    return new FakeDriver({
      pollMs: 2,
      url: "https://example.test/login",
      visible: [inFrame(IDMSA, EMAIL_SEL)],
      title: "Sign in - Apple",
      frames: [
        { url: "example.test/login", headings: ["Sign in with your Apple Account"], buttons: [], inputs: [] },
        { url: "idmsa.apple.com/signin", headings: ["Enter your password"], buttons: ["Continue"], inputs: ["input type=password #password_text_field"] },
      ],
      on: (e, d) => {
        if (e.action === "goto") d.url = e.key;
        if (e.action === "press" && e.key === "Enter" && d.filled.has(inFrame(IDMSA, EMAIL_SEL))) d.visible.add(inFrame(IDMSA, PASSWORD_SEL));
      },
      ...extra,
    });
  }

  it("names the page's title and headings, never a typed value, and keeps the English text", async () => {
    const driver = stuckPage();
    const e = await failure(signIn(recipeWith(form({ mfa: undefined })), creds(), driver, {}, { ...fast, resultMs: 30 }));
    expect(e.kind).toBe("step");
    expect(e.message).toContain('The page shows the title "Sign in - Apple".');
    expect(e.message).toContain('Frame 1 (example.test/login): headings "Sign in with your Apple Account"; buttons none; inputs none.');
    expect(e.message).toContain('Frame 2 (idmsa.apple.com/signin): headings "Enter your password"; buttons "Continue"; inputs "input type=password #password_text_field".');
    expect(e.messageEn).toBe(e.message);
    expect(e.message).not.toContain(TYPED_PW);
    expect(e.message).not.toContain(EMAIL);
  });

  it("says 'none' for a frame without headings, buttons or inputs, and caps the frames shown", async () => {
    const frames = Array.from({ length: 8 }, (_, i) => ({ url: `example.test/f${i}`, headings: [], buttons: [], inputs: [] }));
    const driver = stuckPage({ frames });
    const e = await failure(signIn(recipeWith(form({ mfa: undefined })), creds(), driver, {}, { ...fast, resultMs: 30 }));
    expect(e.message).toContain("Frame 1 (example.test/f0): headings none; buttons none; inputs none.");
    expect(e.message).toContain("Frame 6 (example.test/f5)");
    expect(e.message).not.toContain("Frame 7");
  });

  it("shows only the first headings and buttons of a frame, and shortens long texts", async () => {
    const many = Array.from({ length: 9 }, (_, i) => `Heading ${i}`);
    const long = "x".repeat(200);
    const driver = stuckPage({ frames: [{ url: "example.test/long", headings: [long, ...many], buttons: many, inputs: [] }] });
    const e = await failure(signIn(recipeWith(form({ mfa: undefined })), creds(), driver, {}, { ...fast, resultMs: 30 }));
    expect(e.message).toContain(`headings "${"x".repeat(80)}", "Heading 0", "Heading 1", "Heading 2", "Heading 3", "Heading 4"; buttons`);
    expect(e.message).not.toContain("Heading 6");
    expect(e.message).not.toContain("x".repeat(81));
  });

  it("gives the message without the page description when the driver cannot describe the page", async () => {
    const driver = stuckPage();
    (driver as { describePage?: unknown }).describePage = undefined;
    const e = await failure(signIn(recipeWith(form({ mfa: undefined })), creds(), driver, {}, { ...fast, resultMs: 30 }));
    expect(e.kind).toBe("step");
    expect(e.messageEn).toBe("After the password, the provider neither signed in nor asked for a code within 0 s. The page could not be described.");
  });

  it("says so when no frame could be read, and shows the note of a partly read frame (SD-152)", async () => {
    const none = await failure(signIn(recipeWith(form({ mfa: undefined })), creds(), stuckPage({ frames: [] }), {}, { ...fast, resultMs: 30 }));
    expect(none.message).toContain('The page shows the title "Sign in - Apple". No frame of the page could be read.');
    const partly = await failure(signIn(recipeWith(form({ mfa: undefined })), creds(), stuckPage({ frames: [{ url: "idmsa.example.test/x", headings: [], buttons: [], inputs: [], error: "script failed (Error: x), read through locators" }] }), {}, { ...fast, resultMs: 30 }));
    expect(partly.message).toContain("inputs none; note: script failed (Error: x), read through locators.");
  });

  it("gives the message without the page description when describing the page fails", async () => {
    const driver = stuckPage();
    driver.describePage = async () => {
      throw new Error("no page");
    };
    const e = await failure(signIn(recipeWith(form({ mfa: undefined })), creds(), driver, {}, { ...fast, resultMs: 30 }));
    expect(e.message).toContain("The page could not be described.");
  });

  it("waits the recipe's resultSeconds after the password before it fails", async () => {
    const started = Date.now();
    const driver = stuckPage();
    const e = await failure(signIn(recipeWith(form({ mfa: undefined, resultSeconds: 1 })), creds(), driver, {}, fast));
    expect(e.message).toContain("within 1 s.");
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });

  it("does not stall while the provider asks for an approval on the device", async () => {
    const driver = stuckPage({
      on: (e, d) => {
        if (e.action === "goto") d.url = e.key;
        if (e.action === "press" && e.key === "Enter" && d.filled.has(inFrame(IDMSA, EMAIL_SEL))) d.visible.add(inFrame(IDMSA, PASSWORD_SEL));
        if (e.action === "press" && e.key === "Enter" && d.filled.has(inFrame(IDMSA, PASSWORD_SEL))) d.visible.add(`Text "Approve on your device" in frame ${IDMSA}`);
      },
    });
    const recipe = recipeWith(form({ mfa: undefined, approval: { detect: { visible: { frame: IDMSA, text: "Approve on your device" } }, message: "Bestaetige auf deinem Geraet.", messageEn: "Approve on your device." } }));
    const events: LoginEvent[] = [];
    const run = signIn(recipe, creds(), driver, { onEvent: (ev) => events.push(ev) }, { ...fast, resultMs: 30, timeoutMinutes: 0.001 });
    const e = await failure(run);
    // The approval is waited for until the overall time limit; the result limit never ends it as a stall.
    expect(e.kind).toBe("timeout");
    expect(events.map((ev) => ev.type)).toContain("needs");
  });
});

describe("recipe schema for the new sign-in fields", () => {
  it("accepts an any condition with at least two alternatives and rejects a single one", () => {
    expect(() => recipeWith(form())).not.toThrow();
    expect(() => recipeWith(form({ mfa: { detect: { any: [{ visible: { css: "#a" } }] }, field: { css: "#a" } } }))).toThrow();
  });

  it("rejects more than five prompts and a field list of one", () => {
    const prompt = { detect: { visible: { css: "#p" } }, click: { css: "#p" } };
    expect(() => recipeWith(form({ prompts: Array.from({ length: 6 }, () => prompt) }))).toThrow();
    expect(() => recipeWith(form({ mfa: { detect: { visible: { css: "#c" } }, field: [{ css: "#c" }] } }))).toThrow();
  });
});
