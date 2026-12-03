import { redact } from "@secret-desk/core";
import type { OutlineElement, PageDescription } from "./driver.js";

/** Longest outline a failed step hands on (characters). */
export const OUTLINE_MAX_CHARS = 8192;
/** Longest text of one element in the outline; rows of a table get a little more. */
const TEXT_MAX = 60;
const ROW_TEXT_MAX = 80;

/**
 * Names that mark a field or element as one that may hold a secret (a password, a one-time code, a token, a private key). Its
 * text, placeholder, accessible name and address never go into the outline; only the tag, the type and the class names do.
 */
const SECRET_LIKE = /pass(?:word|wd|code|phrase)?|secret|token|otp|one-time|credential|private|security-?code|cvv|\bpin\b/i;

/** The same pattern as text, for the in-page script (it must skip such elements while it reads text). */
export const SECRET_LIKE_SOURCE = SECRET_LIKE.source;

/** A long unbroken run of key-like characters (a key, token or encoded file) is replaced: no value may leave the page through a text. */
const KEY_LIKE_RUN = /[A-Za-z0-9+/_=-]{32,}/g;
const PEM_MARKER = /-{3,}\s*(?:BEGIN|END)[^-]*-{3,}/g;

/** Page text as the outline shows it: one line, long key-like runs replaced, capped. */
function shownText(text: string, max: number): string {
  const clean = text.replace(PEM_MARKER, "[key-block]").replace(KEY_LIKE_RUN, "[long-text]").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}

/** Only the path of an address, never query, fragment or credentials. */
function pathOf(href: string): string {
  return href.replace(/[?#].*$/s, "").replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "").slice(0, 80);
}

function secretLike(el: OutlineElement): boolean {
  const names = [el.id, el.type, el.name, el.autocomplete, ...(el.classes ?? []), ...(el.data ?? [])];
  return names.some((n) => n !== undefined && SECRET_LIKE.test(n));
}

/** One element as one line: `tag role=... "text" #id .class.class [data-name data-name] type=... name=... href=/path`. */
export function outlineLine(el: OutlineElement): string {
  const hidden = secretLike(el);
  const isRow = el.tag === "tr";
  const parts: string[] = [el.tag];
  if (el.role) parts.push(`role=${el.role}`);
  if (el.type) parts.push(`type=${el.type}`);
  if (el.name) parts.push(`name=${el.name}`);
  if (el.id) parts.push(`#${el.id}`);
  if (el.classes && el.classes.length > 0) parts.push(el.classes.map((c) => `.${c}`).join(""));
  if (el.data && el.data.length > 0) parts.push(`[${el.data.join(" ")}]`);
  if (el.autocomplete) parts.push(`autocomplete=${el.autocomplete}`);
  if (hidden) {
    parts.push("(secret-like: text omitted)");
  } else {
    if (el.href) parts.push(`href=${pathOf(el.href)}`);
    if (el.label) parts.push(`label="${shownText(el.label, TEXT_MAX)}"`);
    if (el.placeholder) parts.push(`placeholder="${shownText(el.placeholder, TEXT_MAX)}"`);
    if (el.text) parts.push(`"${shownText(el.text, isRow ? ROW_TEXT_MAX : TEXT_MAX)}"`);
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
