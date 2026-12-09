import { redact } from "@secret-desk/core";
import type { OutlineElement, PageDescription } from "./driver.js";

/** Longest outline a failed step hands on (characters). */
export const OUTLINE_MAX_CHARS = 8192;
/** Longest text of one element in the outline; rows of a table get a little more. */
const TEXT_MAX = 60;
const ROW_TEXT_MAX = 80;
/** Longest value of one attribute (id, class, name, role, type, data name, aria-label, placeholder, title); longer values are dropped. */
const ATTR_MAX = 40;
/** Longest path of a link the outline shows. */
const HREF_MAX = 80;
/** Base for resolving an href that is not absolute; only the scheme and the path of the result are used. */
const HREF_BASE = "https://page.invalid/";

/**
 * Names that mark a field or element as one that may hold a secret (a password, a one-time code, a token, a private key). Its
 * text, placeholder, accessible name, title and address never go into the outline; only the tag, the type and the names do.
 */
const SECRET_LIKE = /pass(?:word|wd|code|phrase)?|secret|token|otp|one-time|credential|private|security-?code|cvv|\bpin\b/i;

/** The same pattern as text, for the in-page script (it must skip such elements while it reads text). */
export const SECRET_LIKE_SOURCE = SECRET_LIKE.source;

/**
 * A copy or clipboard control. Its label can carry the value it copies (a copy button holding a new secret), so the label never goes
 * into the outline.
 */
const COPY_CONTROL = /copy|clipboard/i;

const PEM_MARKER = /-{3,}\s*(?:BEGIN|END)[^-]*-{3,}/g;
/** Three base64url segments separated by dots (a JWT or a similar signed token). */
const JWT_LIKE = /[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
/** Grouped codes such as xxxx-xxxx-xxxx: three or more groups of four or more letters and digits (recovery codes, licence keys). */
const GROUPED_CODE = /[A-Za-z0-9]{4,}(?:-[A-Za-z0-9]{4,}){2,}/g;
/** A long unbroken run of key-like characters (a key, token or encoded file). */
const KEY_LIKE_RUN = /[A-Za-z0-9+/_=-]{32,}/g;
/** A hex string of 16 or more characters (a hash, a raw key, a token). */
const HEX_RUN = /[0-9a-fA-F]{16,}/g;
/** A whitespace-free token of 12 or more key-like characters; replaced when it mixes letters and digits. */
const TOKEN_RUN = /[A-Za-z0-9+/_=-]{12,}/g;

/**
 * Page text as the outline shows it: one line, every value that looks like a secret replaced (PEM markers, JWT-like and grouped
 * codes, runs of 32 or more key-like characters, hex strings of 16 or more, tokens of 12 or more mixing letters and digits), capped.
 */
function shownText(text: string, max: number): string {
  const clean = text
    .replace(PEM_MARKER, "[key-block]")
    .replace(JWT_LIKE, "[redacted]")
    .replace(GROUPED_CODE, "[redacted]")
    .replace(KEY_LIKE_RUN, "[long-text]")
    .replace(HEX_RUN, "[redacted]")
    .replace(TOKEN_RUN, (run) => (/[A-Za-z]/.test(run) && /[0-9]/.test(run) ? "[redacted]" : run))
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}

/** An attribute value as the outline shows it: a value longer than 40 characters is dropped, the rest is cleaned like text. */
function attr(value: string | undefined): string | undefined {
  if (value === undefined || value.length === 0 || value.length > ATTR_MAX) return undefined;
  return shownText(value, ATTR_MAX) || undefined;
}

/**
 * Only the path of a web address: no scheme, host, query, fragment or credentials. Anything that is not http or https (data:,
 * blob:, javascript:, file:, ...) yields nothing. A relative address is resolved first, so it is judged by the scheme it gets.
 */
function hrefPath(href: string): string | undefined {
  let url: URL;
  try {
    url = new URL(href, HREF_BASE);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  return shownText(url.pathname, HREF_MAX);
}

function secretLike(el: OutlineElement): boolean {
  const names = [el.id, el.type, el.name, el.autocomplete, ...(el.classes ?? []), ...(el.data ?? [])];
  return names.some((n) => n !== undefined && SECRET_LIKE.test(n));
}

/** One element as one line: `tag role=... "text" #id .class.class [data-name data-name] type=... name=... href=/path`. */
export function outlineLine(el: OutlineElement): string {
  const hidden = secretLike(el);
  const parts: string[] = [el.tag];
  const role = attr(el.role);
  if (role) parts.push(`role=${role}`);
  const type = attr(el.type);
  if (type) parts.push(`type=${type}`);
  const name = attr(el.name);
  if (name) parts.push(`name=${name}`);
  const id = attr(el.id);
  if (id) parts.push(`#${id}`);
  const classes = (el.classes ?? []).map(attr).filter((c): c is string => c !== undefined);
  if (classes.length > 0) parts.push(classes.map((c) => `.${c}`).join(""));
  const data = (el.data ?? []).map(attr).filter((d): d is string => d !== undefined);
  if (data.length > 0) parts.push(`[${data.join(" ")}]`);
  const autocomplete = attr(el.autocomplete);
  if (autocomplete) parts.push(`autocomplete=${autocomplete}`);
  if (hidden) {
    parts.push("(secret-like: text omitted)");
  } else {
    const href = el.href !== undefined ? hrefPath(el.href) : undefined;
    if (href) parts.push(`href=${href}`);
    const title = attr(el.title);
    if (title) parts.push(`title="${title}"`);
    const copyControl = COPY_CONTROL.test(el.label ?? "") || COPY_CONTROL.test(el.name ?? "");
    const label = copyControl ? undefined : attr(el.label);
    if (label) parts.push(`label="${label}"`);
    const placeholder = attr(el.placeholder);
    if (placeholder) parts.push(`placeholder="${placeholder}"`);
    if (el.text) parts.push(`"${shownText(el.text, el.tag === "tr" ? ROW_TEXT_MAX : TEXT_MAX)}"`);
  }
  return parts.join(" ");
}

/**
 * A value-free outline of the page (title, every frame: roles, tags, ids, class and data attribute names, texts of buttons, links
 * and headings, table rows truncated) for the diagnosis of a failed step. It never holds an input value (the driver does not read
 * one), never the text of a field that looks like a secret, and every value the run knows is redacted. At most 8 KB.
 */
export function formatPageOutline(page: PageDescription, known: Iterable<string> = []): string {
  const lines: string[] = [`page title "${shownText(page.title, TEXT_MAX)}"`];
  for (const [i, frame] of page.frames.entries()) {
    lines.push(`frame ${i + 1} ${shownText(frame.url, 120)}${frame.error ? ` (note: ${shownText(frame.error, 120)})` : ""}`);
    for (const el of frame.outline ?? []) lines.push(`  ${outlineLine(el)}`);
  }
  const text = redact(lines.join("\n"), known);
  if (text.length <= OUTLINE_MAX_CHARS) return text;
  const note = "\n[outline truncated]";
  return text.slice(0, OUTLINE_MAX_CHARS - note.length) + note;
}
