import { IssuedButFailedError, ParamsInvalidError, SecretValue, type Check, type IssueContext, type IssuedSecret, type ParamProblem, type ParamSpec, type Provider, type RevokeContext, type SecretEntry, type VerifyContext } from "@secret-desk/core/portable";
import { isRecord, check } from "./checks.js";
import { asList, str } from "./discover.js";
import { googleApi, openGoogleSession, GOOGLE_CONNECTION, type GoogleSession } from "./google-oauth.js";
import { badResponse, ProviderError, revokeIdempotent, safeText, seg } from "./http.js";

/**
 * A service account for a workload, created through the Google APIs with the connection `google` (SD-159). It is the generic
 * sibling of `google-play-service-account-api`: the same account and key flow, without the Play Console grant and without the
 * RevenueCat hand-off. Steps, in this order:
 *
 *  1. enables `iam.googleapis.com` and the APIs named in `enableApis` (Service Usage API),
 *  2. creates the service account, or reuses it when it exists (IAM API),
 *  3. refuses when the account already has a user-managed key (unless `rotate: confirmed`),
 *  4. grants the project roles named in `projectRoles` (Resource Manager API: read the project policy, add the account
 *     as a member where it is missing, write the policy back with its etag; a conflicting write is read and written again),
 *  5. creates ONE JSON key. Google returns it once. It is held in memory only and goes to the portal's review as the value,
 *  6. returns the service account e-mail as a companion value for the variable entry named by `serviceAccountEmailVariable`.
 *
 * Everything that can be repeated (steps 1 to 4) comes before the one step that cannot (the key), so a failure never leaves a
 * key nobody holds. A key whose answer cannot be used is reported as issued-but-failed (it exists at Google) and goes through
 * the revoke gate.
 */

const NAME = "google-service-account-api";
export const GOOGLE_SERVICE_ACCOUNT_API_PROVIDER = NAME;

const SERVICE_USAGE = "https://serviceusage.googleapis.com/v1";
const IAM = "https://iam.googleapis.com/v1";
const RESOURCE_MANAGER = "https://cloudresourcemanager.googleapis.com/v1";
/** The API every run needs: IAM for the account and its keys. */
export const GOOGLE_SERVICE_ACCOUNT_REQUIRED_APIS: readonly string[] = ["iam.googleapis.com"];

const ID_PATTERN = "[a-z][a-z0-9-]{4,28}[a-z0-9]";
const API_PATTERN = "[a-z0-9-]+\\.googleapis\\.com";
const ROLE_PATTERN = "roles/[A-Za-z][A-Za-z0-9_.]*";
const ID_RE = new RegExp(`^${ID_PATTERN}$`);
const API_RE = new RegExp(`^${API_PATTERN}$`);
const ROLE_RE = new RegExp(`^${ROLE_PATTERN}$`);
const DISPLAY_RE = /^[A-Za-z0-9][A-Za-z0-9 -]{3,29}$/;
const MAX_LIST = 10;
const OPERATION_NAME = /^operations\/[A-Za-z0-9._-]+$/;
const POLL_MS = 2_000;
const POLL_ATTEMPTS = 30;
const RETRY_MS = 5_000;
const RETRY_ATTEMPTS = 6;
const POLICY_ATTEMPTS = 5;
/** The policy version that also returns conditional bindings, so a write-back keeps them. */
const POLICY_VERSION = 3;
const DEFAULT_ACCOUNT = "service-account";
const DEFAULT_DISPLAY_NAME = "Service Account";

type Ctx = { fetch: typeof fetch };
type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export interface GoogleServiceAccountApiOptions {
  /** Waiting between polls and retries (tests pass an immediate one). */
  sleep?: Sleep;
}

const listPattern = (item: string): string => `^${item}(?:,${item})*$`;

const specs = (): ParamSpec[] => [
  {
    key: "projectId",
    label: "Google-Cloud-Projekt-ID",
    labelEn: "Google Cloud project ID",
    type: "string",
    required: true,
    pattern: `^${ID_PATTERN}$`,
    help: "Projekt-ID (nicht der Name) des Google-Cloud-Projekts, dem das Dienstkonto gehoert. Die Verbindung google braucht dort Zugriff.",
    helpEn: "Project ID (not the name) of the Google Cloud project that owns the service account. The google connection needs access there.",
  },
  {
    key: "accountId",
    label: "Dienstkonto-ID",
    labelEn: "Service account ID",
    type: "string",
    required: false,
    defaultValue: DEFAULT_ACCOUNT,
    pattern: `^${ID_PATTERN}$`,
    help: "6 bis 30 Zeichen: Kleinbuchstaben, Ziffern und Bindestriche. Die E-Mail lautet <id>@<projekt>.iam.gserviceaccount.com. Geloeschte Konten sperren ihre ID 30 Tage.",
    helpEn: "6 to 30 characters: lowercase letters, digits and hyphens. The e-mail is <id>@<project>.iam.gserviceaccount.com. Deleted accounts block their id for 30 days.",
  },
  {
    key: "displayName",
    label: "Anzeigename",
    labelEn: "Display name",
    type: "string",
    required: false,
    defaultValue: DEFAULT_DISPLAY_NAME,
    pattern: "^[A-Za-z0-9][A-Za-z0-9 -]{3,29}$",
    help: "Name des Dienstkontos in der Cloud-Konsole. Nur beim Anlegen genutzt.",
    helpEn: "Name of the service account in the Cloud console. Used only when it is created.",
  },
  {
    key: "enableApis",
    label: "Zusaetzliche APIs aktivieren",
    labelEn: "Additional APIs to enable",
    type: "string",
    required: false,
    pattern: listPattern(API_PATTERN),
    help: "Dienstnamen wie cloudresourcemanager.googleapis.com, durch Komma ohne Leerzeichen (hoechstens 10). iam.googleapis.com ist immer dabei. Fuer projectRoles braucht es cloudresourcemanager.googleapis.com.",
    helpEn: "Service names such as cloudresourcemanager.googleapis.com, separated by commas without spaces (at most 10). iam.googleapis.com is always included. projectRoles needs cloudresourcemanager.googleapis.com.",
  },
  {
    key: "projectRoles",
    label: "Projekt-Rollen des Kontos",
    labelEn: "Project roles of the account",
    type: "string",
    required: false,
    pattern: listPattern(ROLE_PATTERN),
    help: "Rollen wie roles/storage.objectViewer, durch Komma ohne Leerzeichen (hoechstens 10). Das Konto bekommt sie auf Projektebene; vorhandene Bindungen bleiben.",
    helpEn: "Roles such as roles/storage.objectViewer, separated by commas without spaces (at most 10). The account gets them at project level; existing bindings stay.",
  },
  {
    key: "rotate",
    label: "Vorhandenen Schluessel ersetzen",
    labelEn: "Replace an existing key",
    type: "enum",
    required: false,
    options: [
      { value: "no", label: "no", labelEn: "no" },
      { value: "confirmed", label: "confirmed", labelEn: "confirmed" },
    ],
    defaultValue: "no",
    help: "Hat das Dienstkonto schon einen Schluessel, wird nichts angelegt, denn er koennte im Einsatz sein. confirmed legt einen neuen Schluessel an; den alten widerruft das Portal erst nach der Bestaetigung.",
    helpEn: "When the account already has a key, nothing is created because it may be in use. confirmed creates a new key; the portal revokes the old one only after you confirm.",
  },
  {
    key: "serviceAccountEmailVariable",
    label: "Variable fuer die Dienstkonto-E-Mail",
    labelEn: "Variable for the service account e-mail",
    type: "string",
    required: false,
    pattern: "^[a-z0-9][a-z0-9-]*$",
    help: "Inventar-ID des Variablen-Eintrags, der die Dienstkonto-E-Mail erhaelt (nicht geheim). Muss existieren, gleiche Stage, mit Ziel. Ohne Angabe wird sie nur im Beleg gezeigt.",
    helpEn: "Inventory id of the variable entry that receives the service account e-mail (not secret). Must exist, same stage, with a target. Without it the e-mail is only shown in the review.",
  },
];

interface Settings {
  projectId: string;
  accountId: string;
  displayName: string;
  /** The APIs to enable: iam.googleapis.com first, then the ones named in `enableApis`. */
  apis: string[];
  roles: string[];
  rotate: boolean;
  emailVariable: string | undefined;
  email: string;
}

type Binding = Record<string, unknown>;
/** The project policy as Google returns it (etag and version kept for the write-back) with its bindings as a list. */
type Policy = Record<string, unknown> & { bindings: Binding[] };

const text = (params: Record<string, unknown>, key: string): string | undefined => {
  const v = params[key];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
};

const problem = (key: string, code: ParamProblem["code"], message: string): ParamProblem => ({ key, code, message, label: key, labelEn: key });

/** A comma list from the parameters. Every item must match `item`, and the list must not be longer than `max`. */
function listOf(params: Record<string, unknown>, key: string, item: RegExp, problems: ParamProblem[]): string[] {
  const raw = text(params, key);
  if (raw === undefined) return [];
  const items = raw.split(",").map((p) => p.trim());
  if (items.length > MAX_LIST || items.some((p) => !item.test(p))) problems.push(problem(key, "wrong_type", `${key}: hoechstens ${MAX_LIST} Eintraege im vorgegebenen Format, durch Komma getrennt`));
  return [...new Set(items)];
}

/** The effective settings of an entry. Defaults are applied here (a `defaultValue` of a spec is only a display value). */
function settingsOf(params: Record<string, unknown>): Settings {
  const problems: ParamProblem[] = [];
  const projectId = text(params, "projectId");
  if (!projectId) problems.push(problem("projectId", "missing", "projectId fehlt"));
  else if (!ID_RE.test(projectId)) problems.push(problem("projectId", "wrong_type", "projectId: Projekt-ID im Google-Cloud-Format"));
  const accountId = text(params, "accountId") ?? DEFAULT_ACCOUNT;
  if (!ID_RE.test(accountId)) problems.push(problem("accountId", "wrong_type", "accountId: 6 bis 30 Zeichen, Kleinbuchstaben, Ziffern und Bindestriche"));
  const displayName = text(params, "displayName") ?? DEFAULT_DISPLAY_NAME;
  if (!DISPLAY_RE.test(displayName)) problems.push(problem("displayName", "wrong_type", "displayName: 4 bis 30 Zeichen, Buchstaben, Ziffern, Leerzeichen und Bindestriche"));
  const enableApis = listOf(params, "enableApis", API_RE, problems);
  const roles = listOf(params, "projectRoles", ROLE_RE, problems);
  if (problems.length > 0 || !projectId) throw new ParamsInvalidError(problems);
  return {
    projectId,
    accountId,
    displayName,
    apis: [...new Set([...GOOGLE_SERVICE_ACCOUNT_REQUIRED_APIS, ...enableApis])],
    roles,
    rotate: text(params, "rotate") === "confirmed",
    emailVariable: text(params, "serviceAccountEmailVariable"),
    email: `${accountId}@${projectId}.iam.gserviceaccount.com`,
  };
}

/** What a 401 or 403 of a Google API means for the person, so they know what to fix. Anything else passes unchanged. */
function explain(err: unknown, area: string, hint: string): unknown {
  if (err instanceof ProviderError && (err.status === 401 || err.status === 403)) return new ProviderError(NAME, err.status, `${area}: Google verweigert den Zugriff. ${hint}`);
  return err;
}

async function retry<T>(sleep: Sleep, run: () => Promise<T>, again: (err: unknown) => boolean): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (err) {
      if (attempt >= RETRY_ATTEMPTS || !again(err)) throw err;
      await sleep(RETRY_MS);
    }
  }
}

const NOT_ENABLED_YET = (err: unknown): boolean => err instanceof ProviderError && err.status === 403 && /SERVICE_DISABLED|has not been used|is disabled/i.test(err.message);
const NOT_THERE_YET = (err: unknown): boolean => err instanceof ProviderError && err.status === 404;

/** Switches an API on and waits for the operation (it is done at once when the API is already on). */
async function enableApi(ctx: Ctx, session: GoogleSession, sleep: Sleep, projectId: string, api: string): Promise<void> {
  let op: unknown;
  try {
    op = await googleApi(NAME, ctx, session, "POST", `${SERVICE_USAGE}/projects/${seg(projectId)}/services/${seg(api)}:enable`, {});
  } catch (err) {
    throw explain(err, `API ${api} aktivieren`, "Die angemeldete Person braucht im Projekt das Recht serviceusage.services.enable (Rolle Service Usage Admin) und das Projekt braucht ein Rechnungskonto, falls die API es verlangt.");
  }
  for (let poll = 0; ; poll += 1) {
    if (!isRecord(op)) throw badResponse(NAME);
    if (op["done"] === true) {
      const error = op["error"];
      if (isRecord(error)) throw new ProviderError(NAME, null, `API ${api} konnte nicht aktiviert werden: ${safeText(str(error["message"]) ?? "unbekannter Fehler", session.secrets)}`);
      return;
    }
    const name = str(op["name"]);
    // The operation name comes from the answer and goes into the address of the next call: only a plain `operations/<id>` is followed.
    if (!name || !OPERATION_NAME.test(name) || poll >= POLL_ATTEMPTS) throw new ProviderError(NAME, null, `API ${api} ist nach dem Warten noch nicht aktiv. Spaeter erneut versuchen.`);
    await sleep(POLL_MS);
    op = await googleApi(NAME, ctx, session, "GET", `${SERVICE_USAGE}/${name}`);
  }
}

const accountUrl = (s: Pick<Settings, "projectId" | "email">): string => `${IAM}/projects/${seg(s.projectId)}/serviceAccounts/${seg(s.email)}`;

/** Creates the service account unless it exists. Returns whether it was created. A just-enabled API may need a moment: that is retried. */
async function ensureAccount(ctx: Ctx, session: GoogleSession, sleep: Sleep, s: Settings): Promise<boolean> {
  try {
    await retry(sleep, () => googleApi(NAME, ctx, session, "GET", accountUrl(s)), NOT_ENABLED_YET);
    return false;
  } catch (err) {
    if (!(err instanceof ProviderError) || err.status !== 404) throw explain(err, "Dienstkonto lesen", "Die angemeldete Person braucht im Projekt Rechte auf Dienstkonten (Rolle Service Account Admin).");
  }
  try {
    await retry(sleep, () => googleApi(NAME, ctx, session, "POST", `${IAM}/projects/${seg(s.projectId)}/serviceAccounts`, { accountId: s.accountId, serviceAccount: { displayName: s.displayName } }), NOT_ENABLED_YET);
  } catch (err) {
    throw explain(err, "Dienstkonto anlegen", "Die angemeldete Person braucht im Projekt die Rolle Service Account Admin.");
  }
  return true;
}

/** Ids of the user-managed keys of the account. */
async function userKeys(ctx: Ctx, session: GoogleSession, sleep: Sleep, s: Settings): Promise<string[]> {
  const json = await retry(sleep, () => googleApi<unknown>(NAME, ctx, session, "GET", `${accountUrl(s)}/keys?keyTypes=USER_MANAGED`), NOT_THERE_YET);
  return asList(json, "keys").map((k) => (str(k["name"]) ?? "").split("/").pop()!).filter(Boolean);
}

const PROJECT_READ_HINT = "Die angemeldete Person braucht im Projekt das Recht resourcemanager.projects.getIamPolicy (zum Beispiel Rolle Projekt-IAM-Administrator). Fuer projectRoles muss cloudresourcemanager.googleapis.com in enableApis stehen.";
const PROJECT_WRITE_HINT = "Die angemeldete Person braucht im Projekt das Recht resourcemanager.projects.setIamPolicy (zum Beispiel Rolle Projekt-IAM-Administrator).";

/** The project policy with its etag and the bindings as a list. Refuses an answer without an etag: a write-back without one could overwrite other changes. */
async function readPolicy(ctx: Ctx, session: GoogleSession, sleep: Sleep, projectId: string): Promise<Policy> {
  let json: unknown;
  try {
    json = await retry(sleep, () => googleApi<unknown>(NAME, ctx, session, "POST", `${RESOURCE_MANAGER}/projects/${seg(projectId)}:getIamPolicy`, { options: { requestedPolicyVersion: POLICY_VERSION } }), NOT_ENABLED_YET);
  } catch (err) {
    throw explain(err, "Projekt-IAM lesen", PROJECT_READ_HINT);
  }
  if (!isRecord(json) || !str(json["etag"])) throw badResponse(NAME);
  const raw = json["bindings"] === undefined ? [] : json["bindings"];
  if (!Array.isArray(raw)) throw badResponse(NAME);
  const bindings: Binding[] = [];
  for (const b of raw) {
    if (!isRecord(b)) throw badResponse(NAME);
    bindings.push(b);
  }
  return { ...json, bindings };
}

/** True when the binding grants the role to the member without a condition. */
function grants(binding: Binding, role: string, member: string): boolean {
  const members = binding["members"];
  return binding["role"] === role && binding["condition"] === undefined && Array.isArray(members) && members.includes(member);
}

/**
 * The bindings with the member added to each role that does not grant it yet. An unconditional binding of the role is reused;
 * every other binding stays as it is. `changed` is false when nothing is missing.
 */
function withMemberInRoles(bindings: Binding[], roles: string[], member: string): { bindings: Binding[]; changed: boolean } {
  const next = bindings.map((b) => ({ ...b }));
  let changed = false;
  for (const role of roles) {
    if (next.some((b) => grants(b, role, member))) continue;
    changed = true;
    const existing = next.find((b) => b["role"] === role && b["condition"] === undefined);
    if (!existing) {
      next.push({ role, members: [member] });
      continue;
    }
    const current = existing["members"];
    existing["members"] = [...(Array.isArray(current) ? current : []), member];
  }
  return { bindings: next, changed };
}

/** The roles of the list that the member does not hold yet. */
const missingRoles = (bindings: Binding[], roles: string[], member: string): string[] => roles.filter((role) => !bindings.some((b) => grants(b, role, member)));

/** Gives the account the project roles. Re-reads and writes again when Google reports a conflicting policy change (409). */
async function grantProjectRoles(ctx: Ctx, session: GoogleSession, sleep: Sleep, s: Settings): Promise<void> {
  if (s.roles.length === 0) return;
  const member = `serviceAccount:${s.email}`;
  for (let attempt = 1; ; attempt += 1) {
    const policy = await readPolicy(ctx, session, sleep, s.projectId);
    const next = withMemberInRoles(policy.bindings, s.roles, member);
    if (!next.changed) return;
    try {
      await googleApi(NAME, ctx, session, "POST", `${RESOURCE_MANAGER}/projects/${seg(s.projectId)}:setIamPolicy`, { policy: { ...policy, bindings: next.bindings } });
      return;
    } catch (err) {
      if (attempt >= POLICY_ATTEMPTS || !(err instanceof ProviderError && err.status === 409)) throw explain(err, "Projekt-IAM schreiben", PROJECT_WRITE_HINT);
      await sleep(RETRY_MS);
    }
  }
}

/** The text of a created key's `privateKeyData` (Base64 of the JSON key file), or undefined when it cannot be decoded. */
function decodeKeyData(privateKeyData: unknown): string | undefined {
  if (typeof privateKeyData !== "string") return undefined;
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(privateKeyData), (c) => c.charCodeAt(0)));
  } catch {
    return undefined;
  }
}

/** The text is the key file of a service account with this e-mail (type, client_email and a private key). Never throws. */
function isKeyFileOf(file: string, email: string): boolean {
  try {
    const json: unknown = JSON.parse(file);
    return isRecord(json) && json["type"] === "service_account" && json["client_email"] === email && typeof json["private_key"] === "string";
  } catch {
    return false;
  }
}

/** The key file and its private key: what an error must never echo. Never throws. */
function keyFileSecrets(file: string): string[] {
  try {
    const json: unknown = JSON.parse(file);
    return isRecord(json) && typeof json["private_key"] === "string" ? [file, json["private_key"]] : [file];
  } catch {
    return [file];
  }
}

const keyIdOf = (name: unknown): string | undefined => (typeof name === "string" ? name.split("/").pop() || undefined : undefined);

const KEY_EXISTS_NOT_ALLOWED = "Das Dienstkonto hat schon einen Schluessel. Er koennte im Einsatz sein und Google gibt einen Schluessel nur einmal heraus, deshalb wurde nichts angelegt. Zum Ersetzen rotate auf confirmed setzen.";

function provider(options: GoogleServiceAccountApiOptions): Provider {
  const sleep = options.sleep ?? realSleep;
  return {
    id: NAME,
    label: "Google service account key (API)",
    kind: "automatic",
    connection: GOOGLE_CONNECTION,
    params: specs(),
    companionParams: ["serviceAccountEmailVariable"],
    guide: {
      url: "https://console.cloud.google.com/iam-admin/serviceaccounts",
      steps: [
        "Die Verbindung google muss mit einem OAuth-Client der Cloud-Konsole hergestellt sein (Integrationen, Google).",
        "secret-desk aktiviert die APIs, legt das Dienstkonto an, gibt ihm die Projekt-Rollen und erzeugt einen JSON-Schluessel.",
        "Google gibt den Schluessel nur einmal heraus: er bleibt im Arbeitsspeicher, bis die Pruefung bestaetigt ist.",
      ],
    },
    reviewChecklist: (secret: SecretEntry): string[] => {
      // The checklist is also read for an entry whose parameters are not complete yet: it shows what is missing instead of failing.
      const project = text(secret.params, "projectId") ?? "<projectId>";
      const email = `${text(secret.params, "accountId") ?? DEFAULT_ACCOUNT}@${project}.iam.gserviceaccount.com`;
      const roles = (text(secret.params, "projectRoles") ?? "").split(",").map((r) => r.trim()).filter(Boolean);
      return [
        `Das Dienstkonto ${email} gehoert zum Projekt ${project}`,
        roles.length > 0 ? `Projekt-Rollen des Kontos: ${roles.join(", ")}` : "Keine Projekt-Rollen (projectRoles leer)",
        "Es gibt genau einen vom Nutzer verwalteten Schluessel; ein frueherer Schluessel bleibt bis zur Bestaetigung bestehen",
      ];
    },
    async issue(ctx: IssueContext): Promise<IssuedSecret> {
      const s = settingsOf(ctx.params);
      const session = await openGoogleSession(ctx);
      // Repeatable steps first.
      for (const api of s.apis) await enableApi(ctx, session, sleep, s.projectId, api);
      await ensureAccount(ctx, session, sleep, s);
      const keys = await userKeys(ctx, session, sleep, s);
      if (keys.length > 0 && !s.rotate) throw new ProviderError(NAME, null, KEY_EXISTS_NOT_ALLOWED);
      await grantProjectRoles(ctx, session, sleep, s);
      // The one step that cannot be repeated: the key. Google returns it in this answer only.
      let created: unknown;
      try {
        created = await retry(sleep, () => googleApi<unknown>(NAME, ctx, session, "POST", `${accountUrl(s)}/keys`, { privateKeyType: "TYPE_GOOGLE_CREDENTIALS_FILE", keyAlgorithm: "KEY_ALG_RSA_2048" }), NOT_THERE_YET);
      } catch (err) {
        throw explain(err, "Schluessel anlegen", "Eine Organisationsrichtlinie (iam.disableServiceAccountKeyCreation) kann das Anlegen von Schluesseln sperren; sonst fehlt die Rolle Service Account Key Admin.");
      }
      const body = isRecord(created) ? created : {};
      const externalId = keyIdOf(body["name"]);
      const decoded = decodeKeyData(body["privateKeyData"]);
      const file = decoded !== undefined && isKeyFileOf(decoded, s.email) ? decoded : undefined;
      if (file === undefined) {
        // The key exists at Google but nothing usable came back: it goes to the revoke gate.
        throw new IssuedButFailedError(`${NAME}: Google hat den Schluessel angelegt, aber die Antwort war unbrauchbar. Der Schluessel wird widerrufen.`, { ...(externalId ? { externalId } : {}), replacedOld: false });
      }
      return {
        value: new SecretValue(file),
        ...(externalId ? { externalId } : {}),
        // Like the browser recipe: a user-managed key has no expiry the portal tracks.
        expiresAt: null,
        ...(s.emailVariable ? { companions: [{ entryId: s.emailVariable, value: new SecretValue(s.email), kind: "variable" as const }] } : {}),
      };
    },
    async verify(ctx: VerifyContext): Promise<Check[]> {
      const s = settingsOf(ctx.params);
      // The whole key file and the private key inside it, each in every form an error could echo it.
      const secrets = keyFileSecrets(ctx.value.reveal());
      const checks: Check[] = [];
      checks.push(
        isKeyFileOf(ctx.value.reveal(), s.email)
          ? check("key-file", "Schluesseldatei ist ein Dienstkonto-Schluessel dieses Kontos", "pass")
          : check("key-file", "Schluesseldatei gehoert nicht zu diesem Dienstkonto", "fail", { expected: s.email }),
      );
      const opened = await openGoogleSession(ctx);
      const known = { fetch: ctx.fetch };
      const all = { ...opened, secrets: [...opened.secrets, ...secrets] };
      const run = async (id: string, label: string, fn: () => Promise<Check>): Promise<void> => {
        try {
          checks.push(await fn());
        } catch (err) {
          checks.push(check(id, label, "warn", { detail: safeText((err as Error).message, all.secrets) }));
        }
      };
      await run("key-exists", "Der Schluessel besteht beim Anbieter", async () => {
        if (!ctx.externalId) return check("key-exists", "Schluessel-Kennung fehlt", "warn");
        try {
          await googleApi(NAME, known, all, "GET", `${accountUrl(s)}/keys/${seg(ctx.externalId)}`);
          return check("key-exists", "Der Schluessel besteht beim Anbieter", "pass");
        } catch (err) {
          if (err instanceof ProviderError && err.status === 404) return check("key-exists", "Der Schluessel besteht beim Anbieter nicht", "fail");
          throw err;
        }
      });
      if (s.roles.length > 0) {
        await run("project-roles", "Die Projekt-Rollen des Kontos sind gesetzt", async () => {
          const policy = await readPolicy(known, all, sleep, s.projectId);
          const lacking = missingRoles(policy.bindings, s.roles, `serviceAccount:${s.email}`);
          return lacking.length === 0
            ? check("project-roles", "Die Projekt-Rollen des Kontos sind gesetzt", "pass")
            : check("project-roles", "Dem Konto fehlen Projekt-Rollen", "fail", { detail: lacking.join(", ") });
        });
      }
      checks.push(check("key-unused", "Der Schluessel wurde noch nicht benutzt", "info", { detail: "Ob der Dienst ihn annimmt, zeigt erst der erste Lauf mit dem Schluessel." }));
      return checks;
    },
    async revoke(ctx: RevokeContext): Promise<void> {
      const s = settingsOf(ctx.params);
      const session = await openGoogleSession(ctx);
      await revokeIdempotent(() => googleApi(NAME, ctx, session, "DELETE", `${accountUrl(s)}/keys/${seg(ctx.externalId)}`));
    },
  };
}

/** The provider as registered. */
export const createGoogleServiceAccountApi = (options: GoogleServiceAccountApiOptions = {}): Provider => provider(options);

/** The providers of this file for the default registry. */
export const googleServiceAccountProviders: Provider[] = [provider({})];
