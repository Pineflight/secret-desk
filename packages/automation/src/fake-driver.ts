import type { BrowserDriver, FrameDescription, PageDescription, ResolvedCondition } from "./driver.js";
import { describeSelector, textPattern, type Selector } from "./selector.js";
import { pollCondition } from "./wait.js";

export interface FakeEvent {
  action: "goto" | "fill" | "select" | "check" | "click" | "press";
  /** Selektorbeschreibung (describeSelector) bzw. Adresse bei goto, Taste bei press. */
  key: string;
}

export interface FakeDriverOptions {
  url?: string;
  /** Sichtbare Elemente, als describeSelector-Text. */
  visible?: string[];
  /** Text von Elementen fuer readText. */
  texts?: Record<string, string>;
  /** Attributes of elements for readAttribute, keyed `<describeSelector>@<attribute>`. */
  attributes?: Record<string, string>;
  pageText?: string[];
  /** What describePage reports: the title and the frames (the page first). */
  title?: string;
  frames?: FrameDescription[];
  /** Files a click on the element downloads, keyed by `describeSelector`. A missing entry means: the click starts no download. */
  downloads?: Record<string, string>;
  /** Pro Aktion aufgerufen, darf den Zustand aendern oder werfen. */
  on?: (event: FakeEvent, driver: FakeDriver) => void | Promise<void>;
  pollMs?: number;
}

/** Skriptbarer Treiber ohne Browser fuer Tests. */
export class FakeDriver implements BrowserDriver {
  url: string;
  readonly visible: Set<string>;
  readonly texts: Map<string, string>;
  readonly attributes: Map<string, string>;
  readonly pageText: Set<string>;
  title: string;
  readonly frames: FrameDescription[];
  readonly downloads: Map<string, string>;
  readonly calls: string[] = [];
  readonly filled = new Map<string, string>();
  /** Value chosen per select element (key as in `filled`). */
  readonly selected = new Map<string, string>();
  readonly shots: { masks: string[] }[] = [];
  opened = false;
  closed = false;
  readonly #on: FakeDriverOptions["on"];
  readonly #pollMs: number;

  constructor(opts: FakeDriverOptions = {}) {
    this.url = opts.url ?? "about:blank";
    this.visible = new Set(opts.visible);
    this.texts = new Map(Object.entries(opts.texts ?? {}));
    this.attributes = new Map(Object.entries(opts.attributes ?? {}));
    this.pageText = new Set(opts.pageText);
    this.title = opts.title ?? "";
    this.frames = opts.frames ?? [];
    this.downloads = new Map(Object.entries(opts.downloads ?? {}));
    this.#on = opts.on;
    this.#pollMs = opts.pollMs ?? 5;
  }

  async open(): Promise<void> {
    this.opened = true;
    this.calls.push("open");
  }

  viewport: { width: number; height: number } | undefined;

  async setViewport(width: number, height: number): Promise<void> {
    this.viewport = { width, height };
    this.calls.push(`viewport ${width}x${height}`);
  }

  async goto(url: string): Promise<void> {
    this.calls.push(`goto ${url}`);
    this.url = url;
    await this.#on?.({ action: "goto", key: url }, this);
  }

  async fill(sel: Selector, value: string): Promise<void> {
    const key = await this.#act("fill", sel);
    this.filled.set(key, value);
  }

  async select(sel: Selector, value: string): Promise<void> {
    const key = await this.#act("select", sel);
    this.selected.set(key, value);
  }

  async check(sel: Selector, _checked: boolean): Promise<void> {
    await this.#act("check", sel);
  }

  async click(sel: Selector): Promise<void> {
    await this.#act("click", sel);
  }

  async press(key: string, sel?: Selector): Promise<void> {
    this.calls.push(`press ${key}${sel ? ` ${describeSelector(sel)}` : ""}`);
    await this.#on?.({ action: "press", key }, this);
  }

  async currentUrl(): Promise<string> {
    return this.url;
  }

  async isVisible(sel: Selector): Promise<boolean> {
    return this.#match(sel) !== undefined;
  }

  async hasText(text: string): Promise<boolean> {
    const rx = textPattern(text);
    return rx ? [...this.pageText].some((t) => rx.test(t)) : this.pageText.has(text);
  }

  async describePage(): Promise<PageDescription> {
    return { title: this.title, frames: this.frames };
  }

  async readText(sel: Selector): Promise<string> {
    const key = describeSelector(sel);
    const text = this.texts.get(key);
    if (text === undefined) throw new Error(`Element nicht gefunden: ${key}`);
    return text;
  }

  async readAttribute(sel: Selector, name: string): Promise<string> {
    const key = `${describeSelector(sel)}@${name}`;
    const value = this.attributes.get(key);
    if (value === undefined) throw new Error(`Attribut nicht gefunden: ${key}`);
    return value;
  }

  async download(sel: Selector, _timeoutMs: number): Promise<string> {
    const key = await this.#act("click", sel);
    const file = this.downloads.get(key);
    if (file === undefined) throw new Error(`No download started: ${key}`);
    return file;
  }

  async screenshot(masks: Selector[]): Promise<Buffer> {
    const keys = masks.map(describeSelector);
    this.calls.push(`screenshot masks=${keys.length}`);
    this.shots.push({ masks: keys });
    return Buffer.from(`fake-png masks=${keys.join("|")}`);
  }

  waitFor(cond: ResolvedCondition, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    return pollCondition(this, cond, timeoutMs, signal, this.#pollMs);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.calls.push("close");
  }

  /**
   * The visible entry a selector finds. A selector without a /pattern/flags text finds exactly its own description; one with
   * a pattern finds the visible entry whose text (between the first and the last quote) the pattern matches, for example
   * `button "Create key"` for a name of /^(Create key|Schlüssel erstellen)$/i. Events then carry that entry.
   */
  #match(sel: Selector): string | undefined {
    const own = describeSelector(sel);
    if (this.visible.has(own)) return own;
    for (const field of ["name", "label", "text", "placeholder"] as const) {
      const value = sel[field];
      const rx = value === undefined ? null : textPattern(value);
      if (!rx) continue;
      for (const entry of this.visible) {
        // The quoted text is the one before " in frame ": a frame selector may contain quotes of its own.
        const at = entry.lastIndexOf(" in frame ");
        const head = at >= 0 ? entry.slice(0, at) : entry;
        const from = head.indexOf('"');
        const to = head.lastIndexOf('"');
        if (from < 0 || to <= from) continue;
        const inner = head.slice(from + 1, to);
        // `exact` only applies to plain texts (as in the Playwright driver), so a pattern entry is compared without it.
        if (rx.test(inner) && describeSelector({ ...sel, [field]: inner, exact: undefined }) === entry) return entry;
      }
    }
    return undefined;
  }

  async #act(action: "fill" | "select" | "check" | "click", sel: Selector): Promise<string> {
    const own = describeSelector(sel);
    this.calls.push(`${action} ${own}`);
    const key = this.#match(sel);
    if (key === undefined) throw new Error(`Element nicht sichtbar: ${own}`);
    await this.#on?.({ action, key }, this);
    return key;
  }
}
