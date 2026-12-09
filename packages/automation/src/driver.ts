import type { Selector } from "./selector.js";

/** Bedingung mit schon kompiliertem Adressmuster. */
export interface ResolvedCondition {
  url?: RegExp;
  visible?: Selector;
  text?: string;
  /** Holds once no element matching the selector is visible any more. */
  hidden?: Selector;
  /** Holds when every one of the conditions holds. */
  all?: ResolvedCondition[];
  /** Holds as soon as one of the conditions holds. */
  any?: ResolvedCondition[];
}

/**
 * One element of the outline of a page, as the in-page script reads it. Never an input value: for input, select and textarea
 * elements the driver sends no text at all, only the kind, id, class names, data attribute names and static attributes.
 */
export interface OutlineElement {
  tag: string;
  role?: string;
  /** Visible text of a button, link, heading, option, label, dialog or table row (not of a form field). */
  text?: string;
  id?: string;
  classes?: string[];
  /** Names of the data-* attributes, never their values. */
  data?: string[];
  /** The type of an input or button. */
  type?: string;
  /** The name attribute of a form field. */
  name?: string;
  autocomplete?: string;
  /** Static placeholder of a field (not its value). */
  placeholder?: string;
  /** The title attribute (static text of the element, never a value). */
  title?: string;
  /** The aria-label. */
  label?: string;
  /** The resolved address of a link (the in-page script sends the browser's absolute form; only http and https paths are shown). */
  href?: string;
}

/** What one frame of a page shows, for diagnostics of a sign-in that stopped. Text only: never input values. */
export interface FrameDescription {
  /** Address of the frame: host and path, without query and fragment ("about:blank" and the like as the protocol). */
  url: string;
  /** Visible h1 to h3 headings, in order. */
  headings: string[];
  /** Texts of the visible buttons. */
  buttons: string[];
  /** Visible input, select and textarea elements as `type #id .classes autocomplete=...` (never the value). */
  inputs: string[];
  /** Value-free outline of the visible elements (see `OutlineElement`), for the diagnosis of a failed step. */
  outline?: OutlineElement[];
  /** Set when the frame could not be read fully (why, and what was used instead). */
  error?: string;
}

/** What a page shows: its title and every frame (the page itself first). */
export interface PageDescription {
  /** The title of the page. */
  title: string;
  frames: FrameDescription[];
}

/**
 * Was der Ablauf vom Browser braucht. Alle Fehler nennen hoechstens die Selektorbeschreibung,
 * nie Seiteninhalt (dort koennte der Token stehen).
 */
export interface BrowserDriver {
  /** Fenster oeffnen. Wird von runRecipe aufgerufen. */
  open(): Promise<void>;
  /** Optional: render the page at this window size (a recipe's `viewport`). */
  setViewport?(width: number, height: number): Promise<void>;
  goto(url: string): Promise<void>;
  fill(sel: Selector, value: string): Promise<void>;
  select(sel: Selector, value: string): Promise<void>;
  check(sel: Selector, checked: boolean): Promise<void>;
  click(sel: Selector): Promise<void>;
  /** Taste druecken, optional zuerst ein Element fokussieren. */
  press(key: string, sel?: Selector): Promise<void>;
  currentUrl(): Promise<string>;
  isVisible(sel: Selector): Promise<boolean>;
  hasText(text: string): Promise<boolean>;
  /** Wert eines Eingabefelds oder Text eines Elements. Nur fuer capture. */
  readText(sel: Selector): Promise<string>;
  /** Value of an attribute of the element (for example `aria-label`). Only for capture. Throws when the element or attribute is missing. */
  readAttribute(sel: Selector, name: string): Promise<string>;
  /**
   * Clicks the element and returns the text of the file the click makes the browser download (UTF-8, at most 64 KiB). The browser
   * writes the file transiently to its downloads folder (a private folder inside the profile; with a remote browser, a folder on
   * that host); the driver reads it into memory and deletes it at once. Leftovers are removed when the next run opens. Only for the `download`
   * step. Throws when no download starts within the timeout, the file is too large or cannot be read.
   */
  download(sel: Selector, timeoutMs: number): Promise<string>;
  /** PNG der Seite; die Bereiche in `masks` sind verdeckt. */
  screenshot(masks: Selector[]): Promise<Buffer>;
  /** Wartet, bis die Bedingung gilt. Wirft WaitTimeoutError oder WaitAbortedError. */
  waitFor(cond: ResolvedCondition, timeoutMs: number, signal?: AbortSignal): Promise<void>;
  /**
   * Optional. What the page shows (title and every frame: headings, button texts, input kinds), for the message of a sign-in
   * that stopped. Never input values. A driver without it gives the message without the page description.
   */
  describePage?(): Promise<PageDescription>;
  close(): Promise<void>;
}
