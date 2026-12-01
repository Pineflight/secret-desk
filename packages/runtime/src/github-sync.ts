import { buildSyncPlan, runSync, type Inventory, type SecretValueSource, type SyncPlan, type SyncResult } from "@secret-desk/core";
import { authorize, requireHuman, type Actor } from "./agent-api.js";
import type { Runtime } from "./runtime.js";

/** Vault entry that holds the stored value of an inventory secret. Never listed as a connection (`connections.ids` skips `#value`). */
export const secretValueEntry = (secretId: string): string => `${secretId}#value`;

/** Stored secret values live encrypted in the vault, next to the connection tokens. No vault, no stored values. */
export function secretValueSource(rt: Runtime): SecretValueSource | undefined {
  const vault = rt.connections.vault;
  if (!vault) return undefined;
  return {
    info: async (id) => {
      const i = await vault.info(secretValueEntry(id));
      return i ? { fingerprint: i.fingerprint, savedAt: i.savedAt } : null;
    },
    get: (id) => vault.get(secretValueEntry(id)),
  };
}

const planDeps = (rt: Runtime, repo?: string, inventory: Inventory = rt.inventory.data) => ({
  github: rt.github,
  workers: rt.workers,
  owner: rt.owner,
  inventory,
  ignoreRepos: rt.config.compare.ignoreRepos,
  canIssue: (id: string) => rt.providers.get(id)?.kind === "automatic",
  ...(secretValueSource(rt) ? { values: secretValueSource(rt)! } : {}),
  ...(repo ? { repo } : {}),
});

/** Read-only: what a sync to GitHub would do. Names, places and reasons, never a value. Agents may read it. */
export function planGitHubSync(rt: Runtime, _actor: Actor, options: { repo?: string; inventory?: Inventory } = {}): Promise<SyncPlan> {
  return buildSyncPlan(planDeps(rt, options.repo, options.inventory));
}

export interface GitHubSyncRequest {
  keys: string[];
  confirmProduction?: boolean;
  repo?: string;
  onProgress?: (done: number, total: number) => void;
  /**
   * Agent runs: the plan is built from, and the lines are written with, ONE copy of the inventory taken now, and `verify` looks at that
   * copy and the plan before anything is written (it throws to stop). A parallel change of an entry cannot slip in after the check.
   */
  frozen?: { verify: (plan: SyncPlan, inventory: Inventory) => Promise<void> | void };
  /** Tests only. */
  sleep?: (ms: number) => Promise<void>;
  batchSize?: number;
}

/**
 * Writes the selected lines of a fresh plan to GitHub (variables and stored secret values). Humans only: the plan is rebuilt
 * here, so a caller can only choose among lines the plan really contains. Nothing is ever deleted in GitHub.
 */
export async function runGitHubSync(rt: Runtime, actor: Actor, request: GitHubSyncRequest): Promise<SyncResult> {
  requireHuman(actor, "Alles nach GitHub schreiben");
  return applyGitHubSync(rt, actor, request);
}

/** The same without the human check, for the callers that did their own check (agent actions v2: the policy and the approval of `agent-actions.ts`). */
export async function applyGitHubSync(rt: Runtime, actor: Actor, request: GitHubSyncRequest): Promise<SyncResult> {
  await authorize(rt, { actor, action: "github.sync" });
  const inventory = request.frozen ? structuredClone(rt.inventory.data) : rt.inventory.data;
  const plan = await buildSyncPlan(planDeps(rt, request.repo, inventory));
  if (request.frozen) await request.frozen.verify(plan, inventory);
  const values = secretValueSource(rt);
  return runSync(
    { github: rt.github, workers: rt.workers, owner: rt.owner, plan, inventory, ...(values ? { values } : {}) },
    { keys: request.keys, ...(request.confirmProduction !== undefined ? { confirmProduction: request.confirmProduction } : {}), ...(request.onProgress ? { onProgress: request.onProgress } : {}), ...(request.sleep ? { sleep: request.sleep } : {}), ...(request.batchSize ? { batchSize: request.batchSize } : {}) },
  );
}
