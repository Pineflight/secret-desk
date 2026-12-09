import { readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { ensurePrivateDir } from "@secret-desk/core";
import type { Browser, BrowserContext, Download, FrameLocator, Locator, Page } from "playwright-core";
import { redactCdpEndpoint } from "@secret-desk/core";
import { resolveCdpEndpoint } from "./cdp.js";
import { ChromeNotFoundError, findChrome } from "./chrome.js";
import { SECRET_LIKE_SOURCE } from "./outline.js";
import type { BrowserDriver, FrameDescription, PageDescription, ResolvedCondition } from "./driver.js";
import { describeSelector, textMatcher, type Selector } from "./selector.js";
import { pollCondition } from "./wait.js";

/** A downloaded key file is a few hundred bytes; anything bigger is not what the recipe expects. */
const MAX_DOWNLOAD_BYTES = 64 * 1024;

/** Folder (mode 700, inside the profile) where Chrome puts a download until the driver deletes it. */
const DOWNLOADS_DIR = "secret-desk-downloads";

export interface PlaywrightDriverOptions {
  chromePath?: string;
  /** Dauerhaftes Profil, damit Anmeldungen erhalten bleiben. Standard <Home>/.secret-desk/browser-profile (POSIX: Modus 700; Windows: Schutz ueber das Benutzerprofil). */
  profileDir?: string;
  slowMoMs?: number;
  /** Nur fuer Tests; im Betrieb bleibt das Fenster sichtbar. */
  headless?: boolean;
  /** Zeitlimit je Aktion (Standard 15 s). */
  actionTimeoutMs?: number;
  /**
   * Remote browser (DevTools endpoint, e.g. http://browser:9222). When set, the driver connects to it and uses its default
   * context (the persistent profile lives there); chromePath, profileDir and headless are ignored.
   */
  cdpEndpoint?: string;
  /**
   * How long a remote browser may take to answer when the connection is refused or times out (default 0 = one attempt). Right after
   * a restart of the browser container its DevTools endpoint is not up yet for a few seconds; the portal sets this so a run started
   * in that window waits instead of failing (SD-136).
   */
  connectRetryMs?: number;
  /** Pause between two connection attempts (default 1000 ms). */
  connectRetryDelayMs?: number;
}

/** The default browser profile folder in the home folder of the process. Looked up when called, never when the module is imported. */
export function defaultProfileDir(): string {
  return join(homedir(), ".secret-desk", "browser-profile");
}

/** The part of a CDP Fetch.requestPaused event used here. */
interface FetchRequestPaused {
  requestId: string;
  responseHeaders?: Array<{ name: string; value: string }>;
}

/** Does the response ask for a download (Content-Disposition: attachment)? */
function isAttachment(headers: FetchRequestPaused["responseHeaders"]): boolean {
  return (headers ?? []).some((h) => h.name.toLowerCase() === "content-disposition" && /^\s*attachment/i.test(h.value));
}

/** The downloaded file as text, read from the stream the library gives (local files only). Never longer than MAX_DOWNLOAD_BYTES. */
async function readDownload(download: Download): Promise<string> {
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream as AsyncIterable<Buffer | string>) {
    const part = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += part.length;
    if (size > MAX_DOWNLOAD_BYTES) throw new Error("Download too large");
    chunks.push(part);
  }
  return Buffer.concat(chunks).toString("utf8");
}

type Role = Parameters<Page["getByRole"]>[0];

/** Host and path of an address, without query and fragment. Other protocols (about:, data:) give only the protocol. */
function addressOf(url: string): string {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? `${u.host}${u.pathname}` : u.protocol;
  } catch {
    return "";
  }
}

/**
 * Runs in one frame for describePage: visible headings, button texts, input kinds and a value-free outline of the visible
 * elements. It reads no value of any field (never `.value`, never the text of an input, select, textarea or editable element, nor of
 * an element that looks like a secret), only tags, roles, ids, class names, the NAMES of data attributes and static texts, and it
 * changes nothing on the page.
 */
const DESCRIBE_FRAME = `(() => {
  const SECRET = new RegExp(${JSON.stringify(SECRET_LIKE_SOURCE)}, "i");
  // Nothing is read as text inside these: field values, code samples, read-only and editable regions, scripts.
  const NO_TEXT = "input, select, textarea, [contenteditable], [readonly], pre, code, kbd, samp, script, style, svg, noscript, template";
  // An option's text is its label; only its own editable or code ancestors block it.
  const OPTION_NO_TEXT = "[contenteditable], [readonly], pre, code, kbd, samp, script, style, svg, noscript, template";
  const TEXT_TAGS = ["button", "a", "h1", "h2", "h3", "h4", "label", "option"];
  const TEXT_ROLES = ["button", "link", "option", "heading"];
  const shown = (el) => {
    const s = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return s.visibility !== "hidden" && s.display !== "none" && r.width > 0 && r.height > 0;
  };
  const clean = (s) => (s || "").replace(/\\s+/g, " ").trim();
  const all = (selector) => Array.from(document.querySelectorAll(selector)).filter(shown);
  const names = (el) => [el.id, el.getAttribute("name"), el.getAttribute("type"), el.getAttribute("autocomplete"), ...Array.from(el.classList), ...el.getAttributeNames().filter((n) => n.startsWith("data-"))].filter(Boolean);
  const secretLike = (el) => names(el).some((n) => SECRET.test(n));
  // The text nodes under el, minus every one that sits under a no-text or secret-like element (el itself included).
  const textIn = (el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const parts = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      let hidden = false;
      for (let p = node.parentElement; p; p = p.parentElement) {
        if (p.matches(NO_TEXT) || secretLike(p)) { hidden = true; break; }
        if (p === el) break;
      }
      if (!hidden) parts.push(node.nodeValue);
    }
    return clean(parts.join(" ")).slice(0, 100);
  };
  // The leading text node of el: its first direct text node that holds words.
  const leadingText = (el) => {
    for (const node of Array.from(el.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE && clean(node.nodeValue)) return clean(node.nodeValue).slice(0, 100);
    }
    return "";
  };
  // Allowlist: the free text of a button, link, heading, label or option; the leading text of a row (first cell, only a th),
  // list item or dialog; no text for any other element (form, table, div with a role, data-testid, ...).
  const textOf = (el) => {
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute("role");
    if (el.closest(tag === "option" ? OPTION_NO_TEXT : NO_TEXT) || secretLike(el)) return "";
    if (tag === "tr") {
      const cell = el.cells && el.cells[0];
      return cell && cell.tagName === "TH" ? textIn(cell) : "";
    }
    if (tag === "li" || tag === "dialog" || role === "dialog") return leadingText(el);
    if (TEXT_TAGS.includes(tag) || TEXT_ROLES.includes(role)) return textIn(el);
    return "";
  };
  const headings = all("h1, h2, h3, [role='heading']").map(textOf).filter(Boolean).slice(0, 10);
  const buttons = all("button, [role='button']").map(textOf).filter(Boolean).slice(0, 10);
  const inputs = all("input, select, textarea").slice(0, 12).map((el) => {
    const kind = el.tagName === "INPUT" ? el.type : el.tagName.toLowerCase();
    const classes = Array.from(el.classList).slice(0, 3).map((c) => "." + c).join("");
    const autocomplete = el.getAttribute("autocomplete");
    return [kind, el.id ? "#" + el.id : "", classes, autocomplete ? "autocomplete=" + autocomplete : ""].filter(Boolean).join(" ");
  });
  const outline = all("h1, h2, h3, h4, button, a, label, input, select, textarea, option, tr, li, dialog, form, table, [role], [data-testid]").slice(0, 150).map((el) => {
    const out = { tag: el.tagName.toLowerCase() };
    const set = (key, value) => { if (value) out[key] = value; };
    set("role", el.getAttribute("role"));
    set("id", el.id);
    set("type", el.getAttribute("type"));
    set("name", el.getAttribute("name"));
    set("autocomplete", el.getAttribute("autocomplete"));
    const classes = Array.from(el.classList).slice(0, 4);
    if (classes.length > 0) out.classes = classes;
    const data = el.getAttributeNames().filter((n) => n.startsWith("data-")).slice(0, 6);
    if (data.length > 0) out.data = data;
    if (secretLike(el)) return out;
    set("title", el.getAttribute("title"));
    set("placeholder", el.getAttribute("placeholder"));
    set("label", el.getAttribute("aria-label"));
    if (el.tagName === "A") set("href", el.href);
    set("text", textOf(el));
    return out;
  });
  return { headings, buttons, inputs, outline };
})()`;

/** Longest wait for one frame read of describePage. */
const DESCRIBE_MS = 5_000;

/** Rejects when the work takes longer than `ms`. */
function withinMs<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/** Why a read failed: the error name and the first line of its message (Playwright's messages carry no page content), capped. */
function reasonOf(e: unknown): string {
  const err = e instanceof Error ? e : new Error(String(e));
  return `${err.name}: ${err.message.split("\n")[0]}`.slice(0, 120);
}

/** Name of the window property that holds the blob hook state while a remote download runs. */
const BLOB_HOOK = "__secretDeskBlobHook";

/**
 * Runs in the page before a remote download click. A page that builds the file itself (Blob, URL.createObjectURL, a download
 * link) would make Chrome write it to the browser's disk, where nobody can read it. The hook keeps every blob it sees by URL,
 * and for a click on an anchor with a blob: href and a download attribute it swallows the click (document capture listener,
 * HTMLAnchorElement.click and EventTarget.dispatchEvent, which also covers detached anchors) and keeps the blob for the driver.
 */
const INSTALL_BLOB_HOOK = `(() => {
  const key = ${JSON.stringify(BLOB_HOOK)};
  if (window[key]) return;
  const blobs = new Map();
  const state = { captured: null, originals: { create: URL.createObjectURL, click: HTMLAnchorElement.prototype.click, dispatch: EventTarget.prototype.dispatchEvent } };
  const target = (el) => el instanceof HTMLAnchorElement && el.hasAttribute("download") && typeof el.href === "string" && el.href.startsWith("blob:");
  const take = (a) => {
    if (state.captured) return;
    const href = a.href;
    state.captured = blobs.has(href) ? Promise.resolve(blobs.get(href)) : fetch(href).then((r) => r.blob());
    state.captured.catch(() => undefined);
  };
  URL.createObjectURL = function (obj) {
    const url = state.originals.create.apply(this, arguments);
    if (obj instanceof Blob) blobs.set(url, obj);
    return url;
  };
  state.listener = (event) => {
    const a = event.target && event.target.closest ? event.target.closest("a") : null;
    if (target(a)) { take(a); event.preventDefault(); event.stopImmediatePropagation(); }
  };
  document.addEventListener("click", state.listener, true);
  HTMLAnchorElement.prototype.click = function () {
    if (target(this)) { take(this); return; }
    return state.originals.click.apply(this, arguments);
  };
  EventTarget.prototype.dispatchEvent = function (event) {
    if (event && event.type === "click" && target(this)) { take(this); return true; }
    return state.originals.dispatch.apply(this, arguments);
  };
  window[key] = state;
})()`;

/** Reads the captured blob as text. Result: undefined (nothing yet), { tooLarge: true }, or { text }. Never throws for a missing hook. */
function readBlobHook(maxBytes: number): string {
  return `(async () => {
  const state = window[${JSON.stringify(BLOB_HOOK)}];
  if (!state || !state.captured) return undefined;
  const blob = await state.captured;
  if (blob.size > ${maxBytes}) return { tooLarge: true };
  return { text: await blob.text() };
})()`;
}

/** Puts back everything INSTALL_BLOB_HOOK replaced and drops the kept blobs. */
const REMOVE_BLOB_HOOK = `(() => {
  const state = window[${JSON.stringify(BLOB_HOOK)}];
  if (!state) return;
  URL.createObjectURL = state.originals.create;
  HTMLAnchorElement.prototype.click = state.originals.click;
  EventTarget.prototype.dispatchEvent = state.originals.dispatch;
  document.removeEventListener("click", state.listener, true);
  delete window[${JSON.stringify(BLOB_HOOK)}];
})()`;

type BlobRead = { text: string } | { tooLarge: true } | undefined;

/** Where an element is searched: the page itself or one of its iframes (both have the same finder methods). */
type Scope = Pick<Page, "getByRole" | "getByLabel" | "getByText" | "getByPlaceholder" | "getByTestId" | "locator">;

/** Steuert ein sichtbares Chrome mit dauerhaftem Profil ueber playwright-core. */
export class PlaywrightDriver implements BrowserDriver {
  readonly #opts: PlaywrightDriverOptions;
  #context: BrowserContext | undefined;
  #page: Page | undefined;
  /** Remote mode only: the connection and the pages this run opened. */
  #remote: Browser | undefined;
  #ownedPages: Page[] = [];

  constructor(opts: PlaywrightDriverOptions = {}) {
    this.#opts = opts;
  }

  async open(): Promise<void> {
    let chromium: typeof import("playwright-core").chromium;
    try {
      ({ chromium } = await import("playwright-core"));
    } catch {
      throw new Error("playwright-core ist nicht installiert (pnpm install, optionale Abhaengigkeit).");
    }
    if (this.#opts.cdpEndpoint) return this.#openRemote(chromium, this.#opts.cdpEndpoint);
    const path = findChrome(this.#opts.chromePath);
    const profile = this.#opts.profileDir ?? defaultProfileDir();
    await ensurePrivateDir(profile);
    // Chrome writes a download to this folder until the driver deletes it (see `download`). It is private, and what an earlier
    // run left behind (a crash between the download and the delete) is removed first.
    const downloads = join(profile, DOWNLOADS_DIR);
    await ensurePrivateDir(downloads);
    const leftovers = await readdir(downloads).catch(() => [] as string[]);
    await Promise.allSettled(leftovers.map((leftover) => rm(join(downloads, leftover), { recursive: true, force: true })));
    try {
      this.#context = await chromium.launchPersistentContext(profile, {
        ...(path ? { executablePath: path } : { channel: "chrome" }),
        headless: this.#opts.headless ?? false,
        slowMo: this.#opts.slowMoMs ?? 0,
        viewport: null,
        downloadsPath: downloads,
        // Playwright startet Chrome sonst mit --no-sandbox. In Containern ohne Nutzer-Namensraeume kann dieser Start deshalb scheitern.
        chromiumSandbox: true,
      });
    } catch (err) {
      if (!path) throw new ChromeNotFoundError("Kein Chrome gefunden.");
      throw new Error(`Chrome liess sich nicht starten: ${(err as Error).message.split("\n")[0]}`);
    }
    this.#context.setDefaultTimeout(this.#opts.actionTimeoutMs ?? 15_000);
    this.#page = this.#context.pages()[0] ?? (await this.#context.newPage());
  }

  /** Best effort: a page that refuses the emulation keeps its size. */
  async setViewport(width: number, height: number): Promise<void> {
    await this.#page?.setViewportSize({ width, height }).catch(() => undefined);
  }

  async #openRemote(chromium: typeof import("playwright-core").chromium, endpoint: string): Promise<void> {
    const shown = redactCdpEndpoint(endpoint);
    const timeout = this.#opts.actionTimeoutMs ?? 15_000;
    try {
      const target = await resolveCdpEndpoint(endpoint);
      const giveUpAt = Date.now() + (this.#opts.connectRetryMs ?? 0);
      for (;;) {
        try {
          this.#remote = await chromium.connectOverCDP(target, { timeout, slowMo: this.#opts.slowMoMs ?? 0 });
          break;
        } catch (err) {
          if (Date.now() >= giveUpAt) throw err;
          await new Promise((r) => setTimeout(r, this.#opts.connectRetryDelayMs ?? 1000));
        }
      }
    } catch (err) {
      // The library message may repeat the address, which can carry credentials.
      const detail = (err as Error).message.split("\n")[0]!;
      throw new Error(`Cannot connect to the remote browser at ${shown}: ${detail.split(endpoint).join(shown)}`.slice(0, 400));
    }
    const context = this.#remote.contexts()[0];
    if (!context) {
      await this.#remote.close().catch(() => undefined);
      this.#remote = undefined;
      throw new Error(`The remote browser at ${shown} has no default context.`);
    }
    this.#context = context;
    context.setDefaultTimeout(timeout);
    // Own tab: tabs the human keeps open in the remote browser are never reused or closed.
    const page = await context.newPage();
    this.#ownedPages.push(page);
    this.#page = page;
    // Popups opened by the page itself (OAuth windows) belong to the run as well.
    page.on("popup", (popup) => this.#ownedPages.push(popup));
    await page.bringToFront().catch(() => undefined);
  }

  get #p(): Page {
    if (!this.#page) throw new Error("Browser nicht geoeffnet");
    return this.#page;
  }

  #loc(s: Selector): Locator {
    const loc = this.#locate(s);
    return s.first ? loc.first() : loc;
  }

  /** The frame a chain of iframe selectors (` >> `, outer first) leads to. */
  #frame(chain: string): FrameLocator {
    const [head = chain, ...inner] = chain.split(" >> ");
    let scope = this.#p.frameLocator(head);
    for (const selector of inner) scope = scope.frameLocator(selector);
    return scope;
  }

  /**
   * The title and every frame of the page (the page itself first). A frame is never dropped (SD-152): when the in-page script
   * fails, the frame is read through locators (a different path), and when that fails too it is listed with its address and the
   * reason it could not be read. Every read is time-boxed so a stuck frame cannot hold the diagnosis back.
   */
  async describePage(): Promise<PageDescription> {
    const title = await this.#p.title().catch(() => "");
    const frames: FrameDescription[] = [];
    for (const frame of this.#p.frames()) {
      const url = addressOf(frame.url());
      let reason = "";
      const viaScript = await withinMs(frame.evaluate(DESCRIBE_FRAME) as Promise<Omit<FrameDescription, "url">>, DESCRIBE_MS).catch((e: unknown) => {
        reason = reasonOf(e);
        return null;
      });
      if (viaScript !== null) {
        frames.push({ url, headings: viaScript.headings, buttons: viaScript.buttons, inputs: viaScript.inputs, ...(viaScript.outline ? { outline: viaScript.outline } : {}) });
        continue;
      }
      // Fallback without page script: visible headings and buttons through locators (inputs cannot be listed without a script).
      try {
        const headings = await withinMs(frame.locator("h1, h2, h3, [role='heading']").filter({ visible: true }).allInnerTexts(), DESCRIBE_MS);
        const buttons = await withinMs(frame.locator("button, [role='button']").filter({ visible: true }).allInnerTexts(), DESCRIBE_MS);
        const clean = (list: string[]): string[] => list.map((t) => t.replace(/\s+/g, " ").trim().slice(0, 80)).filter(Boolean).slice(0, 10);
        frames.push({ url, headings: clean(headings), buttons: clean(buttons), inputs: [], error: `script failed (${reason}), read through locators` });
      } catch (e) {
        frames.push({ url, headings: [], buttons: [], inputs: [], error: `unreadable (${reason}; ${reasonOf(e)})` });
      }
    }
    return { title, frames };
  }

  #locate(s: Selector): Locator {
    // With `frame` the element is searched inside that iframe (Playwright waits for the frame to appear, like for any element).
    const p: Scope = s.frame !== undefined ? this.#frame(s.frame) : this.#p;
    // A /pattern/flags text is a regular expression (several interface languages); `exact` only applies to plain texts.
    const rx = (v: string): string | RegExp => textMatcher(v);
    const exact = (v: string): { exact: true } | Record<string, never> => (s.exact && typeof rx(v) === "string" ? { exact: true } : {});
    if (s.role !== undefined) return p.getByRole(s.role as Role, s.name !== undefined ? { name: rx(s.name), ...exact(s.name) } : {});
    if (s.label !== undefined) return p.getByLabel(rx(s.label), exact(s.label));
    if (s.text !== undefined) return p.getByText(rx(s.text));
    if (s.placeholder !== undefined) return p.getByPlaceholder(rx(s.placeholder));
    if (s.testid !== undefined) return p.getByTestId(s.testid);
    if (s.css !== undefined) return p.locator(s.css);
    throw new Error(`Selektor ohne Suchart: ${describeSelector(s)}`);
  }

  async goto(url: string): Promise<void> {
    await this.#p.goto(url, { waitUntil: "domcontentloaded" });
  }

  async fill(sel: Selector, value: string): Promise<void> {
    await this.#loc(sel).fill(value);
  }

  async select(sel: Selector, value: string): Promise<void> {
    const loc = this.#loc(sel);
    const options = loc.locator("option");
    const values = await options.evaluateAll((els) => els.map((e) => (e as unknown as { value: string }).value));
    const labels = (await options.allTextContents()).map((t) => t.trim());
    // Wert oder sichtbare Beschriftung; findet sich keines, Abbruch (kein Raten).
    if (values.includes(value)) await loc.selectOption({ value });
    else if (labels.includes(value)) await loc.selectOption({ label: value });
    else throw new Error(`Option nicht gefunden: ${describeSelector(sel)}`);
  }

  async check(sel: Selector, checked: boolean): Promise<void> {
    await this.#loc(sel).setChecked(checked);
  }

  async click(sel: Selector): Promise<void> {
    await this.#loc(sel).click();
  }

  async press(key: string, sel?: Selector): Promise<void> {
    if (sel) await this.#loc(sel).press(key);
    else await this.#p.keyboard.press(key);
  }

  async currentUrl(): Promise<string> {
    return this.#p.url();
  }

  async isVisible(sel: Selector): Promise<boolean> {
    return this.#loc(sel).first().isVisible();
  }

  async hasText(text: string): Promise<boolean> {
    return this.#p.getByText(textMatcher(text)).first().isVisible();
  }

  async readText(sel: Selector): Promise<string> {
    const loc = this.#loc(sel);
    try {
      return await loc.inputValue({ timeout: 2000 });
    } catch {
      return (await loc.textContent()) ?? "";
    }
  }

  async readAttribute(sel: Selector, name: string): Promise<string> {
    const value = await this.#loc(sel).first().getAttribute(name);
    if (value === null) throw new Error(`Attribut nicht gefunden: ${describeSelector(sel)}@${name}`);
    return value;
  }

  async download(sel: Selector, timeoutMs: number): Promise<string> {
    if (this.#remote) return this.#downloadRemote(sel, timeoutMs);
    // The waiter is armed before the click, so a download that starts at once is not missed.
    const [download] = await Promise.all([this.#p.waitForEvent("download", { timeout: timeoutMs }), this.#loc(sel).click()]);
    try {
      return await readDownload(download);
    } finally {
      // The file sits in the browser's downloads folder until now. A failing delete is logged by error type only (never content).
      await download.delete().catch((err: unknown) => console.warn(`secret-desk: deleting a downloaded file failed with ${(err as Error).name}`));
    }
  }

  /**
   * Remote browser: Chrome writes a download to ITS OWN disk, which this process cannot read (the stream is empty). So the
   * response of the click is captured over CDP (Fetch domain, response stage): the body is read from memory and the request is
   * then failed, so Chrome never writes the file anywhere. The click happens exactly once; no second request is made, which
   * matters for one-time download links. Responses that are no attachment are continued unchanged.
   */
  async #downloadRemote(sel: Selector, timeoutMs: number): Promise<string> {
    const page = this.#p;
    const session = await this.#context!.newCDPSession(page);
    let capturing = false;
    let resolveBody!: (text: string) => void;
    let rejectBody!: (err: Error) => void;
    const body = new Promise<string>((resolve, reject) => {
      resolveBody = resolve;
      rejectBody = reject;
    });
    body.catch(() => undefined);
    session.on("Fetch.requestPaused", (event: FetchRequestPaused) => {
      const { requestId } = event;
      if (capturing || !isAttachment(event.responseHeaders)) {
        // Not the download (or a second one): let it through untouched.
        void session.send("Fetch.continueResponse", { requestId }).catch(() => undefined);
        return;
      }
      capturing = true;
      void (async () => {
        try {
          const read = await session.send("Fetch.getResponseBody", { requestId });
          const bytes = Buffer.from(read.body, read.base64Encoded ? "base64" : "utf8");
          if (bytes.length > MAX_DOWNLOAD_BYTES) rejectBody(new Error("Download too large"));
          else resolveBody(bytes.toString("utf8"));
        } catch {
          rejectBody(new Error("The download response could not be read over the DevTools protocol."));
        } finally {
          // Failing the request keeps Chrome from writing the file to its disk.
          await session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => undefined);
        }
      })();
    });
    // Data: and blob: URLs are not interceptable; for them the library's own download event is the only signal.
    let download: Download | undefined;
    const started = page.waitForEvent("download", { timeout: timeoutMs }).then((d) => {
      download = d;
    });
    started.catch(() => undefined);
    // A blob: download (the page builds the file itself) is swallowed by a page hook and read from the page's memory.
    await page.evaluate(INSTALL_BLOB_HOOK).catch(() => undefined);
    let polling = true;
    const blob = (async (): Promise<string> => {
      for (;;) {
        const read = (await page.evaluate(readBlobHook(MAX_DOWNLOAD_BYTES)).catch(() => undefined)) as BlobRead;
        if (read && "tooLarge" in read) throw new Error("Download too large");
        if (read) return read.text;
        if (!polling) throw new Error("stopped");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    })();
    blob.catch(() => undefined);
    try {
      await session.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Response" }] });
      await this.#loc(sel).click();
      // A captured attachment wins. Otherwise the download event ends the wait (the file then sits in the browser).
      const first = await Promise.race([body.then((text) => ({ text })), blob.then((text) => ({ text })), started.then(() => ({ text: undefined }))]);
      if (first.text !== undefined) return first.text;
      // The event can come a moment before the paused response; give a capture that is under way time to finish.
      const late = await Promise.race([body, blob, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 500))]);
      if (late !== undefined) return late;
      const text = await readDownload(download!);
      if (text === "") throw new Error("The remote browser's download has no readable content (it is not a plain HTTP response).");
      return text;
    } finally {
      polling = false;
      await page.evaluate(REMOVE_BLOB_HOOK).catch(() => undefined);
      await download?.delete().catch(() => undefined);
      await session.send("Fetch.disable").catch(() => undefined);
      await session.detach().catch(() => undefined);
    }
  }

  async screenshot(masks: Selector[]): Promise<Buffer> {
    return this.#p.screenshot({ type: "png", mask: masks.map((m) => this.#loc(m)), maskColor: "#000000" });
  }

  waitFor(cond: ResolvedCondition, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    return pollCondition(this, cond, timeoutMs, signal);
  }

  async close(): Promise<void> {
    if (this.#remote) {
      // Remote browser: close only the tabs of this run, then disconnect. The browser, its profile and its other tabs stay.
      for (const page of this.#ownedPages) await page.close().catch(() => undefined);
      await this.#remote.close().catch(() => undefined);
      this.#remote = undefined;
      this.#ownedPages = [];
      this.#context = undefined;
      this.#page = undefined;
      return;
    }
    await this.#context?.close().catch(() => undefined);
    this.#context = undefined;
    this.#page = undefined;
  }
}

/** Ist die optionale Abhaengigkeit playwright-core installiert? */
export async function playwrightAvailable(): Promise<boolean> {
  try {
    await import("playwright-core");
    return true;
  } catch {
    return false;
  }
}
