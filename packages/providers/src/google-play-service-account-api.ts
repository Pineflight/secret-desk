import { IssuedButFailedError, ParamsInvalidError, SecretValue, type Check, type IssueContext, type IssuedSecret, type ParamProblem, type ParamSpec, type Provider, type RevokeContext, type SecretEntry, type VerifyContext } from "@secret-desk/core/portable";
import { isRecord, check } from "./checks.js";
import { asList, str } from "./discover.js";
import { googleApi, openGoogleSession, GOOGLE_CONNECTION, type GoogleSession } from "./google-oauth.js";
import { ProviderError, revokeIdempotent, safeText, seg } from "./http.js";
import { secretFragments, withRevenueCatStoreApp } from "./revenuecat-apps.js";

/**
 * The Google Play service account for a release pipeline, created through the Google APIs with the connection `google`
 * (SD-142). The same result as the browser recipe `google-play-service-account`, without a browser:
 *
 *  1. enables the Service Account (IAM) API and the Play Developer API in the project (Service Usage API),
 *  2. creates the service account, or reuses it when it exists (IAM API),
 *  3. refuses when the account already has a user-managed key (unless `rotate: confirmed`),
 *  4. gives the account access to the named apps in the Play Console (Play Developer API, users and grants),
 *  5. creates ONE JSON key. Google returns it once. It is held in memory only and goes to the portal's review as the value,
 *  6. returns the service account e-mail as a companion value for the variable entry named by `serviceAccountEmailVariable`.
 *
 * Order matters: everything that can be repeated (steps 1 to 4) comes before the one step that cannot (the key), so a failure
 * never leaves a key nobody holds. A key whose answer cannot be used is reported as issued-but-failed (it exists at Google)
 * and goes through the revoke gate. The optional RevenueCat hand-off is the one of the browser recipe
 * (`withRevenueCatStoreApp`, parameters `revenuecatSync`, `revenuecatProject`, `packageName`).
 */

const NAME = "google-play-service-account-api";
export const GOOGLE_PLAY_API_PROVIDER = NAME;

const SERVICE_USAGE = "https://serviceusage.googleapis.com/v1";
const IAM = "https://iam.googleapis.com/v1";
const PLAY = "https://androidpublisher.googleapis.com/androidpublisher/v3";
/** The APIs the flow needs in the project. IAM first: the account is created next. */
export const GOOGLE_PLAY_REQUIRED_APIS: readonly string[] = ["iam.googleapis.com", "androidpublisher.googleapis.com"];

/**
 * What the account may do in the Play Console, as the API names it. The four labels are the ones the recipe ticks:
 *  - CAN_MANAGE_TRACK_APKS       "Release apps to testing tracks"
 *  - CAN_MANAGE_TRACK_USERS      "Manage testing tracks and edit tester lists"
 *  - CAN_MANAGE_PUBLIC_LISTING   "Manage store presence"
 *  - CAN_VIEW_NON_FINANCIAL_DATA "View app information (read-only)"
 */
export const PLAY_TESTING_PERMISSIONS: readonly string[] = ["CAN_VIEW_NON_FINANCIAL_DATA", "CAN_MANAGE_TRACK_APKS", "CAN_MANAGE_TRACK_USERS", "CAN_MANAGE_PUBLIC_LISTING"];
/** "Release to production, exclude devices, and use Play App Signing": only with `productionRelease: yes`. */
export const PLAY_PRODUCTION_PERMISSION = "CAN_MANAGE_PUBLIC_APKS";

/** The permissions granted for each app. */
export const playPermissions = (productionRelease: boolean): string[] => (productionRelease ? [...PLAY_TESTING_PERMISSIONS, PLAY_PRODUCTION_PERMISSION] : [...PLAY_TESTING_PERMISSIONS]);

const ID_PATTERN = "[a-z][a-z0-9-]{4,28}[a-z0-9]";
const PACKAGE_PATTERN = "[A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z][A-Za-z0-9_]*)+";
const MAX_PACKAGES = 20;
const MAX_PAGES = 20;
const OPERATION_NAME = /^operations\/[A-Za-z0-9._-]+$/;
const POLL_MS = 2_000;
const POLL_ATTEMPTS = 30;
const RETRY_MS = 5_000;
const RETRY_ATTEMPTS = 6;

type Ctx = { fetch: typeof fetch };
type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export interface GooglePlayApiOptions {
  /** Waiting between polls and retries (tests pass an immediate one). */
  sleep?: Sleep;
}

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
    defaultValue: "play-publisher",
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
    defaultValue: "Play Publisher",
    pattern: "^[A-Za-z0-9][A-Za-z0-9 -]{3,29}$",
    help: "Name des Dienstkontos in der Cloud-Konsole. Nur beim Anlegen genutzt.",
    helpEn: "Name of the service account in the Cloud console. Used only when it is created.",
  },
  {
    key: "developerId",
    label: "Play-Console-Entwicklerkonto-ID",
    labelEn: "Play Console developer account ID",
    type: "string",
    required: true,
    pattern: "^[0-9]{10,25}$",
    help: "Die Zahl nach /developers/ in der Adresse der Play Console.",
    helpEn: "The number after /developers/ in the Play Console address.",
  },
  {
    key: "appPackages",
    label: "Paketnamen der Apps",
    labelEn: "App package names",
    type: "string",
    required: true,
    pattern: `^${PACKAGE_PATTERN}(?:,${PACKAGE_PATTERN})*$`,
    help: "Paketname der App, zum Beispiel com.example.app. Mehrere durch Komma ohne Leerzeichen (hoechstens 20). Der Zugriff gilt nur fuer diese Apps; sie muessen in der Play Console existieren.",
    helpEn: "Package name of the app, for example com.example.app. Several, separated by commas without spaces (at most 20). Access is granted to these apps only; they must exist in the Play Console.",
  },
  {
    key: "productionRelease",
    label: "Produktions-Release erlauben",
    labelEn: "Allow production releases",
    type: "enum",
    required: false,
    options: [
      { value: "no", label: "no", labelEn: "no" },
      { value: "yes", label: "yes", labelEn: "yes" },
    ],
    defaultValue: "no",
    help: "yes erteilt zusaetzlich das Recht, in Produktion zu veroeffentlichen. Standard: nur Test-Tracks, Testerlisten, Store-Auftritt und Lesen.",
    helpEn: "yes also grants the right to release to production. The default grants testing tracks, tester lists, store presence and read access only.",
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
  developerId: string;
  packages: string[];
  production: boolean;
  rotate: boolean;
  emailVariable: string | undefined;
  email: string;
}

const text = (params: Record<string, unknown>, key: string): string | undefined => {
  const v = params[key];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
};

/** The effective settings of an entry. Defaults are applied here (a `defaultValue` of a spec is only a display value). */
function settingsOf(params: Record<string, unknown>): Settings {
  const missing = (key: string): ParamProblem => ({ key, code: "missing", message: `${key} fehlt`, label: key, labelEn: key });
  const problems: ParamProblem[] = [];
  const projectId = text(params, "projectId");
  const developerId = text(params, "developerId");
  const packages = (text(params, "appPackages") ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  if (!projectId) problems.push(missing("projectId"));
  if (!developerId) problems.push(missing("developerId"));
  if (packages.length === 0) problems.push(missing("appPackages"));
  if (packages.length > MAX_PACKAGES) problems.push({ key: "appPackages", code: "wrong_type", message: `appPackages: hoechstens ${MAX_PACKAGES} Apps`, label: "appPackages", labelEn: "appPackages" });
  if (problems.length > 0 || !projectId || !developerId) throw new ParamsInvalidError(problems);
  const accountId = text(params, "accountId") ?? "play-publisher";
  return {
    projectId,
    accountId,
    displayName: text(params, "displayName") ?? "Play Publisher",
    developerId,
    packages: [...new Set(packages)],
    production: text(params, "productionRelease") === "yes",
    rotate: text(params, "rotate") === "confirmed",
    emailVariable: text(params, "serviceAccountEmailVariable"),
    email: `${accountId}@${projectId}.iam.gserviceaccount.com`,
  };
}

/** What a 401, 403 or 404 of a Google API means for the person, so they know what to fix. Anything else passes unchanged. */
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
    if (!isRecord(op)) throw new ProviderError(NAME, null, "Unerwartete Antwort des Anbieters");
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

interface PlayGrant {
  packageName: string;
  permissions: string[];
}
interface PlayUser {
  email: string;
  accessState: string | undefined;
  grants: PlayGrant[];
}

const lower = (s: string): string => s.toLowerCase();

async function listPlayUsers(ctx: Ctx, session: GoogleSession, developerId: string): Promise<PlayUser[]> {
  const out: PlayUser[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    // Google refuses any other page size for this list (HTTP 400): -1 is the only accepted value.
    const json = await googleApi<unknown>(NAME, ctx, session, "GET", `${PLAY}/developers/${seg(developerId)}/users?pageSize=-1${pageToken ? `&pageToken=${seg(pageToken)}` : ""}`);
    for (const u of asList(json, "users")) {
      const email = str(u["email"]);
      if (!email) continue;
      const grants = asList(u, "grants").flatMap((g) => {
        const packageName = str(g["packageName"]);
        return packageName ? [{ packageName, permissions: (Array.isArray(g["appLevelPermissions"]) ? g["appLevelPermissions"] : []).filter((p): p is string => typeof p === "string") }] : [];
      });
      out.push({ email, accessState: str(u["accessState"]), grants });
    }
    pageToken = isRecord(json) ? str(json["nextPageToken"]) : undefined;
    if (!pageToken) break;
  }
  return out;
}

const PLAY_HINT = "Die angemeldete Person braucht in der Play Console das Recht, Nutzer und Berechtigungen zu verwalten, und die Play Developer API muss im Projekt der OAuth-Client-ID aktiv sein.";

/** Gives the account the permissions for each app. Adds what is missing, never removes what the owner added. */
async function ensurePlayAccess(ctx: Ctx, session: GoogleSession, s: Settings): Promise<string[]> {
  const wanted = playPermissions(s.production);
  const base = `${PLAY}/developers/${seg(s.developerId)}/users`;
  let user: PlayUser | undefined;
  try {
    user = (await listPlayUsers(ctx, session, s.developerId)).find((u) => lower(u.email) === lower(s.email));
    if (!user) {
      // Google refuses a user without grants ("No permissions set") and a grant for an unknown user (404):
      // a new user is created together with its app grants, so no grant call follows for these apps.
      const grants = s.packages.map((packageName) => ({ packageName, appLevelPermissions: wanted }));
      await googleApi(NAME, ctx, session, "POST", base, { email: s.email, grants });
      return [...s.packages];
    }
  } catch (err) {
    throw explain(err, "Play-Console-Zugriff", PLAY_HINT);
  }
  const granted: string[] = [];
  for (const packageName of s.packages) {
    const have = user?.grants.find((g) => g.packageName === packageName);
    const missing = wanted.filter((p) => !have?.permissions.includes(p));
    if (have && missing.length === 0) continue;
    try {
      if (have) await googleApi(NAME, ctx, session, "PATCH", `${base}/${seg(s.email)}/grants/${seg(packageName)}?updateMask=appLevelPermissions`, { appLevelPermissions: [...have.permissions, ...missing] });
      else await googleApi(NAME, ctx, session, "POST", `${base}/${seg(s.email)}/grants`, { packageName, appLevelPermissions: wanted });
    } catch (err) {
      throw explain(err, `Zugriff auf die App ${packageName}`, `${PLAY_HINT} Die App muss im Entwicklerkonto existieren.`);
    }
    granted.push(packageName);
  }
  return granted;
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

const keyIdOf = (name: unknown): string | undefined => (typeof name === "string" ? name.split("/").pop() || undefined : undefined);

function provider(options: GooglePlayApiOptions): Provider {
  const sleep = options.sleep ?? realSleep;
  return {
    id: NAME,
    label: "Google Play service account key (API)",
    kind: "automatic",
    connection: GOOGLE_CONNECTION,
    params: specs(),
    companionParams: ["serviceAccountEmailVariable"],
    guide: {
      url: "https://console.cloud.google.com/iam-admin/serviceaccounts",
      steps: [
        "Die Verbindung google muss mit einem OAuth-Client der Cloud-Konsole hergestellt sein (Integrationen, Google).",
        "secret-desk aktiviert die APIs, legt das Dienstkonto an, gibt ihm in der Play Console Zugriff auf die Apps und erzeugt einen JSON-Schluessel.",
        "Google gibt den Schluessel nur einmal heraus: er bleibt im Arbeitsspeicher, bis die Pruefung bestaetigt ist.",
      ],
    },
    reviewChecklist: (secret: SecretEntry): string[] => {
      // The checklist is also read for an entry whose parameters are not complete yet: it shows what is missing instead of failing.
      const project = text(secret.params, "projectId") ?? "<projectId>";
      const email = `${text(secret.params, "accountId") ?? "play-publisher"}@${project}.iam.gserviceaccount.com`;
      const packages = (text(secret.params, "appPackages") ?? "<appPackages>").split(",").map((p) => p.trim()).join(", ");
      const production = text(secret.params, "productionRelease") === "yes";
      return [
        `Das Dienstkonto ${email} gehoert zum Projekt ${project}`,
        `Die Play Console gibt dem Konto Zugriff nur auf: ${packages}`,
        `Rechte je App: ${playPermissions(production).join(", ")}${production ? " (mit Produktions-Release)" : " (ohne Produktions-Release)"}`,
        "Es gibt genau einen vom Nutzer verwalteten Schluessel; ein frueherer Schluessel bleibt bis zur Bestaetigung bestehen",
      ];
    },
    async issue(ctx: IssueContext): Promise<IssuedSecret> {
      const s = settingsOf(ctx.params);
      const session = await openGoogleSession(ctx);
      // Repeatable steps first.
      for (const api of GOOGLE_PLAY_REQUIRED_APIS) await enableApi(ctx, session, sleep, s.projectId, api);
      await ensureAccount(ctx, session, sleep, s);
      const keys = await userKeys(ctx, session, sleep, s);
      if (keys.length > 0 && !s.rotate) {
        throw new ProviderError(NAME, null, "Das Dienstkonto hat schon einen Schluessel. Er koennte im Einsatz sein und Google gibt einen Schluessel nur einmal heraus, deshalb wurde nichts angelegt. Zum Ersetzen rotate auf confirmed setzen.");
      }
      await ensurePlayAccess(ctx, session, s);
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
      const secrets = secretFragments(ctx.value.reveal());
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
      await run("apis-enabled", "Die APIs sind im Projekt aktiv", async () => {
        const states: string[] = [];
        for (const api of GOOGLE_PLAY_REQUIRED_APIS) {
          const json = await googleApi<unknown>(NAME, known, all, "GET", `${SERVICE_USAGE}/projects/${seg(s.projectId)}/services/${seg(api)}`);
          states.push(isRecord(json) && json["state"] === "ENABLED" ? "" : api);
        }
        const off = states.filter(Boolean);
        return off.length === 0 ? check("apis-enabled", "Die APIs sind im Projekt aktiv", "pass") : check("apis-enabled", "Eine API ist im Projekt nicht aktiv", "fail", { detail: off.join(", ") });
      });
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
      await run("play-access", "Die Play Console gibt dem Konto die Rechte", async () => {
        const user = (await listPlayUsers(known, all, s.developerId)).find((u) => lower(u.email) === lower(s.email));
        if (!user) return check("play-access", "Das Konto steht nicht in der Nutzerliste der Play Console", "fail");
        const wanted = playPermissions(s.production);
        const problems: string[] = [];
        let lackingAny = false;
        for (const packageName of s.packages) {
          const have = user.grants.find((g) => g.packageName === packageName)?.permissions ?? [];
          const lacking = wanted.filter((p) => !have.includes(p));
          lackingAny = lackingAny || lacking.length > 0;
          if (lacking.length > 0) problems.push(`${packageName}: es fehlt ${lacking.join(", ")}`);
          if (!s.production && have.includes(PLAY_PRODUCTION_PERMISSION)) problems.push(`${packageName}: Produktions-Release ist erlaubt, obwohl productionRelease no ist`);
        }
        if (problems.length > 0) return check("play-access", "Die Rechte in der Play Console weichen ab", lackingAny ? "fail" : "warn", { detail: problems.join("; ") });
        return check("play-access", "Die Play Console gibt dem Konto die Rechte", "pass", { ...(user.accessState ? { actual: user.accessState } : {}) });
      });
      checks.push(check("key-unused", "Der Schluessel wurde noch nicht benutzt", "info", { detail: "Ob die Play Developer API ihn annimmt, zeigt erst der erste Release-Lauf." }));
      return checks;
    },
    async revoke(ctx: RevokeContext): Promise<void> {
      const s = settingsOf(ctx.params);
      const session = await openGoogleSession(ctx);
      await revokeIdempotent(() => googleApi(NAME, ctx, session, "DELETE", `${accountUrl(s)}/keys/${seg(ctx.externalId)}`));
    },
  };
}

/** The provider without the RevenueCat hand-off (tests build it with their own `sleep`). */
export const createGooglePlayServiceAccountApi = (options: GooglePlayApiOptions = {}): Provider => provider(options);

/** The provider as registered: with the optional RevenueCat hand-off of the browser variant. */
export const googlePlayProviders: Provider[] = [withRevenueCatStoreApp(provider({}), "play_store")];
