import { parseTeamBundle } from "@secret-desk/core";
import { describe, expect, it, vi } from "vitest";
import { PolicyError, addSecret, addVariable, requestApplyVariable, requestIssuance, resolveApproval, type Actor } from "../src/agent-api-core.js";
import {
  agentAuditLog,
  applyKillSwitch,
  applyVariableAs,
  confirmReview,
  entryStagesOf,
  executeApproval,
  gateLegacyRoute,
  listPendingApprovals,
  rejectReview,
  revealApprovalCode,
  startRun,
  syncToGitHub,
  teamPull,
  teamPush,
  type PendingApprovalResult,
} from "../src/agent-actions.js";
import { MAX_PENDING_PER_AGENT } from "../src/approvals.js";
import { MemoryAuditSink } from "../src/audit.js";
import { FULL_AGENT_SCOPE } from "../src/agent-policy.js";
import { INVENTORY, agentWorld, claude, codex, human } from "./helpers/agent-world.js";

vi.mock("../src/team-sync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/team-sync.js")>()),
  checkTeamSync: vi.fn(),
  readTeamBundle: vi.fn(),
  applyTeamSync: vi.fn(),
  planTeamPush: vi.fn(),
  pushTeamSync: vi.fn(),
}));
const team = await import("../src/team-sync.js");

// SD-129 security review: the stage field alone is not the stage an action touches, the name an agent sends is not its identity,
// and what an approval is bound to is checked after it is taken, not before.

const WORKER = "{ scope: cloudflare-worker, accountId: \"0123456789abcdef0123456789abcdef\", script: acme-worker }";
const LEAKS = `version: 1
secrets:
  - { id: dev-leak, name: DEV_LEAK, stage: dev, service: x, provider: random-hex, expiry: none, places: [{ repo: acme-app, scope: environment, environment: production }] }
  - { id: dev-worker, name: DEV_WORKER, stage: dev, service: x, provider: random-hex, expiry: none, places: [${WORKER}] }
  - { id: dev-mystery, name: DEV_MYSTERY, stage: dev, service: x, provider: random-hex, expiry: none, places: [{ repo: acme-app, scope: environment, environment: mystery }] }
  - { id: dev-fine, name: DEV_FINE, stage: dev, service: x, provider: random-hex, expiry: none, places: [{ repo: acme-app, scope: repository }] }
variables:
  - { id: v-leak, name: V_LEAK, stage: dev, value: "http://localhost", places: [{ repo: acme-app, scope: environment, environment: production }] }
`;

const pending = (r: unknown): PendingApprovalResult => {
  expect(r).toMatchObject({ status: "pending-approval" });
  return r as PendingApprovalResult;
};

/** The repository holds a team file with this sha and content: what a pull reads and what the binding checks later. */
const mockRemote = (sha: string, bundle = parseTeamBundle("version: 1\n")): void => {
  vi.mocked(team.checkTeamSync).mockResolvedValue({ state: "remote-new", remoteSha: sha, diff: null, checkedAt: "2031-01-01T10:00:00.000Z" } as never);
  vi.mocked(team.readTeamBundle).mockResolvedValue({ sha, bundle });
};

const token = (name: string, tools: string[] = ["*"], stages: string[] = ["*"]): Actor => ({ ...claude, tokenScope: { name, tools, stages } });

describe("H2: the stage an action touches is the strictest of the entry and its places", () => {
  it("a dev entry with a production environment place needs the approval to run, and is recorded as production", async () => {
    const { rt, audit } = await agentWorld({ inventory: LEAKS });
    const r = pending(await startRun(rt, claude, "dev-leak"));
    expect(r.stage).toBe("production");
    expect(rt.approvals.get(r.approvalId)!.stages).toEqual(["dev", "production"]);
    expect(rt.issuances.list()).toHaveLength(0);
    expect(audit.entries.map((e) => [e.tool, e.outcome, e.stage])).toEqual([["start_run", "pending-approval", "production"]]);
  });

  it("a Worker place and an environment no stage owns count as live too; a plain dev entry stays direct", async () => {
    const { rt } = await agentWorld({ inventory: LEAKS });
    expect(pending(await startRun(rt, claude, "dev-worker")).stage).toBe("production");
    expect(pending(await startRun(rt, claude, "dev-mystery")).stage).toBe("production");
    expect(await startRun(rt, claude, "dev-fine")).toMatchObject({ status: "awaiting-review" });
  });

  it("a token scope that covers dev but not production refuses the dev entry with a production place", async () => {
    const { rt, audit } = await agentWorld({ inventory: LEAKS });
    await expect(startRun(rt, token("dev-only", ["start_run"], ["dev"]), "dev-leak")).rejects.toMatchObject({ code: "scope-stage" });
    expect(audit.entries.at(-1)).toMatchObject({ outcome: "denied", stage: "production" });
  });

  it("applyVariable, confirmReview and rejectReview follow the places as well", async () => {
    const { rt } = await agentWorld({ inventory: LEAKS });
    expect(pending(await applyVariableAs(rt, claude, "v-leak")).stage).toBe("production");
    // A review of the leaking entry, started by a human (the human path has no policy).
    const started = await requestIssuance(rt, human, "dev-leak");
    if (started.status !== "awaiting-review") throw new Error("expected a review");
    const ticks = started.issuance.report.checklist.map((c) => c.id);
    expect(pending(await confirmReview(rt, claude, started.issuance.id, { ticks })).stage).toBe("production");
    expect(pending(await rejectReview(rt, claude, started.issuance.id)).stage).toBe("production");
  });

  it("a sync line of a dev entry whose place is in production needs the approval", async () => {
    const { rt } = await agentWorld({ inventory: LEAKS });
    const plan = await syncToGitHub(rt, claude, { dryRun: true });
    if (plan.status !== "dry-run") throw new Error("expected a plan");
    const line = plan.lines.find((l) => l.entryId === "v-leak" && l.action !== "skip");
    expect(line).toBeDefined();
    const r = pending(await syncToGitHub(rt, claude, { keys: [line!.key] }));
    expect(r.stage).toBe("production");
  });

  it("a review whose entry is gone is judged by the stage of its report", async () => {
    const { rt } = await agentWorld();
    const started = await requestIssuance(rt, human, "dev-hex");
    if (started.status !== "awaiting-review") throw new Error("expected a review");
    rt.inventory.data.secrets.splice(rt.inventory.data.secrets.findIndex((x) => x.id === "dev-hex"), 1);
    await expect(confirmReview(rt, claude, started.issuance.id, { ticks: started.issuance.report.checklist.map((c) => c.id) })).rejects.toBeDefined();
  });

  it("agents cannot create entries whose places reach another stage, or a Worker", async () => {
    const { rt } = await agentWorld();
    const base = { id: "new-one", name: "NEW_ONE", stage: "dev", service: "x", provider: "random-hex", expiry: "none" };
    await expect(addSecret(rt, claude, { ...base, places: [{ repo: "acme-app", scope: "environment", environment: "production" }] })).rejects.toThrow(/Ziele in anderen Stages/);
    await expect(addSecret(rt, claude, { ...base, places: [{ scope: "cloudflare-worker", accountId: "0123456789abcdef0123456789abcdef", script: "acme-worker" }] })).rejects.toThrow(/Ziele in anderen Stages/);
    expect(await addSecret(rt, claude, { ...base, places: [{ repo: "acme-app", scope: "repository" }] })).toMatchObject({ id: "new-one" });
    const variable = { id: "new-var", name: "NEW_VAR", stage: "dev", value: "http://x.example", places: [{ repo: "acme-app", scope: "environment", environment: "production" }] };
    await expect(addVariable(rt, claude, variable as never)).rejects.toThrow(/Live-Stage/);
    expect(await addVariable(rt, claude, { ...variable, places: [{ repo: "acme-app", scope: "repository" }] } as never)).toMatchObject({ id: "new-var" });
  });

  it("the original request path no longer treats such an entry as direct for an agent", async () => {
    const { rt } = await agentWorld({ inventory: LEAKS });
    expect(await requestIssuance(rt, claude, "dev-leak")).toMatchObject({ status: "pending-approval" });
    expect(await requestApplyVariable(rt, claude, "v-leak")).toMatchObject({ status: "pending-approval" });
  });

  it("entryStagesOf reads only strings from a body that is not validated yet", async () => {
    const { rt } = await agentWorld();
    expect(entryStagesOf(rt, null)).toEqual([]);
    expect(entryStagesOf(rt, { stage: 3 })).toEqual([]);
    expect(entryStagesOf(rt, { stage: "dev", places: "x" })).toEqual(["dev"]);
    expect(entryStagesOf(rt, { stage: "dev", places: [null, 7, { scope: 1, environment: 2 }, { scope: "environment", environment: "production" }] })).toEqual(["dev", "production"]);
  });
});

describe("M1: team pull and push look at every stage in use", () => {
  it("a token scope that does not cover a stage in use refuses, even when no live stage holds entries", async () => {
    const { rt } = await agentWorld({ inventory: "version: 1\nsecrets:\n  - { id: stg-hex, name: STG_HEX, stage: staging, service: x, provider: random-hex, expiry: none, places: [{ repo: acme-app, scope: repository }] }\n  - { id: dev-hex, name: DEV_HEX, stage: dev, service: x, provider: random-hex, expiry: none, places: [{ repo: acme-app, scope: repository }] }\n" });
    mockRemote("sha-1");
    vi.mocked(team.planTeamPush).mockResolvedValue({ diff: { empty: false }, remoteSha: "remote-1", localHash: "local-1", strategy: "direct", targetBranch: "main" } as never);
    const narrow = token("dev-only", ["team_pull", "team_push"], ["dev"]);
    await expect(teamPull(rt, narrow)).rejects.toMatchObject({ code: "scope-stage" });
    await expect(teamPush(rt, narrow)).rejects.toMatchObject({ code: "scope-stage" });
  });
});

describe("M2: the name an agent sends is not its identity", () => {
  it("the separate confirmer is judged by the token as well as the name", async () => {
    const { rt } = await agentWorld({ policy: "policy:\n  agents: { requireSeparateConfirmer: true }\n" });
    const a: Actor = { ...token("bot"), name: "first", principalId: "token:bot" };
    const b: Actor = { ...token("bot"), name: "second", principalId: "token:bot" };
    const started = await requestIssuance(rt, a, "dev-hex");
    if (started.status !== "awaiting-review") throw new Error("expected a review");
    const ticks = started.issuance.report.checklist.map((c) => c.id);
    await expect(confirmReview(rt, b, started.issuance.id, { ticks })).rejects.toThrow(/ein anderer sein/);
    const other: Actor = { ...token("other-bot"), name: "third", principalId: "token:other-bot" };
    expect(await confirmReview(rt, other, started.issuance.id, { ticks })).toMatchObject({ ok: true });
  });

  it("the legacy token only releases an approval with the code, whatever the configuration says", async () => {
    const { rt } = await agentWorld({ policy: "policy:\n  agents: { liveApproval: chat }\n" });
    const legacy: Actor = { ...claude, tokenScope: FULL_AGENT_SCOPE };
    const r = pending(await startRun(rt, legacy, "prod-hex"));
    expect(r.approvalMode).toBe("code");
    // An approval made before in another mode (a scoped token's) cannot be used by the legacy token without the code.
    const scoped = pending(await startRun(rt, token("bot"), "prod-hex"));
    expect(scoped.approvalMode).toBe("chat");
    const forged = rt.approvals.get(scoped.approvalId)!;
    forged.agent = { name: legacy.name, session: legacy.session, token: "legacy" };
    await expect(executeApproval(rt, legacy, { approvalId: scoped.approvalId })).rejects.toThrow(/nur die Freigabe mit Code/);
    // The scoped token itself may use the chat.
    const again = pending(await startRun(rt, token("bot2"), "prod-hex"));
    expect(await executeApproval(rt, token("bot2"), { approvalId: again.approvalId })).toMatchObject({ status: "executed" });
  });

  it("audit_log returns the caller's own entries without approval ids; audit_all (named) shows all", async () => {
    const { rt } = await agentWorld();
    const mine = token("mine", ["start_run", "audit_log"]);
    const theirs = { ...token("theirs"), name: "claude" };
    await startRun(rt, mine, "dev-hex");
    await startRun(rt, theirs, "stg-hex");
    await startRun(rt, codex, "shared-hex");
    pending(await startRun(rt, mine, "prod-hex"));
    const own = await agentAuditLog(rt, mine);
    expect(own.map((e) => [e.tool, e.token])).toEqual([["start_run", "mine"], ["start_run", "mine"]]);
    expect(JSON.stringify(own)).not.toContain("approvalId");
    // The legacy token is not "all" either: it sees what it did itself.
    const legacy: Actor = { ...codex, tokenScope: FULL_AGENT_SCOPE };
    expect((await agentAuditLog(rt, legacy)).map((e) => e.agentName)).toEqual(["codex"]);
    expect(await agentAuditLog(rt, { ...mine, tokenScope: { ...mine.tokenScope!, tools: ["audit_log", "*"] } })).toHaveLength(2);
    const all = await agentAuditLog(rt, { ...mine, tokenScope: { ...mine.tokenScope!, tools: ["audit_log", "audit_all"] } });
    expect(all).toHaveLength(4);
    expect(JSON.stringify(all)).not.toContain("approvalId");
  });
});

describe("M3: the binding is checked after the approval is taken, right before the change", () => {
  it("an entry that changes while the audit entry is written is stale: nothing runs", async () => {
    const audit = new MemoryAuditSink();
    const { rt } = await agentWorld({ audit });
    const req = pending(await startRun(rt, claude, "prod-hex"));
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    const append = audit.append.bind(audit);
    audit.append = (entry) => {
      append(entry);
      if (entry.approvalId === req.approvalId && entry.outcome === "ok") rt.inventory.getSecret("prod-hex")!.places.push({ repo: "acme-other", scope: "repository" } as never);
    };
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toThrow(/verfallen/);
    expect(rt.issuances.list()).toHaveLength(0);
    expect(rt.approvals.get(req.approvalId)).toMatchObject({ state: "stale", used: true });
    expect(await listPendingApprovals(rt, claude)).toEqual([]);
  });

  it("a change before the approval is taken is stale as before, and the denial names the approval", async () => {
    const { rt, audit } = await agentWorld();
    const req = pending(await startRun(rt, claude, "prod-hex"));
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    rt.inventory.getSecret("prod-hex")!.places.push({ repo: "acme-other", scope: "repository" } as never);
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toThrow(/verfallen/);
    expect(audit.entries.at(-1)).toMatchObject({ outcome: "denied", approvalId: req.approvalId });
  });
});

describe("lows", () => {
  it("an approval that the portal is deciding right now is not taken by the agent", async () => {
    const { rt } = await agentWorld();
    const req = pending(await startRun(rt, claude, "prod-hex"));
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    expect(rt.approvals.begin(req.approvalId)).toBe(true);
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toThrow(/gerade ausgefuehrt/);
    expect(rt.issuances.list()).toHaveLength(0);
  });

  it("team actions on an inventory without entries touch no stage and run directly", async () => {
    const { rt } = await agentWorld({ inventory: "version: 1\n" });
    mockRemote("sha-1");
    vi.mocked(team.planTeamPush).mockResolvedValue({ diff: { empty: false }, remoteSha: "remote-1", localHash: "local-1", strategy: "direct", targetBranch: "main" } as never);
    vi.mocked(team.applyTeamSync).mockResolvedValue({ added: [], skipped: [], resolution: "merge" } as never);
    vi.mocked(team.pushTeamSync).mockResolvedValue({ pushed: true } as never);
    expect(await teamPull(rt, claude)).toMatchObject({ resolution: "merge" });
    expect(await teamPush(rt, claude)).toEqual({ pushed: true });
  });

  it("one agent holds at most 20 open approvals; another agent is not affected", async () => {
    const { rt } = await agentWorld({ inventory: LEAKS.replace("secrets:\n", `secrets:\n${Array.from({ length: MAX_PENDING_PER_AGENT + 1 }, (_, i) => `  - { id: p${i}, name: P${i}, stage: production, service: x, provider: random-hex, expiry: none, places: [{ repo: acme-app, scope: environment }] }`).join("\n")}\n`) });
    for (let i = 0; i < MAX_PENDING_PER_AGENT; i++) pending(await startRun(rt, claude, `p${i}`));
    await expect(startRun(rt, claude, `p${MAX_PENDING_PER_AGENT}`)).rejects.toMatchObject({ code: "too-many-approvals" });
    pending(await startRun(rt, codex, `p${MAX_PENDING_PER_AGENT}`));
  });

  it("the kill switch cancels the browser runs of agents and ends every open approval", async () => {
    const { rt } = await agentWorld();
    const open = pending(await startRun(rt, claude, "prod-hex"));
    const code = (await revealApprovalCode(rt, human, open.approvalId)).code;
    const used = pending(await startRun(rt, codex, "prod-hex"));
    // An approval that was executed stays as it is; one that the portal approved but nobody executed ends.
    const done = pending(await startRun(rt, token("done-bot"), "prod-hex"));
    await executeApproval(rt, token("done-bot"), { approvalId: done.approvalId, code: (await revealApprovalCode(rt, human, done.approvalId)).code });
    const approved = pending(await startRun(rt, token("ok-bot"), "prod-hex"));
    await resolveApproval(rt, human, approved.approvalId, "approve");
    // An approval of the original flow (no v2 mode) and one the portal is deciding stay as they are.
    const legacy = await requestIssuance(rt, claude, "prod-hex");
    const busy = pending(await startRun(rt, token("busy-bot"), "prod-hex"));
    expect(rt.approvals.begin(busy.approvalId)).toBe(true);
    rt.instance.agentRuns.set("dev-hex", { name: "claude" });
    const cancelled: string[] = [];
    rt.automation.cancel = ((id: string) => void cancelled.push(id)) as never;
    applyKillSwitch(rt);
    expect(cancelled).toEqual(["dev-hex"]);
    expect(rt.instance.agentRuns.size).toBe(0);
    expect(rt.approvals.get(open.approvalId)).toMatchObject({ state: "expired" });
    expect(rt.approvals.get(used.approvalId)).toMatchObject({ state: "expired" });
    expect(rt.approvals.get(busy.approvalId)).toMatchObject({ state: "pending" });
    expect(rt.approvals.get(done.approvalId)).toMatchObject({ state: "approved", used: true });
    expect(rt.approvals.get(approved.approvalId)).toMatchObject({ state: "expired" });
    expect(rt.approvals.get((legacy as { approvalId: string }).approvalId)).toMatchObject({ state: "pending" });
    await expect(executeApproval(rt, claude, { approvalId: open.approvalId, code })).rejects.toThrow(/abgelaufen/);
  });

  it("legacy routes: reads are checked and not logged, changes are logged first, a missing tool or stage in the scope is refused and logged", async () => {
    const { rt, audit } = await agentWorld();
    await gateLegacyRoute(rt, claude, "read_inventory");
    await gateLegacyRoute(rt, claude, "add_secret", ["dev"], ["x"]);
    expect(audit.entries.map((e) => [e.tool, e.outcome, e.stage, e.targetIds])).toEqual([["add_secret", "ok", "dev", ["x"]]]);
    await gateLegacyRoute(rt, human, "add_secret", ["production"]);
    await expect(gateLegacyRoute(rt, token("r", ["plan_run"]), "read_inventory")).rejects.toMatchObject({ code: "scope-tool" });
    // These routes only edit the inventory and have no approval: an edit in a stage that needs one is refused (SD-129 review 2, HIGH-1).
    await expect(gateLegacyRoute(rt, claude, "update_secret", ["production"], ["y"])).rejects.toMatchObject({ code: "approval-stage" });
    await expect(gateLegacyRoute(rt, token("narrow", ["update_secret"], ["dev"]), "update_secret", ["production"], ["z"])).rejects.toMatchObject({ code: "scope-stage" });
    await expect(gateLegacyRoute(rt, claude, "delete_all")).rejects.toBeInstanceOf(PolicyError);
    expect(audit.entries.map((e) => [e.tool, e.outcome])).toEqual([["add_secret", "ok"], ["read_inventory", "denied"], ["update_secret", "denied"], ["update_secret", "denied"], ["delete_all", "denied"]]);
  });
});
