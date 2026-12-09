import { ParamsInvalidError, SecretValue, type Check, type IssueContext, type ParamProblem, type ParamSpec, type Provider, type SecretEntry, type VerifyContext } from "@secret-desk/core/portable";
import { isRecord, check } from "./checks.js";
import { asList, str } from "./discover.js";
import { googleApi, openGoogleSession, GOOGLE_CONNECTION, type GoogleSession } from "./google-oauth.js";
import { ProviderError, safeText, seg } from "./http.js";
import { secretFragments } from "./revenuecat-apps.js";

/**
 * The google-services.json of an existing Android app in a Firebase project, read through the Firebase Management API with the
 * connection `google` (SD-160). Nothing is created for the value, so the entry is read-only:
 *
 *  1. enables the Firebase Management API (`firebase.googleapis.com`) in the project (Service Usage API), if needed,
 *  2. lists the Android apps of the project (paginated) and picks the one with the package name; none or several refuse,
 *  3. reads the app's config file, decodes it from Base64 and checks that it is a JSON text naming the same package,
 *  4. returns the file text as the value.
 *
 * The file is a configuration, not a credential: there is no revoke (the gate reports `no-revoke`, the same as for the
 * providers that generate random values), and the verify step fetches it again and compares the two texts without showing them.
 */

const NAME = "firebase-android-config-api";
export const FIREBASE_ANDROID_CONFIG_PROVIDER = NAME;

const SERVICE_USAGE = "https://serviceusage.googleapis.com/v1";
const FIREBASE = "https://firebase.googleapis.com/v1beta1";
/** The API the flow needs in the project. */
export const FIREBASE_REQUIRED_API = "firebase.googleapis.com";

const ID_PATTERN = "[a-z][a-z0-9-]{4,28}[a-z0-9]";
const PACKAGE_PATTERN = "[A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z][A-Za-z0-9_]*)+";
const PROJECT_ID = new RegExp(`^${ID_PATTERN}$`);
const PACKAGE_NAME = new RegExp(`^${PACKAGE_PATTERN}$`);
const PAGE_SIZE = 100;
const MAX_PAGES = 20;
const OPERATION_NAME = /^operations\/[A-Za-z0-9._-]+$/;
const POLL_MS = 2_000;
const POLL_ATTEMPTS = 30;
const RETRY_MS = 5_000;
const RETRY_ATTEMPTS = 6;

type Ctx = { fetch: typeof fetch };
type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export interface FirebaseAndroidConfigApiOptions {
  /** Waiting between polls and retries (tests pass an immediate one). */
  sleep?: Sleep;
}

const specs = (): ParamSpec[] => [
  {
    key: "projectId",
    label: "Firebase-Projekt-ID",
    labelEn: "Firebase project ID",
    type: "string",
    required: true,
    pattern: `^${ID_PATTERN}$`,
    help: "Projekt-ID (nicht der Name) des Firebase-Projekts, in dem die Android-App angelegt ist. Die Verbindung google braucht dort Zugriff.",
    helpEn: "Project ID (not the name) of the Firebase project that holds the Android app. The google connection needs access there.",
  },
  {
    key: "packageName",
    label: "Paketname der Android-App",
    labelEn: "Android package name",
    type: "string",
    required: true,
    pattern: `^${PACKAGE_PATTERN}$`,
    help: "Paketname der App, zum Beispiel com.example.app. Genau eine App des Projekts muss ihn tragen.",
    helpEn: "Package name of the app, for example com.example.app. Exactly one app of the project must carry it.",
  },
];

interface Settings {
  projectId: string;
  packageName: string;
}

const text = (params: Record<string, unknown>, key: string): string | undefined => {
  const v = params[key];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
};

/** The effective settings of an entry. Refuses before any call, naming each parameter that is missing or malformed. */
function settingsOf(params: Record<string, unknown>): Settings {
  const problems: ParamProblem[] = [];
  const projectId = text(params, "projectId");
  const packageName = text(params, "packageName");
  if (!projectId) problems.push({ key: "projectId", code: "missing", message: "projectId fehlt", label: "projectId", labelEn: "projectId" });
  else if (!PROJECT_ID.test(projectId)) problems.push({ key: "projectId", code: "wrong_type", message: "projectId: Format passt nicht", label: "projectId", labelEn: "projectId" });
  if (!packageName) problems.push({ key: "packageName", code: "missing", message: "packageName fehlt", label: "packageName", labelEn: "packageName" });
  else if (!PACKAGE_NAME.test(packageName)) problems.push({ key: "packageName", code: "wrong_type", message: "packageName: Format passt nicht", label: "packageName", labelEn: "packageName" });
  if (problems.length > 0 || !projectId || !packageName) throw new ParamsInvalidError(problems);
  return { projectId, packageName };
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

/** Right after the API was switched on Google may still answer 403 SERVICE_DISABLED for a short while. */
const NOT_ENABLED_YET = (err: unknown): boolean => err instanceof ProviderError && err.status === 403 && /SERVICE_DISABLED|has not been used|is disabled/i.test(err.message);

/** Switches the Firebase Management API on and waits for the operation (done at once when it is already on). */
async function enableApi(ctx: Ctx, session: GoogleSession, sleep: Sleep, projectId: string): Promise<void> {
  let op: unknown;
  try {
    op = await googleApi(NAME, ctx, session, "POST", `${SERVICE_USAGE}/projects/${seg(projectId)}/services/${seg(FIREBASE_REQUIRED_API)}:enable`, {});
  } catch (err) {
    throw explain(err, `API ${FIREBASE_REQUIRED_API} aktivieren`, "Die angemeldete Person braucht im Projekt das Recht serviceusage.services.enable (Rolle Service Usage Admin).");
  }
  for (let poll = 0; ; poll += 1) {
    if (!isRecord(op)) throw new ProviderError(NAME, null, "Unerwartete Antwort des Anbieters");
    if (op["done"] === true) {
      const error = op["error"];
      if (isRecord(error)) throw new ProviderError(NAME, null, `API ${FIREBASE_REQUIRED_API} konnte nicht aktiviert werden: ${safeText(str(error["message"]) ?? "unbekannter Fehler", session.secrets)}`);
      return;
    }
    const name = str(op["name"]);
    // The operation name comes from the answer and goes into the address of the next call: only a plain `operations/<id>` is followed.
    if (!name || !OPERATION_NAME.test(name) || poll >= POLL_ATTEMPTS) throw new ProviderError(NAME, null, `API ${FIREBASE_REQUIRED_API} ist nach dem Warten noch nicht aktiv. Spaeter erneut versuchen.`);
    await sleep(POLL_MS);
    op = await googleApi(NAME, ctx, session, "GET", `${SERVICE_USAGE}/${name}`);
  }
}

interface AndroidApp {
  appId: string;
  packageName: string;
}

const FIREBASE_HINT = "Die angemeldete Person braucht im Firebase-Projekt das Recht, Firebase-Apps zu lesen (Rolle Firebase Viewer).";

/** Every Android app of the project, read page by page. A project with more pages than the limit is refused, not cut short. */
async function androidApps(ctx: Ctx, session: GoogleSession, sleep: Sleep, projectId: string): Promise<AndroidApp[]> {
  const out: AndroidApp[] = [];
  let pageToken: string | undefined;
  for (let page = 1; ; page += 1) {
    const query = `pageSize=${PAGE_SIZE}${pageToken ? `&pageToken=${seg(pageToken)}` : ""}`;
    const json = await retry(sleep, () => googleApi<unknown>(NAME, ctx, session, "GET", `${FIREBASE}/projects/${seg(projectId)}/androidApps?${query}`), NOT_ENABLED_YET).catch((err: unknown) => {
      throw explain(err, "Android-Apps lesen", FIREBASE_HINT);
    });
    for (const app of asList(json, "apps")) {
      const appId = str(app["appId"]);
      const packageName = str(app["packageName"]);
      if (appId && packageName) out.push({ appId, packageName });
    }
    pageToken = isRecord(json) ? str(json["nextPageToken"]) : undefined;
    if (!pageToken) return out;
    if (page >= MAX_PAGES) throw new ProviderError(NAME, null, `Das Projekt hat mehr als ${MAX_PAGES} Seiten mit Android-Apps. Die App wird nicht geraten.`);
  }
}

/** The one app with the package name. None and several both refuse, with the reason in plain words. */
function appFor(apps: AndroidApp[], s: Settings): AndroidApp {
  const matches = apps.filter((app) => app.packageName === s.packageName);
  if (matches.length === 0) {
    throw new ProviderError(NAME, null, `Im Projekt ${s.projectId} gibt es keine Android-App mit dem Paketnamen ${s.packageName}. Die App dort anlegen und ihre google-services.json herunterladen.`);
  }
  if (matches.length > 1) {
    throw new ProviderError(NAME, null, `Im Projekt ${s.projectId} gibt es ${matches.length} Android-Apps mit dem Paketnamen ${s.packageName}. Welche gemeint ist, bleibt offen; doppelte Apps in Firebase entfernen, bis nur noch eine uebrig ist.`);
  }
  return matches[0]!;
}

/** The decoded text of a Base64 value, or undefined when it is no Base64 or no UTF-8 text. Never throws. */
function decodeBase64Text(contents: string): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(contents), (c) => c.charCodeAt(0)));
  } catch {
    return undefined;
  }
}

/** The package name of one client entry of a google-services.json (`client[].client_info.android_client_info.package_name`). */
const clientPackage = (client: Record<string, unknown>): string | undefined => {
  const info = client["client_info"];
  const android = isRecord(info) ? info["android_client_info"] : undefined;
  return isRecord(android) ? str(android["package_name"]) : undefined;
};

/** Every string of a JSON text with at least eight characters (the values a warning must not repeat). Never throws. */
function stringValuesOf(file: string): string[] {
  const out: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === "string") {
      if (v.length >= 8) out.push(v);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (isRecord(v)) Object.values(v).forEach(walk);
  };
  try {
    walk(JSON.parse(file));
  } catch {
    /* not JSON: the whole text is already in the list */
  }
  return out;
}

/** True when the text is a google-services.json JSON that names the package. Never throws. */
function namesPackage(file: string, packageName: string): boolean {
  try {
    const json: unknown = JSON.parse(file);
    return asList(json, "client").some((client) => clientPackage(client) === packageName);
  } catch {
    return false;
  }
}

/**
 * The config file of the app, as text: the app is looked up by its package name, its config is read and decoded. Errors name the
 * reason, never a value. The package check is the caller's (issue refuses, verify compares).
 */
async function configText(ctx: Ctx, session: GoogleSession, sleep: Sleep, s: Settings): Promise<string> {
  const app = appFor(await androidApps(ctx, session, sleep, s.projectId), s);
  const json = await googleApi<unknown>(NAME, ctx, session, "GET", `${FIREBASE}/projects/${seg(s.projectId)}/androidApps/${seg(app.appId)}/config`).catch((err: unknown) => {
    throw explain(err, "Konfigurationsdatei lesen", FIREBASE_HINT);
  });
  const contents = isRecord(json) ? str(json["configFileContents"]) : undefined;
  if (!contents) throw new ProviderError(NAME, null, "Firebase hat keine Konfigurationsdatei geliefert");
  const file = decodeBase64Text(contents);
  if (file === undefined || file.trim() === "") throw new ProviderError(NAME, null, "Die Konfigurationsdatei ist kein Base64 mit UTF-8-Text");
  try {
    JSON.parse(file);
  } catch {
    throw new ProviderError(NAME, null, "Die Konfigurationsdatei ist kein gueltiges JSON");
  }
  return file;
}

function provider(options: FirebaseAndroidConfigApiOptions): Provider {
  const sleep = options.sleep ?? realSleep;
  return {
    id: NAME,
    label: "Firebase-Konfiguration einer Android-App (API)",
    kind: "automatic",
    // Nothing is created or revoked: the value is read again from the app's config.
    readOnly: true,
    connection: GOOGLE_CONNECTION,
    params: specs(),
    guide: {
      url: "https://console.firebase.google.com/",
      steps: [
        "Die Verbindung google muss mit einem OAuth-Client der Cloud-Konsole hergestellt sein (Integrationen, Google).",
        "secret-desk aktiviert die Firebase-API im Projekt, sucht die Android-App mit dem Paketnamen und liest ihre google-services.json.",
        "Eine Konfigurationsdatei ist kein Geheimnis: sie wird nur gelesen und nichts wird angelegt oder widerrufen.",
      ],
    },
    reviewChecklist: (secret: SecretEntry): string[] => {
      // The checklist is also read for an entry whose parameters are not complete yet: it shows what is missing instead of failing.
      const project = text(secret.params, "projectId") ?? "<projectId>";
      const packageName = text(secret.params, "packageName") ?? "<packageName>";
      return [
        `Die Android-App ${packageName} gehoert zum Firebase-Projekt ${project}`,
        "Die Datei ist eine Konfiguration und kein Zugang: ein Widerruf entfaellt, ein neuer Abruf liest sie erneut",
        "Der Wert wird nur in die vorgesehenen Ziele geschrieben, nicht in ein Repository eingecheckt",
      ];
    },
    async issue(ctx: IssueContext) {
      const s = settingsOf(ctx.params);
      const session = await openGoogleSession(ctx);
      await enableApi(ctx, session, sleep, s.projectId);
      const file = await configText(ctx, session, sleep, s);
      if (!namesPackage(file, s.packageName)) {
        throw new ProviderError(NAME, null, `Die Konfigurationsdatei nennt nicht das Paket ${s.packageName}. Die App und das Paket in Firebase pruefen.`);
      }
      return { value: new SecretValue(file), expiresAt: null };
    },
    async verify(ctx: VerifyContext): Promise<Check[]> {
      const s = settingsOf(ctx.params);
      // The whole file, every form of it, and each string inside it an error could echo; the file is compared, never shown.
      const secrets = [...secretFragments(ctx.value.reveal()), ...stringValuesOf(ctx.value.reveal())];
      const checks: Check[] = [];
      checks.push(
        namesPackage(ctx.value.reveal(), s.packageName)
          ? check("config-file", "Die Datei nennt das erwartete Paket", "pass")
          : check("config-file", "Die Datei nennt nicht das erwartete Paket", "fail", { expected: s.packageName }),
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
      await run("api-enabled", "Die Firebase-API ist im Projekt aktiv", async () => {
        const json = await googleApi<unknown>(NAME, known, all, "GET", `${SERVICE_USAGE}/projects/${seg(s.projectId)}/services/${seg(FIREBASE_REQUIRED_API)}`);
        return isRecord(json) && json["state"] === "ENABLED"
          ? check("api-enabled", "Die Firebase-API ist im Projekt aktiv", "pass")
          : check("api-enabled", "Die Firebase-API ist im Projekt nicht aktiv", "fail", { detail: FIREBASE_REQUIRED_API });
      });
      await run("config-current", "Die Datei bei Firebase entspricht dem gespeicherten Wert", async () => {
        const fresh = await configText(known, all, sleep, s);
        return fresh === ctx.value.reveal()
          ? check("config-current", "Die Datei bei Firebase entspricht dem gespeicherten Wert", "pass")
          : check("config-current", "Die Datei bei Firebase weicht vom gespeicherten Wert ab", "fail");
      });
      return checks;
    },
  };
}

/** The provider with the given `sleep` (tests pass an immediate one). */
export const createFirebaseAndroidConfigApi = (options: FirebaseAndroidConfigApiOptions = {}): Provider => provider(options);

/** The provider as registered. */
export const firebaseAndroidConfigProviders: Provider[] = [provider({})];
