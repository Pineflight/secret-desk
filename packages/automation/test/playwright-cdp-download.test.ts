import { beforeEach, describe, expect, it, vi } from "vitest";

// The remote-browser download against a stub CDP session: no browser is started.
const connectOverCDP = vi.fn();
vi.mock("playwright-core", () => ({ chromium: { connectOverCDP, launchPersistentContext: vi.fn() } }));
vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => ({ address: "172.18.0.9", family: 4 })) }));

const { PlaywrightDriver } = await import("../src/index.js");

type Paused = { requestId: string; responseHeaders?: Array<{ name: string; value: string }> };
type Sent = [string, Record<string, unknown> | undefined];

interface Setup {
  /** Responses the stub browser pauses while the click runs. */
  pauses: Paused[];
  /** Body per request id; a missing entry makes getResponseBody fail. */
  bodies: Record<string, { body: string; base64Encoded: boolean }>;
  /** What the library's own download stream yields (data: / blob: URLs). */
  stream: Array<Buffer | string>;
  /** Fire the library download event after the pauses. */
  downloadEvent?: boolean;
  /** Fire the library download event before the pauses. */
  downloadFirst?: boolean;
  deleteFails?: boolean;
  /** Pause the responses this long after the click (the download event comes first). */
  pauseDelayMs?: number;
  /** Make every housekeeping call (continue, fail, disable, detach) reject. */
  housekeepingFails?: boolean;
  /** Results of successive blob reads in the page (undefined = nothing captured yet). Default: never captured. */
  blobReads?: Array<{ text: string } | { tooLarge: true } | undefined>;
  /** Make the page.evaluate calls reject (page navigated away). */
  evaluateFails?: boolean;
}

function build(setup: Setup) {
  const sent: Sent[] = [];
  let listener: ((e: Paused) => void) | undefined;
  const session = {
    on: vi.fn((_event: string, h: (e: Paused) => void) => {
      listener = h;
    }),
    send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      sent.push([method, params]);
      if (setup.housekeepingFails && method !== "Fetch.getResponseBody" && method !== "Fetch.enable") throw new Error("connection closed");
      if (method === "Fetch.getResponseBody") {
        const entry = setup.bodies[params?.["requestId"] as string];
        if (!entry) throw new Error("No data found for resource with given identifier");
        return entry;
      }
      return {};
    }),
    detach: vi.fn(async () => {
      if (setup.housekeepingFails) throw new Error("connection closed");
    }),
  };
  const download = {
    createReadStream: vi.fn(async () => (async function* () { yield* setup.stream; })()),
    delete: vi.fn(async () => {
      if (setup.deleteFails) throw new Error("gone");
    }),
  };
  const firePauses = () => setup.pauses.forEach((p) => listener?.(p));
  let resolveDownload: (d: unknown) => void = () => undefined;
  const mine = {
    close: vi.fn(async () => undefined),
    bringToFront: vi.fn(async () => undefined),
    on: vi.fn(),
    locator: vi.fn(() => ({ click: vi.fn(async () => {
      if (setup.downloadFirst) resolveDownload(download);
      if (setup.pauseDelayMs) setTimeout(firePauses, setup.pauseDelayMs);
      else firePauses();
      if (setup.downloadEvent || setup.downloadFirst) resolveDownload(download);
    }) })),
    evaluate: vi.fn(async (script: string) => {
      if (setup.evaluateFails) throw new Error("Execution context was destroyed");
      if (!script.includes("state.captured) return undefined")) return undefined;
      return setup.blobReads && setup.blobReads.length > 0 ? setup.blobReads.shift() : undefined;
    }),
    waitForEvent: vi.fn(() => new Promise((resolve, reject) => {
      resolveDownload = resolve;
      if (!setup.downloadEvent && !setup.downloadFirst) setTimeout(() => reject(new Error("Timeout exceeded")), setup.blobReads ? 2000 : 5);
    })),
  };
  const context = { newPage: vi.fn(async () => mine), setDefaultTimeout: vi.fn(), newCDPSession: vi.fn(async () => session) };
  const browser = { contexts: () => [context], close: vi.fn(async () => undefined) };
  connectOverCDP.mockResolvedValue(browser);
  return { sent, session, download, page: mine };
}

const attachment = [{ name: "Content-Disposition", value: 'attachment; filename="k.p8"' }];
const sel = { css: "#download" };

async function open() {
  const driver = new PlaywrightDriver({ cdpEndpoint: "http://browser:9222" });
  await driver.open();
  return driver;
}

beforeEach(() => connectOverCDP.mockReset());

describe("PlaywrightDriver.download with a remote browser", () => {
  it("returns the attachment body captured over CDP and fails the request so no file is written", async () => {
    const r = build({ pauses: [{ requestId: "1", responseHeaders: [{ name: "content-type", value: "text/html" }] }, { requestId: "2", responseHeaders: attachment }, { requestId: "3", responseHeaders: attachment }], bodies: { "2": { body: "-----BEGIN-----", base64Encoded: false } }, stream: [], downloadEvent: true });
    const driver = await open();
    await expect(driver.download(sel, 1000)).resolves.toBe("-----BEGIN-----");
    const methods = r.sent.map(([m, p]) => `${m}:${(p?.["requestId"] as string | undefined) ?? ""}`);
    // Other responses and a second attachment continue untouched; the captured one is failed, never fulfilled or continued.
    expect(methods).toContain("Fetch.continueResponse:1");
    expect(methods).toContain("Fetch.continueResponse:3");
    expect(methods).toContain("Fetch.failRequest:2");
    expect(methods).not.toContain("Fetch.continueResponse:2");
    expect(methods).not.toContain("Fetch.fulfillRequest:2");
    expect(methods.filter((m) => m.startsWith("Fetch.getResponseBody"))).toEqual(["Fetch.getResponseBody:2"]);
    expect(methods).toContain("Fetch.disable:");
    expect(r.session.detach).toHaveBeenCalledOnce();
    expect(r.download.createReadStream).not.toHaveBeenCalled();
  });

  it("decodes a base64 body and treats a missing header list as no download", async () => {
    build({ pauses: [{ requestId: "1" }, { requestId: "2", responseHeaders: attachment }], bodies: { "2": { body: Buffer.from("abc").toString("base64"), base64Encoded: true } }, stream: [], downloadEvent: true });
    await expect((await open()).download(sel, 1000)).resolves.toBe("abc");
  });

  it("returns the captured body when the library never reports a download event (navigation attachment)", async () => {
    build({ pauses: [{ requestId: "2", responseHeaders: attachment }], bodies: { "2": { body: "nav", base64Encoded: false } }, stream: [] });
    await expect((await open()).download(sel, 1000)).resolves.toBe("nav");
  });

  it("waits briefly for a paused response that comes after the download event", async () => {
    build({ pauses: [{ requestId: "2", responseHeaders: attachment }], bodies: { "2": { body: "late", base64Encoded: false } }, stream: [], downloadEvent: true, pauseDelayMs: 30 });
    await expect((await open()).download(sel, 1000)).resolves.toBe("late");
  });

  it("copes with the download event arriving before the paused response", async () => {
    build({ pauses: [{ requestId: "2", responseHeaders: attachment }], bodies: { "2": { body: "x", base64Encoded: false } }, stream: [], downloadFirst: true });
    await expect((await open()).download(sel, 1000)).resolves.toBe("x");
  });

  it("rejects a body over the size limit without echoing it", async () => {
    build({ pauses: [{ requestId: "2", responseHeaders: attachment }], bodies: { "2": { body: "S3CRET".repeat(20_000), base64Encoded: false } }, stream: [], downloadEvent: true });
    const err = await (await open()).download(sel, 1000).then(() => null, (e: Error) => e);
    expect(err?.message).toBe("Download too large");
  });

  it("fails with a generic message when the body cannot be read", async () => {
    build({ pauses: [{ requestId: "2", responseHeaders: attachment }], bodies: {}, stream: [], downloadEvent: true });
    const err = await (await open()).download(sel, 1000).then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/could not be read over the DevTools protocol/);
    expect(err?.message).not.toContain("identifier");
  });

  it("ignores failing housekeeping calls (continue, fail, disable, detach, delete)", async () => {
    build({ pauses: [{ requestId: "1" }, { requestId: "2", responseHeaders: attachment }], bodies: { "2": { body: "ok", base64Encoded: false } }, stream: [], downloadEvent: true, deleteFails: true, housekeepingFails: true });
    await expect((await open()).download(sel, 1000)).resolves.toBe("ok");
  });

  it("returns the text of a blob: download swallowed by the page hook, and removes the hook", async () => {
    const r = build({ pauses: [], bodies: {}, stream: [], blobReads: [undefined, { text: "blob-text" }] });
    const driver = await open();
    await expect(driver.download(sel, 1000)).resolves.toBe("blob-text");
    const scripts = r.page.evaluate.mock.calls.map((c) => c[0] as string);
    expect(scripts[0]).toContain("createObjectURL");
    expect(scripts.at(-1)).toContain("removeEventListener");
    expect(r.download.createReadStream).not.toHaveBeenCalled();
  });

  it("rejects an oversized blob without content in the message", async () => {
    build({ pauses: [], bodies: {}, stream: [], blobReads: [{ tooLarge: true }] });
    const err = await (await open()).download(sel, 1000).then(() => null, (e: Error) => e);
    expect(err?.message).toBe("Download too large");
  });

  it("keeps working when the page cannot be scripted (hook install, read and removal all fail)", async () => {
    build({ pauses: [{ requestId: "2", responseHeaders: attachment }], bodies: { "2": { body: "still", base64Encoded: false } }, stream: [], downloadEvent: true, evaluateFails: true });
    await expect((await open()).download(sel, 1000)).resolves.toBe("still");
  });

  it("falls back to the library stream when no response was interceptable", async () => {
    const r = build({ pauses: [], bodies: {}, stream: [Buffer.from("local"), "bytes"], downloadEvent: true, deleteFails: true });
    await expect((await open()).download(sel, 1000)).resolves.toBe("localbytes");
    expect(r.download.delete).toHaveBeenCalledOnce();
  });

  it("fails clearly when the fallback stream is empty (data: or blob: URL in a remote browser)", async () => {
    build({ pauses: [], bodies: {}, stream: [], downloadEvent: true });
    await expect((await open()).download(sel, 1000)).rejects.toThrow(/no readable content/);
  });

  it("times out when no download starts, and still disables the interception", async () => {
    const r = build({ pauses: [], bodies: {}, stream: [] });
    await expect((await open()).download(sel, 5)).rejects.toThrow(/Timeout/);
    expect(r.sent.map(([m]) => m)).toContain("Fetch.disable");
    expect(r.session.detach).toHaveBeenCalledOnce();
  });
});
