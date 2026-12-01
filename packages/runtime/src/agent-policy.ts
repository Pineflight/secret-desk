import { agentDirectStageIds, stageKind } from "@secret-desk/core/portable";
import type { Actor } from "./agent-api-core.js";
import { readHostEnv } from "./host-core.js";
import type { RuntimeCore } from "./runtime-core.js";

// The pure part of agent actions v2 (SD-129): who an agent is, what its token allows, and the decision "allow / approval / deny" for one
// action. No Node API, no I/O: the policy reads the host configuration (`config.policy`, a file the agent cannot edit) and the host
// environment through the `env` capability.

/** What an agent says about itself (headers of the MCP client). Unverified labels, sanitized; they only label the audit log. */
export interface AgentIdentity {
  name: string;
  session?: string;
  itemKey?: string;
  /** Unique id of the scoped token the agent used (its name for a token without an id), when it used one. */
  token?: string;
}

/** What a scoped token allows (see `agent-tokens.ts`). `"*"` in a list stands for everything (the legacy single token). */
export interface AgentTokenScope {
  /** Name of the token (not the agent name). */
  name: string;
  /** Unique id of this token, made when it was created (a new token with the name of a revoked one gets another id). Absent: the legacy token. */
  id?: string;
  /** Tool ids without the `desk_` prefix. */
  tools: readonly string[];
  /** Stage ids. */
  stages: readonly string[];
}

/** The name of the scope of the legacy single token (no scoped token may use it). */
export const LEGACY_TOKEN_NAME = "legacy";

/** The principal id every caller of the legacy token gets: one shared identity, so the per-token and the global caps apply to it. */
export const LEGACY_PRINCIPAL_ID = "legacy";

/** The scope of the legacy single agent token: every tool, every stage (the policy still applies). */
export const FULL_AGENT_SCOPE: AgentTokenScope = Object.freeze({ name: LEGACY_TOKEN_NAME, tools: Object.freeze(["*"]), stages: Object.freeze(["*"]) });

/**
 * Tools that only read: allowed in every stage. `execute_approval` is among them: the approval it names carries the real check.
 * `read_inventory` covers the inventory reads (lists, entries, plans). `audit_all` widens `audit_log` from the caller's own entries to all
 * of them and counts only when a token lists it by name (`*` does not).
 */
export const READ_TOOLS = ["plan_run", "run_status", "get_evidence", "list_approvals", "execute_approval", "agent_policy", "audit_log", "audit_all", "read_inventory"] as const;
/** Tools that change something: direct in a direct stage, otherwise they need a user approval. */
export const MUTATING_TOOLS = [
  "start_run", "renew", "cancel_run", "confirm_review", "reject_review", "write_targets", "apply_variable", "sync_to_github", "team_pull", "team_push", "revoke",
  // The agent routes that predate v2 (add and change entries, export): each one is a tool of its own, so a token can list it and the policy applies.
  "add_secret", "update_secret", "add_provider", "add_env_template", "add_env_entry", "add_variable", "update_variable", "export_env",
] as const;
/** Actions that need an approval in every stage, also in a direct one. */
export const DESTRUCTIVE_TOOLS = ["revoke", "delete"] as const;
/** Actions no agent token can grant: they stay with a human. */
export const HUMAN_ONLY_TOOLS = ["paste_in", "connections", "stages", "policy", "import_replace", "team_replace", "force_confirm"] as const;

export type AgentToolId = (typeof READ_TOOLS)[number] | (typeof MUTATING_TOOLS)[number];

export type AgentDecisionCode = "human" | "kill-switch" | "human-only" | "unknown-tool" | "scope-tool" | "scope-stage" | "destructive" | "read" | "no-stage" | "direct-stage" | "approval-stage";

export interface AgentDecision {
  decision: "allow" | "approval" | "deny";
  code: AgentDecisionCode;
  /** German sentence for the caller; no value, no internal name. */
  reason: string;
}

/** The tool id without the `desk_` prefix of the MCP tool name. */
export const toolId = (name: string): string => (name.startsWith("desk_") ? name.slice(5) : name);

/** Sanitizes a label an agent sends about itself: harmless characters only, at most 40 of them, a fallback when nothing is left. */
export function sanitizeAgentLabel(raw: string | null | undefined, fallback = "agent"): string {
  const clean = (raw ?? "").replace(/[^A-Za-z0-9 ._:@/-]/g, "").replace(/\s+/g, " ").trim().slice(0, 40).trim();
  return clean || fallback;
}

/** The identity of an agent actor, as it is recorded: name always, session and item key when they were sent. */
export const agentIdentityOf = (actor: Pick<Actor, "name" | "session" | "itemKey" | "tokenScope">): AgentIdentity => ({
  name: actor.name,
  ...(actor.session ? { session: actor.session } : {}),
  ...(actor.itemKey ? { itemKey: actor.itemKey } : {}),
  // The unique id of the token when it has one: a new token with the name of a revoked one is not the same agent.
  ...(actor.tokenScope ? { token: actor.tokenScope.id ?? actor.tokenScope.name } : {}),
});

/** Whether a scope is the one of the legacy single token: it names no agent, so it cannot prove which agent a caller is. */
export const isLegacyScope = (scope: Pick<AgentTokenScope, "name"> | undefined): boolean => scope?.name === LEGACY_TOKEN_NAME;

/** Whether two identities are the same agent: name, session and token all equal (an absent session or token equals an absent one). */
export const sameAgent = (a: AgentIdentity, b: AgentIdentity): boolean => a.name === b.name && a.session === b.session && a.token === b.token;

type PolicyRuntime = Pick<RuntimeCore, "config" | "inventory" | "host">;

/** The kill switch: `policy.agents.enabled: false` in the host configuration, or `SECRET_DESK_AGENTS_OFF=1` read through the host. */
export const agentsDisabled = (rt: Pick<RuntimeCore, "config" | "host">): boolean => rt.config.policy.agents.enabled === false || readHostEnv(rt.host, "SECRET_DESK_AGENTS_OFF") === "1";

/** Stage ids an agent works on directly (see `agentDirectStageIds`). */
export const agentDirectStages = (rt: PolicyRuntime): string[] => agentDirectStageIds(rt.config, rt.inventory.stages);

/** Whether a stage is a live stage (production). */
export const isLiveStage = (rt: PolicyRuntime, stage: string): boolean => stageKind(rt.inventory.stages, stage) === "live";

/** Whether the agent that confirms a review must differ from the one that started it: the configured value, else on for live stages only. */
export const separateConfirmerRequired = (rt: PolicyRuntime, stage: string): boolean => rt.config.policy.agents.requireSeparateConfirmer ?? isLiveStage(rt, stage);

const scopeAllows = (list: readonly string[], item: string): boolean => list.includes("*") || list.includes(item);

/**
 * The decision for one action of an actor:
 *  - a human is always allowed (their own rules apply elsewhere);
 *  - the kill switch denies every agent action;
 *  - human-only actions and unknown tools are denied (no policy = no right);
 *  - a token scope that does not list the tool or the stage denies;
 *  - destructive actions (revoke, delete) need an approval in every stage;
 *  - reading is allowed; an action without a stage is allowed; in a direct stage it is allowed; in any other stage it needs an approval.
 * Pure: nothing is recorded here. The caller turns "approval" into a pending approval and "deny" into a `PolicyError`.
 */
export function decideAgentAction(rt: PolicyRuntime, actor: Pick<Actor, "kind" | "tokenScope">, input: { tool: string; stage?: string | undefined; destructive?: boolean }): AgentDecision {
  if (actor.kind === "human") return { decision: "allow", code: "human", reason: "Ein Mensch handelt." };
  const tool = toolId(input.tool);
  if (agentsDisabled(rt)) return { decision: "deny", code: "kill-switch", reason: "Agenten sind abgeschaltet (Notschalter)." };
  if ((HUMAN_ONLY_TOOLS as readonly string[]).includes(tool)) return { decision: "deny", code: "human-only", reason: "Diese Aktion darf nur ein Mensch." };
  const isRead = (READ_TOOLS as readonly string[]).includes(tool);
  if (!isRead && !(MUTATING_TOOLS as readonly string[]).includes(tool)) return { decision: "deny", code: "unknown-tool", reason: "Unbekannte Aktion: ohne Richtlinie kein Recht." };
  const scope = actor.tokenScope;
  if (scope && !scopeAllows(scope.tools.map(toolId), tool)) return { decision: "deny", code: "scope-tool", reason: "Der Token erlaubt dieses Werkzeug nicht." };
  if (scope && input.stage !== undefined && !scopeAllows(scope.stages, input.stage)) return { decision: "deny", code: "scope-stage", reason: "Der Token erlaubt diese Stage nicht." };
  if (input.destructive === true || (DESTRUCTIVE_TOOLS as readonly string[]).includes(tool)) return { decision: "approval", code: "destructive", reason: "Widerrufen und Loeschen braucht in jeder Stage eine Freigabe." };
  if (isRead) return { decision: "allow", code: "read", reason: "Lesen ist erlaubt." };
  if (input.stage === undefined) return { decision: "allow", code: "no-stage", reason: "Die Aktion betrifft keine Stage." };
  if (agentDirectStages(rt).includes(input.stage)) return { decision: "allow", code: "direct-stage", reason: "Agenten duerfen in dieser Stage direkt handeln." };
  return { decision: "approval", code: "approval-stage", reason: `Stage ${input.stage} braucht eine Freigabe des Nutzers.` };
}
