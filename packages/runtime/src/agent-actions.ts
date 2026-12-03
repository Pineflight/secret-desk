import { InventoryError, applyVariable, entryStagesIn, hashOf, secretApprovalSnapshot, stageKind, strictestStage, variableApprovalSnapshot, type Inventory, type ApprovalSnapshot, type SyncPlan, type CommitResult, type DiscardResult, type SyncLine, type SyncResult, type VerificationReport } from "@secret-desk/core";
import {
  IssuanceGoneError,
  PolicyError,
  actorRef,
  authorize,
  confirmIssuanceAs,
  getEvidence,
  issueWithApproval,
  networkParamKeys,
  rejectIssuanceAs,
  requestApplyVariable,
  requestIssuance,
  type Actor,
  type IssuanceRequestResult,
  type IssuanceView,
} from "./agent-api-core.js";
import { READ_TOOLS, agentDirectStages, agentIdentityOf, agentsDisabled, decideAgentAction, isLegacyScope, sameAgent, isLiveStage, separateConfirmerRequired, toolId, type AgentDecision } from "./agent-policy.js";
import {
  agentApprovalView,
  type AgentApprovalView,
  type Approval,
  type ApprovalAction,
  type ApprovalMode,
  KILL_SWITCH_RESULT,
} from "./approvals.js";
import { MAX_AUDIT_LIMIT, clampAuditLimit, recordAudit, type AuditEntry, type AuditFilter, type AuditOutcome } from "./audit.js";
import { applyGitHubSync, planGitHubSync, secretValueSource } from "./github-sync.js";
import type { Runtime } from "./runtime.js";
import { applyTeamSync, checkTeamSync, planTeamPush, pushTeamSync, readTeamBundle } from "./team-sync.js";

// Agent actions v2 (SD-129): the operations an agent calls through the MCP server, with the policy of `agent-policy.ts` applied to each.
// Every mutating operation either runs now (the stage is one the agent works on directly), or turns into a pending approval that the user
// proves (one-time code, portal decision or chat) and the agent then executes with `executeApproval`. No operation takes or returns a value.

// ---------------------------------------------------------------------------------------------------- Results

/** What an agent gets back when its action needs a user approval: nothing has happened yet. */
export interface PendingApprovalResult {
  status: "pending-approval";
  approvalId: string;
  /** What will happen, in plain words (stage, target ids, never a value). Show it to the user. */
  summary: string;
  stage: string;
  targets: string[];
  expiresAt: string;
  approvalMode: ApprovalMode;
  /** How the approval goes on, as an instruction for the agent. */
  approveWith: string;
}

/** A browser run was started in the background: poll `runStatus`. The review appears when the run is done. */
export interface RunStartedResult {
  status: "run-started";
  secretId: string;
  message: string;
}

export type RunStartResult = Extract<IssuanceRequestResult, { status: "awaiting-review" }> | RunStartedResult | PendingApprovalResult;

/** A second browser run was asked for while one holds the browser (`409 run-in-progress`). */
export class RunInProgressError extends PolicyError {
  override readonly code = "run-in-progress";
  constructor() {
    super("Es laeuft schon ein Browser-Lauf. Immer nur einer gleichzeitig.");
    this.name = "RunInProgressError";
  }
}

const APPROVE_WITH: Readonly<Record<ApprovalMode, string>> = Object.freeze({
  code: "Zeige dem Nutzer die Zusammenfassung und frage ihn. Der Nutzer liest den Einmal-Code im Portal (Reiter Freigaben) und nennt ihn dir. Dann rufe execute_approval mit approvalId und code auf.",
  portal: "Zeige dem Nutzer die Zusammenfassung und frage ihn. Der Nutzer gibt die Anfrage im Portal frei (Reiter Freigaben). Dann rufe execute_approval mit approvalId auf.",
  chat: "Zeige dem Nutzer die Zusammenfassung und frage ihn im Chat. Nach seinem Ja rufe execute_approval mit approvalId auf.",
});

/** The payload kept with an approval: the exact input of the action, and the tool that asked. Never a value. */
interface ApprovalPayload {
  ticks?: string[];
  note?: string;
  reason?: string | null;
  repo?: string;
  keys?: string[];
  expectSha?: string;
  expectLocalHash?: string;
  expectRemoteSha?: string | null;
  /** Team pull: what the merge brings in (see `incomingScope`), as seen when the approval was asked for. */
  expectScopeHash?: string;
}

interface ApprovalRequest {
  action: ApprovalAction;
  targetId: string;
  snapshot: ApprovalSnapshot;
  summary: string;
  payload?: ApprovalPayload;
  reason?: string | null;
}

interface Spec<T> {
  tool: string;
  /** The stage to show and record: the strictest of `stages`. */
  stage?: string | undefined;
  /** Every stage the action touches (the stage of the entry and the stages its places name). Absent: just `stage`. */
  stages?: string[] | undefined;
  targetIds: string[];
  run: () => Promise<T>;
  /** What to ask the user to approve. Absent: the action never needs an approval (cancel). */
  request?: () => Promise<ApprovalRequest>;
  /** Content the stage rule does not see (for example what a team file would add): when set, an allowed action needs an approval anyway. */
  forceApproval?: boolean;
}

// ---------------------------------------------------------------------------------------------------- Plumbing

/** The summary of an approval. An approval is only asked for in a stage, so there is always one. */
const summarize = (head: string, stage: string, targets: readonly string[]): string => `${head} [Stage: ${stage}; Ziele: ${targets.length > 0 ? targets.join(", ") : "-"}]`;

/** The text of an error for the audit log. */
const errorText = (err: unknown): string => (err as Error).message ?? "Fehler";

/** A failed audit entry about a denial changes nothing (the action is refused anyway): written when possible. */
async function auditDenied(rt: Runtime, actor: Actor, tool: string, stage: string | undefined, targetIds: readonly string[], message: string, approvalId?: string): Promise<void> {
  try {
    await recordAudit(rt, actor, { tool, stage, targetIds, outcome: "denied", message, ...(approvalId ? { approvalId } : {}) });
  } catch {
    /* the refusal below is the answer; there is nothing to protect by failing differently */
  }
}

async function auditAfter(rt: Runtime, actor: Actor, tool: string, stage: string | undefined, targetIds: readonly string[], outcome: AuditOutcome, message: string, extra: { approvalId?: string; mode?: string } = {}): Promise<void> {
  try {
    await recordAudit(rt, actor, { tool, stage, targetIds, outcome, message, ...extra });
  } catch {
    /* the original error is the one to report */
  }
}

/** The checks that come first, before anything is read or planned: kill switch, human-only, scope of the token. Writes the denial to the audit log. */
async function gate(rt: Runtime, actor: Actor, tool: string): Promise<void> {
  if (actor.kind !== "agent") return;
  const decision = decideAgentAction(rt, actor, { tool });
  if (decision.decision === "deny") {
    await auditDenied(rt, actor, tool, undefined, [], decision.reason);
    throw new PolicyError(decision.reason, decision.code);
  }
}

/**
 * The check for an agent route that predates agent actions v2 (add and change entries, exports, inventory reads): the same kill switch,
 * token scope (the tool and every stage the request names) and audit log as the v2 tools. A reading tool is only checked; a changing tool
 * is logged first (an action that cannot be logged does not happen). The stage rule "direct or approval" does not apply here: these
 * routes only edit the inventory (the handlers keep their own limits, such as dev-only entries) and write nothing to a provider or GitHub.
 */
export async function gateLegacyRoute(rt: Runtime, actor: Actor, tool: string, stages: readonly string[] = [], targetIds: readonly string[] = []): Promise<void> {
  if (actor.kind !== "agent") return;
  const decision = decideStages(rt, actor, tool, stages);
  const stage = stages.length > 0 ? strictest(rt, stages) : undefined;
  if (decision.decision === "deny") {
    await auditDenied(rt, actor, tool, stage, targetIds, decision.reason);
    throw new PolicyError(decision.reason, decision.code);
  }
  const reads = (READ_TOOLS as readonly string[]).includes(toolId(tool));
  // These routes only edit the inventory and have no approval of their own. An edit of an entry that touches a live stage (its own, or the
  // one of a place) must not pass: an approved sync or apply would carry the new content on to production. A human does it in the portal.
  // (For the other stages the binding of the approval covers a change after the approval: it makes the approval stale.)
  if (decision.decision === "approval" && !reads && stages.some((st) => isLiveStage(rt, st))) {
    const message = `Stage ${String(stage)}: Aenderungen an Eintraegen dieser Stage macht ein Mensch im Portal, ein Agent darf sie nicht vornehmen.`;
    await auditDenied(rt, actor, tool, stage, targetIds, message);
    throw new PolicyError(message, decision.code);
  }
  if (!reads) await recordAudit(rt, actor, { tool, stage, targetIds, outcome: "ok" });
}

/**
 * What the kill switch does beyond refusing new agent actions: the browser runs agents started are cancelled and every open approval of
 * an agent is ended, so nothing approved earlier runs after the switch is turned back on. Called when an agent request meets the switch.
 */
export function applyKillSwitch(rt: Runtime): void {
  for (const secretId of [...rt.instance.agentRuns.keys()]) {
    rt.automation.cancel(secretId);
    rt.instance.agentRuns.delete(secretId);
  }
  rt.approvals.expireAgentApprovals(KILL_SWITCH_RESULT);
}

/** Combines the decisions for several stages: a denial wins, then an approval, else allow. */
export function decideStages(rt: Runtime, actor: Actor, tool: string, stages: readonly string[]): AgentDecision {
  const list = stages.length > 0 ? stages : [undefined];
  const all = list.map((stage) => decideAgentAction(rt, actor, { tool, stage }));
  return all.find((d) => d.decision === "deny") ?? all.find((d) => d.decision === "approval") ?? all[0]!;
}

/** The stages a spec names, as a list. */
const stagesOf = (spec: { stages?: string[] | undefined }): string[] => spec.stages ?? [];

/**
 * How the user proves an approval for this caller. The legacy single token names no agent (every agent that holds it is "legacy"), so a
 * decision without the code (portal click, chat) could be taken by anyone: it always needs the code. A scoped token may use the configured mode.
 */
const approvalModeFor = (rt: Runtime, actor: Actor): ApprovalMode => (isLegacyScope(actor.tokenScope) ? "code" : rt.config.policy.agents.liveApproval);

async function requestApproval(rt: Runtime, actor: Actor, spec: Spec<unknown>, req: ApprovalRequest): Promise<PendingApprovalResult> {
  rt.approvals.expireDue();
  const mode = approvalModeFor(rt, actor);
  const approval = rt.approvals.create({
    action: req.action,
    targetId: req.targetId,
    requestedBy: actor.name,
    requestedByRef: actorRef(actor),
    reason: req.reason ?? null,
    snapshot: req.snapshot,
    v2: { tool: toolId(spec.tool), stage: spec.stage, stages: stagesOf(spec), targetIds: spec.targetIds, summary: req.summary, ttlMs: rt.config.policy.agents.approvalTtlMinutes * 60_000, mode, agent: agentIdentityOf(actor), ...(req.payload ? { payload: req.payload } : {}) },
  });
  await recordAudit(rt, actor, { tool: spec.tool, stage: spec.stage, targetIds: spec.targetIds, approvalId: approval.id, mode, outcome: "pending-approval", message: req.summary });
  return {
    status: "pending-approval",
    approvalId: approval.id,
    summary: approval.summary!,
    stage: approval.stage!,
    targets: [...approval.targetIds!],
    expiresAt: approval.expiresAt!,
    approvalMode: mode,
    approveWith: APPROVE_WITH[mode],
  };
}

/**
 * The shape of every mutating operation. A human runs it directly (the human rules of the callee apply). An agent is checked by
 * `decideAgentAction`: denied -> `PolicyError` and an audit entry; needs approval -> a pending approval; allowed -> the audit entry is
 * written FIRST (an action that cannot be logged does not happen), then the operation runs and a failure is logged as well.
 */
async function perform<T>(rt: Runtime, actor: Actor, spec: Spec<T>): Promise<T | PendingApprovalResult> {
  if (actor.kind !== "agent") return spec.run();
  const decision = decideStages(rt, actor, spec.tool, stagesOf(spec));
  if (decision.decision === "deny") {
    await auditDenied(rt, actor, spec.tool, spec.stage, spec.targetIds, decision.reason);
    throw new PolicyError(decision.reason, decision.code);
  }
  if (decision.decision === "approval" || (spec.forceApproval === true && spec.request)) return requestApproval(rt, actor, spec, await spec.request!());
  await recordAudit(rt, actor, { tool: spec.tool, stage: spec.stage, targetIds: spec.targetIds, outcome: "ok" });
  try {
    return await spec.run();
  } catch (err) {
    await auditAfter(rt, actor, spec.tool, spec.stage, spec.targetIds, "error", errorText(err));
    throw err;
  }
}

/** The shape of every read operation: checked by the policy (kill switch, token scope), not logged unless denied. */
async function readOp<T>(rt: Runtime, actor: Actor, spec: { tool: string; stage?: string | undefined; targetIds: string[]; run: () => Promise<T> | T }): Promise<T> {
  if (actor.kind === "agent") {
    const decision = decideAgentAction(rt, actor, { tool: spec.tool, stage: spec.stage });
    if (decision.decision === "deny") {
      await auditDenied(rt, actor, spec.tool, spec.stage, spec.targetIds, decision.reason);
      throw new PolicyError(decision.reason, decision.code);
    }
  }
  return spec.run();
}

const stageOfSecret = (rt: Runtime, id: string): string | undefined => rt.inventory.getSecret(id)?.stage;

/** The stages the entries of the inventory touch (their own and the ones their places name): the stages an action on the whole inventory (team pull and push) reaches. */
const stagesInUse = (rt: Runtime): string[] => {
  const out = new Set<string>();
  for (const e of rt.inventory.data.secrets) for (const st of entryStagesIn(rt.inventory, "secret", e)) out.add(st);
  for (const e of rt.inventory.data.variables) for (const st of entryStagesIn(rt.inventory, "variable", e)) out.add(st);
  return [...out];
};

/** The stages of a secret entry (see `entryStages`), or the given stage when the entry is gone. */
const stagesOfSecret = (rt: Runtime, secretId: string, fallback: string): string[] => {
  const secret = rt.inventory.getSecret(secretId);
  return secret ? entryStagesIn(rt.inventory, "secret", secret) : [fallback];
};

/**
 * The stages an entry touches, read from something not yet validated (a request body) or from an entry: its `stage` and the stage of
 * each place that names an environment (or is a Worker), and the live stage for a repository-level place that meets the same place of
 * an entry of another stage (see `entryStages`). Only strings are read. Without a stage there is nothing to decide on: empty.
 * `kind` (an entry that exists): the entry itself is left out of the comparison. Without it the name is compared with secrets and variables.
 */
export function entryStagesOf(rt: Pick<Runtime, "inventory">, raw: unknown, kind?: "secret" | "variable"): string[] {
  const e = (typeof raw === "object" && raw !== null ? raw : {}) as { id?: unknown; name?: unknown; stage?: unknown; places?: unknown };
  if (typeof e.stage !== "string") return [];
  const places = (Array.isArray(e.places) ? e.places : []).filter((p): p is Record<string, unknown> => typeof p === "object" && p !== null).map((p) => ({ scope: typeof p["scope"] === "string" ? p["scope"] : "", ...(typeof p["environment"] === "string" ? { environment: p["environment"] } : {}), ...(typeof p["repo"] === "string" ? { repo: p["repo"] } : {}), ...(typeof p["name"] === "string" ? { name: p["name"] } : {}) }));
  return entryStagesIn(rt.inventory, kind, { id: kind && typeof e.id === "string" ? e.id : undefined, name: typeof e.name === "string" ? e.name : "", stage: e.stage, places });
}

const strictest = (rt: Runtime, stages: readonly string[]): string => strictestStage(rt.inventory.stages, stages);

const placesOf = (view: ApprovalSnapshot["view"]): string[] => view["places"] as string[];

// ---------------------------------------------------------------------------------------------------- Runs

/** Dry run: what a run would do (steps, targets, provider, what needs a human). Read-only. */
export async function planRun(rt: Runtime, actor: Actor, secretId: string): Promise<Extract<IssuanceRequestResult, { status: "dry-run" }>> {
  return readOp(rt, actor, { tool: "plan_run", stage: stageOfSecret(rt, secretId), targetIds: [secretId], run: () => requestIssuance(rt, actor, secretId, { dryRun: true }) as Promise<Extract<IssuanceRequestResult, { status: "dry-run" }>> });
}

async function startRunAs(rt: Runtime, actor: Actor, tool: "start_run" | "renew", secretId: string, options: { reason?: string; dryRun?: boolean }): Promise<RunStartResult | Extract<IssuanceRequestResult, { status: "dry-run" }>> {
  if (options.dryRun) return planRun(rt, actor, secretId);
  await gate(rt, actor, tool);
  const secret = rt.inventory.getSecret(secretId);
  if (!secret) throw new InventoryError(`Secret nicht gefunden: ${secretId}`);
  const provider = rt.providers.get(secret.provider);
  if (actor.kind === "agent" && secret.places.length === 0) throw new PolicyError("Der Eintrag hat keine Ziele: es gibt nichts zu schreiben.");
  if (tool === "renew" && !provider?.issue) throw new PolicyError("Dieser Anbieter kann den Wert nicht selbst erneuern.");
  const isBrowser = rt.automation.isBrowserProvider(provider);
  const stages = entryStagesIn(rt.inventory, "secret", secret);
  const stage = strictest(rt, stages);
  const runOptions = options.reason ? { reason: options.reason } : {};
  return perform<RunStartResult>(rt, actor, {
    tool,
    stage,
    stages,
    targetIds: [secretId],
    run: async () => {
      if (actor.kind === "agent" && isBrowser) return startInBackground(rt, actor, secretId, () => requestIssuance(rt, actor, secretId, runOptions));
      return (await requestIssuance(rt, actor, secretId, runOptions)) as Extract<IssuanceRequestResult, { status: "awaiting-review" }>;
    },
    request: async () => {
      const snapshot = secretApprovalSnapshot(secret);
      return { action: tool === "renew" ? "renew" : "issue", targetId: secretId, snapshot, reason: options.reason ?? null, summary: summarize(tool === "renew" ? `Wert erneuern: Secret ${secret.name}` : `Neuen Wert ausstellen: Secret ${secret.name}`, stage, placesOf(snapshot.view)) };
    },
  });
}

/** Starts a run of the recipe for a secret (dry run: the plan). Browser providers run in the background: poll `runStatus`. */
export function startRun(rt: Runtime, actor: Actor, secretId: string, options: { reason?: string; dryRun?: boolean } = {}) {
  return startRunAs(rt, actor, "start_run", secretId, options);
}

/** Renews the value of a secret whose provider can issue by itself. Same flow and policy as `startRun`. */
export function renew(rt: Runtime, actor: Actor, secretId: string, options: { reason?: string; dryRun?: boolean } = {}) {
  return startRunAs(rt, actor, "renew", secretId, options);
}

/** Runs `work` (a browser run) without waiting for it: the agent polls `runStatus`. A failure ends in the run state and in the audit log. */
function startInBackground(rt: Runtime, actor: Actor, secretId: string, work: () => Promise<unknown>): RunStartedResult {
  if (rt.automation.isBusy()) throw new RunInProgressError();
  rt.instance.agentRuns.set(secretId, agentIdentityOf(actor));
  work().catch((err: unknown) => auditAfter(rt, actor, "start_run", undefined, [secretId], "error", errorText(err)));
  return { status: "run-started", secretId, message: "Der Browser-Lauf laeuft. Mit run_status den Stand abfragen; ein Mensch muss sich dort anmelden, wo der Lauf es verlangt." };
}

export type AgentWaitReason = "sign-in" | "2fa" | "paste-in";

export interface RunStatusView {
  secretId: string;
  /** The state of the run, or `waiting-human` when only a human can go on (see `reason`). */
  state: "idle" | "running" | "waiting-human" | "done" | "failed" | "cancelled";
  reason: AgentWaitReason | null;
  text: string;
  /** Only the host of the page where the human is needed. */
  host: string | null;
  step: { index: number; total: number } | null;
  /** The review the run produced, once done. */
  issuanceId: string | null;
  failure: { kind: string; message: string } | null;
  /** A run that failed at a step: a value-free outline of the page (no input values, at most 8 KB), to see why a selector did not match. Null otherwise. */
  pageOutline: string | null;
}

/** The state of a browser run, with the reason a human is needed. Names and states only. */
export async function runStatus(rt: Runtime, actor: Actor, secretId: string): Promise<RunStatusView> {
  return readOp(rt, actor, {
    tool: "run_status",
    stage: stageOfSecret(rt, secretId),
    targetIds: [secretId],
    run: () => {
      const run = rt.automation.state(secretId);
      const manual = rt.providers.get(rt.inventory.getSecret(secretId)?.provider ?? "")?.kind === "manual";
      const needsSignIn = run.failure?.code === "needs-sign-in";
      let state: RunStatusView["state"] = run.status;
      let reason: AgentWaitReason | null = null;
      if (run.status === "waiting-human") reason = run.needs ? "2fa" : "sign-in";
      else if (needsSignIn) reason = "sign-in";
      else if (manual && run.status === "idle") reason = "paste-in";
      if (reason) state = "waiting-human";
      return { secretId, state, reason, text: run.text, host: run.host, step: run.step, issuanceId: run.issuanceId ?? null, failure: run.failure ? { kind: run.failure.code, message: run.failure.message } : null, pageOutline: run.pageOutline ?? null };
    },
  });
}

/** Cancels the run an agent started. Only the same agent (name, session, token) may cancel it; a run a human started is theirs. */
export async function cancelRun(rt: Runtime, actor: Actor, secretId: string): Promise<RunStatusView> {
  const out = await perform<RunStatusView>(rt, actor, {
    tool: "cancel_run",
    targetIds: [secretId],
    run: async () => {
      const owner = rt.instance.agentRuns.get(secretId);
      if (actor.kind === "agent" && !(owner && sameAgent(owner, agentIdentityOf(actor)))) throw new PolicyError("Einen Lauf bricht nur der Agent ab, der ihn gestartet hat.");
      rt.automation.cancel(secretId);
      return runStatus(rt, { ...actor, kind: "human" }, secretId);
    },
  });
  return out as RunStatusView;
}

// ---------------------------------------------------------------------------------------------------- Reviews

export interface ReviewInput {
  ticks: string[];
  note?: string;
  /** Humans only: confirm although the automatic check failed. An agent that sends it is refused. */
  force?: boolean;
}

/**
 * Whether the confirming agent is the agent that prepared the review. An agent chooses its own name, so the name alone proves nothing:
 * two names under one scoped token are one agent (the token is the identity, handed to the actor as its principal id).
 */
const sameConfirmer = (prepared: { name: string; principalId?: string }, actor: Actor): boolean => prepared.name === actor.name || (prepared.principalId !== undefined && prepared.principalId === actorRef(actor).principalId);

async function reviewConfirm(rt: Runtime, actor: Actor, reviewId: string, input: ReviewInput, tool: "confirm_review" | "write_targets"): Promise<CommitResult | PendingApprovalResult> {
  await gate(rt, actor, tool);
  const pending = rt.issuances.get(reviewId);
  if (!pending) throw new IssuanceGoneError(reviewId);
  const stages = [...new Set([pending.report.stage, ...stagesOfSecret(rt, pending.secretId, pending.report.stage)])];
  const stage = strictest(rt, stages);
  if (actor.kind === "agent") {
    if (input.force) {
      await auditDenied(rt, actor, tool, stage, [pending.secretId], "force ist Menschen vorbehalten");
      throw new PolicyError("Trotz fehlgeschlagener Pruefung bestaetigen darf nur ein Mensch.");
    }
    const unknown = input.ticks.filter((t) => !pending.report.checklist.some((c) => c.id === t));
    if (unknown.length > 0) throw new PolicyError(`Diese Pruefpunkte gibt es im Bericht nicht: ${unknown.join(", ")}`);
    if (separateConfirmerRequired(rt, stage) && pending.preparedBy?.kind === "agent" && sameConfirmer(pending.preparedBy, actor)) {
      await auditDenied(rt, actor, tool, stage, [pending.secretId], "derselbe Agent hat gestartet und bestaetigt");
      throw new PolicyError("Der bestaetigende Agent muss ein anderer sein als der Agent, der den Lauf gestartet hat.");
    }
  }
  const payload: ApprovalPayload = { ticks: [...input.ticks], ...(input.note ? { note: input.note } : {}) };
  return perform<CommitResult>(rt, actor, {
    tool,
    stage,
    stages,
    targetIds: [pending.secretId],
    run: () => confirmIssuanceAs(rt, actor, reviewId, { ticks: input.ticks, ...(input.note ? { note: input.note } : {}), ...(input.force ? { force: true } : {}), ...(actor.kind === "agent" ? { by: `agent:${actor.name}` } : {}) }),
    request: async () => {
      const snapshot = (await bindingFor(rt, tool === "write_targets" ? "write-targets" : "confirm-review", reviewId, payload))!;
      return { action: tool === "write_targets" ? "write-targets" : "confirm-review", targetId: reviewId, snapshot, payload, summary: summarize(`Pruefung bestaetigen und den neuen Wert in die Ziele schreiben: Secret ${pending.report.secretName}`, stage, [pending.secretId]) };
    },
  });
}

/**
 * Ticks the checklist of a review (the actor is recorded as `agent:<name>`). Confirming is also the write step: the value goes to its
 * targets when the review is confirmed, so there is no second write call. In a live stage the user approves first.
 */
export function confirmReview(rt: Runtime, actor: Actor, reviewId: string, input: ReviewInput) {
  return reviewConfirm(rt, actor, reviewId, input, "confirm_review");
}

/** Same operation as `confirmReview`, under the name of the write step (`write_targets`): the policy and the token scope know both. */
export function writeTargets(rt: Runtime, actor: Actor, reviewId: string, input: ReviewInput) {
  return reviewConfirm(rt, actor, reviewId, input, "write_targets");
}

async function reviewDiscard(rt: Runtime, actor: Actor, reviewId: string, note: string | undefined, tool: "reject_review" | "revoke"): Promise<DiscardResult | PendingApprovalResult> {
  await gate(rt, actor, tool);
  const pending = rt.issuances.get(reviewId);
  if (!pending) throw new IssuanceGoneError(reviewId);
  const stages = [...new Set([pending.report.stage, ...stagesOfSecret(rt, pending.secretId, pending.report.stage)])];
  const stage = strictest(rt, stages);
  if (tool === "revoke" && !rt.providers.get(pending.report.provider)?.revoke) throw new PolicyError("Dieser Anbieter kann Werte nicht widerrufen.");
  return perform<DiscardResult>(rt, actor, {
    tool,
    stage,
    stages,
    targetIds: [pending.secretId],
    run: () => rejectIssuanceAs(rt, actor, reviewId, note, actor.kind === "agent" ? { by: `agent:${actor.name}` } : {}),
    request: async () => {
      const payload: ApprovalPayload = { ...(note ? { note } : {}) };
      const snapshot = (await bindingFor(rt, "revoke", reviewId, payload))!;
      return { action: "revoke", targetId: reviewId, snapshot, payload, summary: summarize(`Neuen Wert verwerfen und beim Anbieter widerrufen: Secret ${pending.report.secretName}`, stage, [pending.secretId]) };
    },
  });
}

/** Rejects a review and revokes its new value (nothing was written). Stage policy; a review a write was started for stays with a human. */
export function rejectReview(rt: Runtime, actor: Actor, reviewId: string, note?: string) {
  return reviewDiscard(rt, actor, reviewId, note, "reject_review");
}

/**
 * Revokes the new, unconfirmed value of a review at the provider (the revoke gate never revokes a value that is in use). Needs a user
 * approval in EVERY stage. Where the provider cannot revoke, it is refused.
 */
export function revoke(rt: Runtime, actor: Actor, reviewId: string, note?: string) {
  return reviewDiscard(rt, actor, reviewId, note, "revoke");
}

/** The review report with findings and checklist (never a value). */
export async function agentEvidence(rt: Runtime, actor: Actor, secretId: string, reportId: string): Promise<VerificationReport> {
  return readOp(rt, actor, { tool: "get_evidence", stage: stageOfSecret(rt, secretId), targetIds: [secretId], run: () => getEvidence(rt, secretId, reportId) });
}

// ---------------------------------------------------------------------------------------------------- Variables and sync

/** Sets the expected value of a variable in GitHub. Direct in a direct stage, otherwise after a user approval. */
export async function applyVariableAs(rt: Runtime, actor: Actor, id: string, options: { reason?: string; acknowledgedPublic?: boolean } = {}): Promise<Awaited<ReturnType<typeof requestApplyVariable>> | PendingApprovalResult> {
  await gate(rt, actor, "apply_variable");
  const v = rt.inventory.getVariable(id);
  if (!v) throw new InventoryError(`Variable nicht gefunden: ${id}`);
  if (actor.kind === "agent" && v.places.length === 0) throw new PolicyError("Der Eintrag hat keine Ziele: es gibt nichts zu schreiben.");
  const stages = entryStagesIn(rt.inventory, "variable", v);
  const stage = strictest(rt, stages);
  return perform(rt, actor, {
    tool: "apply_variable",
    stage,
    stages,
    targetIds: [id],
    run: () => requestApplyVariable(rt, actor, id, options),
    request: async () => {
      const snapshot = variableApprovalSnapshot(v);
      return { action: "apply-variable", targetId: id, snapshot, reason: options.reason ?? null, summary: summarize(`Variable ${v.name} in GitHub setzen`, stage, placesOf(snapshot.view)) };
    },
  });
}

/** What the plan of a sync shows an agent: names, places, actions and reasons. Never a value. */
export interface SyncLineView {
  key: string;
  kind: "variable" | "secret";
  entryId: string;
  name: string;
  repo: string;
  place: string;
  stage: string;
  production: boolean;
  action: string;
  reason: string;
}

/** The stages a line of a sync touches, judged against the inventory `inv` (collision rule included). */
const lineStages = (rt: Runtime, inv: Inventory, l: Pick<SyncLine, "kind" | "entryId" | "name" | "stage" | "place">): string[] =>
  entryStagesIn({ stages: rt.inventory.stages, data: inv }, l.kind, { id: l.entryId, name: l.name, stage: l.stage, places: [l.place] });

/** Stops an agent sync whose chosen lines reach a stage the agent may not write directly, as the copy of the inventory now says. */
function assertLinesDirect(rt: Runtime, plan: SyncPlan, inv: Inventory, keys: readonly string[]): void {
  const direct = agentDirectStages(rt);
  for (const key of keys) {
    const line = plan.lines.find((l) => l.key === key);
    if (!line || line.action === "skip" || !lineStages(rt, inv, line).every((st) => direct.includes(st))) throw new PolicyError("Der Eintrag hat sich waehrend der Aktion geaendert: sie wird nicht ausgefuehrt.");
  }
}

const lineView = (l: SyncLine): SyncLineView => ({ key: l.key, kind: l.kind, entryId: l.entryId, name: l.name, repo: l.repo, place: l.placeLabel, stage: l.stage, production: l.production, action: l.action, reason: l.reason });

export type SyncToGitHubResult = { status: "dry-run"; lines: SyncLineView[]; counts: { set: number; write: number; skip: number; unchanged: number }; hasProduction: boolean } | { status: "synced"; result: SyncResult } | PendingApprovalResult;

/**
 * Brings GitHub in line with the inventory. `dryRun` returns the plan (names, places, actions); without it the selected lines are written
 * (default: the lines the plan marks as on). In a live stage the user approves first. Nothing is ever deleted in GitHub.
 */
export async function syncToGitHub(rt: Runtime, actor: Actor, options: { dryRun?: boolean; keys?: string[]; repo?: string } = {}): Promise<SyncToGitHubResult> {
  await gate(rt, actor, "sync_to_github");
  const plan = await planGitHubSync(rt, actor, options.repo ? { repo: options.repo } : {});
  if (options.dryRun) {
    return readOp(rt, actor, { tool: "sync_to_github", targetIds: [], run: () => ({ status: "dry-run" as const, lines: plan.lines.map(lineView), counts: plan.counts, hasProduction: plan.hasProduction }) });
  }
  const wanted = options.keys ?? plan.lines.filter((l) => l.defaultOn).map((l) => l.key);
  const lines = wanted.map((k) => plan.lines.find((l) => l.key === k));
  if (lines.some((l) => !l || l.action === "skip")) throw new PolicyError("Eine gewaehlte Zeile gibt es im Plan nicht oder sie wird uebersprungen.");
  const chosen = lines as SyncLine[];
  const stages = [...new Set(chosen.flatMap((l) => lineStages(rt, rt.inventory.data, l)))];
  const payload: ApprovalPayload = { keys: chosen.map((l) => l.key), ...(options.repo ? { repo: options.repo } : {}) };
  const stage = strictest(rt, stages);
  const out = await perform<SyncToGitHubResult>(rt, actor, {
    tool: "sync_to_github",
    stage,
    stages,
    targetIds: chosen.map((l) => l.entryId),
    run: async () => ({
      status: "synced",
      result: await applyGitHubSync(rt, actor, {
        keys: payload.keys!,
        confirmProduction: actor.kind === "agent" ? false : chosen.some((l) => l.production),
        ...(options.repo ? { repo: options.repo } : {}),
        // An agent writes from one copy of the inventory, and only if every chosen line still touches direct stages in that copy.
        ...(actor.kind === "agent" ? { frozen: { verify: (plan: SyncPlan, inv: Inventory) => assertLinesDirect(rt, plan, inv, payload.keys!) } } : {}),
      }),
    }),
    request: async () => {
      const snapshot = (await bindingFor(rt, "sync-to-github", "github-sync", payload))!;
      return { action: "sync-to-github", targetId: "github-sync", snapshot, payload, summary: summarize(`${chosen.length} Zeilen nach GitHub schreiben`, stage!, [...new Set(chosen.map((l) => l.entryId))]) };
    },
  });
  return out;
}

// ---------------------------------------------------------------------------------------------------- Team sync

/** Merges the team file of the repository into the inventory (add only; `replace` is refused for everyone here, a human does it in the portal). Names only, no values. */
export async function teamPull(rt: Runtime, actor: Actor, options: { resolution?: "merge" | "replace" } = {}) {
  if (options.resolution === "replace") {
    const message = "Ersetzen des Inventars durch die Team-Datei darf nur ein Mensch im Portal.";
    await auditDenied(rt, actor, "team_pull", undefined, [], message);
    throw new PolicyError(message);
  }
  await gate(rt, actor, "team_pull");
  const remote = await readTeamBundle(rt);
  if (!remote) throw new PolicyError("Im Team-Repository gibt es keine Team-Datei.");
  const expectSha = remote.sha;
  // The merge adds what the file holds: its stages, entries (with the stages of their places), providers and templates. The decision looks at
  // those too, not only at the inventory as it is now.
  const incoming = incomingScope(rt, remote.bundle);
  const stages = [...new Set([...stagesInUse(rt), ...incoming.stages])];
  const stage = stages.length > 0 ? strictestStage(incoming.defs, stages) : undefined;
  return perform(rt, actor, {
    tool: "team_pull",
    stage,
    stages,
    targetIds: [],
    forceApproval: incoming.reasons.length > 0,
    run: async () => {
      await authorize(rt, { actor, action: "team.sync.apply", subject: { mode: "merge" } });
      // What the merge brings in is judged again right before it happens: it must be what the decision above looked at.
      const verify = actor.kind === "agent" ? { verify: (bundle: Inventory) => { if (incomingScope(rt, bundle).fingerprint !== incoming.fingerprint) throw new PolicyError("Das Inventar hat sich waehrend der Aktion geaendert: sie wird nicht ausgefuehrt."); } } : {};
      return applyTeamSync(rt, { expectSha, resolution: "merge", ...verify });
    },
    request: async () => {
      const payload: ApprovalPayload = { expectSha, expectScopeHash: incoming.fingerprint };
      const snapshot = (await bindingFor(rt, "team-pull", "team-sync", payload))!;
      const text = incoming.reasons.length > 0 ? "Team-Datei aus dem Repository in das Inventar uebernehmen (nur Hinzufuegen). Die Datei bringt Neues mit, das ein Agent nicht selbst anlegen darf: neue Stages, Live-Ziele, Adressen in params, neue Anbieter oder neue Ressourcen-Zuordnungen." : "Team-Datei aus dem Repository in das Inventar uebernehmen (nur Hinzufuegen)";
      return { action: "team-pull", targetId: "team-sync", snapshot, payload, summary: summarize(text, stage!, []) };
    },
  });
}

/**
 * What merging a team file would bring in that an agent could not create directly: the stages the new entries touch (their own and the
 * ones their places name, judged with the stage definitions after the merge and against the entries of the inventory and of the file),
 * new stage definitions, live stages, network targets in params, new providers, new resource mappings. `reasons` (new-stages,
 * live-targets, network-params, new-providers, new-resource-map) is empty when there is nothing of that kind. `fingerprint` is a hash of
 * everything that decides (what is added, the stages and kinds, the reasons): an approval binds to it.
 */
export function incomingScope(rt: Runtime, bundle: Inventory): { stages: string[]; defs: Runtime["inventory"]["stages"]; reasons: string[]; fingerprint: string } {
  const known = new Set(rt.inventory.stages.map((d) => d.id));
  const newStages = bundle.stages.filter((d) => !known.has(d.id));
  const defs = [...rt.inventory.stages, ...newStages];
  const secrets = bundle.secrets.filter((s) => !rt.inventory.getSecret(s.id));
  const variables = bundle.variables.filter((v) => !rt.inventory.getVariable(v.id));
  const templates = bundle.envTemplates.filter((t) => !rt.inventory.data.envTemplates.some((x) => x.id === t.id));
  const newProviders = bundle.providers.filter((p) => !rt.inventory.data.providers.some((x) => x.id === p.id));
  const resourceMap = (bundle.resourceMap ?? []).filter((m) => !(rt.inventory.data.resourceMap ?? []).some((x) => x.kind === m.kind && x.repo === m.repo && (x.stage ?? "") === (m.stage ?? "")));
  // The entries as they will be after the merge: collisions are judged against both the inventory and the new entries.
  const after = { stages: defs, data: { secrets: [...rt.inventory.data.secrets, ...secrets], variables: [...rt.inventory.data.variables, ...variables] } };
  const stages = new Set<string>(newStages.map((d) => d.id));
  for (const e of secrets) for (const st of entryStagesIn(after, "secret", e)) stages.add(st);
  for (const e of variables) for (const st of entryStagesIn(after, "variable", e)) stages.add(st);
  for (const t of templates) stages.add(t.stage);
  for (const m of resourceMap) if (m.stage !== undefined) stages.add(m.stage);
  const reasons: string[] = [];
  if (newStages.length > 0) reasons.push("new-stages");
  if ([...stages].some((st) => stageKind(defs, st) === "live")) reasons.push("live-targets");
  if (secrets.some((s) => networkParamKeys(s.params).length > 0)) reasons.push("network-params");
  if (newProviders.length > 0) reasons.push("new-providers");
  if (resourceMap.length > 0) reasons.push("new-resource-map");
  const added = { secrets: secrets.map((e) => e.id).sort(), variables: variables.map((e) => e.id).sort(), templates: templates.map((e) => e.id).sort(), providers: newProviders.map((e) => e.id).sort(), resourceMap: resourceMap.map((m) => [m.kind, m.repo, m.stage ?? ""].join("|")).sort() };
  const sorted = [...stages].sort();
  const fingerprint = hashOf({ added, stages: sorted, kinds: sorted.map((st) => stageKind(defs, st)), reasons: [...reasons].sort() });
  return { stages: [...stages], defs, reasons, fingerprint };
}

/** Pushes the inventory (names, no values) as the team file. */
export async function teamPush(rt: Runtime, actor: Actor) {
  await gate(rt, actor, "team_push");
  const plan = await planTeamPush(rt);
  const stages = stagesInUse(rt);
  const stage = stages.length > 0 ? strictest(rt, stages) : undefined;
  return perform(rt, actor, {
    tool: "team_push",
    stage,
    stages,
    targetIds: [],
    run: async () => {
      await authorize(rt, { actor, action: "team.sync.push" });
      return pushTeamSync(rt, { confirm: true, expectLocalHash: plan.localHash, expectRemoteSha: plan.remoteSha });
    },
    request: async () => {
      const payload: ApprovalPayload = { expectLocalHash: plan.localHash, expectRemoteSha: plan.remoteSha };
      const snapshot = (await bindingFor(rt, "team-push", "team-sync", payload))!;
      return { action: "team-push", targetId: "team-sync", snapshot, payload, summary: summarize("Inventar (ohne Werte) als Team-Datei ins Repository schieben", stage!, []) };
    },
  });
}

// ---------------------------------------------------------------------------------------------------- Binding

/** Per process: the hashes of line contents inside a binding cannot be compared with a hash computed anywhere else. */
const BINDING_SALT = globalThis.crypto.randomUUID();

/**
 * What a line of a sync writes, as a salted hash: for a variable its expected value, its load source and its places; for a secret its
 * settings and the fingerprint of the stored value. A change after the approval changes the hash. Null: the entry is gone. Never the value.
 */
export async function lineContentBinding(rt: Runtime, line: SyncLine, inv: Inventory = rt.inventory.data): Promise<string | null> {
  if (line.kind === "variable") {
    const v = inv.variables.find((x) => x.id === line.entryId);
    return v ? hashOf({ salt: BINDING_SALT, value: v.value ?? null, from: v.from ?? null, places: v.places, stage: v.stage }) : null;
  }
  const secret = inv.secrets.find((x) => x.id === line.entryId);
  if (!secret) return null;
  const stored = await secretValueSource(rt)?.info(line.entryId);
  return hashOf({ salt: BINDING_SALT, entry: secretApprovalSnapshot(secret).hash, fingerprint: stored?.fingerprint ?? null });
}

/** The binding of a sync: the chosen lines of a plan and what each writes, judged against the inventory `inv`. Null: a line is gone or skipped, or an entry is gone. */
async function syncBinding(rt: Runtime, payload: ApprovalPayload, plan: SyncPlan, inv: Inventory): Promise<ApprovalSnapshot | null> {
  const lines = payload.keys!.map((k) => plan.lines.find((l) => l.key === k));
  if (lines.some((l) => !l || l.action === "skip")) return null;
  const chosen = lines as SyncLine[];
  const contents = await Promise.all(chosen.map((l) => lineContentBinding(rt, l, inv)));
  if (contents.includes(null)) return null;
  return { hash: hashOf(chosen.map((l, i) => [l.key, l.action, l.reason, l.stage, l.production, contents[i]])), view: { lines: chosen.length, stages: [...new Set(chosen.map((l) => l.stage))] } };
}

/**
 * What an approval is bound to, for each action: a hash that changes when anything the action depends on changes. Computed when the
 * approval is made and again when it is executed; a difference makes the approval stale. Null: what it was for is gone.
 */
export async function bindingFor(rt: Runtime, action: ApprovalAction, targetId: string, payload: ApprovalPayload = {}): Promise<ApprovalSnapshot | null> {
  const now = bindingNow(rt, action, targetId, payload);
  if (now !== undefined) return now;
  switch (action) {
    case "sync-to-github":
      return syncBinding(rt, payload, await planGitHubSync(rt, { kind: "human", name: "binding" }, payload.repo ? { repo: payload.repo } : {}), rt.inventory.data);
    case "team-pull": {
      // The remote sha AND what the merge would bring in: the same file merged into a changed inventory is another approval.
      const remote = await readTeamBundle(rt);
      return remote ? { hash: hashOf({ pull: remote.sha, scope: incomingScope(rt, remote.bundle).fingerprint }), view: { remote: remote.sha } } : null;
    }
    default: {
      // team-push: the other actions are bound without waiting (`bindingNow`) and never get here.
      const plan = await planTeamPush(rt);
      return { hash: hashOf({ push: plan.localHash, remote: plan.remoteSha }), view: { local: plan.localHash } };
    }
  }
}

/**
 * The binding of the actions that can be computed without waiting (no network): the secret and variable actions and the review actions.
 * `undefined` for the others (sync, team). Called in the same turn of the event loop as the change the approval releases.
 */
function bindingNow(rt: Runtime, action: ApprovalAction, targetId: string, payload: ApprovalPayload): ApprovalSnapshot | null | undefined {
  switch (action) {
    case "issue":
    case "renew": {
      const secret = rt.inventory.getSecret(targetId);
      return secret ? secretApprovalSnapshot(secret) : null;
    }
    case "apply-variable": {
      const variable = rt.inventory.getVariable(targetId);
      return variable ? variableApprovalSnapshot(variable) : null;
    }
    case "confirm-review":
    case "write-targets":
    case "revoke": {
      const pending = rt.issuances.get(targetId);
      if (!pending) return null;
      const secret = rt.inventory.getSecret(pending.secretId);
      const hash = hashOf({ review: pending.id, report: pending.report.id, secret: secret ? secretApprovalSnapshot(secret).hash : null, ticks: [...(payload.ticks ?? [])].sort(), revoke: action === "revoke" });
      return { hash, view: { review: pending.id, secret: pending.secretId, stage: pending.report.stage } };
    }
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------------------------------- Approvals

/** Pending and approved (not yet executed) approvals of the calling agent, as the agent may see them: no code, no hash. */
export async function listPendingApprovals(rt: Runtime, actor: Actor): Promise<AgentApprovalView[]> {
  return readOp(rt, actor, {
    tool: "list_approvals",
    targetIds: [],
    run: () => {
      rt.approvals.expireDue();
      return rt.approvals
        .list()
        .filter((a) => a.agent !== undefined && (a.state === "pending" || (a.state === "approved" && a.used !== true)) && actor.kind === "agent" && sameAgent(a.agent, agentIdentityOf(actor)))
        .map(agentApprovalView);
    },
  });
}

/** One approval of the calling agent (its own, as the agent view). */
export async function getAgentApproval(rt: Runtime, actor: Actor, approvalId: string): Promise<AgentApprovalView> {
  return readOp(rt, actor, {
    tool: "list_approvals",
    targetIds: [],
    run: () => {
      rt.approvals.expireDue();
      const a = rt.approvals.get(approvalId);
      if (!a || !a.agent || actor.kind !== "agent" || !sameAgent(a.agent, agentIdentityOf(actor))) throw new PolicyError(`Anfrage nicht gefunden: ${approvalId}`, "approval-not-found");
      return agentApprovalView(a);
    },
  });
}

export interface ApprovalCodeView {
  approvalId: string;
  /** The one-time code. Shown to the human only; the portal never sends it on an agent route. */
  code: string;
  validUntil: string;
  summary: string;
}

/**
 * Shows the human the one-time code of a pending approval (a new one each time; the count of wrong tries carries over). HUMAN ONLY:
 * the router offers it on the portal route with the launch secret and CSRF, never on an agent route, and this refuses an agent actor.
 */
export async function revealApprovalCode(rt: Runtime, actor: Actor, approvalId: string): Promise<ApprovalCodeView> {
  if (actor.kind !== "human") throw new PolicyError("Den Freigabe-Code zeigt nur ein Mensch im Portal.");
  rt.approvals.expireDue();
  const a = rt.approvals.get(approvalId);
  if (!a) throw new PolicyError(`Anfrage nicht gefunden: ${approvalId}`, "approval-not-found");
  if (a.state !== "pending" || a.approvalMode !== "code") throw new PolicyError("Fuer diese Anfrage gibt es keinen Code.");
  await authorize(rt, { actor, action: "approval.resolve", subject: { approvalId, requestedBy: a.requestedBy, requestedByRef: a.requestedByRef } });
  const shown = rt.approvals.showCode(approvalId);
  return { approvalId, code: shown.code, validUntil: shown.validUntil, summary: a.summary! };
}

export type ExecuteApprovalResult = { status: "executed"; approvalId: string; action: ApprovalAction; result: unknown };

const NOT_USABLE: Readonly<Record<string, string>> = Object.freeze({
  denied: "Die Freigabe wurde abgelehnt.",
  stale: "Die Freigabe ist verfallen: der Eintrag hat sich seit der Anfrage geaendert.",
  expired: "Die Freigabe ist abgelaufen.",
  failed: "Die Freigabe wurde schon ausgefuehrt und ist gescheitert. Eine neue anfragen.",
});

/**
 * Runs an approved action as the agent that asked. Checks, in this order: kill switch and token scope, that the agent is the one that
 * asked (name, session, token), that the approval is open, unexpired and unused, the proof of the mode (code with at most three tries,
 * the portal decision, or the chat when the configuration allows it), and that what it was bound to is unchanged. Then it marks the
 * approval used (single use, whatever the outcome) and runs the action; the audit entry is written before.
 */
export async function executeApproval(rt: Runtime, actor: Actor, input: { approvalId: string; code?: string }): Promise<ExecuteApprovalResult> {
  if (actor.kind !== "agent") throw new PolicyError("Freigaben fuehrt ein Agent aus. Ein Mensch gibt sie im Portal frei.");
  const deny = async (message: string, a?: Approval, code?: string): Promise<never> => {
    await auditDenied(rt, actor, a?.tool ?? "execute_approval", a?.stage, a?.targetIds ?? [], message, a?.id);
    throw new PolicyError(message, code);
  };
  const first = decideAgentAction(rt, actor, { tool: "execute_approval" });
  if (first.decision === "deny") {
    // An approval must not survive the switch: it ends now, not only when an agent route meets the switch.
    if (first.code === "kill-switch") applyKillSwitch(rt);
    return deny(first.reason, undefined, first.code);
  }
  rt.approvals.expireDue();
  const a = rt.approvals.get(input.approvalId);
  if (!a || a.approvalMode === undefined || !a.agent || !sameAgent(a.agent, agentIdentityOf(actor))) return deny(`Anfrage nicht gefunden: ${input.approvalId}`, undefined, "approval-not-found");
  if (a.used) return deny("Die Freigabe wurde schon benutzt.", a);
  if (a.state !== "pending" && a.state !== "approved") return deny(NOT_USABLE[a.state]!, a);
  const again = decideStages(rt, actor, a.tool!, a.stages!);
  if (again.decision === "deny") {
    // The switch can flip between the first look and this one: the approval ends then, too.
    if (again.code === "kill-switch") applyKillSwitch(rt);
    return deny(again.reason, a, again.code);
  }
  if (a.state === "pending") {
    // The legacy token names no agent: a decision without the one-time code is not enough for it, whatever mode the approval was made in.
    if (isLegacyScope(actor.tokenScope) && a.approvalMode !== "code") return deny("Der Token laesst nur die Freigabe mit Code zu.", a);
    if (a.approvalMode === "portal") return deny("Der Nutzer hat die Freigabe im Portal noch nicht erteilt.", a);
    if (a.approvalMode === "chat") {
      if (rt.config.policy.agents.liveApproval !== "chat") return deny("Der Chat-Modus ist in der Konfiguration nicht eingeschaltet.", a);
      rt.approvals.approve(a.id, "chat");
    } else {
      if (!input.code) return deny("Es fehlt der Code. Der Nutzer liest ihn im Portal (Reiter Freigaben).", a);
      const check = rt.approvals.checkCode(a.id, input.code);
      if (check === "wrong") return deny("Der Code ist falsch.", a);
      if (check === "locked") return deny("Zu viele falsche Codes: die Freigabe ist abgelehnt.", a);
      if (check === "no-code") return deny("Der Nutzer hat den Code im Portal noch nicht angezeigt.", a);
      if (check === "expired") return deny("Der Code ist abgelaufen. Der Nutzer zeigt im Portal einen neuen an.", a);
      rt.approvals.approve(a.id, "code");
    }
  }
  const payload = (rt.approvals.payloadOf(a.id) ?? {}) as ApprovalPayload;
  // A busy browser does not use the approval up: the agent tries again later.
  if ((a.action === "issue" || a.action === "renew") && rt.automation.isBrowserProvider(rt.providers.get(rt.inventory.getSecret(a.targetId)?.provider ?? "")) && rt.automation.isBusy()) throw new RunInProgressError();
  // Take the approval first (single use, atomic). What it was bound to is checked only after that, as late as possible before the change
  // (`runApproved` checks once more for the actions that can be checked without waiting), so nothing slips in between check and change.
  if (!rt.approvals.beginExecution(a.id)) return deny("Die Freigabe wird gerade ausgefuehrt oder wurde schon benutzt.", a);
  // The switch can flip between the first looks and the moment the approval is taken: look once more, now that nobody else can take it.
  if (agentsDisabled(rt)) {
    rt.approvals.abortExecution(a.id);
    applyKillSwitch(rt);
    return deny("Agenten sind abgeschaltet (Notschalter).", a, "kill-switch");
  }
  let stale: boolean;
  try {
    const bound = await bindingFor(rt, a.action, a.targetId, payload);
    stale = !bound || bound.hash !== a.snapshotHash;
    // The audit entry comes before the change (what cannot be logged does not happen). A failure here, or in the check above, leaves the approval usable.
    if (!stale) await recordAudit(rt, actor, { tool: a.tool!, stage: a.stage, targetIds: a.targetIds!, approvalId: a.id, mode: a.approvalMode, outcome: "ok", message: `approver: ${a.approver}` });
  } catch (err) {
    rt.approvals.abortExecution(a.id);
    throw err;
  }
  if (stale) {
    rt.approvals.finishExecution(a.id, "stale", STALE_TEXT);
    return deny(NOT_USABLE["stale"]!, a);
  }
  let result: unknown;
  try {
    result = await runApproved(rt, actor, a, payload);
    rt.approvals.finishExecution(a.id, "approved", "ausgefuehrt");
  } catch (err) {
    const message = errorText(err);
    rt.approvals.finishExecution(a.id, err instanceof StaleApprovalError ? "stale" : "failed", message.slice(0, 200));
    await auditAfter(rt, actor, a.tool!, a.stage, a.targetIds!, "error", message, { approvalId: a.id, mode: a.approvalMode });
    throw err;
  }
  return { status: "executed", approvalId: a.id, action: a.action, result };
}

const STALE_TEXT = "Der Eintrag hat sich seit der Anfrage geaendert, Freigabe verworfen.";

/** What the approval was bound to changed between the check and the change. */
class StaleApprovalError extends PolicyError {
  constructor() {
    super(NOT_USABLE["stale"]!);
    this.name = "StaleApprovalError";
  }
}

/** Does what the approval was for, as the agent. The approval was verified by the caller. */
async function runApproved(rt: Runtime, actor: Actor, a: Approval, payload: ApprovalPayload): Promise<unknown> {
  const via = { requestedBy: a.requestedByRef, approvalId: a.id };
  // The last look at what the approval was bound to, in the same turn of the event loop as the change that follows (no await in between).
  const fresh = bindingNow(rt, a.action, a.targetId, payload);
  if (fresh !== undefined && (!fresh || fresh.hash !== a.snapshotHash)) throw new StaleApprovalError();
  switch (a.action) {
    case "issue":
    case "renew": {
      const secret = rt.inventory.getSecret(a.targetId)!;
      if (rt.automation.isBrowserProvider(rt.providers.get(secret.provider))) return startInBackground(rt, actor, a.targetId, () => issueWithApproval(rt, actor, a.targetId, via));
      return issueWithApproval(rt, actor, a.targetId, via);
    }
    case "apply-variable": {
      await authorize(rt, { actor, action: "variable.apply", subject: { variableId: a.targetId, stage: rt.inventory.getVariable(a.targetId)?.stage, approvalId: a.id, requestedBy: a.requestedBy, requestedByRef: a.requestedByRef } });
      // The hook may have waited: the last look at the binding comes after it, and the write uses a copy taken in the same turn (no await between).
      const fresh = bindingNow(rt, a.action, a.targetId, payload);
      if (!fresh || fresh.hash !== a.snapshotHash) throw new StaleApprovalError();
      const outcomes = await applyVariable(rt.github, rt.owner, structuredClone(rt.inventory.getVariable(a.targetId)!), { acknowledgedPublic: false });
      return { status: "applied", outcomes };
    }
    case "confirm-review":
    case "write-targets":
      return confirmIssuanceAs(rt, actor, a.targetId, { ticks: payload.ticks!, ...(payload.note ? { note: payload.note } : {}), by: `agent:${actor.name}` });
    case "revoke":
      return rejectIssuanceAs(rt, actor, a.targetId, payload.note, { by: `agent:${actor.name}` });
    case "sync-to-github":
      // Plan and write come from one copy of the inventory, and the binding is checked against that copy before anything is written.
      return applyGitHubSync(rt, actor, {
        keys: payload.keys!,
        confirmProduction: true,
        ...(payload.repo ? { repo: payload.repo } : {}),
        frozen: {
          verify: async (plan, inv) => {
            const bound = await syncBinding(rt, payload, plan, inv);
            if (!bound || bound.hash !== a.snapshotHash) throw new StaleApprovalError();
          },
        },
      });
    case "team-pull":
      await authorize(rt, { actor, action: "team.sync.apply", subject: { mode: "merge", approvalId: a.id } });
      // Checked synchronously inside the merge, after the file is fetched: what it brings in is what the user approved.
      return applyTeamSync(rt, {
        expectSha: payload.expectSha!,
        resolution: "merge",
        verify: (bundle) => {
          if (incomingScope(rt, bundle).fingerprint !== payload.expectScopeHash) throw new StaleApprovalError();
        },
      });
    case "team-push":
      await authorize(rt, { actor, action: "team.sync.push", subject: { approvalId: a.id } });
      return pushTeamSync(rt, { confirm: true, expectLocalHash: payload.expectLocalHash!, expectRemoteSha: payload.expectRemoteSha ?? null });
  }
}

// ---------------------------------------------------------------------------------------------------- Policy and audit views

export interface AgentPolicyView {
  enabled: boolean;
  directStages: string[];
  liveApproval: ApprovalMode;
  approvalTtlMinutes: number;
  /** Whether the confirming agent must differ from the starting one, per stage kind. */
  separateConfirmer: { live: boolean; other: boolean };
  tokenScope: { name: string; tools: string[]; stages: string[] } | null;
}

/** What the calling agent may do: the resolved policy and the scope of its token. */
export async function describeAgentPolicy(rt: Runtime, actor: Actor): Promise<AgentPolicyView> {
  return readOp(rt, actor, {
    tool: "agent_policy",
    targetIds: [],
    run: () => {
      const cfg = rt.config.policy.agents;
      return {
        enabled: !agentsDisabled(rt),
        directStages: agentDirectStages(rt),
        liveApproval: cfg.liveApproval,
        approvalTtlMinutes: cfg.approvalTtlMinutes,
        separateConfirmer: { live: cfg.requireSeparateConfirmer ?? true, other: cfg.requireSeparateConfirmer ?? false },
        tokenScope: actor.tokenScope ? { name: actor.tokenScope.name, tools: [...actor.tokenScope.tools], stages: [...actor.tokenScope.stages] } : null,
      };
    },
  });
}

/**
 * Recent audit entries, newest first, optionally of one item key or one agent. An agent sees its own entries (same name and same token);
 * the entries of all agents only with a token that lists `audit_all` by name. The approval id is never part of what an agent reads.
 */
export async function agentAuditLog(rt: Runtime, actor: Actor, filter: AuditFilter = {}): Promise<Omit<AuditEntry, "approvalId">[]> {
  return readOp(rt, actor, {
    tool: "audit_log",
    targetIds: [],
    run: async () => {
      if (!rt.audit?.recent) throw new PolicyError("Das Audit-Log kann nicht gelesen werden.");
      const all = actor.tokenScope?.tools.map(toolId).includes("audit_all") === true;
      const entries = await rt.audit.recent({ ...filter, limit: MAX_AUDIT_LIMIT });
      const token = actor.tokenScope && !isLegacyScope(actor.tokenScope) ? actor.tokenScope.name : null;
      const own = (e: AuditEntry): boolean => e.agentName === actor.name && (e.token ?? null) === token;
      return entries
        .filter((e) => all || own(e))
        .slice(0, clampAuditLimit(filter.limit))
        .map(({ approvalId: _approvalId, ...rest }) => rest);
    },
  });
}
