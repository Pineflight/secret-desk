import { IssuedButFailedError, ParamsInvalidError, type Check, type IssueContext, type IssuedSecret, type ParamProblem, type ParamSpec, type Provider, type SecretEntry, type StageKind, type VerifyContext } from "@secret-desk/core/portable";
import { asList, str } from "./discover.js";
import { callWithToken, JSON_HEADERS, ProviderError, seg } from "./http.js";
import { isRecord } from "./checks.js";

/**
 * Hands a store credential that a browser recipe just downloaded (the App Store Connect In-App Purchase key, the Google Play service
 * account key) to the RevenueCat app of the product, through the RevenueCat API v2 (SD-143). The credential goes from the recipe's memory to
 * RevenueCat's memory-to-HTTPS call and nowhere else: it is never stored, logged or returned by this module. It is the same decoration
 * pattern as `withAnthropicAdmin`: the recipe provider is wrapped, its `issue` runs first, then the RevenueCat call follows.
 *
 * Why not a recipe of its own: RevenueCat's dashboard rejects an App Store app without the in-app purchase key, and a recipe has no way to
 * take a value another recipe produced (values are never stored; GitHub secrets cannot be read back). The API takes the key in the
 * same request that creates the app (`POST /projects/{id}/apps`, `app_store.subscription_private_key`), so the only place where the key
 * is available is the issue call of the recipe that downloaded it.
 *
 * It needs a RevenueCat v2 secret key with Project configuration "Read & write" as the connection `revenuecat-write` (the read-only
 * connection `revenuecat` stays what it is). The recipe parameter `revenuecatSync` (default `no`) switches it on per entry.
 */

const API = "https://api.revenuecat.com/v2";
/** Connection that holds the RevenueCat v2 secret key with Project configuration: Read & write. */
export const REVENUECAT_WRITE_CONNECTION = "revenuecat-write";
const NAME = "revenuecat-apps";
const MAX_PAGES = 20;

/** The recipes that carry a store credential for a RevenueCat app, and the kind of app each one feeds. */
export const REVENUECAT_STORE_APP_RECIPES = {
  "app-store-connect-in-app-purchase-key": "app_store",
  "google-play-service-account": "play_store",
} as const;
export type RevenueCatStoreAppKind = (typeof REVENUECAT_STORE_APP_RECIPES)[keyof typeof REVENUECAT_STORE_APP_RECIPES];

/** Default inventory ids of the two companion variables of the In-App Purchase key recipe (see the recipe's `params`). */
const IAP_KEY_ID_ENTRY = "app-store-connect-iap-key-id";
const IAP_ISSUER_ENTRY = "app-store-connect-iap-issuer-id";

/** Hand-offs kept for the check after the review. Entries are removed by verify, by the next issue of the same entry and by this bound. */
const MAX_HANDED = 50;

const PROJECT_PATTERN = "^proj[a-z0-9]{4,30}$";
const BUNDLE_PATTERN = "^[A-Za-z0-9][A-Za-z0-9.-]{1,254}$";
const PACKAGE_PATTERN = "^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+$";
const APP_NAME_PATTERN = "^[A-Za-z0-9][A-Za-z0-9 ().-]{0,79}$";

const sync = (): ParamSpec => ({
  key: "revenuecatSync",
  label: "Schluessel an RevenueCat uebergeben",
  labelEn: "Hand the key over to RevenueCat",
  type: "enum",
  required: false,
  options: [
    { value: "no", label: "no", labelEn: "no" },
    { value: "yes", label: "yes", labelEn: "yes" },
  ],
  defaultValue: "no",
  help: "yes: der neue Schluessel geht aus dem Speicher direkt an die RevenueCat-App (anlegen oder aktualisieren). Braucht die Verbindung revenuecat-write und die Parameter darunter.",
  helpEn: "yes: the new key goes from memory straight to the RevenueCat app (create or update). Needs the connection revenuecat-write and the parameters below.",
});

const whenSync = { key: "revenuecatSync", equals: "yes" } as const;

const text = (key: string, label: string, labelEn: string, help: string, helpEn: string, pattern: string, required: boolean): ParamSpec => ({
  key,
  label,
  labelEn,
  type: "string",
  required: false,
  ...(required ? { requiredWhen: whenSync } : {}),
  help,
  helpEn,
  pattern,
});

/** The parameters the decoration adds to a recipe provider. */
export function revenueCatStoreAppParams(kind: RevenueCatStoreAppKind): ParamSpec[] {
  const common = [
    sync(),
    text("revenuecatProject", "RevenueCat-Projekt-ID", "RevenueCat project ID", "Kennung des Projekts, zum Beispiel projexample1 (Teil der Dashboard-Adresse nach /projects/).", "Project id, for example projexample1 (the part of the dashboard address after /projects/).", PROJECT_PATTERN, true),
    text("revenuecatAppName", "Name der RevenueCat-App", "Name of the RevenueCat app", "Nur beim Anlegen: Name der neuen App. Ohne Angabe die Bundle-ID bzw. der Paketname.", "Only when the app is created: its name. Without it the bundle id or package name.", APP_NAME_PATTERN, false),
  ];
  return kind === "app_store"
    ? [...common, text("bundleId", "Bundle-ID", "Bundle ID", "Bundle-ID der iOS-App, zum Beispiel com.example.app. Eine vorhandene App-Store-App mit dieser Bundle-ID wird aktualisiert, sonst angelegt.", "Bundle id of the iOS app, for example com.example.app. An existing App Store app with this bundle id is updated, otherwise one is created.", BUNDLE_PATTERN, true)]
    : [...common, text("packageName", "Paketname", "Package name", "Paketname der Android-App, zum Beispiel com.example.app. Eine vorhandene Play-Store-App mit diesem Paketnamen wird aktualisiert, sonst angelegt.", "Package name of the Android app, for example com.example.app. An existing Play Store app with this package name is updated, otherwise one is created.", PACKAGE_PATTERN, true)];
}

interface RcApp {
  id: string;
  name: string;
  type: string;
  identity: string | undefined;
  keyConfigured: boolean;
}

const identityOf = (type: string, app: Record<string, unknown>): string | undefined => {
  const block = app[type];
  return isRecord(block) ? str(block[type === "app_store" ? "bundle_id" : "package_name"]) : undefined;
};

const configuredOf = (type: string, app: Record<string, unknown>): boolean => {
  const block = app[type];
  if (!isRecord(block)) return false;
  return (type === "app_store" ? block["subscription_key_configured"] : block["play_service_account_credentials_configured"]) === true;
};

interface Ctx {
  fetch: typeof fetch;
  connections: IssueContext["connections"];
}

async function listApps(ctx: Ctx, projectId: string, secrets: string[] = []): Promise<RcApp[]> {
  const out: RcApp[] = [];
  let after: string | undefined;
  for (let page = 0; ; page += 1) {
    const query = `limit=100${after ? `&starting_after=${seg(after)}` : ""}`;
    const json = await callWithToken<unknown>(NAME, ctx, REVENUECAT_WRITE_CONNECTION, `${API}/projects/${seg(projectId)}/apps?${query}`, { method: "GET" }, secrets);
    const items = asList(json, "items");
    for (const a of items) {
      const id = str(a["id"]);
      if (!id) continue;
      const type = str(a["type"]) ?? "unknown";
      out.push({ id, name: str(a["name"]) ?? id, type, identity: identityOf(type, a), keyConfigured: configuredOf(type, a) });
    }
    const more = isRecord(json) && typeof json["next_page"] === "string" && json["next_page"] !== "";
    const last = items.length > 0 ? str(items[items.length - 1]!["id"]) : undefined;
    // MAX_PAGES is the safety stop: 20 pages of up to 100 apps.
    if (!more || !last || page === MAX_PAGES - 1) return out;
    after = last;
  }
}

const post = (ctx: Ctx, path: string, body: unknown, secrets: string[]): Promise<unknown> =>
  callWithToken<unknown>(NAME, ctx, REVENUECAT_WRITE_CONNECTION, `${API}${path}`, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body) }, secrets);

/** What a 401/403 of the write connection means, so the person knows which key to fix. */
function writeProblem(err: unknown): unknown {
  if (err instanceof ProviderError && (err.status === 401 || err.status === 403)) {
    return new ProviderError(NAME, err.status, "Der Schluessel der Verbindung revenuecat-write ist ungueltig oder hat nicht das Recht Project configuration: Read & write.");
  }
  return err;
}

/** The credentials of one store, as the RevenueCat API takes them (the key text is the only secret). */
export interface StoreCredentials {
  kind: RevenueCatStoreAppKind;
  /** Bundle id (app_store) or package name (play_store): how an existing app is recognised. */
  identity: string;
  /** App name used when the app has to be created. */
  name: string;
  /** The private key (.p8 text) or the service account JSON. Never logged. */
  secret: string;
  /** App Store only. */
  keyId?: string;
  issuerId?: string;
}

const body = (c: StoreCredentials, create: boolean): Record<string, unknown> => {
  const block =
    c.kind === "app_store"
      ? { ...(create ? { bundle_id: c.identity } : {}), subscription_private_key: c.secret, subscription_key_id: c.keyId, subscription_key_issuer: c.issuerId }
      : { ...(create ? { package_name: c.identity } : {}), play_service_account_credentials_json: c.secret };
  return { ...(create ? { name: c.name, type: c.kind } : {}), [c.kind]: block };
};

/** The private key text of a Google service account JSON, or undefined (the credential is not JSON or has no private_key). */
function privateKeyOf(secret: string): string | undefined {
  try {
    const json: unknown = JSON.parse(secret);
    return isRecord(json) ? str(json["private_key"]) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Every form in which key text can come back in an error message: the whole credential and the private key, each as it is, JSON-escaped,
 * with literal `\n` line breaks, and every line of those forms. A RevenueCat error may echo the request body, so partial and escaped
 * copies must be redacted too. Longest first: a line must not be replaced before the whole text that contains it.
 */
export function secretFragments(secret: string): string[] {
  const forms = new Set<string>([secret]);
  const key = privateKeyOf(secret);
  if (key) forms.add(key);
  const out = new Set<string>();
  for (const form of forms) {
    const escaped = JSON.stringify(form).slice(1, -1);
    const literal = form.replace(/\r?\n/g, "\\n");
    for (const value of [form, escaped, literal, JSON.stringify(escaped).slice(1, -1)]) {
      out.add(value);
      for (const line of value.split(/\\n|\r?\n/)) out.add(line.trim());
    }
  }
  return [...out].filter((v) => v.length >= 12).sort((a, b) => b.length - a.length);
}

/**
 * Creates the app of the store, or hands the credential to the one that exists (recognised by bundle id or package name, only among apps
 * of the same type). Returns the app id and whether it was created.
 */
export async function upsertStoreApp(ctx: Ctx, projectId: string, c: StoreCredentials): Promise<{ appId: string; created: boolean }> {
  const secrets = secretFragments(c.secret);
  let apps: RcApp[];
  try {
    apps = await listApps(ctx, projectId, secrets);
  } catch (err) {
    throw writeProblem(err);
  }
  const existing = apps.find((a) => a.type === c.kind && a.identity === c.identity);
  try {
    if (existing) {
      await post(ctx, `/projects/${seg(projectId)}/apps/${seg(existing.id)}`, body(c, false), secrets);
      return { appId: existing.id, created: false };
    }
    const created = await post(ctx, `/projects/${seg(projectId)}/apps`, body(c, true), secrets);
    const id = isRecord(created) ? str(created["id"]) : undefined;
    if (!id) throw new ProviderError(NAME, null, "Unerwartete Antwort des Anbieters");
    return { appId: id, created: true };
  } catch (err) {
    throw writeProblem(err);
  }
}

/**
 * A write that changes nothing, to learn before an irreversible step (the one-time download at Apple or Google) whether the key may
 * write. It is a REAL write on the project: the chosen app gets its own current name sent again (the state does not change, but the
 * request is a write and is logged by RevenueCat). The app is one of the target type when the project has one (a name-only update that
 * some app types might refuse), otherwise the first app. A project without an app is skipped (nothing to probe on).
 */
export async function probeWrite(ctx: Ctx, projectId: string, kind?: RevenueCatStoreAppKind): Promise<void> {
  let apps: RcApp[];
  try {
    apps = await listApps(ctx, projectId);
  } catch (err) {
    throw writeProblem(err);
  }
  const target = (kind ? apps.find((a) => a.type === kind) : undefined) ?? apps[0];
  if (!target) return;
  try {
    await post(ctx, `/projects/${seg(projectId)}/apps/${seg(target.id)}`, { name: target.name }, []);
  } catch (err) {
    throw writeProblem(err);
  }
}

const param = (ctx: IssueContext, key: string): string | undefined => {
  const v = ctx.params[key];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
};

const missing = (key: string, label: string): ParamProblem => ({ key, code: "missing", message: `${key} fehlt`, label, labelEn: label });

const companion = (issued: IssuedSecret, entry: string): string | undefined => issued.companions?.find((c) => c.entryId === entry)?.value.reveal();

/**
 * Adds the RevenueCat hand-off to a recipe provider (`REVENUECAT_STORE_APP_RECIPES`). With `revenuecatSync` not `yes` the provider
 * behaves exactly as before.
 */
export function withRevenueCatStoreApp<T extends Provider>(base: T, kind: RevenueCatStoreAppKind): T {
  const params: ParamSpec[] = [...(base.params ?? []), ...revenueCatStoreAppParams(kind)];
  // The app id of the last hand-off per entry, for the check after the review has the value. Cleared at every issue of the entry (a
  // failed issue leaves no stale entry), removed by verify, and bounded: the oldest entry goes when the map is full. Core has no hook
  // for a discarded review, so a rejected review's entry stays until the bound or the next issue removes it (see the follow-up item).
  const handed = new Map<string, { projectId: string; appId: string; created: boolean }>();
  const remember = (id: string, value: { projectId: string; appId: string; created: boolean }): void => {
    handed.delete(id);
    if (handed.size >= MAX_HANDED) handed.delete(handed.keys().next().value!);
    handed.set(id, value);
  };
  const extended: Provider = {
    ...base,
    params,
    // Only when the recipe has its own checklist: core falls back to a default checklist for a provider without one.
    ...(base.reviewChecklist
      ? {
          reviewChecklist: (secret: SecretEntry, rctx?: { stageKind: StageKind }): string[] => {
            const own = base.reviewChecklist!(secret, rctx);
            if (secret.params["revenuecatSync"] !== "yes") return own;
            return [...own, "RevenueCat-Uebergabe ist schon vor dieser Pruefung passiert: Der neue Schluessel steht bereits in der RevenueCat-App (angelegt oder aktualisiert). Wird diese Pruefung verworfen, bleibt er dort, bis ein neuer Lauf uebergibt."];
          },
        }
      : {}),
    async issue(ctx: IssueContext): Promise<IssuedSecret> {
      handed.delete(ctx.secret.id);
      if (param(ctx, "revenuecatSync") !== "yes") return base.issue!(ctx);
      const projectId = param(ctx, "revenuecatProject");
      const identity = param(ctx, kind === "app_store" ? "bundleId" : "packageName");
      const problems: ParamProblem[] = [];
      if (!projectId) problems.push(missing("revenuecatProject", "RevenueCat project ID"));
      if (!identity) problems.push(missing(kind === "app_store" ? "bundleId" : "packageName", kind === "app_store" ? "Bundle ID" : "Package name"));
      if (problems.length > 0 || !projectId || !identity) throw new ParamsInvalidError(problems);
      // Before anything is created at Apple or Google: the connection exists, the project is reachable and the key may write.
      try {
        await ctx.connections.token(REVENUECAT_WRITE_CONNECTION);
      } catch {
        // A connection that is missing, expired or unreadable all mean: nothing usable to write with.
        throw new ProviderError(NAME, null, "Die Verbindung revenuecat-write fehlt (v2-Secret-Key mit Project configuration: Read & write). Nichts wurde angelegt.");
      }
      await probeWrite(ctx, projectId, kind);
      const issued = await base.issue!(ctx);
      const secret = issued.value.reveal();
      const keyId = kind === "app_store" ? companion(issued, param(ctx, "keyIdEntry") ?? IAP_KEY_ID_ENTRY) : undefined;
      const issuerId = kind === "app_store" ? companion(issued, param(ctx, "issuerIdEntry") ?? IAP_ISSUER_ENTRY) : undefined;
      const fail = (reason: string): IssuedButFailedError => new IssuedButFailedError(`${NAME}: ${reason} Der neue Schluessel besteht beim Anbieter, wurde aber nicht an RevenueCat uebergeben.`, { ...(issued.externalId ? { externalId: issued.externalId } : {}), replacedOld: false });
      if (kind === "app_store" && (!keyId || !issuerId)) throw fail("Schluessel-ID oder Aussteller-ID fehlt in der Antwort des Rezepts.");
      try {
        const result = await upsertStoreApp(ctx, projectId, {
          kind,
          identity,
          name: param(ctx, "revenuecatAppName") ?? identity,
          secret,
          ...(keyId ? { keyId } : {}),
          ...(issuerId ? { issuerId } : {}),
        });
        remember(ctx.secret.id, { projectId, appId: result.appId, created: result.created });
      } catch (err) {
        // Everything thrown in there is a ProviderError (its message is already cleaned of the key text).
        throw fail((err as Error).message);
      }
      return issued;
    },
    async verify(ctx: VerifyContext): Promise<Check[]> {
      const checks = base.verify ? await base.verify(ctx) : [];
      const h = handed.get(ctx.secret.id);
      if (!h) return checks;
      handed.delete(ctx.secret.id);
      try {
        const apps = await listApps({ fetch: ctx.fetch, connections: ctx.connections }, h.projectId);
        const app = apps.find((a) => a.id === h.appId);
        const ok = app?.keyConfigured === true;
        checks.push({
          id: "revenuecat-handoff",
          label: h.created ? `RevenueCat-App ${h.appId} angelegt, Schluessel hinterlegt` : `RevenueCat-App ${h.appId} aktualisiert, Schluessel hinterlegt`,
          status: ok ? "pass" : "fail",
          ...(ok ? {} : { detail: "RevenueCat meldet fuer die App keinen hinterlegten Schluessel." }),
        });
      } catch (err) {
        checks.push({ id: "revenuecat-handoff", label: "RevenueCat-App nicht lesbar", status: "info", detail: (err as Error).message });
      }
      return checks;
    },
  };
  return extended as T;
}
