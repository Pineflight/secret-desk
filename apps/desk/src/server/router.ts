import { resolve } from "node:path";
import { userInfo } from "node:os";
import {
  EnvExportError,
  EvidenceError,
  GitHubError,
  InventoryConflictError,
  InventoryError,
  SignInFormMissingError,
  IssuanceError,
  NotConnectedError,
  ParamsInvalidError,
  PreflightError,
  RotationError,
  SyncError,
  StageError,
  TEAM_SYNC_CONNECTION,
  VaultUnavailableError,
  TeamBundleError,
  TeamSyncError,
  VariableError,
  VariableAgentPatchSchema,
  VariablePatchSchema,
  deleteConnectionLabel,
  mergeTeamBundle,
  parseInput,
  parseTeamBundle,
  type Stage,
  type StatusLevel,
} from "@secret-desk/core";
import {
  AutomationError,
  FULL_AGENT_SCOPE,
  applyKillSwitch,
  entryStagesOf,
  gateLegacyRoute,
  isLegacyScope,
  LEGACY_PRINCIPAL_ID,
  RunInProgressError,
  agentAuditLog,
  agentEvidence,
  agentsDisabled,
  applyVariableAs,
  cancelRun,
  confirmReview,
  describeAgentPolicy,
  executeApproval,
  getAgentApproval,
  listPendingApprovals,
  planRun,
  rejectReview,
  renew,
  revealApprovalCode,
  revoke,
  runStatus,
  sanitizeAgentLabel,
  startRun,
  syncToGitHub,
  teamPull,
  teamPush,
  writeTargets,
  authorize,
  LiveCheckBusyError,
  IssuanceGoneError,
  IssuanceWrittenError,
  PolicyError,
  checkConnection,
  getConnectionResources,
  getProviderParams,
  getProviderResources,
  getSecretParams,
  listVariableSources,
  loadVariableFromSource,
  preflightSecret,
  previewVariableSource,
  putConnectionDefaults,
  getResourceMap,
  putResourceMap,
  deleteResourceMap,
  putSecretParams,
  suggestAllParams,
  suggestAllVariables,
  listWriteTargets,
  tokenPrefixProblem,
  cancelGoogleConnect,
  finishGoogleConnect,
  startGoogleConnect,
  cancelAutomationRun,
  cancelFacade,
  cancelTeamToken,
  checkFacadeSession,
  checkTeamTokenSession,
  dismissTeamTokenRevocation,
  getTeamTokenInfo,
  retireTeamToken,
  startTeamToken,
  submitTeamTokenAccess,
  submitTeamTokenCode,
  submitTeamTokenConfirm,
  submitTeamTokenCredentials,
  cancelRecipeSignIn,
  checkRecipeSession,
  getRecipeSignInState,
  getFacadeState,
  listFacades,
  startFacadeConnect,
  startFacadeSignIn,
  startRecipeSignIn,
  submitFacadeAccess,
  submitFacadeCode,
  submitFacadeConfirm,
  submitRecipeCode,
  submitRecipeConfirm,
  getAutomation,
  getAutomationRun,
  getLiveCheck,
  startLiveCheck,
  translateDeep,
  addEnvEntry,
  addEnvTemplate,
  addManualProvider,
  addSecret,
  addVariable,
  adoptVariableFromGitHub,
  applyNormalizationChanges,
  getNormalizationPlan,
  attachEvidence,
  compareStages,
  confirmIssuance,
  evidenceSvg,
  exportEnv,
  exportEnvContent,
  getApproval,
  getEvidence,
  getIssuance,
  getSecret,
  getVariable,
  inspectVariableLive,
  listApprovals,
  listConnections,
  listEvidence,
  listIssuances,
  listProviders,
  listVendors,
  listRepos,
  getSettings,
  listStages,
  listSecrets,
  listVariables,
  overview,
  planGitHubSync,
  runGitHubSync,
  readAttachment,
  rejectIssuance,
  removeLink,
  renameInventoryRepo,
  removeVariable,
  requestApplyVariable,
  requestIssuance,
  resolveApproval,
  scanLocal,
  setLink,
  setStages,
  submitManualValue,
  teamExport,
  readAbout,
  applyTeamSync,
  checkTeamSync,
  dismissTeamSetup,
  planTeamPush,
  previewTeamText,
  pushTeamSync,
  setupTeamSync,
  teamSyncStatus,
  listTeamRepos,
  listTeamBranches,
  listTeamFiles,
  checkTeamModeAccess,
  updateSecretMeta,
  updateVariable,
  type Actor,
  type AgentTokenScope,
  type AgentTokenStore,
  type AuthorizationRequest,
  type AuthorizedAction,
  type Runtime,
} from "@secret-desk/runtime";
import { bearerMatches, checkHost, checkOrigin, type PortalSession } from "./security";

/** Standardbenutzer: SECRET_DESK_USER, sonst der Betriebssystem-Benutzer, sonst "local". */
export function defaultUser(): string {
  if (process.env.SECRET_DESK_USER) return process.env.SECRET_DESK_USER;
  try {
    return userInfo().username || "local";
  } catch {
    return "local";
  }
}

export interface RouterDeps {
  rt: Runtime;
  session: PortalSession;
  agentToken: string;
  /** Scoped agent tokens (SD-129). Absent: only the legacy token works. */
  agentTokens?: Pick<AgentTokenStore, "verify">;
  hosts: Set<string>;
}

type Body = Record<string, unknown>;
type JsonFn = (data: unknown, status?: number) => Response;
type ErrFn = (status: number, message: string) => Response;
type Ctx = { rt: Runtime; actor: Actor; req: Request; params: string[]; query: URLSearchParams; body: Body; json: JsonFn; err: ErrFn };
type Handler = (c: Ctx) => Promise<unknown> | unknown;
type Raw = (c: Ctx) => Promise<Response>;

type Subject = NonNullable<AuthorizationRequest["subject"]>;
/**
 * Asks the authorisation hook (when the runtime has one) before the handler runs. For routes whose runtime function has no
 * actor, or is synchronous. Humans only routes: the route table already refused agents, so the hook comes after that rule.
 */
const gated = (action: AuthorizedAction, subject: ((c: Ctx) => Subject) | undefined, fn: Handler): Handler => async (c) => {
  await authorize(c.rt, { actor: c.actor, action, ...(subject ? { subject: subject(c) } : {}) });
  return fn(c);
};
const idParam = (c: Ctx): string => decodeURIComponent(c.params[0]!);

const baseJson = (data: unknown, status = 200): Response => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

const stage = (q: URLSearchParams): Stage | undefined => (q.get("stage") ? (q.get("stage") as Stage) : undefined);
const str = (b: Body, k: string): string => {
  const v = b[k];
  if (typeof v !== "string" || v === "") throw new InventoryError(`Feld fehlt: ${k}`);
  return v;
};
/** Gueltigkeit des Zugangs-Tokens: ein Datum in der Zukunft oder ausdruecklich "laeuft nie ab". */
function tokenExpiry(b: Body): string | null {
  if (b["neverExpires"] === true) return null;
  const d = optStr(b, "expires");
  if (!d) throw new InventoryError("Bis wann der Token gueltig ist, muss angegeben werden (Datum oder laeuft nie ab).");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(`${d}T00:00:00Z`))) throw new InventoryError("Das Datum ist ungueltig (JJJJ-MM-TT).");
  if (d < new Date().toISOString().slice(0, 10)) throw new InventoryError("Das Datum liegt in der Vergangenheit: Der Token waere schon abgelaufen.");
  return d;
}
/** Bereits gewaehlte Parameter fuer abhaengige Entdeckungen: Query `param.<schluessel>=<wert>` (zum Beispiel param.accountId). */
function paramsFromQuery(q: URLSearchParams): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of q) if (k.startsWith("param.") && k.length > 6) out[k.slice(6)] = v;
  return out;
}
const optQ = (q: URLSearchParams, k: string): string | undefined => q.get(k) || undefined;
const queryText = (q: URLSearchParams, k: string): string => {
  const v = q.get(k);
  if (!v) throw new InventoryError(`Feld fehlt: ${k}`);
  return v;
};
/** Kommagetrennte Liste aus dem Query, ohne Leereintraege. */
const csv = (q: URLSearchParams, k: string): string[] => (q.get(k) ?? "").split(",").map((x) => x.trim()).filter(Boolean);
/** Art-Liste des Stage-Vergleichs: secret(s) und variable(s), alles andere wird ignoriert. */
function compareKinds(q: URLSearchParams): ("secret" | "variable")[] {
  const out = new Set<"secret" | "variable">();
  for (const k of csv(q, "kinds")) {
    if (k === "secret" || k === "secrets") out.add("secret");
    else if (k === "variable" || k === "variables") out.add("variable");
  }
  return [...out];
}
const optStr = (b: Body, k: string): string | undefined => (typeof b[k] === "string" ? (b[k] as string) : undefined);

/** Der Name kommt vom Agenten selbst (Kopf x-agent-name) und ist nicht verifiziert: gekuerzt und auf harmlose Zeichen beschraenkt. */
export function sanitizeAgentName(raw: string | null): string {
  const clean = (raw ?? "").replace(/[^A-Za-z0-9 ._:@/-]/g, "").replace(/\s+/g, " ").trim().slice(0, 40).trim();
  return clean || "agent";
}

/** Gemeinsame Operationen. Alle Antworten sind JSON und enthalten nie einen geheimen Wert. */
const common: [string, RegExp, Handler][] = [
  ["GET", /^overview$/, ({ rt }) => overview(rt)],
  // Cheap freshness probe for the UI: the version counts every change of the inventory content (own and external).
  ["GET", /^inventory\/version$/, ({ rt }) => ({ version: rt.inventory.version, problem: rt.inventory.problem?.persistent ? rt.inventory.problem : null })],
  ["GET", /^stages$/, ({ rt }) => listStages(rt)],
  // Vereinheitlichung: der Plan zeigt nur Namen, Stages, Anbieter und Parameter-Schluessel, nie Werte. Anwenden nur im Portal.
  ["GET", /^normalization$/, ({ rt }) => getNormalizationPlan(rt)],
  // Ueber secret-desk: Version, Lizenz, Drittlizenzen. Nur lokale Dateien, keine Werte.
  ["GET", /^about$/, () => readAbout({ rootDir: resolve(process.cwd(), "../.."), thirdPartyFile: resolve(process.cwd(), "third-party.json"), env: process.env })],
  ["GET", /^team-sync\/status$/, ({ rt }) => teamSyncStatus(rt)],
  ["GET", /^secrets$/, ({ rt, query }) => listSecrets(rt, { ...(stage(query) ? { stage: stage(query)! } : {}), ...(query.get("repo") ? { repo: query.get("repo")! } : {}), ...(query.get("product") ? { product: query.get("product")! } : {}), ...(query.get("status") ? { status: query.get("status") as StatusLevel } : {}), ...(query.get("provider") ? { provider: query.get("provider")! } : {}), ...(query.get("q") ? { q: query.get("q")! } : {}), ...(query.get("tag") ? { tag: query.get("tag")! } : {}), live: query.get("live") === "1" })],
  // Stage-Vergleich: rein lesend (auch live), nur Namen und Zustaende, Variablen-Sollwerte nur im Vergleich.
  ["GET", /^compare$/, ({ rt, query }) => compareStages(rt, { live: query.get("live") === "1", allRepos: query.get("all") === "1", workflows: query.get("workflows") === "1", compare: csv(query, "compare"), kinds: compareKinds(query), ...(query.get("repo") ? { repo: query.get("repo")! } : {}), normalizeNames: query.get("normalize") === "1" })],
  // Inventory -> GitHub: the plan only reads (names, places, reasons, never a value). Agents may read it; running it is humans only.
  ["POST", /^compare\/sync-plan$/, ({ rt, actor, body }) => planGitHubSync(rt, actor, { ...(optStr(body, "repo") ? { repo: optStr(body, "repo")! } : {}) })],
  // ?preflight=1 (nur Mensch): zusaetzlich der lesende Vorabcheck beim Anbieter in der Antwort. Angelegt wird auch bei Warnungen und Fehlbefunden.
  ["POST", /^secrets$/, async ({ rt, actor, body, query }) => {
    const created = await addSecret(rt, actor, body);
    return query.get("preflight") === "1" && actor.kind === "human" ? { ...created, preflight: await preflightSecret(rt, created.id) } : created;
  }],
  ["GET", /^secrets\/([^/]+)$/, ({ rt, params }) => getSecret(rt, params[0]!)],
  // Der Akteur bestimmt die erlaubten Felder (strikt, unbekannte Felder -> 400): Agenten nur Metadaten, Menschen alle bearbeitbaren.
  ["PATCH", /^secrets\/([^/]+)$/, ({ rt, actor, params, body }) => updateSecretMeta(rt, actor, params[0]!, body)],
  ["GET", /^dev-templates$/, ({ rt }) => rt.inventory.data.envTemplates.map((t) => ({ id: t.id, repo: t.repo, stage: t.stage, file: t.file, entries: t.entries.map((e) => ({ key: e.key, source: e.from.type, description: e.description ?? null, ...(e.from.type === "variable" ? { variable: e.from.variable } : {}), ...(e.from.type === "issue" ? { secret: e.from.secret } : {}), ...(e.from.type === "default" ? { value: e.from.value } : {}), ...(e.from.type === "prompt" ? { optional: e.from.optional } : {}), ...(e.from.type === "ref" ? { refTemplate: e.from.template, refKey: e.from.key } : {}), ...(e.from.type === "command" ? { command: e.from.command, commandKey: e.from.key, optional: e.from.optional } : {}) })) }))],
  ["GET", /^providers$/, ({ rt }) => listProviders(rt)],
  ["GET", /^vendors$/, () => listVendors()],
  ["POST", /^providers$/, ({ rt, actor, body }) => addManualProvider(rt, actor, body as never)],
  ["GET", /^connections$/, ({ rt }) => listConnections(rt)],
  ["POST", /^env-templates$/, ({ rt, actor, body }) => addEnvTemplate(rt, actor, body as never)],
  ["POST", /^env-templates\/([^/]+)\/entries$/, ({ rt, actor, params, body }) => addEnvEntry(rt, actor, params[0]!, body as never)],
  ["POST", /^renewal-requests$/, ({ rt, actor, body }) => requestIssuance(rt, actor, str(body, "secretId"), { ...(optStr(body, "reason") ? { reason: optStr(body, "reason")! } : {}), dryRun: body.dryRun === true })],
  ["GET", /^reviews$/, ({ rt }) => listIssuances(rt)],
  ["GET", /^reviews\/([^/]+)$/, ({ rt, params }) => getIssuance(rt, params[0]!)],
  ["GET", /^evidence\/([^/]+)$/, ({ rt, params }) => listEvidence(rt, params[0]!)],
  ["GET", /^evidence\/([^/]+)\/([^/]+)$/, ({ rt, params }) => getEvidence(rt, params[0]!, params[1]!)],
  ["GET", /^variables$/, ({ rt, query }) => listVariables(rt, { ...(stage(query) ? { stage: stage(query)! } : {}), ...(query.get("repo") ? { repo: query.get("repo")! } : {}), ...(query.get("product") ? { product: query.get("product")! } : {}), ...(query.get("q") ? { q: query.get("q")! } : {}), ...(query.get("tag") ? { tag: query.get("tag")! } : {}) })],
  ["POST", /^variables$/, ({ rt, actor, body }) => {
    const { acknowledgedPublic, ...entry } = body;
    return addVariable(rt, actor, entry as never, { acknowledgedPublic: acknowledgedPublic === true });
  }],
  ["GET", /^variables\/([^/]+)$/, ({ rt, params }) => getVariable(rt, params[0]!)],
  ["GET", /^variables\/([^/]+)\/status$/, ({ rt, params }) => inspectVariableLive(rt, params[0]!)],
  // Strikt: nur Sollwert und Beschreibung. stage, places, id, name sind keine Felder dieser Route (400 statt stillem Ignorieren).
  ["PATCH", /^variables\/([^/]+)$/, ({ rt, actor, params, body }) => {
    // An agent may not change the load source (`from`): its schema does not have the field.
    const { acknowledgedPublic, ...patch } = parseInput(actor.kind === "agent" ? VariableAgentPatchSchema : VariablePatchSchema, body);
    return updateVariable(rt, actor, params[0]!, patch as never, { acknowledgedPublic: acknowledgedPublic === true });
  }],
  ["POST", /^variables\/([^/]+)\/apply$/, ({ rt, actor, params, body }) => requestApplyVariable(rt, actor, params[0]!, { ...(optStr(body, "reason") ? { reason: optStr(body, "reason")! } : {}), acknowledgedPublic: body.acknowledgedPublic === true })],
  ["GET", /^approvals$/, ({ rt }) => listApprovals(rt)],
  ["GET", /^approvals\/([^/]+)$/, ({ rt, params }) => getApproval(rt, params[0]!)],
  // Agenten sehen die Liste, aber keine lokalen Pfade.
  ["GET", /^repos$/, ({ rt, actor, query }) => listRepos(rt, { live: query.get("live") === "1", includePaths: actor.kind === "human" })],
  // Content export (no file written): the caller gets the text, the portal turns it into a download.
  ["POST", /^env\/export$/, ({ rt, actor, body }) => {
    const format = optStr(body, "format") ?? "dotenv";
    const include = optStr(body, "include") ?? "variables";
    if (format !== "dotenv" && format !== "json") throw new InventoryError("format: dotenv oder json");
    if (include !== "variables" && include !== "all") throw new InventoryError("include: variables oder all");
    return exportEnvContent(rt, actor, { repo: str(body, "repo"), stage: str(body, "stage"), format, include });
  }],
  ["POST", /^env-export$/, ({ rt, actor, body }) => exportEnv(rt, actor, { repo: str(body, "repo"), ...(optStr(body, "path") ? { path: optStr(body, "path")! } : {}), ...(optStr(body, "template") ? { template: optStr(body, "template")! } : {}), ...(optStr(body, "stage") ? { stage: optStr(body, "stage") as Stage } : {}), overwrite: body.overwrite === true, ...(body.prompts && typeof body.prompts === "object" ? { prompts: body.prompts as Record<string, string> } : {}) })],
];


// ---------------------------------------------------------------------------------------------------- Agent actions v2 (SD-129)

/** Strict input: a field outside `allowed` is a 400 (never silently ignored). */
function onlyFields(b: Body, allowed: readonly string[]): void {
  const extra = Object.keys(b).filter((k) => !allowed.includes(k));
  if (extra.length > 0) throw new InventoryError(`Feld nicht erlaubt: ${extra.join(", ")}`);
}
const invalid = (k: string): InventoryError => new InventoryError(`Feld ungueltig: ${k}`);
/** A text field: absent is fine, a value that is not a non-empty string is a 400. */
function textField(b: Body, k: string): string | undefined {
  const v = b[k];
  if (v === undefined) return undefined;
  if (typeof v !== "string" || v === "") throw invalid(k);
  return v;
}
function boolField(b: Body, k: string): boolean | undefined {
  const v = b[k];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") throw invalid(k);
  return v;
}
function listField(b: Body, k: string): string[] | undefined {
  const v = b[k];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || x === "")) throw invalid(k);
  return v as string[];
}
/** A path id (percent-decoded). A malformed escape is a 400, not a crash. */
function pathId(c: Ctx, index = 0): string {
  try {
    return decodeURIComponent(c.params[index]!);
  } catch {
    throw invalid("id");
  }
}
/** The ticks of a review confirmation: required, a list of check ids. */
function ticksField(b: Body): string[] {
  const ticks = listField(b, "ticks");
  if (!ticks) throw new InventoryError("Feld fehlt: ticks");
  return ticks;
}
const required = (b: Body, k: string): string => {
  const v = textField(b, k);
  if (v === undefined) throw new InventoryError(`Feld fehlt: ${k}`);
  return v;
};
/** Optional text fields as the object the runtime options expect (absent stays absent). */
const some = <K extends string>(k: K, v: string | undefined): { [P in K]?: string } => (v === undefined ? {} : ({ [k]: v } as { [P in K]?: string }));

/** `GET audit` filter: item, agent and limit (1..500, whole number). Anything else is a 400. */
function auditFilter(q: URLSearchParams): { itemKey?: string; agentName?: string; limit?: number } {
  for (const k of q.keys()) if (k !== "item" && k !== "agent" && k !== "limit") throw new InventoryError(`Feld nicht erlaubt: ${k}`);
  const limit = q.get("limit");
  if (limit !== null && !/^\d{1,3}$/.test(limit)) throw invalid("limit");
  return { ...some("itemKey", optQ(q, "item")), ...some("agentName", optQ(q, "agent")), ...(limit !== null ? { limit: Number(limit) } : {}) };
}

/**
 * Agent actions v2: the routes only agents use, tried BEFORE `common` (so `GET approvals`, `GET evidence/:s/:r` and
 * `POST variables/:id/apply` answer the agent view). Every handler passes the actor to the runtime, which applies the policy of the
 * token (scope), the stage and the kill switch; a pending approval comes back as the result and is answered with 202.
 */
const agentOnly: [string, RegExp, Handler][] = [
  ["GET", /^policy$/, ({ rt, actor }) => describeAgentPolicy(rt, actor)],
  ["GET", /^audit$/, ({ rt, actor, query }) => agentAuditLog(rt, actor, auditFilter(query))],
  ["GET", /^approvals$/, ({ rt, actor }) => listPendingApprovals(rt, actor)],
  ["GET", /^approvals\/([^/]+)$/, (c) => getAgentApproval(c.rt, c.actor, pathId(c))],
  ["POST", /^approvals\/([^/]+)\/execute$/, (c) => {
    onlyFields(c.body, ["code"]);
    return executeApproval(c.rt, c.actor, { approvalId: pathId(c), ...some("code", textField(c.body, "code")) });
  }],
  ["POST", /^runs\/plan$/, ({ rt, actor, body }) => {
    onlyFields(body, ["secretId"]);
    return planRun(rt, actor, required(body, "secretId"));
  }],
  ["POST", /^runs$/, ({ rt, actor, body }) => {
    onlyFields(body, ["secretId", "reason"]);
    return startRun(rt, actor, required(body, "secretId"), some("reason", textField(body, "reason")));
  }],
  ["GET", /^runs\/([^/]+)$/, (c) => runStatus(c.rt, c.actor, pathId(c))],
  ["POST", /^runs\/([^/]+)\/cancel$/, (c) => {
    onlyFields(c.body, []);
    return cancelRun(c.rt, c.actor, pathId(c));
  }],
  ["POST", /^reviews\/([^/]+)\/confirm$/, (c) => {
    onlyFields(c.body, ["ticks", "note"]);
    return confirmReview(c.rt, c.actor, pathId(c), { ticks: ticksField(c.body), ...some("note", textField(c.body, "note")) });
  }],
  ["POST", /^reviews\/([^/]+)\/write-targets$/, (c) => {
    onlyFields(c.body, ["ticks", "note"]);
    return writeTargets(c.rt, c.actor, pathId(c), { ticks: ticksField(c.body), ...some("note", textField(c.body, "note")) });
  }],
  ["POST", /^reviews\/([^/]+)\/reject$/, (c) => {
    onlyFields(c.body, ["note"]);
    return rejectReview(c.rt, c.actor, pathId(c), textField(c.body, "note"));
  }],
  ["POST", /^secrets\/([^/]+)\/renew$/, (c) => {
    onlyFields(c.body, ["reason"]);
    return renew(c.rt, c.actor, pathId(c), some("reason", textField(c.body, "reason")));
  }],
  ["POST", /^secrets\/([^/]+)\/revoke$/, (c) => {
    onlyFields(c.body, ["reviewId", "note"]);
    const reviewId = required(c.body, "reviewId");
    const review = c.rt.issuances.get(reviewId);
    if (review && review.secretId !== pathId(c)) throw new InventoryError("Die Pruefung gehoert nicht zu diesem Secret.");
    return revoke(c.rt, c.actor, reviewId, textField(c.body, "note"));
  }],
  ["POST", /^variables\/([^/]+)\/apply$/, (c) => {
    onlyFields(c.body, ["reason", "acknowledgedPublic"]);
    return applyVariableAs(c.rt, c.actor, pathId(c), { ...some("reason", textField(c.body, "reason")), acknowledgedPublic: boolField(c.body, "acknowledgedPublic") === true });
  }],
  ["POST", /^sync$/, ({ rt, actor, body }) => {
    onlyFields(body, ["dryRun", "repo", "keys"]);
    const keys = listField(body, "keys");
    return syncToGitHub(rt, actor, { dryRun: boolField(body, "dryRun") === true, ...some("repo", textField(body, "repo")), ...(keys ? { keys } : {}) });
  }],
  ["POST", /^team\/pull$/, ({ rt, actor, body }) => {
    onlyFields(body, ["resolution"]);
    const resolution = textField(body, "resolution");
    if (resolution !== undefined && resolution !== "merge" && resolution !== "replace") throw invalid("resolution");
    return teamPull(rt, actor, resolution ? { resolution } : {});
  }],
  ["POST", /^team\/push$/, ({ rt, actor, body }) => {
    onlyFields(body, []);
    return teamPush(rt, actor);
  }],
  ["GET", /^evidence\/([^/]+)\/([^/]+)$/, (c) => agentEvidence(c.rt, c.actor, pathId(c, 0), pathId(c, 1))],
];

// ---------------------------------------------------------------------------------------------------- Agent access to the shared routes (SD-129)

/**
 * What an agent needs to use a route of `common`: the tool id (for the token scope, the policy and the audit log) and the stages the
 * request touches. A route of `common` that has no entry here does not exist for agents (404): no policy, no right. `own`: the handler
 * for agents asks the policy itself (it is one of the v2 operations), so the route does not check twice.
 */
interface AgentRule {
  tool: string;
  stages?: (c: Ctx) => string[];
  targets?: (c: Ctx) => string[];
  agent?: Handler;
  own?: boolean;
}

const READ_RULE: AgentRule = { tool: "read_inventory" };
/** The stages a new entry in the request body touches (its stage and the stages its places name). Nothing validated yet: only strings count. */
const bodyStages = (c: Ctx): string[] => entryStagesOf(c.rt, c.body);
/** The stages of an existing secret or variable named in the path. A name that does not exist touches nothing (the handler answers 400). */
const secretPathStages = (c: Ctx): string[] => {
  const e = c.rt.inventory.getSecret(pathId(c));
  return e ? entryStagesOf(c.rt, e, "secret") : [];
};
const variablePathStages = (c: Ctx): string[] => {
  const e = c.rt.inventory.getVariable(pathId(c));
  return e ? entryStagesOf(c.rt, e, "variable") : [];
};
const templateStages = (c: Ctx): string[] => {
  const t = c.rt.inventory.data.envTemplates.find((x) => x.id === pathId(c));
  return t ? [t.stage] : [];
};
/**
 * `env-export` touches the stage it names, or the default dev stage when it names none (that is the stage the export runs with), and
 * the stage of the template it names: all of them are checked against the token scope and the policy.
 */
const exportStages = (c: Ctx): string[] => {
  const stage = optStr(c.body, "stage") ?? c.rt.inventory.stages.find((d) => d.kind === "dev")?.id ?? "dev";
  const t = c.rt.inventory.data.envTemplates.find((x) => x.id === optStr(c.body, "template"));
  return [...new Set([stage, ...(t ? [t.stage] : [])])];
};

/** Keyed by method and route pattern (slashes unescaped). `agentLegacyRoutes` checks every route of `common` against it. */
const AGENT_RULES: Record<string, AgentRule> = {
  "GET ^overview$": READ_RULE,
  "GET ^inventory/version$": READ_RULE,
  "GET ^stages$": READ_RULE,
  "GET ^normalization$": READ_RULE,
  "GET ^about$": READ_RULE,
  "GET ^team-sync/status$": READ_RULE,
  "GET ^secrets$": READ_RULE,
  "GET ^compare$": READ_RULE,
  "POST ^compare/sync-plan$": READ_RULE,
  "POST ^secrets$": { tool: "add_secret", stages: bodyStages },
  "GET ^secrets/([^/]+)$": READ_RULE,
  "PATCH ^secrets/([^/]+)$": { tool: "update_secret", stages: secretPathStages, targets: (c) => [pathId(c)] },
  "GET ^dev-templates$": READ_RULE,
  "GET ^providers$": READ_RULE,
  "GET ^vendors$": READ_RULE,
  "POST ^providers$": { tool: "add_provider" },
  "GET ^connections$": READ_RULE,
  "POST ^env-templates$": { tool: "add_env_template", stages: bodyStages },
  "POST ^env-templates/([^/]+)/entries$": { tool: "add_env_entry", stages: templateStages, targets: (c) => [pathId(c)] },
  // A renewal request is a run: it is the same operation as `start_run` (policy, approval with the one-time code, audit).
  "POST ^renewal-requests$": {
    tool: "start_run",
    own: true,
    agent: ({ rt, actor, body }) => startRun(rt, actor, required(body, "secretId"), { ...some("reason", textField(body, "reason")), ...(boolField(body, "dryRun") === true ? { dryRun: true } : {}) }),
  },
  "GET ^reviews$": READ_RULE,
  "GET ^reviews/([^/]+)$": READ_RULE,
  "GET ^evidence/([^/]+)$": READ_RULE,
  "GET ^evidence/([^/]+)/([^/]+)$": { tool: "get_evidence" },
  "GET ^variables$": READ_RULE,
  "POST ^variables$": { tool: "add_variable", stages: bodyStages },
  "GET ^variables/([^/]+)$": READ_RULE,
  "GET ^variables/([^/]+)/status$": READ_RULE,
  "PATCH ^variables/([^/]+)$": { tool: "update_variable", stages: variablePathStages, targets: (c) => [pathId(c)] },
  "POST ^variables/([^/]+)/apply$": { tool: "apply_variable", own: true },
  "GET ^approvals$": { tool: "list_approvals", own: true },
  "GET ^approvals/([^/]+)$": { tool: "list_approvals", own: true },
  "GET ^repos$": READ_RULE,
  "POST ^env/export$": { tool: "export_env", stages: exportStages },
  "POST ^env-export$": { tool: "export_env", stages: exportStages },
  "GET ^team-export$": READ_RULE,
};

const ruleKey = (method: string, re: RegExp): string => `${method} ${re.source.replace(/\\\//g, "/")}`;

/**
 * The routes of `common` and `raw` an agent may call, each wrapped with its check (kill switch is answered before, token scope, stages,
 * audit log). A route without a rule is left out. `unruled` lists them for the contract test.
 */
export function agentLegacyRoutes<T extends [string, RegExp, Handler]>(table: readonly T[]): { allowed: [string, RegExp, Handler][]; unruled: string[] } {
  const allowed: [string, RegExp, Handler][] = [];
  const unruled: string[] = [];
  for (const [method, re, fn] of table) {
    const rule = AGENT_RULES[ruleKey(method, re)];
    if (!rule) {
      unruled.push(ruleKey(method, re));
      continue;
    }
    const run = rule.agent ?? fn;
    allowed.push([method, re, rule.own ? run : async (c) => {
      await gateLegacyRoute(c.rt, c.actor, rule.tool, rule.stages?.(c) ?? [], rule.targets?.(c) ?? []);
      return run(c);
    }]);
  }
  return { allowed, unruled };
}

/** Nur im Portal (Mensch): Bestaetigen, Eingeben, Freigeben, Verbindungen, Anlagen, Browser-Laeufe ansehen und abbrechen. */
const humanOnly: [string, RegExp, Handler][] = [
  // Team-Sync: Status liest auch der Agent (common). Abfragen, Uebernehmen und Schieben macht nur ein Mensch.
  ["POST", /^team-sync\/check$/, ({ rt }) => checkTeamSync(rt)],
  ["POST", /^team-sync\/preview-text$/, ({ rt, body }) => previewTeamText(rt, str(body, "text"))],
  ["POST", /^team-sync\/apply$/, async ({ rt, actor, body }) => {
    const resolution = optStr(body, "resolution");
    if (resolution !== "merge" && resolution !== "replace" && resolution !== "keep-local") throw new InventoryError("Feld resolution: merge, replace oder keep-local.");
    await authorize(rt, { actor, action: "team.sync.apply", subject: { mode: resolution } });
    return applyTeamSync(rt, { expectSha: str(body, "expectSha"), resolution, confirmReplace: body.confirmReplace === true });
  }],
  // Discovery for the setup pickers: repositories, branches and team files the GitHub integration can see, and what a mode needs.
  // Read only, no token in any answer. Agents get 404: listing the repositories of the integration is a human decision.
  ["GET", /^team-sync\/discovery\/repos$/, ({ rt }) => listTeamRepos(rt)],
  ["GET", /^team-sync\/discovery\/branches$/, ({ rt, query }) => listTeamBranches(rt, queryText(query, "repo"))],
  ["GET", /^team-sync\/discovery\/files$/, ({ rt, query }) => listTeamFiles(rt, queryText(query, "repo"), queryText(query, "branch"))],
  ["GET", /^team-sync\/discovery\/access$/, ({ rt, query }) => checkTeamModeAccess(rt, { repo: queryText(query, "repo"), branch: queryText(query, "branch"), path: queryText(query, "path"), mode: queryText(query, "mode"), ...(optQ(query, "strategy") ? { strategy: optQ(query, "strategy")! } : {}) })],
  // Team token: a separate GitHub token for team sync, created through the browser (see docs/TEAM.md). Human routes only: agents
  // get 404, and no response carries the token or the sign-in.
  // Starting the run opens a browser; the steps that take a credential or a one-time code are integration.connect; cancel only
  // closes the run and the check only reads the session, so cancel stays unhooked and the check is a browser run.
  ["GET", /^team-sync\/token$/, ({ rt, actor }) => getTeamTokenInfo(rt, actor)],
  ["POST", /^team-sync\/token$/, gated("automation.run", undefined, ({ rt, actor, body }) => startTeamToken(rt, actor, body))],
  ["POST", /^team-sync\/token\/credentials$/, gated("integration.connect", () => ({ connectionId: TEAM_SYNC_CONNECTION }), ({ rt, actor, body }) => submitTeamTokenCredentials(rt, actor, body))],
  ["POST", /^team-sync\/token\/code$/, gated("integration.connect", () => ({ connectionId: TEAM_SYNC_CONNECTION }), ({ rt, actor, body }) => submitTeamTokenCode(rt, actor, body))],
  ["POST", /^team-sync\/token\/confirm$/, gated("integration.connect", () => ({ connectionId: TEAM_SYNC_CONNECTION }), ({ rt, actor, body }) => submitTeamTokenConfirm(rt, actor, body))],
  ["POST", /^team-sync\/token\/access$/, gated("integration.connect", () => ({ connectionId: TEAM_SYNC_CONNECTION }), ({ rt, actor, body }) => submitTeamTokenAccess(rt, actor, body))],
  ["POST", /^team-sync\/token\/cancel$/, ({ rt, actor }) => cancelTeamToken(rt, actor)],
  ["POST", /^team-sync\/token\/check$/, gated("automation.run", undefined, ({ rt, actor }) => checkTeamTokenSession(rt, actor))],
  ["POST", /^team-sync\/token\/revocation-done$/, gated("team.sync.configure", undefined, ({ rt, actor }) => dismissTeamTokenRevocation(rt, actor))],
  ["POST", /^team-sync\/push-plan$/, ({ rt }) => planTeamPush(rt)],
  ["POST", /^team-sync\/push$/, gated("team.sync.push", undefined, ({ rt, req, body }) => pushTeamSync(rt, { confirm: body.confirm === true, expectLocalHash: str(body, "expectLocalHash"), expectRemoteSha: typeof body["expectRemoteSha"] === "string" ? (body["expectRemoteSha"] as string) : null, lang: req.headers.get("x-secret-desk-lang") === "en" ? "en" : "de" }))],
  ["PUT", /^team-sync\/config$/, gated("team.sync.configure", undefined, async ({ rt, body }) => ({ config: await setupTeamSync(rt, body.teamSync), status: await teamSyncStatus(rt) }))],
  ["POST", /^team-sync\/dismiss-setup$/, gated("team.sync.configure", undefined, async ({ rt }) => { await dismissTeamSetup(rt); return teamSyncStatus(rt); })],
  // Wendet gewaehlte Aenderungen des Plans auf das Inventar an (nie nach GitHub). Agenten bekommen 404.
  ["POST", /^normalization\/apply$/, ({ rt, actor, body }) => applyNormalizationChanges(rt, actor, body)],
  // Stage-Definitionen aendert nur ein Mensch im Portal (Einstellungen); Agenten lesen sie.
  ["PUT", /^stages$/, gated("settings.edit", undefined, ({ rt, body }) => setStages(rt, Array.isArray(body.stages) ? (body.stages as never[]) : (() => { throw new InventoryError("Feld fehlt: stages"); })()))],
  // Gestartet wird ein Browser-Lauf ueber renewal-requests (oder die Freigabe); hier nur Zustand und Abbruch. Agenten sehen nichts davon.
  // Reine Metadaten der Konfiguration (Pfade, Schalter, aufgeloeste Richtlinie), nie Werte. Agenten bekommen 404.
  ["GET", /^settings$/, ({ rt }) => getSettings(rt)],
  ["GET", /^automation$/, ({ rt, actor }) => getAutomation(rt, actor)],
  ["GET", /^automation\/runs\/([^/]+)$/, ({ rt, actor, params }) => getAutomationRun(rt, actor, decodeURIComponent(params[0]!))],
  ["POST", /^automation\/runs\/([^/]+)\/cancel$/, ({ rt, actor, params }) => cancelAutomationRun(rt, actor, decodeURIComponent(params[0]!))],
  // Live check (read-only test of every integration and a dry run of every recipe, see docs/TROUBLESHOOTING.md): the stored reports and
  // whether a run is active; POST starts a manual run in the background (409 while one runs or the browser is busy). Ids and results
  // only, never a value. Agents get 404.
  ["GET", /^live-check$/, ({ rt }) => getLiveCheck(rt)],
  // The manual run starts browser dry runs of the recipes: automation.run.
  ["POST", /^live-check$/, gated("automation.run", undefined, ({ rt }) => {
    startLiveCheck(rt);
    return getLiveCheck(rt);
  })],
  // Provider facade (guided sign-in, key creation, connection). The sign-in goes into the body of one POST, is used for that run
  // only and never comes back in any response. Agents get 404 here, the MCP server has no tool for it.
  ["GET", /^facades$/, ({ rt, actor }) => listFacades(rt, actor)],
  ["GET", /^facades\/([^/]+)\/state$/, ({ rt, actor, params }) => getFacadeState(rt, actor, decodeURIComponent(params[0]!))],
  // Steps that take a sign-in, a one-time code, a confirmation or that create and store the key are integration.connect (subject: the
  // facade or recipe id). Cancel only closes the browser run and stays unhooked; the session checks are browser runs (automation.run).
  ["POST", /^facades\/([^/]+)\/sign-in$/, gated("integration.connect", (c) => ({ connectionId: idParam(c) }), ({ rt, actor, params, body }) => startFacadeSignIn(rt, actor, decodeURIComponent(params[0]!), body))],
  ["POST", /^facades\/([^/]+)\/code$/, gated("integration.connect", (c) => ({ connectionId: idParam(c) }), ({ rt, actor, params, body }) => submitFacadeCode(rt, actor, decodeURIComponent(params[0]!), body))],
  ["POST", /^facades\/([^/]+)\/access$/, gated("integration.connect", (c) => ({ connectionId: idParam(c) }), ({ rt, actor, params, body }) => submitFacadeAccess(rt, actor, decodeURIComponent(params[0]!), body))],
  ["POST", /^facades\/([^/]+)\/confirm$/, gated("integration.connect", (c) => ({ connectionId: idParam(c) }), ({ rt, actor, params, body }) => submitFacadeConfirm(rt, actor, decodeURIComponent(params[0]!), body))],
  ["POST", /^facades\/([^/]+)\/connect$/, gated("integration.connect", (c) => ({ connectionId: idParam(c) }), ({ rt, actor, params, body }) => startFacadeConnect(rt, actor, decodeURIComponent(params[0]!), body))],
  ["POST", /^facades\/([^/]+)\/cancel$/, ({ rt, actor, params }) => cancelFacade(rt, actor, decodeURIComponent(params[0]!))],
  ["POST", /^recipes\/([^/]+)\/check$/, gated("automation.run", (c) => ({ connectionId: idParam(c) }), ({ rt, actor, params, body }) => checkRecipeSession(rt, actor, decodeURIComponent(params[0]!), optStr(body, "host") ? { host: optStr(body, "host")! } : {}))],
  // Plain sign-in at a browser-only vendor (a recipe with a guided sign-in, no key is created). Same rules as the facade routes:
  // the sign-in goes into the body of one POST and never comes back; agents get 404.
  ["GET", /^recipes\/([^/]+)\/sign-in\/state$/, ({ rt, actor, params }) => getRecipeSignInState(rt, actor, decodeURIComponent(params[0]!))],
  ["POST", /^recipes\/([^/]+)\/sign-in$/, gated("integration.connect", (c) => ({ connectionId: idParam(c) }), ({ rt, actor, params, body }) => startRecipeSignIn(rt, actor, decodeURIComponent(params[0]!), body))],
  ["POST", /^recipes\/([^/]+)\/sign-in\/code$/, gated("integration.connect", (c) => ({ connectionId: idParam(c) }), ({ rt, actor, params, body }) => submitRecipeCode(rt, actor, decodeURIComponent(params[0]!), body))],
  ["POST", /^recipes\/([^/]+)\/sign-in\/confirm$/, gated("integration.connect", (c) => ({ connectionId: idParam(c) }), ({ rt, actor, params, body }) => submitRecipeConfirm(rt, actor, decodeURIComponent(params[0]!), body))],
  ["POST", /^recipes\/([^/]+)\/sign-in\/cancel$/, ({ rt, actor, params }) => cancelRecipeSignIn(rt, actor, decodeURIComponent(params[0]!))],
  ["POST", /^facades\/([^/]+)\/check$/, gated("automation.run", (c) => ({ connectionId: idParam(c) }), ({ rt, actor, params, body }) => checkFacadeSession(rt, actor, decodeURIComponent(params[0]!), optStr(body, "host") ? { host: optStr(body, "host")! } : {}))],
  ["POST", /^reviews\/([^/]+)\/confirm$/, ({ rt, actor, params, body }) => confirmIssuance(rt, actor, params[0]!, { ticks: Array.isArray(body.ticks) ? (body.ticks as string[]) : [], ...(optStr(body, "note") ? { note: optStr(body, "note")! } : {}), force: body.force === true })],
  ["POST", /^reviews\/([^/]+)\/reject$/, ({ rt, actor, params, body }) => rejectIssuance(rt, actor, params[0]!, optStr(body, "note"), { acknowledgeWritten: body.acknowledgeWritten === true })],
  ["POST", /^secrets\/([^/]+)\/manual-value$/, ({ rt, actor, params, body }) => submitManualValue(rt, actor, params[0]!, str(body, "value"))],
  ["POST", /^approvals\/([^/]+)\/(approve|deny)$/, ({ rt, actor, params }) => resolveApproval(rt, actor, params[0]!, params[1] as "approve" | "deny")],
  // The one-time code of a pending approval of agent actions v2 (see docs/AGENTS.md). Human only, behind the portal session: no agent
  // route exists for it, and a response carries it only here (cache-control: no-store comes from `json`).
  ["POST", /^approvals\/([^/]+)\/reveal-code$/, (c) => {
    onlyFields(c.body, []);
    return revealApprovalCode(c.rt, c.actor, pathId(c));
  }],
  // Writes the selected lines of a fresh plan to GitHub. The production confirmation is the existing checklist item "this affects production".
  ["POST", /^compare\/sync$/, ({ rt, actor, body }) => {
    const keys = Array.isArray(body["keys"]) ? (body["keys"] as unknown[]).filter((k): k is string => typeof k === "string") : [];
    return runGitHubSync(rt, actor, { keys, confirmProduction: body["confirmProduction"] === true, ...(optStr(body, "repo") ? { repo: optStr(body, "repo")! } : {}) });
  }],
  ["POST", /^variables\/([^/]+)\/adopt$/, ({ rt, actor, params }) => adoptVariableFromGitHub(rt, actor, params[0]!)],
  ["DELETE", /^variables\/([^/]+)$/, async ({ rt, actor, params }) => { await removeVariable(rt, actor, params[0]!); return { ok: true }; }],
  // Connecting Google (SD-142): the consent link (client id and client secret in the body, kept in memory only), then the address the
  // owner pastes back. Human only, like every connect step; no answer holds a secret.
  ["POST", /^connections\/google\/oauth\/start$/, gated("integration.connect", () => ({ connectionId: "google" }), ({ rt, body }) => startGoogleConnect(rt, body))],
  ["POST", /^connections\/google\/oauth\/finish$/, async ({ rt, actor, body }) => {
    const expires = tokenExpiry(body);
    await authorize(rt, { actor, action: "integration.connect", subject: { connectionId: "google" } });
    return finishGoogleConnect(rt, { pasted: str(body, "pasted"), expires, remember: body["remember"] === true });
  }],
  ["POST", /^connections\/google\/oauth\/cancel$/, ({ rt }) => {
    cancelGoogleConnect(rt);
    return { ok: true };
  }],
  ["POST", /^connections\/([^/]+)\/token$/, async ({ rt, actor, params, body }) => {
    // The id may carry a colon (stripe:<acct_id>:<mode>), which the client sends percent-encoded.
    const id = decodeURIComponent(params[0]!);
    const prefixProblem = typeof body["token"] === "string" ? tokenPrefixProblem(id, body["token"]) : undefined;
    if (prefixProblem) throw new InventoryError(prefixProblem);
    const expires = tokenExpiry(body);
    // The hook only ever sees the connection id, never the token.
    await authorize(rt, { actor, action: "integration.connect", subject: { connectionId: id } });
    if (body["remember"] === true) {
      if (!rt.connections.vault) throw new InventoryError("Der Tresor ist ausgeschaltet (vault.enabled in der Konfiguration).");
      await rt.connections.vault.set(id, str(body, "token"), expires);
      rt.connections.session.delete(id);
    } else {
      rt.connections.session.set(id, str(body, "token"), expires);
    }
    // A typed-in token replaces the team token the portal made: it is then listed as one to delete at GitHub.
    if (id === TEAM_SYNC_CONNECTION) await retireTeamToken(rt);
    return rt.connections.status(id);
  }],
  ["DELETE", /^connections\/([^/]+)\/token$/, async ({ rt, actor, params }) => {
    const id = decodeURIComponent(params[0]!);
    await authorize(rt, { actor, action: "integration.disconnect", subject: { connectionId: id } });
    rt.connections.session.delete(id);
    await rt.connections.vault?.delete(id);
    await deleteConnectionLabel(rt.connections, id);
    if (id === TEAM_SYNC_CONNECTION) await retireTeamToken(rt);
    return rt.connections.status(id);
  }],
  // Parameter der Anbieter: Spezifikation, Entdeckung beim verbundenen Konto, Vorschlaege (nur Vorschlaege), Vorabcheck. Siehe API.md.
  ["GET", /^secrets\/([^/]+)\/params$/, ({ rt, actor, params, query }) => getSecretParams(rt, actor, params[0]!, { live: query.get("live") !== "0" })],
  ["PUT", /^secrets\/([^/]+)\/params$/, ({ rt, actor, params, body }) => putSecretParams(rt, actor, params[0]!, body)],
  ["GET", /^providers\/([^/]+)\/params$/, ({ rt, actor, params, query }) => getProviderParams(rt, actor, decodeURIComponent(params[0]!), { ...(optQ(query, "repo") ? { repo: optQ(query, "repo")! } : {}), ...(optQ(query, "stage") ? { stage: optQ(query, "stage")! } : {}), live: query.get("live") !== "0", params: paramsFromQuery(query) })],
  ["GET", /^providers\/([^/]+)\/resources$/, ({ rt, actor, params, query }) => getProviderResources(rt, actor, decodeURIComponent(params[0]!), str({ kind: query.get("kind") ?? "" }, "kind"), { ...(optQ(query, "repo") ? { repo: optQ(query, "repo")! } : {}), ...(optQ(query, "stage") ? { stage: optQ(query, "stage")! } : {}), params: paramsFromQuery(query) })],
  ["GET", /^connections\/([^/]+)\/resources$/, ({ rt, actor, params, query }) => getConnectionResources(rt, actor, decodeURIComponent(params[0]!), { ...(optQ(query, "kind") ? { kind: optQ(query, "kind")! } : {}), ...(optQ(query, "repo") ? { repo: optQ(query, "repo")! } : {}), ...(optQ(query, "stage") ? { stage: optQ(query, "stage")! } : {}), params: paramsFromQuery(query) })],
  ["PUT", /^connections\/([^/]+)\/defaults$/, ({ rt, actor, params, body }) => putConnectionDefaults(rt, actor, decodeURIComponent(params[0]!), body)],
  ["GET", /^resource-map$/, ({ rt, actor }) => getResourceMap(rt, actor)],
  ["PUT", /^resource-map$/, ({ rt, actor, body }) => putResourceMap(rt, actor, body)],
  ["DELETE", /^resource-map$/, ({ rt, actor, body }) => deleteResourceMap(rt, actor, body)],
  ["POST", /^params\/suggest-all$/, ({ rt, actor }) => suggestAllParams(rt, actor)],
  ["GET", /^variable-sources$/, ({ rt, actor }) => listVariableSources(rt, actor)],
  ["POST", /^variable-sources\/value$/, ({ rt, actor, body }) => previewVariableSource(rt, actor, body)],
  ["POST", /^variables\/suggest-all$/, ({ rt, actor }) => suggestAllVariables(rt, actor)],
  ["POST", /^variables\/([^/]+)\/load-from-source$/, ({ rt, actor, params, body }) => loadVariableFromSource(rt, actor, params[0]!, body)],
  ["GET", /^connections\/github\/write-targets$/, ({ rt }) => listWriteTargets(rt)],
  // Only the deep check (it probes write access with a real, harmless write) is asked as connection.check; the plain check reads only.
  ["POST", /^connections\/([^/]+)\/check$/, async ({ rt, actor, params, body }) => {
    if (body["deep"] === true) await authorize(rt, { actor, action: "connection.check", subject: { connectionId: decodeURIComponent(params[0]!) } });
    return checkConnection(rt, decodeURIComponent(params[0]!), {
      deep: body["deep"] === true,
      targets: Array.isArray(body["targets"]) ? body["targets"].filter((x): x is string => typeof x === "string").slice(0, 50) : [],
    });
  }],
  ["PUT", /^repos\/([^/]+)\/link$/, gated("repo.link", (c) => ({ repo: idParam(c) }), ({ rt, params, body }) => setLink(rt, decodeURIComponent(params[0]!), str(body, "path")))],
  // Inventar anpassen, wenn GitHub das Repository umbenannt hat. Aendert nichts in GitHub.
  ["POST", /^repos\/([^/]+)\/rename$/, gated("repo.link", (c) => ({ repo: idParam(c) }), ({ rt, params, body }) => renameInventoryRepo(rt, decodeURIComponent(params[0]!), str(body, "to")))],
  ["DELETE", /^repos\/([^/]+)\/link$/, gated("repo.link", (c) => ({ repo: idParam(c) }), ({ rt, params }) => removeLink(rt, decodeURIComponent(params[0]!)))],
  // The scan only lists folders that look like known repositories and changes nothing; the suggestion is applied with the link route.
  ["POST", /^repos\/scan$/, ({ rt }) => scanLocal(rt)],
  ["POST", /^team-import$/, async ({ rt, actor, body }) => {
    // Ersetzen loescht bestehende Eintraege: nur mit ausdruecklicher Bestaetigung (das Portal fragt vorher nach).
    if (body.replace === true && body.confirmReplace !== true) throw new InventoryError("Ersetzen braucht die ausdrueckliche Bestaetigung confirmReplace: true.");
    const mode = body.replace === true ? "replace" : "merge";
    const bundle = parseTeamBundle(str(body, "text"));
    await authorize(rt, { actor, action: "team.import", subject: { mode } });
    const merged = mergeTeamBundle(rt.inventory, bundle, mode);
    await rt.inventory.save();
    return merged;
  }],
];

const raw: [string, RegExp, Raw][] = [
  ["GET", /^team-export$/, async ({ rt }) => new Response(teamExport(rt), { headers: { "content-type": "text/yaml; charset=utf-8", "content-disposition": 'attachment; filename="secret-desk.team.yaml"', "cache-control": "no-store" } })],
];

const rawHuman: [string, RegExp, Raw][] = [
  // The image comes from an <img> tag, which cannot send the language header: it also reads ?lang=en. Without either it stays German.
  ["GET", /^evidence\/([^/]+)\/([^/]+)\/svg$/, async ({ rt, params, req, query }) => new Response(await evidenceSvg(rt, params[0]!, params[1]!, optQ(query, "lang") === "en" || req.headers.get("x-secret-desk-lang") === "en" ? "en" : "de"), { headers: { "content-type": "image/svg+xml", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'", "x-content-type-options": "nosniff", "cache-control": "no-store" } })],
  ["GET", /^evidence\/([^/]+)\/([^/]+)\/attachments\/([^/]+)$/, async ({ rt, params, err }) => {
    const a = await readAttachment(rt, params[0]!, params[1]!, params[2]!);
    if (!a) return err(404, "Anlage nicht gefunden");
    return new Response(new Uint8Array(a.bytes), { headers: { "content-type": a.mime, "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox", "cache-control": "no-store" } });
  }],
  ["POST", /^evidence\/([^/]+)\/([^/]+)\/attachments$/, async ({ rt, actor, params, req, json, err }) => {
    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof File)) return err(400, "Feld file fehlt");
    const note = form.get("note");
    const att = await attachEvidence(rt, actor, params[0]!, params[1]!, new Uint8Array(await file.arrayBuffer()), file.type, typeof note === "string" && note ? note : undefined);
    return json(att, 201);
  }],
];

const agentCommon = agentLegacyRoutes(common);
const agentRaw = agentLegacyRoutes(raw);
const AGENT_TABLE: [string, RegExp, Handler][] = [...agentOnly, ...agentCommon.allowed];
const AGENT_RAW = agentRaw.allowed as unknown as [string, RegExp, Raw][];

/** Methode und Pfadmuster aller Routen unter /api/agent (fuer den Vertragstest gegen die OpenAPI-Beschreibungen). */
export function agentRoutes(): { method: string; pattern: RegExp }[] {
  return [...AGENT_RAW, ...AGENT_TABLE].map(([method, pattern]) => ({ method, pattern }));
}

/** For the contract test: routes of the shared tables that have no agent rule (agents get 404), and rules that name no route. */
export function agentRuleAudit(): { unruled: string[]; unusedRules: string[] } {
  const keys = new Set([...common, ...raw].map(([method, re]) => ruleKey(method, re)));
  return { unruled: [...agentCommon.unruled, ...agentRaw.unruled], unusedRules: Object.keys(AGENT_RULES).filter((k) => !keys.has(k)) };
}

/**
 * Eine Routing-Schicht fuer beide Zugaenge:
 *   /api/agent/...  Bearer-Token, Akteur "agent" (MCP). Kein Bestaetigen, keine Verbindungen, keine Anlagen.
 *   /api/ui/...     Portal-Sitzung (Cookie + CSRF), Akteur "human".
 * Jede Anfrage prueft zuerst Host (DNS-Rebinding) und bei Aenderungen den Ursprung.
 */
export async function route(req: Request, deps: RouterDeps): Promise<Response> {
  // Sprache der Oberflaeche: Backend-Texte sind deutsch und werden an dieser Grenze uebersetzt.
  const lang: "de" | "en" = req.headers.get("x-secret-desk-lang") === "en" ? "en" : "de";
  const json: JsonFn = (data, status = 200) => baseJson(translateDeep(data, lang), status);
  const err: ErrFn = (status, message) => json({ error: message }, status);
  if (!checkHost(req, deps.hosts)) return err(403, "Host nicht erlaubt");
  if (!checkOrigin(req, deps.hosts) && !req.headers.get("authorization")) return err(403, "Ursprung nicht erlaubt");
  const url = new URL(req.url);
  const m = /^\/api\/(agent|ui)\/(.*)$/.exec(url.pathname);
  if (!m) return err(404, "Nicht gefunden");
  const kind = m[1] as "agent" | "ui";
  const path = m[2]!.replace(/\/$/, "");

  let actor: Actor;
  if (kind === "agent") {
    const tokenScope = await authenticateAgent(req, deps);
    if (!tokenScope) return err(401, "Agenten-Token fehlt oder ist falsch");
    // The kill switch answers before any route: every agent route, old and new, is off while agents are switched off.
    if (agentsDisabled(deps.rt)) {
      // Beyond refusing: runs agents started are cancelled and open approvals end, so nothing approved earlier runs when the switch is turned back.
      applyKillSwitch(deps.rt);
      return json({ error: "Agenten sind abgeschaltet (Notschalter).", code: "agents-disabled" }, 503);
    }
    const session = sanitizeAgentLabel(req.headers.get("x-agent-session"), "");
    const itemKey = sanitizeAgentLabel(req.headers.get("x-item-key"), "");
    // A scoped token is the identity of the agent: the name an agent sends is a label it can change at will. The token goes along as the
    // principal, so "the same agent" holds for two names under one token. The legacy token names no agent: all its callers share the synthetic principal "legacy", so the per-token and the global cap still apply to it.
    actor = { kind: "agent", name: sanitizeAgentName(req.headers.get("x-agent-name")), ...(session ? { session } : {}), ...(itemKey ? { itemKey } : {}), principalId: isLegacyScope(tokenScope) ? LEGACY_PRINCIPAL_ID : `token:${tokenScope.id ?? tokenScope.name}`, tokenScope };
  } else {
    // Beleg-Bilder werden per <img> geladen und koennen keinen CSRF-Header senden: nur lesend, nur mit Cookie.
    const imageRead = req.method === "GET" && /^evidence\/[^/]+\/[^/]+\/(svg|attachments\/[^/]+)$/.test(path);
    if (!(imageRead ? deps.session.validCookie(req) : deps.session.valid(req))) return err(401, "Portal-Sitzung ungueltig. Seite neu laden.");
    actor = { kind: "human", name: defaultUser() };
  }

  let body: Body = {};
  const contentType = req.headers.get("content-type") ?? "";
  if (req.method !== "GET" && req.method !== "HEAD" && contentType.includes("application/json")) {
    let parsed: unknown;
    try {
      parsed = await req.json();
    } catch {
      return err(400, "Ungueltiges JSON");
    }
    // Nur ein JSON-Objekt ist ein gueltiger Body (kein Primitiv, kein Array, kein null).
    if (parsed !== null && parsed !== undefined) {
      if (typeof parsed !== "object" || Array.isArray(parsed)) return err(400, "Der Body muss ein JSON-Objekt sein.");
      body = parsed as Body;
    }
  }

  // Ids end up in the authorisation hook subject and in logs: no route has an id longer than 256 characters.
  if (path.split("/").some((segment) => segment.length > 256)) return err(404, "Nicht gefunden");
  const tables = kind === "ui" ? [...common, ...humanOnly] : AGENT_TABLE;
  const rawTables = kind === "ui" ? [...raw, ...rawHuman] : AGENT_RAW;
  try {
    for (const [method, re, fn] of rawTables) {
      const r = req.method === method ? re.exec(path) : null;
      if (r) return await fn({ rt: deps.rt, actor, req, params: r.slice(1), query: url.searchParams, body, json, err });
    }
    for (const [method, re, fn] of tables) {
      const r = req.method === method ? re.exec(path) : null;
      if (r) {
        const out = await fn({ rt: deps.rt, actor, req, params: r.slice(1), query: url.searchParams, body, json, err });
        // An action that waits for the user's approval is accepted, not done: 202 with the pending approval as the body.
        return json(out, kind === "agent" && isPending(out) ? 202 : 200);
      }
    }
    return err(404, "Nicht gefunden");
  } catch (e) {
    return mapError(e, json, err);
  }
}

const isPending = (out: unknown): boolean => typeof out === "object" && out !== null && (out as { status?: unknown }).status === "pending-approval";

/**
 * Who sends this request: a scoped token of the store first, then the legacy single token (which carries `FULL_AGENT_SCOPE`). A store
 * that cannot be read (damaged file) lets no scoped token in; the legacy token is still checked. Null: not authenticated.
 */
async function authenticateAgent(req: Request, deps: RouterDeps): Promise<AgentTokenScope | null> {
  const bearer = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!bearer) return null;
  if (deps.agentTokens) {
    const scoped = await deps.agentTokens.verify(bearer).catch(() => null);
    if (scoped) return scoped;
  }
  return bearerMatches(req, deps.agentToken) ? FULL_AGENT_SCOPE : null;
}

function mapError(e: unknown, json: JsonFn, err: ErrFn): Response {
  // A second browser run while one holds the browser: 409 with the state, so the agent polls the run instead of starting another.
  if (e instanceof RunInProgressError) return json({ error: e.message, code: e.code, state: "running" }, 409);
  // A review that is gone (expired, dealt with, or lost with a restart) is not a refusal: 404, and the way on is to issue it again.
  if (e instanceof IssuanceGoneError) return json({ error: e.message, code: e.code }, 404);
  // A reject that would revoke a value a write was started for: 409 with the places, until the body carries `acknowledgeWritten: true`.
  if (e instanceof IssuanceWrittenError) return json({ error: e.message, code: e.code, places: e.places }, 409);
  if (e instanceof PolicyError) {
    // The token does not list the tool or the stage: 403 scope. The kill switch can flip while a request runs: 503. An approval that is
    // not the caller's (or not there) is a 404.
    if (e.code === "scope-tool" || e.code === "scope-stage") return json({ error: e.message, code: "scope" }, 403);
    if (e.code === "kill-switch") return json({ error: e.message, code: "agents-disabled" }, 503);
    if (e.code === "approval-not-found") return json({ error: e.message, code: e.code }, 404);
    return err(403, e.message);
  }
  // Parameter fehlen oder sind ungueltig: vor jedem Netzaufruf, mit Klartext und den betroffenen Schluesseln.
  if (e instanceof ParamsInvalidError) return json({ error: e.message, code: e.code, problems: e.problems }, 400);
  if (e instanceof PreflightError) return json({ error: e.message, code: e.code, findings: e.findings }, 409);
  if (e instanceof NotConnectedError) return json({ error: e.message, connection: e.connection, hint: e.hint, code: "not-connected" }, 409);
  if (e instanceof VariableError) return json({ error: e.message, ...(e.code ? { code: e.code } : {}) }, 400);
  if (e instanceof SyncError) return json({ error: e.message, code: e.code }, e.code === "production-confirmation" ? 409 : 400);
  if (e instanceof InventoryConflictError) return json({ error: e.message, code: "inventory-conflict" }, 409);
  if (e instanceof SignInFormMissingError) return json({ error: e.message, code: e.code }, 400);
  if (e instanceof InventoryError || e instanceof EnvExportError || e instanceof EvidenceError || e instanceof TeamBundleError || e instanceof StageError || isNamed(e, "TemplateError")) return err(400, (e as Error).message);
  if (e instanceof VaultUnavailableError) return json({ error: e.message, code: "vault-unavailable" }, 409);
  if (e instanceof TeamSyncError) return json({ error: e.message, code: e.code }, e.code === "conflict" || e.code === "changed" || e.code === "too-soon" ? 409 : e.code === "denied" || e.code === "not-found" || e.code === "network" ? 502 : 400);
  if (e instanceof IssuanceError || e instanceof RotationError || e instanceof AutomationError || e instanceof LiveCheckBusyError) return err(409, e.message);
  if (e instanceof GitHubError) {
    if (e.status === 429) return json({ error: "GitHub begrenzt die Anfragen. Bitte spaeter erneut versuchen.", detail: e.message, code: "rate-limit" }, 429);
    if (e.status === 401 || e.status === 403) return json({ error: "GitHub hat den Zugriff abgelehnt. Die Rechte des GitHub-Tokens pruefen.", detail: e.message, code: "github-denied" }, 502);
    return err(502, e.message);
  }
  // Anbieter-Fehler (packages/providers): per Name erkannt, das Portal haengt nicht an diesem Paket.
  if (isNamed(e, "ProviderError")) {
    const status = (e as { status?: number | null }).status ?? null;
    const detail = (e as Error).message;
    if (status === 429) return json({ error: "Der Anbieter begrenzt die Anfragen. Bitte spaeter erneut versuchen.", detail, code: "rate-limit" }, 429);
    if (status === 401 || status === 403) return json({ error: "Der Anbieter hat den Zugriff abgelehnt. Das Token und seine Rechte pruefen.", detail, code: "provider-denied" }, 502);
    return json({ error: "Der Anbieter hat die Anfrage nicht akzeptiert.", detail, code: "provider-error" }, 502);
  }
  // Unbekannt: ohne Werte protokollieren (SecretValue ist maskiert), der Client sieht nur die Standardmeldung.
  console.error("[secret-desk] unerwarteter Fehler:", e instanceof Error ? (e.stack ?? `${e.name}: ${e.message}`) : String(e));
  return err(500, "Interner Fehler");
}

function isNamed(e: unknown, name: string): boolean {
  return e instanceof Error && e.name === name;
}
