import { secretApprovalSnapshot, sha256Hex, variableApprovalSnapshot, type ActorRef, type ApprovalSnapshot, type InventoryStoreCore } from "@secret-desk/core/portable";
import { PolicyError } from "./agent-api-core.js";
import { sameAgent, type AgentIdentity } from "./agent-policy.js";

/** stale = der Eintrag hat sich seit der Anfrage geaendert, die Freigabe wurde verworfen. */
export type ApprovalState = "pending" | "approved" | "denied" | "failed" | "stale" | "expired";
/** What an approval releases. `issue` and `apply-variable` are the original two; the rest belong to agent actions v2. */
export type ApprovalAction = "issue" | "apply-variable" | "confirm-review" | "write-targets" | "sync-to-github" | "team-pull" | "team-push" | "renew" | "revoke";
/** How the user proves an approval (agent actions v2): one-time code, decision in the portal, or the chat alone. */
export type ApprovalMode = "code" | "portal" | "chat";

/** Alphabet of the one-time code: no 0/O, 1/I/L, so a code read aloud or typed from a screen stays unambiguous. */
export const APPROVAL_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const APPROVAL_CODE_LENGTH = 8;
/** A code is valid this long from the moment it is shown to the human. */
export const APPROVAL_CODE_VALID_MS = 5 * 60_000;
/** Wrong codes allowed before the approval is denied. */
export const APPROVAL_CODE_MAX_ATTEMPTS = 3;
/** Open approvals one agent may hold at a time: a loop that asks again and again cannot bury the user in requests. */
export const MAX_PENDING_PER_AGENT = 20;
/** Open approvals one token (principal) may hold: the agent name and session are free labels, so several identities under one token share this cap. */
export const MAX_PENDING_PER_PRINCIPAL = 20;
/** Open approvals of all agents together. */
export const MAX_PENDING_TOTAL = 100;
/** Finished approvals (denied, failed, stale, expired, used) stay this long for the portal list, then they are forgotten. */
export const TERMINAL_RETAIN_MS = 60 * 60_000;
/** At most this many finished approvals are kept, newest first. */
export const MAX_TERMINAL_RETAINED = 200;

/** Limits and hooks of an `ApprovalQueue`. */
export interface ApprovalQueueOptions {
  /** Whether the agent kill switch is on: while it is, every open approval of an agent ends on the next look at the queue. */
  killed?: () => boolean;
  maxPerPrincipal?: number;
  maxTotal?: number;
}

/** The text of an approval ended by the kill switch. */
export const KILL_SWITCH_RESULT = "Agenten abgeschaltet (Notschalter), Freigabe beendet.";

/** What `ApprovalQueue.create` takes for an approval of agent actions v2. */
export interface ApprovalV2Input {
  /** The agent tool that asked (`start_run`, `revoke`, ...): the policy is asked again with it when the approval is executed. */
  tool: string;
  stage?: string | undefined;
  /** Every stage the action touches (the policy is asked again over all of them when the approval is executed). */
  stages?: string[] | undefined;
  targetIds: string[];
  /** What will happen, in plain words: stage, target ids, never a value. */
  summary: string;
  /** How long the approval stays valid. */
  ttlMs: number;
  mode: ApprovalMode;
  agent: AgentIdentity;
  /** The exact input of the action, kept in memory so the executor runs what was approved and nothing else. Never a value. */
  payload?: unknown;
}

/** Outcome of `ApprovalQueue.checkCode`. */
export type CodeCheck = "ok" | "wrong" | "no-code" | "expired" | "locked";

export interface Approval {
  id: string;
  action: ApprovalAction;
  /** Id des Secrets (issue) oder der Variable (apply-variable). */
  targetId: string;
  requestedBy: string;
  /** Who asked, as a reference (name and kind, plus an opaque principal id when there is one). `requestedBy` stays for compatibility. */
  requestedByRef: ActorRef;
  reason: string | null;
  createdAt: string;
  state: ApprovalState;
  /**
   * Der Inhalt, den der Mensch freigibt (Ziele, Sollwert, Stage ...), und ein Hash darueber. Beim Freigeben wird der Hash
   * neu berechnet: Hat jemand den Eintrag seit der Anfrage geaendert, wird die Freigabe verworfen.
   */
  snapshotHash: string;
  snapshot: ApprovalSnapshot["view"];
  /** Kurztext nach der Ausfuehrung, nie ein Wert. */
  result?: string;
  /** Who approved or denied (name, kind and an opaque principal id when there is one). Set when an actor resolves the request, never a value. */
  decidedBy?: ActorRef;
  decidedAt?: string;
  // ---- Agent actions v2 (all absent on an approval of the original flow). `snapshotHash` is the binding hash of the exact action.
  stage?: string;
  /** Every stage the action touches; `stage` is the strictest of them. */
  stages?: string[];
  targetIds?: string[];
  summary?: string;
  expiresAt?: string;
  approvalMode?: ApprovalMode;
  /** The agent tool that asked. */
  tool?: string;
  /** The agent that asked: only this agent (name and session) may execute the approval. */
  agent?: AgentIdentity;
  /** Who gave the proof: the portal user, or "code". */
  approver?: string;
  /** The approval was executed (or tried): it cannot run again. */
  used?: boolean;
  usedAt?: string;
}

/** Salted hash of a one-time code and what limits it. Lives next to the queue, never on an `Approval` (so no view can leak it). */
interface CodeRecord {
  salt: string;
  hash: string;
  validUntil: number;
  attempts: number;
}

const randomHex = (bytes: number): string => [...globalThis.crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** An 8-character code from the unambiguous alphabet, without modulo bias. */
function randomCode(): string {
  const limit = 256 - (256 % APPROVAL_CODE_ALPHABET.length);
  let out = "";
  while (out.length < APPROVAL_CODE_LENGTH) {
    for (const b of globalThis.crypto.getRandomValues(new Uint8Array(16))) {
      if (b < limit && out.length < APPROVAL_CODE_LENGTH) out += APPROVAL_CODE_ALPHABET[b % APPROVAL_CODE_ALPHABET.length];
    }
  }
  return out;
}

/** Upper case, no spaces or dashes: how a person may type the code. */
export const normalizeApprovalCode = (code: string): string => code.toUpperCase().replace(/[\s-]/g, "");

const codeHash = (salt: string, approvalId: string, code: string): string => sha256Hex(`${salt}:${approvalId}:${code}`);

/** Compares two texts without stopping at the first difference. */
export function constantTimeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

/**
 * What an agent may see of an approval: what it asked for, its state and deadline. Nothing else: no code, no hash, no snapshot, no
 * identity of the approver beyond the mode. Built field by field, so a field added to `Approval` later is not exposed by accident.
 */
export interface AgentApprovalView {
  id: string;
  action: ApprovalAction;
  state: ApprovalState;
  summary: string;
  stage: string | null;
  targets: string[];
  createdAt: string;
  expiresAt: string | null;
  approvalMode: ApprovalMode | null;
  used: boolean;
  result: string | null;
}

export function agentApprovalView(a: Approval): AgentApprovalView {
  return {
    id: a.id,
    action: a.action,
    state: a.state,
    summary: a.summary ?? "",
    stage: a.stage ?? null,
    targets: [...(a.targetIds ?? [a.targetId])],
    createdAt: a.createdAt,
    expiresAt: a.expiresAt ?? null,
    approvalMode: a.approvalMode ?? null,
    used: a.used === true,
    result: a.result ?? null,
  };
}

/**
 * Anfragen, die ein Mensch freigeben muss (zum Beispiel ein neuer Wert in staging oder production durch einen Agenten).
 * Nur im Arbeitsspeicher: Nach einem Neustart sind offene Anfragen weg und werden neu gestellt.
 */
export class ApprovalQueue {
  readonly #items = new Map<string, Approval>();
  /** Anfragen, die gerade abgearbeitet werden: ein zweites approve/deny darf nicht noch einmal arbeiten. */
  readonly #busy = new Set<string>();
  readonly #now: () => Date;
  readonly #codes = new Map<string, CodeRecord>();
  readonly #payloads = new Map<string, unknown>();
  readonly #killed: () => boolean;
  readonly #maxPerPrincipal: number;
  readonly #maxTotal: number;

  /** `now` is the clock that stamps `createdAt` and `decidedAt` (default: the system clock). The runtime passes its own, so every time in a runtime comes from one clock. */
  constructor(now: () => Date = () => new Date(), options: ApprovalQueueOptions = {}) {
    this.#now = now;
    this.#killed = options.killed ?? ((): boolean => false);
    this.#maxPerPrincipal = options.maxPerPrincipal ?? MAX_PENDING_PER_PRINCIPAL;
    this.#maxTotal = options.maxTotal ?? MAX_PENDING_TOTAL;
  }

  /** Forgets finished approvals that are old, and the oldest ones beyond the count kept, with their codes and payloads. */
  #prune(): void {
    const nowMs = this.#now().getTime();
    const finished = [...this.#items.values()]
      .filter((a) => !this.#busy.has(a.id) && a.state !== "pending" && !(a.state === "approved" && a.approvalMode !== undefined && a.used !== true))
      .map((a) => ({ a, at: Date.parse(a.usedAt ?? a.decidedAt ?? a.expiresAt ?? a.createdAt) }))
      .sort((x, y) => y.at - x.at);
    finished.forEach(({ a, at }, index) => {
      if (index < MAX_TERMINAL_RETAINED && nowMs - at <= TERMINAL_RETAIN_MS) return;
      this.#items.delete(a.id);
      this.#codes.delete(a.id);
      this.#payloads.delete(a.id);
    });
  }

  /** Markiert eine offene Anfrage atomar als "in Bearbeitung". false, wenn sie nicht offen oder schon in Bearbeitung ist. */
  begin(id: string): boolean {
    const item = this.#items.get(id);
    if (!item || item.state !== "pending" || this.#busy.has(id)) return false;
    this.#busy.add(id);
    return true;
  }

  /**
   * Called after the inventory file changed from outside (CLI, script, team sync): every open request whose entry no longer
   * has the content that was requested becomes stale right away, not only when somebody tries to approve it.
   * Returns the ids that were made stale.
   */
  revalidate(inventory: InventoryStoreCore): string[] {
    const stale: string[] = [];
    for (const a of this.#items.values()) {
      if (a.state !== "pending" || this.#busy.has(a.id) || (a.action !== "issue" && a.action !== "apply-variable")) continue;
      const target = a.action === "issue" ? inventory.getSecret(a.targetId) : inventory.getVariable(a.targetId);
      const hash = !target ? null : a.action === "issue" ? secretApprovalSnapshot(target as never).hash : variableApprovalSnapshot(target as never).hash;
      if (hash === a.snapshotHash) continue;
      a.state = "stale";
      a.result = "Der Eintrag hat sich seit der Anfrage geaendert, Freigabe verworfen.";
      stale.push(a.id);
    }
    return stale;
  }

  create(input: { action: ApprovalAction; targetId: string; requestedBy: string; requestedByRef?: ActorRef; reason?: string | null; now?: Date; snapshot: ApprovalSnapshot; v2?: ApprovalV2Input }): Approval {
    // An approval of agent actions v2 is only reused for the same agent (name, session, token) and never for a request of the original flow, and the other way round.
    const sameAsker = (a: Approval): boolean => (input.v2 ? a.agent !== undefined && sameAgent(a.agent, input.v2.agent) : a.approvalMode === undefined);
    const open = [...this.#items.values()].find((a) => a.action === input.action && a.targetId === input.targetId && a.state === "pending" && sameAsker(a));
    if (open) {
      if (open.snapshotHash === input.snapshot.hash) return open;
      // Anderer Inhalt als bei der offenen Anfrage: die alte kann nicht mehr freigegeben werden.
      open.state = "stale";
      open.result = "Der Eintrag hat sich seit der Anfrage geaendert, Freigabe verworfen.";
      this.#codes.delete(open.id);
    }
    this.#prune();
    if (input.v2) {
      const pending = [...this.#items.values()].filter((a) => a.state === "pending" && a.agent !== undefined);
      if (pending.filter((a) => sameAgent(a.agent!, input.v2!.agent)).length >= MAX_PENDING_PER_AGENT) {
        throw new PolicyError(`Es warten schon ${MAX_PENDING_PER_AGENT} Freigaben dieses Agenten. Erst der Nutzer entscheidet ueber die offenen.`, "too-many-approvals");
      }
      // The name and the session of an agent are free labels: the token (its principal) is the identity that counts for the cap.
      const principalId = input.requestedByRef?.principalId;
      if (principalId !== undefined && pending.filter((a) => a.requestedByRef.principalId === principalId).length >= this.#maxPerPrincipal) {
        throw new PolicyError(`Es warten schon ${this.#maxPerPrincipal} Freigaben dieses Tokens. Erst der Nutzer entscheidet ueber die offenen.`, "too-many-approvals");
      }
      if (pending.length >= this.#maxTotal) {
        throw new PolicyError(`Es warten schon ${this.#maxTotal} Freigaben von Agenten. Erst der Nutzer entscheidet ueber die offenen.`, "too-many-approvals");
      }
    }
    const created = (input.now ?? this.#now()).toISOString();
    const approval: Approval = {
      id: globalThis.crypto.randomUUID(),
      action: input.action,
      targetId: input.targetId,
      requestedBy: input.requestedBy,
      // Without a reference the request came from the agent interface, the only caller that is asked for approval.
      requestedByRef: input.requestedByRef ? { ...input.requestedByRef } : { name: input.requestedBy, kind: "agent" },
      reason: input.reason ?? null,
      createdAt: created,
      state: "pending",
      snapshotHash: input.snapshot.hash,
      snapshot: input.snapshot.view,
      ...(input.v2
        ? {
            ...(input.v2.stage !== undefined ? { stage: input.v2.stage } : {}),
            ...(input.v2.stages !== undefined ? { stages: [...input.v2.stages] } : {}),
            targetIds: [...input.v2.targetIds],
            summary: input.v2.summary,
            expiresAt: new Date(Date.parse(created) + input.v2.ttlMs).toISOString(),
            approvalMode: input.v2.mode,
            tool: input.v2.tool,
            agent: { ...input.v2.agent },
          }
        : {}),
    };
    this.#items.set(approval.id, approval);
    if (input.v2 && input.v2.payload !== undefined) this.#payloads.set(approval.id, input.v2.payload);
    return approval;
  }

  /** The input kept for the action of an approval (agent actions v2), or undefined. */
  payloadOf(id: string): unknown {
    return this.#payloads.get(id);
  }

  /** Marks every open approval of agent actions v2 whose deadline passed as expired (and forgets its code). Returns the ids. */
  expireDue(): string[] {
    const nowMs = this.#now().getTime();
    // While the kill switch is on, nothing an agent asked for stays open: an approval cannot outlive an off/on toggle that nobody looked at.
    const out: string[] = this.#killed() ? this.expireAgentApprovals(KILL_SWITCH_RESULT) : [];
    for (const a of this.#items.values()) {
      const open = a.state === "pending" || (a.state === "approved" && a.used !== true);
      if (!open || !a.expiresAt || this.#busy.has(a.id) || Date.parse(a.expiresAt) > nowMs) continue;
      a.state = "expired";
      a.result = "Freigabe abgelaufen.";
      this.#codes.delete(a.id);
      out.push(a.id);
    }
    return out;
  }

  /** Ends every open approval of agent actions v2 (pending, or approved and not used yet), for the kill switch. Returns the ids. */
  expireAgentApprovals(result: string): string[] {
    const out: string[] = [];
    for (const a of this.#items.values()) {
      const open = a.approvalMode !== undefined && (a.state === "pending" || (a.state === "approved" && a.used !== true));
      if (!open || this.#busy.has(a.id)) continue;
      a.state = "expired";
      a.result = result;
      this.#codes.delete(a.id);
      this.#payloads.delete(a.id);
      out.push(a.id);
    }
    return out;
  }

  /**
   * Makes a fresh one-time code for a pending approval and returns it, once: only a salted hash is kept. Valid 5 minutes from now (never
   * past the approval's own deadline). Showing the code again replaces the old one; the count of wrong tries carries over, so showing
   * it again never gives more tries.
   */
  showCode(id: string): { code: string; validUntil: string } {
    const a = this.#items.get(id);
    if (!a || a.state !== "pending" || a.approvalMode !== "code") throw new Error("Fuer diese Anfrage gibt es keinen Code.");
    const code = randomCode();
    const salt = randomHex(16);
    const validUntil = Math.min(this.#now().getTime() + APPROVAL_CODE_VALID_MS, Date.parse(a.expiresAt!));
    this.#codes.set(id, { salt, hash: codeHash(salt, id, code), validUntil, attempts: this.#codes.get(id)?.attempts ?? 0 });
    return { code, validUntil: new Date(validUntil).toISOString() };
  }

  /**
   * Checks a code. A wrong one counts; the third wrong one denies the approval. A right one is consumed (it works once).
   * "no-code": no code was shown yet. "expired": the code's five minutes are over (the human can show a new one).
   */
  checkCode(id: string, code: string): CodeCheck {
    const a = this.#items.get(id);
    const rec = this.#codes.get(id);
    if (!a || a.state !== "pending") return "locked";
    if (!rec) return "no-code";
    if (this.#now().getTime() > rec.validUntil) return "expired";
    const ok = constantTimeEqual(codeHash(rec.salt, id, normalizeApprovalCode(code)), rec.hash);
    if (ok) {
      this.#codes.delete(id);
      return "ok";
    }
    rec.attempts += 1;
    if (rec.attempts >= APPROVAL_CODE_MAX_ATTEMPTS) {
      this.#codes.delete(id);
      a.state = "denied";
      a.result = "Zu viele falsche Codes, Freigabe abgelehnt.";
      return "locked";
    }
    return "wrong";
  }

  /** Records a proof for a pending approval of agent actions v2: it becomes `approved`, not yet used. */
  approve(id: string, approver: string, decidedBy?: ActorRef): void {
    const a = this.#items.get(id);
    if (!a || a.state !== "pending") throw new Error(`Anfrage ist schon erledigt: ${a?.state ?? "unbekannt"}`);
    a.state = "approved";
    a.approver = approver;
    if (decidedBy) {
      a.decidedBy = { ...decidedBy };
      a.decidedAt = this.#now().toISOString();
    }
    this.#codes.delete(id);
  }

  /** Marks an open approval as stale: what it was bound to changed. Its code is forgotten. */
  markStale(id: string, result: string): void {
    const a = this.#items.get(id)!;
    a.state = "stale";
    a.result = result;
    this.#codes.delete(id);
  }

  /** Takes an approved, unused approval for execution (atomic: a second caller gets false). */
  beginExecution(id: string): boolean {
    const a = this.#items.get(id);
    if (!a || a.state !== "approved" || a.used === true || this.#busy.has(id)) return false;
    this.#busy.add(id);
    a.used = true;
    a.usedAt = this.#now().toISOString();
    return true;
  }

  /** Gives back an approval taken with `beginExecution` before anything ran (the audit entry could not be written): it can be used again. */
  abortExecution(id: string): void {
    const a = this.#items.get(id)!;
    delete a.used;
    delete a.usedAt;
    this.#busy.delete(id);
  }

  /** Ends an execution begun with `beginExecution`. The approval stays used whatever the outcome. */
  finishExecution(id: string, state: "approved" | "failed" | "stale", result: string): void {
    const a = this.#items.get(id)!;
    a.state = state;
    a.result = result;
    this.#busy.delete(id);
    this.#payloads.delete(id);
  }

  get(id: string): Approval | undefined {
    return this.#items.get(id);
  }

  list(state?: ApprovalState): Approval[] {
    return [...this.#items.values()].filter((a) => !state || a.state === state).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  resolve(id: string, state: Exclude<ApprovalState, "pending">, result?: string, decidedBy?: ActorRef): Approval {
    const item = this.#items.get(id);
    if (!item) throw new Error(`Anfrage nicht gefunden: ${id}`);
    if (item.state !== "pending") throw new Error(`Anfrage ist schon erledigt: ${item.state}`);
    this.#busy.delete(id);
    item.state = state;
    if (result) item.result = result;
    if (decidedBy) {
      item.decidedBy = { ...decidedBy };
      item.decidedAt = this.#now().toISOString();
    }
    this.#codes.delete(id);
    return item;
  }
}
