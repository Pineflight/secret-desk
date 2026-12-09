import { beforeEach, describe, expect, it, vi } from "vitest";

// Frame selectors of the driver against a mocked playwright-core: the element is searched in the iframe, no browser is started.
const connectOverCDP = vi.fn();
const launchPersistentContext = vi.fn();
vi.mock("playwright-core", () => ({ chromium: { connectOverCDP, launchPersistentContext } }));
vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => ({ address: "172.18.0.9", family: 4 })) }));

const { PlaywrightDriver } = await import("../src/index.js");

/** A locator that records what is done to it. */
function locatorStub() {
  const locator: Record<string, unknown> = {};
  locator["fill"] = vi.fn(async () => undefined);
  locator["click"] = vi.fn(async () => undefined);
  locator["press"] = vi.fn(async () => undefined);
  locator["first"] = vi.fn(() => locator);
  return locator;
}

/** The finder methods shared by a page and a frame. */
function scopeStub() {
  return {
    locator: vi.fn(() => locatorStub()),
    getByRole: vi.fn(() => locatorStub()),
    getByLabel: vi.fn(() => locatorStub()),
    getByText: vi.fn(() => locatorStub()),
    getByPlaceholder: vi.fn(() => locatorStub()),
    getByTestId: vi.fn(() => locatorStub()),
  };
}

function fakeRemote() {
  const frame = scopeStub();
  const page = {
    ...scopeStub(),
    frameLocator: vi.fn(() => frame),
    keyboard: { press: vi.fn(async () => undefined) },
    close: vi.fn(async () => undefined),
    bringToFront: vi.fn(async () => undefined),
    goto: vi.fn(async () => undefined),
    url: () => "https://example.test/",
    on: vi.fn(),
  };
  const context = { newPage: vi.fn(async () => page), setDefaultTimeout: vi.fn(), pages: () => [], close: vi.fn(async () => undefined) };
  const browser = { contexts: () => [context], close: vi.fn(async () => undefined) };
  return { browser, page, frame };
}

async function openedDriver() {
  const remote = fakeRemote();
  connectOverCDP.mockResolvedValue(remote.browser);
  const driver = new PlaywrightDriver({ cdpEndpoint: "http://browser:9222" });
  await driver.open();
  return { driver, ...remote };
}

beforeEach(() => {
  connectOverCDP.mockReset();
  launchPersistentContext.mockReset();
});

describe("PlaywrightDriver frame selectors", () => {
  it("searches an element with a frame inside that iframe, also with first", async () => {
    const { driver, page, frame } = await openedDriver();
    await driver.fill({ frame: 'iframe[src*="idp.example.test"]', css: "#email", first: true }, "value-for-tests");
    expect(page.frameLocator).toHaveBeenCalledWith('iframe[src*="idp.example.test"]');
    expect(frame.locator).toHaveBeenCalledWith("#email");
    expect(page.locator).not.toHaveBeenCalled();
    const element = frame.locator.mock.results[0]!.value as ReturnType<typeof locatorStub>;
    expect(element["first"]).toHaveBeenCalled();
    expect(element["fill"]).toHaveBeenCalledWith("value-for-tests");
  });

  it("clicks a role inside a frame", async () => {
    const { driver, page, frame } = await openedDriver();
    await driver.click({ frame: "iframe.widget", role: "button", name: "Trust" });
    expect(page.frameLocator).toHaveBeenCalledWith("iframe.widget");
    expect(frame.getByRole).toHaveBeenCalledWith("button", { name: "Trust" });
  });

  it("searches the page itself without a frame", async () => {
    const { driver, page, frame } = await openedDriver();
    await driver.fill({ css: "#plain" }, "value-for-tests");
    expect(page.frameLocator).not.toHaveBeenCalled();
    expect(frame.locator).not.toHaveBeenCalled();
    expect(page.locator).toHaveBeenCalledWith("#plain");
  });

  it("passes a :visible css list through unchanged and presses Enter in the visible field inside the frame", async () => {
    const { driver, page, frame } = await openedDriver();
    const visibleEmail = '#account_name_text_field:visible, input[type="email"]:visible';
    await driver.press("Enter", { frame: 'iframe[src*="idp.example.test"]', css: visibleEmail, first: true });
    expect(page.frameLocator).toHaveBeenCalledWith('iframe[src*="idp.example.test"]');
    expect(frame.locator).toHaveBeenCalledWith(visibleEmail);
    const element = frame.locator.mock.results[0]!.value as ReturnType<typeof locatorStub>;
    expect(element["first"]).toHaveBeenCalled();
    expect(element["press"]).toHaveBeenCalledWith("Enter");
    expect(page.keyboard.press).not.toHaveBeenCalled();
  });

  it("presses a key on the focused element when no selector is given", async () => {
    const { driver, page } = await openedDriver();
    await driver.press("4");
    expect(page.keyboard.press).toHaveBeenCalledWith("4");
  });
});

describe("PlaywrightDriver nested frames and page description", () => {
  it("searches inside a frame nested in another frame (the chain is written with ' >> ', outer first)", async () => {
    const { driver, page } = await openedDriver();
    const leaf = scopeStub();
    const middle = { ...scopeStub(), frameLocator: vi.fn(() => leaf) };
    page.frameLocator.mockReturnValueOnce(middle);
    await driver.click({ frame: 'iframe[src*="appleid.example.test"] >> iframe[src*="idmsa.example.test"]', role: "button", name: "Trust" });
    expect(page.frameLocator).toHaveBeenCalledWith('iframe[src*="appleid.example.test"]');
    expect(middle.frameLocator).toHaveBeenCalledWith('iframe[src*="idmsa.example.test"]');
    expect(leaf.getByRole).toHaveBeenCalledWith("button", { name: "Trust" });
  });

  it("describes the title and every frame of the page, the page first, with host and path only", async () => {
    const { driver, page } = await openedDriver();
    const described = (content: Record<string, unknown>) => ({ evaluate: vi.fn(async () => content) });
    const main = { ...described({ headings: ["Sign in"], buttons: ["Next"], inputs: ["input type=email #account"] }), url: () => "https://example.test/login?next=/x#top" };
    const widget = { ...described({ headings: ["Enter the code"], buttons: [], inputs: ["input type=tel .form-security-code-input autocomplete=one-time-code"] }), url: () => "https://idmsa.example.test/signin/widget?token=secret#code" };
    const blank = { evaluate: vi.fn(async () => Promise.reject(new Error("detached"))), url: () => "about:blank", locator: vi.fn(() => ({ filter: () => ({ allInnerTexts: () => Promise.reject(new Error("gone")) }) })) };
    page.title = vi.fn(async () => "Sign in - Example");
    page.frames = vi.fn(() => [main, widget, blank]) as never;
    expect(await driver.describePage!()).toEqual({
      title: "Sign in - Example",
      frames: [
        { url: "example.test/login", headings: ["Sign in"], buttons: ["Next"], inputs: ["input type=email #account"] },
        { url: "idmsa.example.test/signin/widget", headings: ["Enter the code"], buttons: [], inputs: ["input type=tel .form-security-code-input autocomplete=one-time-code"] },
        { url: "about:", headings: [], buttons: [], inputs: [], error: "unreadable (Error: detached; Error: gone)" },
      ],
    });
    expect(main.evaluate).toHaveBeenCalledWith(expect.stringContaining("querySelectorAll"));
  });

  it("names only the protocol of a frame without a web address, and an empty title when the page cannot be read", async () => {
    const { driver, page } = await openedDriver();
    const unreadable = { evaluate: vi.fn(async () => ({ headings: [], buttons: [], inputs: [] })), url: () => "data:text/html,hello" };
    const broken = { evaluate: vi.fn(async () => ({ headings: [], buttons: [], inputs: [] })), url: () => "not a url" };
    page.title = vi.fn(async () => {
      throw new Error("page closed");
    });
    page.frames = vi.fn(() => [unreadable, broken]) as never;
    expect(await driver.describePage!()).toEqual({
      title: "",
      frames: [
        { url: "data:", headings: [], buttons: [], inputs: [] },
        { url: "", headings: [], buttons: [], inputs: [] },
      ],
    });
  });

  it("keeps a frame whose script fails: reads headings and buttons through locators and notes why (SD-152)", async () => {
    const { driver, page } = await openedDriver();
    const list = (texts: string[]) => ({ filter: vi.fn(() => ({ allInnerTexts: vi.fn(async () => texts) })) });
    const csp = {
      evaluate: vi.fn(async () => Promise.reject(new Error("Refused to evaluate\nsecond line"))),
      url: () => "https://idmsa.example.test/signin",
      locator: vi.fn((css: string) => (css.startsWith("h1") ? list(["  Sign   in ", ""]) : list(["Continue"]))),
    };
    page.title = vi.fn(async () => "Sign in");
    page.frames = vi.fn(() => [csp]) as never;
    expect(await driver.describePage!()).toEqual({
      title: "Sign in",
      frames: [{ url: "idmsa.example.test/signin", headings: ["Sign in"], buttons: ["Continue"], inputs: [], error: "script failed (Error: Refused to evaluate), read through locators" }],
    });
  });

  it("names a rejection that is not an Error object", async () => {
    const { driver, page } = await openedDriver();
    const odd = { evaluate: vi.fn(async () => Promise.reject("plain text")), url: () => "https://example.test/", locator: vi.fn(() => ({ filter: () => ({ allInnerTexts: () => Promise.reject("again") }) })) };
    page.title = vi.fn(async () => "T");
    page.frames = vi.fn(() => [odd]) as never;
    expect((await driver.describePage!()).frames[0]!.error).toBe("unreadable (Error: plain text; Error: again)");
  });

  it("lists a frame whose script hangs as unreadable instead of waiting for it", async () => {
    vi.useFakeTimers();
    try {
      const { driver, page } = await openedDriver();
      const hung = { evaluate: vi.fn(() => new Promise(() => undefined)), url: () => "https://idmsa.example.test/x", locator: vi.fn(() => ({ filter: vi.fn(() => ({ allInnerTexts: vi.fn(() => new Promise(() => undefined)) })) })) };
      page.title = vi.fn(async () => "T");
      page.frames = vi.fn(() => [hung]) as never;
      const done = driver.describePage!();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await done).toEqual({ title: "T", frames: [{ url: "idmsa.example.test/x", headings: [], buttons: [], inputs: [], error: "unreadable (Error: timed out; Error: timed out)" }] });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the in-page outline script (SD-155)", () => {
  it("hands the outline of a frame on, and the script reads no value of any field", async () => {
    const { driver, page } = await openedDriver();
    const outline = [{ tag: "button", text: "Configure" }];
    const main = { evaluate: vi.fn(async () => ({ headings: [], buttons: [], inputs: [], outline })), url: () => "https://example.test/keys" };
    page.title = vi.fn(async () => "Keys");
    page.frames = vi.fn(() => [main]) as never;
    expect(await driver.describePage!()).toEqual({ title: "Keys", frames: [{ url: "example.test/keys", headings: [], buttons: [], inputs: [], outline }] });
    const script = main.evaluate.mock.calls[0]![0] as unknown as string;
    // Never the value of a field, never the text of a field or editable element, and secret-like elements are skipped.
    expect(script).not.toMatch(/\.value\b|\.valueAsNumber|getAttribute\("value"\)|\.innerText|\.selectedOptions|\.checked/);
    expect(script).toContain("input, select, textarea, [contenteditable]");
    expect(script).toContain("secretLike");
    expect(script).toMatch(/new RegExp\(".*pass.*secret.*token.*"/);
    expect(script).toContain('n.startsWith("data-")');
  });
});
