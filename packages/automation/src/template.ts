export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TemplateError";
  }
}

/**
 * Variablen, die ein Rezept kennt. `externalId` nur beim Widerrufen, `item` nur in Schritten mit `each`.
 * `stamp` is the run's start time (UTC, see `runStamp`), the same for the whole run.
 */
export const KNOWN_VARS = [
  "name",
  "stamp",
  "owner",
  "days",
  "date",
  "description",
  "repos",
  "permissions",
  "permissionsQuery",
  "stage",
  "secretId",
  "externalId",
  "item",
] as const;

/** Schon fertig kodierte Variablen: in URLs nicht noch einmal kodieren. */
const PRE_ENCODED = new Set(["permissionsQuery"]);

/** Placeholder names may carry a namespace, for example `login.password`. */
const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\s*\}\}/g;

/**
 * Variables that exist only inside `login.form` fill steps (the sign-in the human typed for this run). They are never part of
 * the variables of a normal run and no other place of a recipe may use them.
 */
export const LOGIN_VARS = ["login.username", "login.password"] as const;

/**
 * The run's stamp, the built-in variable `{{stamp}}`: the start time in UTC as `YYYYMMDD HHmm` (13 characters, for example
 * `20261201 1257`). A recipe appends it to a name at the provider so that every run creates a name of its own: revoked keys
 * stay listed for a while, and a name check must not match them. Built from the injected clock, so tests can fix it.
 */
export function runStamp(now: Date): string {
  const iso = now.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  return `${iso.slice(0, 10).replaceAll("-", "")} ${iso.slice(11, 13)}${iso.slice(14, 16)}`;
}

export function placeholdersOf(text: string): string[] {
  return [...text.matchAll(PLACEHOLDER)].map((m) => m[1] as string);
}

/**
 * Ersetzt {{name}} durch den Wert. Unbekannte Variable = Fehler.
 * Mit `url: true` wird jeder Wert mit encodeURIComponent kodiert (ausser schon kodierte Variablen).
 */
export function renderTemplate(text: string, vars: Record<string, string>, opts: { url?: boolean } = {}): string {
  return text.replace(PLACEHOLDER, (_m, key: string) => {
    const value = Object.hasOwn(vars, key) ? vars[key] : undefined;
    if (value === undefined) throw new TemplateError(`Unbekannte Variable {{${key}}}`);
    return opts.url && !PRE_ENCODED.has(key) ? encodeURIComponent(value) : value;
  });
}
