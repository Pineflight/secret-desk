import { IssuedButFailedError, SecretValue, type Check, type DiscoverContext, type DiscoveredOption, type ParamSpec, type PreflightContext, type PreflightFinding, type PreflightResult, type Provider, type VerifyContext } from "@secret-desk/core/portable";
import { asList, getJson, readFailure, str, unknownKind } from "./discover.js";
import { check, isRecord, probeWithConnection, sameSet, step, strings } from "./checks.js";
import { acceptedButUnusable, badResponse, callWithToken, JSON_HEADERS, optionalString, ProviderError, requireString, requireStringArray, revokeIdempotent, seg } from "./http.js";

const API = "https://api.resend.com/api-keys";
const ID = "resend-api-key";
const DOMAINS = "https://api.resend.com/domains";
const WEBHOOKS = "https://api.resend.com/webhooks";
const WEBHOOK_ID = "resend-webhook-secret";

const specs: ParamSpec[] = [
  {
    key: "permission",
    label: "Berechtigung",
    labelEn: "Permission",
    type: "enum",
    required: false,
    defaultValue: "sending_access",
    help: "sending_access darf nur senden und gilt fuer genau eine Domain, full_access fuer das ganze Konto.",
    helpEn: "sending_access may only send and applies to exactly one domain, full_access to the whole account.",
    options: [
      { value: "sending_access", label: "Nur senden (eine Domain)", labelEn: "Sending only (one domain)" },
      { value: "full_access", label: "Voller Zugriff (ganzes Konto)", labelEn: "Full access (whole account)" },
    ],
  },
  {
    key: "domainId",
    label: "Domain",
    labelEn: "Domain",
    type: "string",
    required: false,
    requiredWhen: { key: "permission", equals: "sending_access" },
    help: "Domain, fuer die der Schluessel senden darf. Pflicht bei sending_access, entfaellt bei full_access.",
    helpEn: "Domain the key may send for. Required for sending_access, not used for full_access.",
    discover: "resend.domain",
  },
];

async function listDomains(ctx: Pick<DiscoverContext, "connections" | "fetch">): Promise<(DiscoveredOption & { status?: string; name: string })[]> {
  const r = await getJson<unknown>(ID, ctx, "resend", DOMAINS);
  return asList(r, "data").flatMap((d) => {
    const id = str(d["id"]);
    const name = str(d["name"]);
    return id && name ? [{ value: id, label: name, name, ...(str(d["status"]) ? { status: str(d["status"])! } : {}), detail: `${str(d["status"]) ?? "unbekannt"}, ${id}` }] : [];
  });
}

async function preflightResend(ctx: PreflightContext): Promise<PreflightResult> {
  const permission = ctx.params["permission"] ?? "sending_access";
  if (permission === "full_access") return { resource: "Key mit vollem Zugriff (alle Domains)", findings: [{ id: "permission", level: "warn", label: "Voller Zugriff: der Schluessel gilt fuer das ganze Konto" }] };
  const domainId = String(ctx.params["domainId"]);
  const findings: PreflightFinding[] = [];
  let resource: string | null = `Key nur fuer Domain ${domainId}`;
  try {
    const domains = await listDomains(ctx);
    const hit = domains.find((d) => d.value === domainId);
    if (hit) {
      resource = `Key nur fuer Domain ${hit.name}`;
      findings.push({ id: "domain", level: "ok", label: `Die Domain ${hit.name} existiert im verbundenen Konto` });
      if (hit.status !== "verified") findings.push({ id: "verified", level: "warn", label: `Die Domain ${hit.name} ist nicht verifiziert (Status ${hit.status ?? "unbekannt"}): Senden schlaegt fehl, bis die DNS-Eintraege stimmen` });
    } else if (domains.length > 0) findings.push({ id: "domain", level: "fail", label: `Die Domain ${domainId} existiert im verbundenen Konto nicht`, detail: `Verfuegbar: ${domains.map((d) => d.name).join(", ")}` });
    else findings.push({ id: "domain", level: "warn", label: "Die Verbindung liefert keine Domains: Zuordnung nicht pruefbar" });
  } catch (err) {
    if (err instanceof Error && err.name === "NotConnectedError") throw err;
    findings.push(readFailure(err, "Domains"));
  }
  return { resource, findings };
}

/** One page of a list: status code and the decoded answer. */
interface Page {
  status: number;
  json: unknown;
}

/**
 * Reads a paged list of the provider (keys, endpoints): up to 20 pages of 100, continued with `after`.
 * `done` stops early once the rows read so far answer the question. The list is undefined when a page is no list or not a success.
 */
async function readPaged(base: string, fetchPage: (url: string) => Promise<Page>, done: (rows: Record<string, unknown>[]) => boolean): Promise<{ status: number; list: Record<string, unknown>[] | undefined }> {
  const pageOf = (json: unknown) => (isRecord(json) && Array.isArray(json["data"]) ? json["data"].filter(isRecord) : undefined);
  let r = await fetchPage(`${base}?limit=100`);
  let list = pageOf(r.json);
  for (let page = 1; page < 20 && list && list.length > 0 && isRecord(r.json) && r.json["has_more"] === true && !done(list); page += 1) {
    r = await fetchPage(`${base}?limit=100&after=${seg(String(list[list.length - 1]!["id"]))}`);
    const next = pageOf(r.json);
    if (!next || r.status < 200 || r.status >= 300) return { status: r.status, list: undefined };
    list = [...list, ...next];
  }
  return { status: r.status, list };
}

/** Die Liste der Schluessel: alle Seiten lesen, sonst fehlt ein aelterer Schluessel scheinbar. */
function readKeyList(ctx: VerifyContext): Promise<{ status: number; list: Record<string, unknown>[] | undefined }> {
  return readPaged(API, (url) => probeWithConnection(ID, ctx, "resend", url), (rows) => rows.some((k) => String(k["id"]) === ctx.externalId));
}

export const resendProvider: Provider = {
  id: ID,
  label: "Resend API-Key",
  kind: "automatic",
  connection: "resend",
  params: specs,
  async discover(kind: string, ctx: DiscoverContext) {
    if (kind !== "resend.domain") return unknownKind(kind);
    return listDomains(ctx);
  },
  preflight: preflightResend,
  async issue(ctx) {
    const permission = ctx.params["permission"] ?? "sending_access";
    if (permission !== "sending_access" && permission !== "full_access") {
      throw new ProviderError(ID, null, 'Parameter "permission" muss "sending_access" oder "full_access" sein');
    }
    const domainId = optionalString(ID, ctx.params, "domainId");
    const res = await callWithToken<{ id?: string; token?: string }>(ID, ctx, "resend", API, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ name: ctx.label, permission, ...(domainId ? { domain_id: domainId } : {}) }),
    });
    if (!res || typeof res.token !== "string" || typeof res.id !== "string") throw badResponse(ID);
    return { value: new SecretValue(res.token), externalId: res.id, expiresAt: null };
  },
  verify(ctx) {
    return step(ctx, "exists", "Schluessel beim Anbieter", async () => {
      const { status, list } = await readKeyList(ctx);
      if (!list || status < 200 || status >= 300) return [check("exists", "Schluessel beim Anbieter", "warn", { actual: `HTTP ${status}`, detail: "Liste der Schluessel nicht lesbar" })];
      const entry = list.find((k) => String(k["id"]) === ctx.externalId);
      if (!ctx.externalId || !entry) return [check("exists", "Schluessel beim Anbieter", "fail", { expected: ctx.externalId ?? "Kennung", actual: "nicht in der Liste" })];
      const out: Check[] = [check("exists", "Schluessel beim Anbieter", "pass", { actual: `Kennung ${ctx.externalId}` })];
      const want = ctx.params["permission"] ?? "sending_access";
      const have = entry["permission"];
      if (typeof have === "string") out.push(check("permission", "Berechtigung", have === want ? "pass" : "fail", { expected: String(want), actual: have }));
      else out.push(check("permission", "Berechtigung", "info", { expected: String(want), detail: "Die Liste weist die Berechtigung nicht aus, bitte im Dashboard ansehen" }));
      return out;
    });
  },
  reviewChecklist(secret) {
    const perm = secret.params["permission"] ?? "sending_access";
    const domain = typeof secret.params["domainId"] === "string" ? secret.params["domainId"] : undefined;
    return [
      `Berechtigung ist ${String(perm)}`,
      domain ? `Der Schluessel ist auf die Domain ${domain} beschraenkt` : "Der Schluessel gilt fuer die vorgesehene Domain",
      "Der Name beim Anbieter traegt das heutige Datum",
    ];
  },
  async revoke(ctx) {
    await revokeIdempotent(() => callWithToken(ID, ctx, "resend", `${API}/${seg(ctx.externalId)}`, { method: "DELETE" }));
  },
};

const webhookSpecs: ParamSpec[] = [
  { key: "url", label: "Endpunkt-Adresse", labelEn: "Endpoint URL", type: "url", required: true, help: "https-Adresse, an die Resend die Ereignisse sendet.", helpEn: "https address Resend sends the events to." },
  { key: "events", label: "Ereignisse", labelEn: "Events", type: "stringList", required: true, help: "Abonnierte Ereignisse, zum Beispiel email.sent.", helpEn: "Subscribed events, for example email.sent." },
];

/** Address in the URL parser's form (trimmed, lower-case host), so both sides of a comparison are written alike. */
function addressOf(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = value.trim();
  try {
    return new URL(text).href;
  } catch {
    return text;
  }
}

/** Origin only (scheme, host, port) for messages: path and query can carry secrets. */
function originOf(value: unknown): string {
  try {
    return new URL(String(value)).origin;
  } catch {
    return "(Adresse nicht lesbar)";
  }
}

/** Reads the endpoint list: stops at the wanted endpoint (verify), or reads every page when `done` never says so (preflight). */
function readWebhookList(ctx: VerifyContext, done: (rows: Record<string, unknown>[]) => boolean) {
  return readPaged(WEBHOOKS, (url) => probeWithConnection(WEBHOOK_ID, ctx, "resend", url), done);
}

export const resendWebhookProvider: Provider = {
  id: WEBHOOK_ID,
  label: "Resend Webhook-Secret",
  kind: "automatic",
  connection: "resend",
  params: webhookSpecs,
  async preflight(ctx: PreflightContext): Promise<PreflightResult> {
    const address = addressOf(ctx.params["url"]);
    const findings: PreflightFinding[] = [];
    try {
      // Read every page: otherwise an endpoint with the same address on a later page would be missed.
      const page = (url: string) => getJson<unknown>(WEBHOOK_ID, ctx, "resend", url).then((json) => {
        if (json === undefined) throw badResponse(WEBHOOK_ID);
        return { status: 200, json };
      });
      const { list } = await readPaged(WEBHOOKS, page, () => false);
      if (!list) throw badResponse(WEBHOOK_ID);
      const sameAddress = list.filter((w) => addressOf(w["endpoint"]) === address);
      const foreign = sameAddress.find((w) => String(w["id"]) !== ctx.secret.externalId);
      const own = sameAddress.find((w) => String(w["id"]) === ctx.secret.externalId);
      if (foreign) {
        findings.push({ id: "endpoint", level: "fail", label: `Ein fremder Endpunkt mit dieser Adresse existiert schon (Kennung ${String(foreign["id"])})`, detail: "Im Resend-Dashboard loeschen, bevor ein neues Signaturgeheimnis fuer dieselbe Adresse entsteht" });
      } else if (own) {
        // A renewal: the entry's own endpoint. A plan with one endpoint refuses the new one and changes nothing.
        findings.push({ id: "endpoint", level: "warn", label: `Der Endpunkt mit dieser Adresse ist der des Eintrags (Kennung ${String(own["id"])}): eine Erneuerung legt einen zweiten an`, detail: "Erlaubt der Tarif nur einen Endpunkt, weist der Anbieter das ab und aendert nichts. Dann den alten Endpunkt zuerst im Resend-Dashboard loeschen." });
      } else if (list.length > 0) {
        // Only origin and id: the path and the query can carry secrets.
        const shown = list.slice(0, 5).map((w) => `${String(w["id"])} ${originOf(w["endpoint"])}`);
        const rest = list.length - shown.length;
        findings.push({ id: "endpoint", level: "warn", label: `Im Konto gibt es schon ${list.length} anderen Endpunkt(e): ein Tarif erlaubt eventuell nur einen Endpunkt`, detail: [shown.join(", "), rest > 0 ? `und ${rest} weitere` : ""].filter(Boolean).join(", ") });
      } else {
        findings.push({ id: "endpoint", level: "ok", label: "Im Konto gibt es noch keinen Endpunkt" });
      }
    } catch (err) {
      if (err instanceof Error && err.name === "NotConnectedError") throw err;
      findings.push(readFailure(err, "Webhooks"));
    }
    return { resource: address, findings };
  },
  async issue(ctx) {
    const url = requireString(WEBHOOK_ID, ctx.params, "url");
    const events = requireStringArray(WEBHOOK_ID, ctx.params, "events");
    let res: { id?: unknown; signing_secret?: unknown } | undefined;
    try {
      res = await callWithToken<{ id?: unknown; signing_secret?: unknown }>(WEBHOOK_ID, ctx, "resend", WEBHOOKS, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ endpoint: url, events }),
      });
    } catch (err) {
      // An answer with success status that cannot be read: the endpoint may exist now.
      throw acceptedButUnusable(WEBHOOK_ID, err, { replacedOld: false });
    }
    const id = typeof res?.id === "string" && res.id !== "" ? res.id : undefined;
    const signingSecret = typeof res?.signing_secret === "string" && res.signing_secret !== "" ? res.signing_secret : undefined;
    if (id === undefined || signingSecret === undefined) {
      throw new IssuedButFailedError(new ProviderError(WEBHOOK_ID, null, "Antwort ohne Kennung oder Signaturgeheimnis: der Endpunkt besteht beim Anbieter eventuell, im Resend-Dashboard pruefen und loeschen").message, { externalId: id, replacedOld: false });
    }
    return { value: new SecretValue(signingSecret), externalId: id, expiresAt: null };
  },
  verify(ctx) {
    return step(ctx, "status", "Endpunkt beim Anbieter", async () => {
      const { status, list } = await readWebhookList(ctx, (rows) => rows.some((w) => String(w["id"]) === ctx.externalId));
      if (!list || status < 200 || status >= 300) return [check("status", "Endpunkt beim Anbieter", "warn", { actual: `HTTP ${status}`, detail: "Liste der Endpunkte nicht lesbar" })];
      const entry = list.find((w) => String(w["id"]) === ctx.externalId);
      if (!ctx.externalId || !entry) return [check("status", "Endpunkt beim Anbieter", "fail", { expected: ctx.externalId ?? "Kennung", actual: "nicht in der Liste" })];
      const out: Check[] = [];
      out.push(check("status", "Endpunkt ist aktiv", entry["status"] === "enabled" ? "pass" : "fail", { expected: "enabled", actual: String(entry["status"] ?? "unbekannt") }));
      const wantUrl = addressOf(ctx.params["url"]);
      if (wantUrl) out.push(check("url", "Endpunkt-URL", addressOf(entry["endpoint"]) === wantUrl ? "pass" : "fail", { expected: wantUrl, actual: typeof entry["endpoint"] === "string" ? entry["endpoint"] : "unbekannt" }));
      const wantEvents = strings(ctx.params["events"]);
      const haveEvents = strings(entry["events"]);
      if (wantEvents && haveEvents) {
        const { missing, extra } = sameSet(haveEvents, wantEvents);
        const parts = [extra.length ? `Zusaetzlich: ${extra.join(", ")}` : "", missing.length ? `Fehlt: ${missing.join(", ")}` : ""].filter(Boolean);
        out.push(check("events", "Ereignisse", parts.length ? "fail" : "pass", { expected: [...wantEvents].sort().join(", "), actual: [...haveEvents].sort().join(", "), ...(parts.length ? { detail: parts.join("; ") } : {}) }));
      } else {
        out.push(check("events", "Ereignisse", "warn", { detail: "Ereignisliste fehlt in Parametern oder Antwort" }));
      }
      return out;
    });
  },
  reviewChecklist(secret) {
    const url = typeof secret.params["url"] === "string" ? secret.params["url"] : undefined;
    return [
      url ? `Die Endpunkt-Adresse ist ${url}` : "Die Endpunkt-Adresse stimmt mit dem Dienst ueberein",
      "Die abonnierten Ereignisse sind genau die, die der Dienst verarbeitet",
      "Der Endpunkt ist aktiv (Status enabled)",
    ];
  },
  async revoke(ctx) {
    await revokeIdempotent(() => callWithToken(WEBHOOK_ID, ctx, "resend", `${WEBHOOKS}/${seg(ctx.externalId)}`, { method: "DELETE" }));
  },
};

export const resendProviders: Provider[] = [resendProvider, resendWebhookProvider];
