import {
  GitHubError,
  githubPlacesOf,
  InventoryError,
  isWorkerPlace,
  workerKey,
  WorkerSecretsError,
  type WorkerPlace,
  NotConnectedError,
  parseStripeConnectionId,
  placeToTarget,
  stageKind,
  type CheckStatus,
  type GitHubTarget,
  type GitHubPlace,
  writeConnectionLabel,
} from "@secret-desk/core";
import { ANTHROPIC_KEY_KIND_PROBLEM, GRAFANA_COM_ROOT, googleTokenInfo, isAnthropicAdminKey, isAnthropicApiKey, missingGoogleScopes, openGoogleSession, safeText } from "@secret-desk/providers";
import { stripeKeyCarriesAccount } from "@secret-desk/core";
export { stripeKeyCarriesAccount };
import { assertCanSeal, githubAppKeyStatus } from "./github-crypto.js";
import { KNOWN_CONNECTIONS } from "./known-connections.js";
import type { Runtime } from "./runtime.js";

/** Feste Namen der Probe-Eintraege des Schreibtests. */
export const WRITE_PROBE_SECRET = "SD_WRITE_PROBE";
export const WRITE_PROBE_VARIABLE = "SD_WRITE_PROBE_VAR";

export interface ConnectionCheckItem {
  id: string;
  label: string;
  status: CheckStatus;
  detail?: string;
}

export interface ConnectionCheckResult {
  id: string;
  /** false, sobald ein Pruefpunkt fehlgeschlagen ist. */
  ok: boolean;
  checks: ConnectionCheckItem[];
  /** Tag (YYYY-MM-DD), bis zu dem der Token gilt, wenn der Anbieter es nennt; null = laut Anbieter ohne Ablauf. Fehlt: unbekannt. */
  expires?: string | null;
  /** Rechte (Scopes), wenn der Anbieter sie nennt. */
  scopes?: string[];
}

export interface ConnectionCheckOptions {
  /** Nur GitHub: zusaetzlich ein Probe-Eintrag anlegen und sofort loeschen. */
  deep?: boolean;
  /** Nur GitHub, nur mit deep: die Ziele (Ids aus listWriteTargets), die den Schreibtest bekommen. */
  targets?: string[];
}

export interface WriteTarget {
  id: string;
  repo: string;
  scope: GitHubPlace["scope"];
  environment: string | null;
  /** Mindestens ein Eintrag mit einer Stage der Art live (oder unbekannt) liegt hier. */
  live: boolean;
  /** Stages der Eintraege, die dieses Ziel nutzen. */
  stages: string[];
}

const TIMEOUT_MS = 15_000;
const DAY_MS = 86_400_000;
const MAX_TARGETS = 40;

export const targetId = (p: Pick<GitHubPlace, "repo" | "scope" | "environment">): string => `${p.scope}:${p.repo}${p.environment ? `/${p.environment}` : ""}`;

/** Alle Ziele (Repository, Environment, Organisation), die im Inventar vorkommen. Nur Namen. */
export function listWriteTargets(rt: Runtime): WriteTarget[] {
  const map = new Map<string, WriteTarget & { _stages: Set<string> }>();
  const entries = [...rt.inventory.data.secrets, ...rt.inventory.data.variables];
  for (const e of entries) {
    const live = stageKind(rt.inventory.stages, e.stage) === "live";
    for (const p of githubPlacesOf(e.places)) {
      const id = targetId(p);
      const cur = map.get(id) ?? { id, repo: p.repo, scope: p.scope, environment: p.environment ?? null, live: false, stages: [], _stages: new Set<string>() };
      cur.live = cur.live || live;
      cur._stages.add(e.stage);
      map.set(id, cur);
    }
  }
  return [...map.values()]
    .map(({ _stages, ...t }) => ({ ...t, stages: [..._stages].sort() }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

const tk = (t: string): string[] => (t ? [t] : []);

const item = (id: string, label: string, status: CheckStatus, detail?: string): ConnectionCheckItem => ({ id, label, status, ...(detail ? { detail } : {}) });

interface Reply {
  status: number;
  headers: Headers;
  json: unknown;
}

class CheckFetchError extends Error {}

/** Lesender Aufruf mit Bearer-Token. Keine Weiterleitung, Zeitlimit, Meldungen ohne den Token. */
async function get(rt: Runtime, token: string, url: string, headers: Record<string, string> = {}): Promise<Reply> {
  let res: Response;
  try {
    // A request that names its own `x-api-key` (Anthropic) carries no bearer token.
    const auth: Record<string, string> = "x-api-key" in headers ? {} : { Authorization: `Bearer ${token}` };
    res = await rt.fetch(url, { method: "GET", headers: { ...auth, Accept: "application/json", "User-Agent": "secret-desk", ...headers }, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    const name = (err as Error).name;
    const reason = name === "TimeoutError" || name === "AbortError" ? "Zeitueberschreitung nach 15 s" : safeText((err as Error).message ?? "Fehler", tk(token));
    throw new CheckFetchError(`Anfrage fehlgeschlagen: ${reason}`);
  }
  const text = await res.text().catch(() => "");
  let json: unknown;
  try {
    json = text.trim() ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, json };
}

const rec = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

function daysFromNow(day: string, now: Date): number {
  return Math.ceil((Date.parse(`${day}T00:00:00Z`) - now.getTime()) / DAY_MS);
}

/** "2026-12-01 10:00:00 UTC" oder ISO-Zeitpunkt -> "2026-12-01"; sonst null. */
function toDay(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim());
  return m ? m[1]! : null;
}

function expiryItem(day: string, now: Date, recommendMaxDays?: number): ConnectionCheckItem {
  const days = daysFromNow(day, now);
  if (days < 0) return item("expiry", "Ablauf", "fail", `Der Token ist am ${day} abgelaufen. Neu verbinden.`);
  if (days <= 7) return item("expiry", "Ablauf", "warn", `Der Token laeuft in ${days} Tagen ab (${day}).`);
  if (recommendMaxDays !== undefined && days > recommendMaxDays) return item("expiry", "Ablauf", "warn", `Der Token gilt noch ${days} Tage (bis ${day}). Empfohlen sind hoechstens ${recommendMaxDays} Tage.`);
  return item("expiry", "Ablauf", "pass", `Der Token gilt noch ${days} Tage (bis ${day}).`);
}

function httpFail(status: number): string {
  return `HTTP ${status}`;
}

// ---------------------------------------------------------------------------
// Anbieter
// ---------------------------------------------------------------------------

async function checkCloudflare(rt: Runtime, id: string, token: string, now: Date): Promise<ConnectionCheckResult> {
  const checks: ConnectionCheckItem[] = [];
  const r = await get(rt, token, "https://api.cloudflare.com/client/v4/user/tokens/verify");
  const result = rec(rec(r.json)["result"]);
  let expires: string | null | undefined;
  if (r.status === 200 && rec(r.json)["success"] === true) {
    const active = result["status"] === "active";
    checks.push(item("token", "Token gueltig", active ? "pass" : "fail", active ? undefined : `Status beim Anbieter: ${safeText(String(result["status"] ?? "unbekannt"), tk(token))}`));
    const day = toDay(typeof result["expires_on"] === "string" ? result["expires_on"] : null);
    if (day) {
      expires = day;
      checks.push(expiryItem(day, now, id === "cloudflare" ? 7 : undefined));
    } else {
      expires = null;
      checks.push(item("expiry", "Ablauf", id === "cloudflare" ? "warn" : "info", id === "cloudflare" ? "Der Token hat keinen Ablauf. Empfohlen: 1 bis 7 Tage." : "Der Token hat keinen Ablauf."));
    }
  } else if (r.status === 401 || r.status === 403) {
    checks.push(item("token", "Token gueltig", "fail", `Der Anbieter lehnt den Token ab (${httpFail(r.status)}). Neu verbinden.`));
  } else {
    checks.push(item("token", "Token gueltig", "fail", `Unerwartete Antwort (${httpFail(r.status)})`));
  }
  // Worker secret places live on the account of this token: each Worker must be reachable with the right to read its secrets.
  if (id === "cloudflare" && !checks.some((c) => c.status === "fail")) checks.push(...(await checkWorkerTargets(rt)));
  return { id, ok: !checks.some((c) => c.status === "fail"), checks, ...(expires !== undefined ? { expires } : {}) };
}

/** Distinct Workers named by Worker secret places in the inventory. Names only. */
export function listWorkerTargets(rt: Runtime): (WorkerPlace & { live: boolean })[] {
  const map = new Map<string, WorkerPlace & { live: boolean }>();
  for (const s of rt.inventory.data.secrets) {
    const live = stageKind(rt.inventory.stages, s.stage) === "live";
    for (const p of s.places) {
      if (!isWorkerPlace(p)) continue;
      const cur = map.get(workerKey(p));
      map.set(workerKey(p), { scope: p.scope, accountId: p.accountId, script: p.script, live: (cur?.live ?? false) || live });
    }
  }
  return [...map.values()].sort((a, b) => workerKey(a).localeCompare(workerKey(b)));
}

async function checkWorkerTargets(rt: Runtime): Promise<ConnectionCheckItem[]> {
  const out: ConnectionCheckItem[] = [];
  for (const t of listWorkerTargets(rt).slice(0, MAX_TARGETS)) {
    const id = `worker:${t.script}`;
    const label = `Worker ${t.script}`;
    try {
      await rt.workers.check(t);
      out.push(item(id, label, "pass", "Secrets lesbar: Worker-Secrets koennen hier abgelegt werden."));
    } catch (err) {
      out.push(item(id, label, "fail", err instanceof WorkerSecretsError ? err.message : "Anfrage fehlgeschlagen"));
    }
  }
  return out;
}

async function checkSupabase(rt: Runtime, token: string): Promise<ConnectionCheckItem[]> {
  const r = await get(rt, token, "https://api.supabase.com/v1/organizations");
  if (r.status === 200) return [item("token", "Token gueltig", "pass", "Organisationen lassen sich lesen.")];
  if (r.status === 401) return [item("token", "Token gueltig", "fail", "Der Token ist ungueltig oder abgelaufen (HTTP 401). Neu verbinden.")];
  if (r.status === 403) return [item("token", "Token gueltig", "fail", "Dem Token fehlen Rechte (HTTP 403). Organisation und Rechte pruefen.")];
  return [item("token", "Token gueltig", "fail", `Unerwartete Antwort (${httpFail(r.status)})`)];
}

async function checkStripe(rt: Runtime, id: string, token: string): Promise<ConnectionCheckItem[]> {
  const out: ConnectionCheckItem[] = [];
  const bound = parseStripeConnectionId(id);
  const mode = /^[rs]k_(test|live)_/.exec(token)?.[1];
  if (mode) {
    out.push(item("mode", "Modus", "info", mode === "live" ? "Live" : "Sandbox"));
    if ((id === "stripe-test" && mode === "live") || (id === "stripe-live" && mode === "test") || (bound?.mode === "sandbox" && mode === "live") || (bound?.mode === "live" && mode === "test")) {
      out.push(item("mode-match", "Modus passt zur Verbindung", "fail", mode === "live" ? "Ein Live-Schluessel gehoert nicht in die Sandbox-Verbindung." : "Ein Sandbox-Schluessel gehoert nicht in die Live-Verbindung."));
    }
  }
  const r = await get(rt, token, "https://api.stripe.com/v1/balance");
  if (r.status === 200) out.push(item("token", "Schluessel gueltig", "pass", "Der Schluessel darf das Guthaben lesen."));
  else if (r.status === 401) out.push(item("token", "Schluessel gueltig", "fail", "Der Schluessel ist ungueltig oder widerrufen (HTTP 401). Neu verbinden."));
  else if (r.status === 403) out.push(item("token", "Schluessel gueltig", "info", "Der Schluessel hat kein Recht auf Balance (HTTP 403). Bei einem eingeschraenkten Schluessel ist das normal."));
  else out.push(item("token", "Schluessel gueltig", "fail", `Unerwartete Antwort (${httpFail(r.status)})`));
  if (bound) out.push(await checkStripeAccount(rt, id, bound.account, token));
  return out;
}


/** A connection bound to an account must hold a key of that very account (the mistake: a key of another account of the organization). */
async function checkStripeAccount(rt: Runtime, id: string, account: string, token: string): Promise<ConnectionCheckItem> {
  const r = await get(rt, token, "https://api.stripe.com/v1/account");
  const body = rec(r.json);
  const have = typeof body["id"] === "string" ? body["id"] : undefined;
  if (r.status !== 200 || !have) {
    if (r.status === 401) return item("account", "Stripe-Konto", "fail", "Der Schluessel ist ungueltig oder widerrufen (HTTP 401). Neu verbinden.");
    if (stripeKeyCarriesAccount(token, account)) return item("account", "Stripe-Konto", "pass", `Der Schluessel gehoert laut Schluessel-Kennung zum Konto ${account} (das Konto selbst darf er nicht lesen).`);
    return item("account", "Stripe-Konto", "warn", `Das Konto des Schluessels liess sich nicht lesen (${httpFail(r.status)}). Zuordnung zum Konto ${account} nicht geprueft.`);
  }
  if (have !== account) return item("account", "Stripe-Konto", "fail", `Der Schluessel gehoert zum Konto ${have}, die Verbindung ist fuer ${account} bestimmt. Einen Schluessel des Kontos ${account} verbinden.`);
  // The account name labels the connection in the portal. A name is no secret.
  const profile = rec(body["business_profile"]);
  const dashboard = rec(rec(body["settings"])["dashboard"]);
  const name = [profile["name"], dashboard["display_name"]].find((v): v is string => typeof v === "string" && v.trim() !== "");
  if (name) await writeConnectionLabel(rt.connections, id, name).catch(() => undefined);
  return item("account", "Stripe-Konto", "pass", name ? `Der Schluessel gehoert zum Konto ${account} (${name}).` : `Der Schluessel gehoert zum Konto ${account}.`);
}

async function checkResend(rt: Runtime, token: string): Promise<ConnectionCheckItem[]> {
  const r = await get(rt, token, "https://api.resend.com/api-keys");
  if (r.status === 200) return [item("token", "Schluessel gueltig", "pass", "API-Keys lassen sich lesen: Full access ist plausibel.")];
  if (r.status === 401 || r.status === 403) return [item("token", "Schluessel gueltig", "fail", `Der Schluessel wird abgelehnt (${httpFail(r.status)}). Er braucht Full access, nicht Sending access.`)];
  return [item("token", "Schluessel gueltig", "fail", `Unerwartete Antwort (${httpFail(r.status)})`)];
}

async function checkRevenueCat(rt: Runtime, token: string): Promise<ConnectionCheckItem[]> {
  const out: ConnectionCheckItem[] = [];
  if (!token.startsWith("sk_")) out.push(item("prefix", "Schluesselart", "fail", "Das ist kein v2-Secret-Key (er beginnt mit sk_). Schluessel der API v1 funktionieren nicht."));
  const r = await get(rt, token, "https://api.revenuecat.com/v2/projects?limit=1");
  if (r.status === 200) out.push(item("token", "Schluessel gueltig", "pass", "Projekte lassen sich lesen."));
  else if (r.status === 401) out.push(item("token", "Schluessel gueltig", "fail", "Der Schluessel ist ungueltig oder widerrufen (HTTP 401). Neu verbinden."));
  else if (r.status === 403) out.push(item("token", "Schluessel gueltig", "fail", "Dem Schluessel fehlt das Recht Project configuration: Read only (HTTP 403)."));
  else if (r.status === 429) out.push(item("token", "Schluessel gueltig", "warn", "RevenueCat begrenzt die Anfragen (HTTP 429, 60 pro Minute). Spaeter erneut pruefen."));
  else out.push(item("token", "Schluessel gueltig", "fail", `Unerwartete Antwort (${httpFail(r.status)})`));
  return out;
}

/**
 * Google: the stored refresh token is traded for an access token (a wrong client or a revoked token fails here), the token info names
 * the scopes the sign-in granted, and one read call shows that the Cloud APIs answer. Nothing is written. The credential is
 * a JSON text of three secrets: it never goes into a message, only the checks' own sentences do.
 */
async function checkGoogle(rt: Runtime, id: string): Promise<ConnectionCheckResult> {
  const checks: ConnectionCheckItem[] = [];
  let session: Awaited<ReturnType<typeof openGoogleSession>>;
  try {
    session = await openGoogleSession({ fetch: rt.fetch, connections: rt.connections });
  } catch (err) {
    // A `ProviderError` (the message is cleaned of every secret) or a `NotConnectedError` (a stored value that cannot be read).
    return { id, ok: false, checks: [item("token", "Zugang gueltig", "fail", (err as Error).message)] };
  }
  checks.push(item("token", "Zugang gueltig", "pass", "Das Refresh-Token laesst sich gegen ein Access-Token tauschen."));
  let scopes: string[] = session.scopes;
  try {
    scopes = (await googleTokenInfo(rt.fetch, session.accessToken, session.secrets)).scopes;
  } catch (err) {
    checks.push(item("tokeninfo", "Rechte lesbar", "warn", (err as Error).message));
  }
  const missing = missingGoogleScopes(scopes);
  checks.push(item("scopes", "Beide Rechte erteilt", missing.length === 0 ? "pass" : "fail", missing.length === 0 ? "cloud-platform und androidpublisher." : `Es fehlen: ${missing.map((s) => s.split("/").pop()).join(", ")}. Neu verbinden und beide Haken setzen.`));
  const r = await get(rt, session.accessToken, "https://cloudresourcemanager.googleapis.com/v1/projects?pageSize=1");
  if (r.status === 200) checks.push(item("projects", "Cloud-Projekte lesbar", "pass", "Projekte lassen sich lesen."));
  else if (r.status === 403) checks.push(item("projects", "Cloud-Projekte lesbar", "info", "Projekte lassen sich hier nicht lesen (die Cloud Resource Manager API ist im Projekt des OAuth-Clients nicht aktiv). Das ist kein Fehler: secret-desk braucht sie nicht."));
  else if (r.status === 401) checks.push(item("projects", "Cloud-Projekte lesbar", "fail", "Google lehnt das Access-Token ab (HTTP 401). Neu verbinden."));
  else checks.push(item("projects", "Cloud-Projekte lesbar", "warn", `Unerwartete Antwort (${httpFail(r.status)})`));
  return { id, ok: !checks.some((c) => c.status === "fail"), checks, scopes };
}

/** Admin key of OpenAI: `GET /v1/organization/projects?limit=1` (200 = connected, 401/403 = rejected). */
async function checkOpenai(rt: Runtime, token: string): Promise<ConnectionCheckItem[]> {
  const out: ConnectionCheckItem[] = [];
  if (!token.startsWith("sk-admin-")) out.push(item("prefix", "Schluesselart", "fail", "Das ist kein Admin-Key (er beginnt mit sk-admin-). Normale Projekt-Schluessel koennen keine Schluessel erzeugen."));
  const r = await get(rt, token, "https://api.openai.com/v1/organization/projects?limit=1");
  if (r.status === 200) out.push(item("token", "Schluessel gueltig", "pass", "Projekte lassen sich lesen."));
  else if (r.status === 401 || r.status === 403) out.push(item("token", "Schluessel gueltig", "fail", `OpenAI lehnt den Admin-Key ab (${httpFail(r.status)}). Er ist ungueltig, widerrufen oder gehoert nicht zur Organisation. Neu verbinden.`));
  else if (r.status === 429) out.push(item("token", "Schluessel gueltig", "warn", "OpenAI begrenzt die Anfragen (HTTP 429). Spaeter erneut pruefen."));
  else out.push(item("token", "Schluessel gueltig", "fail", `Unerwartete Antwort (${httpFail(r.status)})`));
  return out;
}

/**
 * Anthropic, by the kind of the stored key. Admin key (Team): `GET /v1/organizations/workspaces?limit=1` with `x-api-key`
 * (200 = connected, 401/403 = rejected). Normal API key (Personal): `GET /v1/models?limit=1`; workspaces and deactivating keys
 * need an Admin key, which is said as info, not as a failure. Any other value fails without a request.
 */
async function checkAnthropic(rt: Runtime, token: string): Promise<ConnectionCheckItem[]> {
  const out: ConnectionCheckItem[] = [];
  const headers = { "x-api-key": token, "anthropic-version": "2023-06-01" };
  if (isAnthropicAdminKey(token)) {
    const r = await get(rt, token, "https://api.anthropic.com/v1/organizations/workspaces?limit=1", headers);
    out.push(item("kind", "Schluesselart", "info", "Admin-Key einer Team-Organisation."));
    if (r.status === 200) out.push(item("token", "Schluessel gueltig", "pass", "Workspaces lassen sich lesen."));
    else if (r.status === 401 || r.status === 403) out.push(item("token", "Schluessel gueltig", "fail", `Anthropic lehnt den Admin-Key ab (${httpFail(r.status)}). Er ist ungueltig, deaktiviert oder gehoert nicht zur Organisation. Neu verbinden.`));
    else if (r.status === 429) out.push(item("token", "Schluessel gueltig", "warn", "Anthropic begrenzt die Anfragen (HTTP 429). Spaeter erneut pruefen."));
    else out.push(item("token", "Schluessel gueltig", "fail", `Unerwartete Antwort (${httpFail(r.status)})`));
    return out;
  }
  if (!isAnthropicApiKey(token)) return [item("prefix", "Schluesselart", "fail", ANTHROPIC_KEY_KIND_PROBLEM)];
  const r = await get(rt, token, "https://api.anthropic.com/v1/models?limit=1", headers);
  out.push(item("kind", "Schluesselart", "info", "Normaler API-Schluessel (persoenliche Verbindung)."));
  if (r.status === 200) out.push(item("token", "Schluessel gueltig", "pass", "Der Schluessel funktioniert (Modelle lassen sich lesen)."));
  else if (r.status === 401 || r.status === 403) out.push(item("token", "Schluessel gueltig", "fail", `Anthropic lehnt den Schluessel ab (${httpFail(r.status)}). Er ist ungueltig, deaktiviert oder abgelaufen. Neu verbinden.`));
  else if (r.status === 429) out.push(item("token", "Schluessel gueltig", "warn", "Anthropic begrenzt die Anfragen (HTTP 429). Spaeter erneut pruefen."));
  else out.push(item("token", "Schluessel gueltig", "fail", `Unerwartete Antwort (${httpFail(r.status)})`));
  out.push(item("workspaces", "Workspaces", "info", "Workspaces auflisten braucht eine Team-Organisation mit Admin-Key. Mit dem normalen Schluessel gilt der Default-Workspace."));
  out.push(item("deactivate", "Schluessel deaktivieren", "info", "Schluessel ueber die API deaktivieren braucht eine Team-Organisation mit Admin-Key. Mit dem normalen Schluessel geschieht das im Browser."));
  return out;
}

/**
 * Cloud access policy token of Grafana Cloud: `GET https://grafana.com/api/v1/accesspolicies?region=us`. The endpoint and its answers
 * are from memory of the Cloud API (not verified live). 200 = works, 401 = rejected; 403 means the token authenticated but its
 * scopes do not allow listing policies, which says nothing against it; other answers cannot be told apart from a wrong endpoint.
 */
async function checkGrafanaCloud(rt: Runtime, token: string): Promise<ConnectionCheckItem[]> {
  const out: ConnectionCheckItem[] = [];
  if (!token.startsWith("glc_")) out.push(item("prefix", "Tokenart", "fail", "Das ist kein Grafana-Cloud-Access-Policy-Token (es beginnt mit glc_). Stack-Tokens (glsa_) gehoeren zur Verbindung Grafana."));
  const r = await get(rt, token, `${GRAFANA_COM_ROOT}/v1/accesspolicies?region=us`);
  if (r.status === 200) out.push(item("token", "Token gueltig", "pass", "Zugriffsrichtlinien lassen sich lesen."));
  else if (r.status === 401) out.push(item("token", "Token gueltig", "fail", "Grafana Cloud lehnt den Token ab (HTTP 401). Er ist ungueltig, abgelaufen oder widerrufen. Neu verbinden."));
  else if (r.status === 403) out.push(item("token", "Token gueltig", "info", "Der Token ist gueltig, darf aber keine Zugriffsrichtlinien lesen (HTTP 403)."));
  else if (r.status === 429) out.push(item("token", "Token gueltig", "warn", "Grafana Cloud begrenzt die Anfragen (HTTP 429). Spaeter erneut pruefen."));
  else out.push(item("token", "Token gueltig", "info", `Mit dieser Abfrage nicht pruefbar (${httpFail(r.status)}).`));
  return out;
}

// ---------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------

function githubProblem(err: unknown, token: string, what: string): ConnectionCheckItem {
  if (err instanceof GitHubError) {
    if (err.status === 401) return item(what, "", "fail", "GitHub lehnt den Token ab (HTTP 401). Neu verbinden.");
    if (err.status === 403 && /not accessible by (personal access )?token|not accessible by integration/i.test(err.message)) {
      return item(what, "", "fail", "Dem Token fehlt ein Recht (Resource not accessible by personal access token). Noetig: Secrets und Environments jeweils Read and write, dazu Variables (HTTP 403).");
    }
    if (err.status === 403) return item(what, "", "fail", `GitHub verweigert den Zugriff (HTTP 403): ${safeText(err.message, tk(token))}`);
    if (err.status === 404) return item(what, "", "fail", "Nicht gefunden oder nicht freigegeben (HTTP 404). Das Repository oder Environment muss existieren und dem Token freigegeben sein.");
    return item(what, "", "fail", `GitHub meldet HTTP ${err.status}`);
  }
  if (err instanceof NotConnectedError) return item(what, "", "fail", "Nicht verbunden");
  return item(what, "", "fail", `Anfrage fehlgeschlagen: ${safeText(err instanceof Error ? err.message : "Fehler", tk(token))}`);
}

const where = (t: GitHubTarget): string => (t.scope === "environment" ? `${t.repo}/${t.environment}` : t.scope === "organization" ? `Organisation ${t.owner}` : t.repo);

async function checkGitHub(rt: Runtime, opts: ConnectionCheckOptions, now: Date): Promise<ConnectionCheckResult> {
  const checks: ConnectionCheckItem[] = [];
  let expires: string | null | undefined;
  let scopes: string[] | undefined;
  const pat = rt.config.github.auth.type === "pat";
  let token = "";
  if (pat) {
    token = (await rt.connections.token("github")).reveal();
    const r = await get(rt, token, "https://api.github.com/user", { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" });
    if (r.status === 200) {
      const login = rec(r.json)["login"];
      checks.push(item("login", "Anmeldung", "pass", typeof login === "string" ? `Angemeldet als ${safeText(login, tk(token))}` : "Angemeldet"));
      const day = toDay(r.headers.get("github-authentication-token-expiration"));
      if (day) {
        expires = day;
        checks.push(expiryItem(day, now));
      } else {
        expires = null;
        checks.push(item("expiry", "Ablauf", "warn", "GitHub nennt keinen Ablauf: Der Token laeuft nie ab. Empfohlen: 90 Tage."));
      }
      const sc = r.headers.get("x-oauth-scopes");
      if (sc) scopes = sc.split(",").map((s) => s.trim()).filter(Boolean);
    } else if (r.status === 401) {
      checks.push(item("login", "Anmeldung", "fail", "GitHub lehnt den Token ab (HTTP 401): ungueltig oder abgelaufen. Neu verbinden."));
    } else {
      checks.push(item("login", "Anmeldung", "fail", `Unerwartete Antwort (${httpFail(r.status)})`));
    }
  } else {
    checks.push(item("login", "Anmeldung", "info", "Die Anmeldung laeuft ueber eine GitHub App: kein Benutzer-Test."));
  }

  const loginFailed = checks.some((c) => c.id === "login" && c.status === "fail");
  const all = listWriteTargets(rt).slice(0, MAX_TARGETS);
  if (!loginFailed) {
    for (const t of all) {
      const target = placeToTarget(rt.owner, { repo: t.repo, scope: t.scope, ...(t.environment ? { environment: t.environment } : {}) });
      const label = `Ziel ${where(target)}`;
      try {
        await rt.github.publicKey(target);
        checks.push(item(`target:${t.id}`, label, "pass", "Public Key lesbar: Secrets koennen hier abgelegt werden."));
      } catch (err) {
        const p = githubProblem(err, token, `target:${t.id}`);
        checks.push({ ...p, label });
      }
    }
    if (all.length === 0) checks.push(item("targets", "Ziele", "info", "Im Inventar ist noch kein Ziel eingetragen."));
  }

  // Optional: Contents: Read, damit der Vergleich Workflow-Dateien lesen kann. Fehlt es, ist das nur ein Hinweis.
  if (!loginFailed && all[0]) {
    try {
      await rt.github.listWorkflowFiles(rt.owner, all[0].repo);
      checks.push(item("contents", "Workflow-Dateien (optional)", "pass", "Contents ist lesbar: Der Vergleich kann zeigen, was Workflows brauchen."));
    } catch (err) {
      if (err instanceof GitHubError && (err.status === 403 || err.status === 401)) {
        checks.push(item("contents", "Workflow-Dateien (optional)", "info", "Dem Token fehlt Contents: Read (optional). Ohne das liest der Vergleich keine Workflow-Dateien aus GitHub; lokal verknuepfte Repositories gehen trotzdem."));
      } else if (!(err instanceof GitHubError && err.status === 404)) {
        checks.push(item("contents", "Workflow-Dateien (optional)", "info", "Workflow-Dateien konnten nicht geprueft werden."));
      }
    }
  }

  if (opts.deep && !loginFailed) {
    const wanted = opts.targets ?? [];
    if (wanted.length === 0) checks.push(item("write", "Schreibtest", "info", "Kein Ziel ausgewaehlt: nichts geschrieben."));
    for (const id of wanted) {
      const t = all.find((x) => x.id === id);
      if (!t) {
        checks.push(item(`write:${id}`, "Schreibtest", "warn", "Dieses Ziel kommt im Inventar nicht vor: uebersprungen."));
        continue;
      }
      const target = placeToTarget(rt.owner, { repo: t.repo, scope: t.scope, ...(t.environment ? { environment: t.environment } : {}) });
      checks.push(...(await writeProbe(rt, target, t.id, token)));
    }
  }
  return { id: "github", ok: !checks.some((c) => c.status === "fail"), checks, ...(expires !== undefined ? { expires } : {}), ...(scopes ? { scopes } : {}) };
}

/** Legt ein Probe-Secret und eine Probe-Variable an und loescht beide sofort. Bestehende Eintraege gleichen Namens bleiben unberuehrt. */
async function writeProbe(rt: Runtime, target: GitHubTarget, id: string, token: string): Promise<ConnectionCheckItem[]> {
  const out: ConnectionCheckItem[] = [];
  const place = where(target);
  // Secret
  const sid = `write-secret:${id}`;
  const slabel = `Schreibtest Secret in ${place}`;
  try {
    assertCanSeal(rt); // a runtime that cannot seal makes no request for this probe
    const existing = (await rt.github.listSecrets(target)).some((s) => s.name === WRITE_PROBE_SECRET);
    if (existing) {
      out.push(item(sid, slabel, "warn", `Ein Secret ${WRITE_PROBE_SECRET} existiert schon: nichts geschrieben, bitte von Hand loeschen.`));
    } else {
      const { keyId, key } = await rt.github.publicKey(target);
      await rt.github.putEncrypted(target, WRITE_PROBE_SECRET, await rt.github.seal(key, "probe"), keyId);
      try {
        await rt.github.deleteSecret(target, WRITE_PROBE_SECRET);
        out.push(item(sid, slabel, "pass", "Anlegen und Loeschen eines Probe-Secrets hat funktioniert."));
      } catch (err) {
        out.push(item(sid, slabel, "fail", `Das Probe-Secret ${WRITE_PROBE_SECRET} wurde angelegt, konnte aber nicht geloescht werden: ${safeText(err instanceof Error ? err.message : "Fehler", tk(token))}. Bitte von Hand loeschen.`));
      }
    }
  } catch (err) {
    out.push({ ...githubProblem(err, token, sid), label: slabel });
  }
  // Variable
  const vid = `write-variable:${id}`;
  const vlabel = `Schreibtest Variable in ${place}`;
  try {
    const existing = (await rt.github.listVariables(target)).some((v) => v.name === WRITE_PROBE_VARIABLE);
    if (existing) {
      out.push(item(vid, vlabel, "warn", `Eine Variable ${WRITE_PROBE_VARIABLE} existiert schon: nichts geschrieben, bitte von Hand loeschen.`));
    } else {
      await rt.github.putVariable(target, WRITE_PROBE_VARIABLE, "probe");
      try {
        await rt.github.deleteVariable(target, WRITE_PROBE_VARIABLE);
        out.push(item(vid, vlabel, "pass", "Anlegen und Loeschen einer Probe-Variable hat funktioniert."));
      } catch (err) {
        out.push(item(vid, vlabel, "fail", `Die Probe-Variable ${WRITE_PROBE_VARIABLE} wurde angelegt, konnte aber nicht geloescht werden: ${safeText(err instanceof Error ? err.message : "Fehler", tk(token))}. Bitte von Hand loeschen.`));
      }
    }
  } catch (err) {
    out.push({ ...githubProblem(err, token, vid), label: vlabel });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Einstieg
// ---------------------------------------------------------------------------

// The list lives in `known-connections.ts` (portable); this module keeps exporting it under the same name.
export { KNOWN_CONNECTIONS };
const KNOWN = KNOWN_CONNECTIONS;

/**
 * Prueft eine Verbindung mit rein lesenden Aufrufen. Nur GitHub schreibt, und nur mit `deep` und nur in die gewaehlten Ziele.
 * Liefert Befunde, nie einen Token-Wert.
 */
export async function checkConnection(rt: Runtime, id: string, options: ConnectionCheckOptions = {}, now: Date = new Date()): Promise<ConnectionCheckResult> {
  if (!KNOWN.has(id) && !parseStripeConnectionId(id) && !rt.providers.list().some((p) => p.connection === id)) throw new InventoryError(`Unbekannte Verbindung: ${id}`);
  if (id === "grafana") {
    const st = await rt.connections.status(id);
    if (!st.connected) return { id, ok: false, checks: [item("connected", "Verbunden", "fail", "Nicht verbunden")] };
    return { id, ok: true, checks: [item("token", "Token", "info", "Nicht pruefbar ohne Stack-Adresse. Der Token wird beim Ausstellen geprueft.")] };
  }
  if (id === "github-app-key") {
    const st = await githubAppKeyStatus(rt, id);
    if (!st.connected) return { id, ok: false, checks: [item("connected", "Verbunden", "fail", "Nicht verbunden")] };
    return { id, ok: true, checks: [item("token", "Schluessel", "info", "Der App-Schluessel wird beim ersten Zugriff geprueft: Test ueber die Verbindung GitHub.")] };
  }
  if (id === "team-sync") {
    if (!rt.config.teamSync) {
      const st = await rt.connections.status(id);
      const gh = await rt.connections.status("github");
      return { id, ok: st.connected || gh.connected, checks: [item("token", "Token", "info", "Team-Sync ist noch nicht eingerichtet (teamSync in der Konfiguration). Ohne eigenes Token wird die GitHub-Integration verwendet.")] };
    }
    try {
      const { checkTeamSyncAccess } = await import("./team-sync.js");
      const checks = (await checkTeamSyncAccess(rt, { deep: options.deep === true })).map((c) => item(c.id, c.label, c.status as CheckStatus, c.detail));
      return { id, ok: !checks.some((c) => c.status === "fail"), checks };
    } catch (err) {
      return { id, ok: false, checks: [item("repo", "Team-Repository", "fail", (err as Error).message)] };
    }
  }
  const connectedId = id === "github" ? "github" : id;
  const st = await rt.connections.status(connectedId);
  if (!st.connected) return { id, ok: false, checks: [item("connected", "Verbunden", "fail", "Nicht verbunden")] };
  try {
    if (id === "github") return await checkGitHub(rt, options, now);
    if (id === "google") return await checkGoogle(rt, id);
    const token = (await rt.connections.token(id)).reveal();
    if (id === "cloudflare" || id === "cloudflare-turnstile") return await checkCloudflare(rt, id, token, now);
    let checks: ConnectionCheckItem[];
    if (id === "supabase") checks = await checkSupabase(rt, token);
    else if (id === "stripe" || id === "stripe-test" || id === "stripe-live" || parseStripeConnectionId(id)) checks = await checkStripe(rt, id, token);
    else if (id === "resend") checks = await checkResend(rt, token);
    else if (id === "revenuecat" || id === "revenuecat-write") checks = await checkRevenueCat(rt, token);
    else if (id === "openai") checks = await checkOpenai(rt, token);
    else if (id === "grafana-cloud") checks = await checkGrafanaCloud(rt, token);
    else if (id === "anthropic") checks = await checkAnthropic(rt, token);
    else checks = [item("token", "Token", "info", "Fuer diese Verbindung gibt es keinen Test.")];
    return { id, ok: !checks.some((c) => c.status === "fail"), checks };
  } catch (err) {
    if (err instanceof NotConnectedError) return { id, ok: false, checks: [item("connected", "Verbunden", "fail", "Nicht verbunden")] };
    if (err instanceof CheckFetchError) return { id, ok: false, checks: [item("request", "Anfrage", "fail", err.message)] };
    if (err instanceof GitHubError) return { id, ok: false, checks: [{ ...githubProblem(err, "", "request"), label: "Anfrage" }] };
    throw err;
  }
}
