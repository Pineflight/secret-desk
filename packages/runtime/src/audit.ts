import type { Actor } from "./agent-api-core.js";
import { PolicyError } from "./agent-api-core.js";
import { isLegacyScope } from "./agent-policy.js";
import type { RuntimeCore } from "./runtime-core.js";

// The audit log of agent actions (SD-129): the interface and the helper that every agent operation calls. Portable: the file that writes
// the log lives in `audit-file.ts` (Node host entry only). An embedder without files passes its own sink (a database, a log service).

export type AuditOutcome = "ok" | "denied" | "pending-approval" | "error";

/** One line of the log. Names, ids and outcomes only: never a value. */
export interface AuditEntry {
  time: string;
  /** Tool id without the `desk_` prefix. */
  tool: string;
  actorKind: "human" | "agent";
  agentName: string | null;
  session: string | null;
  itemKey: string | null;
  /** Name of the scoped token the agent used (absent for the legacy token and for humans). */
  token?: string;
  stage: string | null;
  targetIds: string[];
  approvalId?: string;
  /** Approval mode that released the action (`code`, `portal`, `chat`) when one did. */
  mode?: string;
  outcome: AuditOutcome;
  message?: string;
}

export interface AuditFilter {
  itemKey?: string;
  agentName?: string;
  /** Newest first, at most this many (default 50, at most 500). */
  limit?: number;
}

/** Where agent actions are recorded. `append` must not return before the entry is durable: a throw fails the agent action. */
export interface AuditSink {
  append(entry: AuditEntry): void | Promise<void>;
  /** Recent entries, newest first. Optional: a sink that cannot read back is write-only. */
  recent?(filter?: AuditFilter): AuditEntry[] | Promise<AuditEntry[]>;
}

export const MAX_AUDIT_LIMIT = 500;
export const DEFAULT_AUDIT_LIMIT = 50;

/** The number of entries a caller gets: 1 to 500, default 50. */
export const clampAuditLimit = (limit: number | undefined): number => Math.min(Math.max(1, Math.trunc(limit ?? DEFAULT_AUDIT_LIMIT)), MAX_AUDIT_LIMIT);

/** Applies a filter to entries in write order (oldest first) and returns them newest first. Shared by the sinks. */
export function filterAudit(entries: readonly AuditEntry[], filter: AuditFilter = {}): AuditEntry[] {
  const limit = clampAuditLimit(filter.limit);
  return entries
    .filter((e) => (filter.itemKey === undefined || e.itemKey === filter.itemKey) && (filter.agentName === undefined || e.agentName === filter.agentName))
    .slice()
    .reverse()
    .slice(0, limit);
}

/** A sink in memory: for tests and for embedders that read the entries themselves. */
export class MemoryAuditSink implements AuditSink {
  readonly entries: AuditEntry[] = [];
  append(entry: AuditEntry): void {
    this.entries.push(structuredClone(entry));
  }
  recent(filter?: AuditFilter): AuditEntry[] {
    return filterAudit(this.entries, filter);
  }
}

/** What the caller says about the action; the actor and the time are added. */
export interface AuditRecord {
  tool: string;
  stage?: string | undefined;
  targetIds?: readonly string[];
  approvalId?: string | undefined;
  mode?: string | undefined;
  outcome: AuditOutcome;
  message?: string | undefined;
}

/**
 * Writes one entry for an actor. Fails closed: without a sink, or when the sink throws, this throws a `PolicyError` and the caller's
 * action must not go on (an agent action that cannot be logged does not happen). The sink's own error text is not passed on.
 */
export async function recordAudit(rt: Pick<RuntimeCore, "audit" | "now">, actor: Pick<Actor, "kind" | "name" | "session" | "itemKey" | "tokenScope">, record: AuditRecord): Promise<void> {
  if (!rt.audit) throw new PolicyError("Es ist kein Audit-Log eingerichtet: Agenten-Aktionen werden nicht ohne Protokoll ausgefuehrt.");
  const entry: AuditEntry = {
    time: rt.now().toISOString(),
    tool: record.tool.startsWith("desk_") ? record.tool.slice(5) : record.tool,
    actorKind: actor.kind,
    agentName: actor.kind === "agent" ? actor.name : null,
    session: actor.session ?? null,
    itemKey: actor.itemKey ?? null,
    ...(actor.kind === "agent" && actor.tokenScope && !isLegacyScope(actor.tokenScope) ? { token: actor.tokenScope.name } : {}),
    stage: record.stage ?? null,
    targetIds: [...(record.targetIds ?? [])],
    ...(record.approvalId ? { approvalId: record.approvalId } : {}),
    ...(record.mode ? { mode: record.mode } : {}),
    outcome: record.outcome,
    ...(record.message ? { message: record.message.slice(0, 200) } : {}),
  };
  try {
    await rt.audit.append(entry);
  } catch {
    throw new PolicyError("Das Audit-Log ist nicht beschreibbar: die Aktion wurde abgebrochen.");
  }
}
