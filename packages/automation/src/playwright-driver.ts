import { readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { ensurePrivateDir } from "@secret-desk/core";
import type { Browser, BrowserContext, FrameLocator, Locator, Page } from "playwright-core";
import { redactCdpEndpoint } from "@secret-desk/core";
import { resolveCdpEndpoint } from "./cdp.js";
import { ChromeNotFoundError, findChrome } from "./chrome.js";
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
}

/** The default browser profile folder in the home folder of the process. Looked up when called, never when the module is imported. */
export function defaultProfileDir(): string {
  return join(homedir(), ".secret-desk", "browser-profile");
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
 * Runs in one frame for describePage: visible headings, button texts and input kinds. It reads no value of any field (only
 * type, id, class names and autocomplete), and it changes nothing on the page.
 */
const DESCRIBE_FRAME = `(() => {
  const shown = (el) => {
    const s = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return s.visibility !== "hidden" && s.display !== "none" && r.width > 0 && r.height > 0;
  };
  const text = (el) => (el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 80);
  const all = (selector) => Array.from(document.querySelectorAll(selector)).filter(shown);
  const headings = all("h1, h2, h3, [role='heading']").map(text).filter(Boolean).slice(0, 10);
  const buttons = all("button, [role='button']").map(text).filter(Boolean).slice(0, 10);
  const inputs = all("input, select, textarea").slice(0, 12).map((el) => {
    const kind = el.tagName === "INPUT" ? el.type : el.tagName.toLowerCase();
    const classes = Array.from(el.classList).slice(0, 3).map((c) => "." + c).join("");
    const autocomplete = el.getAttribute("autocomplete");
    return [kind, el.id ? "#" + el.id : "", classes, autocomplete ? "autocomplete=" + autocomplete : ""].filter(Boolean).join(" ");
  });
  return { headings, buttons, inputs };
})()`;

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

  async #openRemote(chromium: typeof import("playwright-core").chromium, endpoint: string): Promise<void> {
    const shown = redactCdpEndpoint(endpoint);
    const timeout = this.#opts.actionTimeoutMs ?? 15_000;
    try {
      const target = await resolveCdpEndpoint(endpoint);
      this.#remote = await chromium.connectOverCDP(target, { timeout, slowMo: this.#opts.slowMoMs ?? 0 });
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

  /** The title and every frame of the page (the page itself first). A frame that cannot be read is left out. */
  async describePage(): Promise<PageDescription> {
    const title = await this.#p.title().catch(() => "");
    const frames: FrameDescription[] = [];
    for (const frame of this.#p.frames()) {
      const shown = await frame.evaluate(DESCRIBE_FRAME).then(
        (v) => v as Omit<FrameDescription, "url">,
        () => null,
      );
      if (shown !== null) frames.push({ url: addressOf(frame.url()), headings: shown.headings, buttons: shown.buttons, inputs: shown.inputs });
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
    // The waiter is armed before the click, so a download that starts at once is not missed.
    const [download] = await Promise.all([this.#p.waitForEvent("download", { timeout: timeoutMs }), this.#loc(sel).click()]);
    try {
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
    } finally {
      // The file sits in the browser's downloads folder until now. A failing delete is logged by error type only (never content).
      await download.delete().catch((err: unknown) => console.warn(`secret-desk: deleting a downloaded file failed with ${(err as Error).name}`));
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
