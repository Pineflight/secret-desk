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

  it("reads the title and the visible headings of the page and of the named frames", async () => {
    const { driver, page, frame } = await openedDriver();
    const headings = (texts: string[] | Error) => ({
      allInnerTexts: vi.fn(async () => {
        if (texts instanceof Error) throw texts;
        return texts;
      }),
    });
    page.title = vi.fn(async () => "Sign in - Example");
    page.locator = vi.fn(() => headings(["Sign in with your account"])) as never;
    frame.locator = vi.fn(() => headings(["Enter your password"])) as never;
    const described = await driver.describePage!(['iframe[src*="idmsa.example.test"]']);
    expect(described).toEqual({ title: "Sign in - Example", headings: ["Sign in with your account", "Enter your password"] });
    expect(page.locator).toHaveBeenCalledWith('h1, h2, h3, [role="heading"]');
    expect(page.frameLocator).toHaveBeenCalledWith('iframe[src*="idmsa.example.test"]');
  });

  it("describes an empty title and no headings when the page cannot be read", async () => {
    const { driver, page } = await openedDriver();
    page.title = vi.fn(async () => {
      throw new Error("page closed");
    });
    page.locator = vi.fn(() => ({ allInnerTexts: vi.fn(async () => Promise.reject(new Error("gone"))) })) as never;
    expect(await driver.describePage!([])).toEqual({ title: "", headings: [] });
  });
});

