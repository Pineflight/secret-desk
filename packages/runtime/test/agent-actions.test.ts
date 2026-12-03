import { InventoryError, parseTeamBundle } from "@secret-desk/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  IssuanceGoneError,
  PolicyError,
  issueWithApproval,
  requestApplyVariable,
  requestIssuance,
  resolveApproval,
  type Actor,
} from "../src/agent-api-core.js";
import {
  RunInProgressError,
  agentAuditLog,
  agentEvidence,
  applyVariableAs,
  cancelRun,
  confirmReview,
  decideStages,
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
  startRun,
  teamPull,
  teamPush,
  writeTargets,
  syncToGitHub,
  type PendingApprovalResult,
} from "../src/agent-actions.js";
import { MemoryAuditSink } from "../src/audit.js";
import { INVENTORY_NO_LIVE, agentWorld, claude, codex, human } from "./helpers/agent-world.js";

vi.mock("../src/team-sync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/team-sync.js")>()),
  checkTeamSync: vi.fn(),
  readTeamBundle: vi.fn(),
  applyTeamSync: vi.fn(),
  planTeamPush: vi.fn(),
  pushTeamSync: vi.fn(),
}));
const team = await import("../src/team-sync.js");

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(team.checkTeamSync).mockReset();
  vi.mocked(team.readTeamBundle).mockReset();
  vi.mocked(team.applyTeamSync).mockReset();
  vi.mocked(team.planTeamPush).mockReset();
  vi.mocked(team.pushTeamSync).mockReset();
});

const pending = (r: unknown): PendingApprovalResult => {
  expect(r).toMatchObject({ status: "pending-approval" });
  return r as PendingApprovalResult;
};
const tools = (audit: MemoryAuditSink, outcome?: string) => audit.entries.filter((e) => !outcome || e.outcome === outcome).map((e) => `${e.tool}:${e.outcome}`);
const SECRET_TEXT = /made_up_issued_value|gh_made_up_value/;

describe("planRun and startRun in a direct stage", () => {
  it("planRun returns the plan to an agent (read-only, no audit entry) and a human", async () => {
    const { rt, audit } = await agentWorld();
    expect(await planRun(rt, claude, "prod-hex")).toMatchObject({ status: "dry-run", plan: { secretId: "prod-hex" } });
    expect(await planRun(rt, human, "dev-hex")).toMatchObject({ status: "dry-run" });
    expect(audit.entries).toEqual([]);
    await expect(planRun(rt, claude, "nope")).rejects.toThrow(InventoryError);
  });

  it("startRun in dev, staging and shared runs now: a review waits for confirmation, the audit entry is written first", async () => {
    const { rt, audit } = await agentWorld();
    for (const id of ["dev-hex", "stg-hex", "shared-hex"]) {
      const r = await startRun(rt, claude, id, { reason: "rotation" });
      expect(r).toMatchObject({ status: "awaiting-review", issuance: { secretId: id } });
      expect(JSON.stringify(r)).not.toMatch(SECRET_TEXT);
    }
    expect(audit.entries.map((e) => [e.tool, e.outcome, e.agentName, e.session, e.itemKey, e.stage, e.targetIds])).toEqual([
      ["start_run", "ok", "claude", "s1", "SD-129", "dev", ["dev-hex"]],
      ["start_run", "ok", "claude", "s1", "SD-129", "staging", ["stg-hex"]],
      ["start_run", "ok", "claude", "s1", "SD-129", "shared", ["shared-hex"]],
    ]);
  });

  it("startRun with dryRun is planRun; without targets, with an unknown secret and with a manual provider on renew it refuses", async () => {
    const { rt } = await agentWorld();
    expect(await startRun(rt, claude, "dev-hex", { dryRun: true })).toMatchObject({ status: "dry-run" });
    await expect(startRun(rt, claude, "nope")).rejects.toThrow(InventoryError);
    rt.inventory.getSecret("dev-hex")!.places = [];
    await expect(startRun(rt, claude, "dev-hex")).rejects.toThrow(/keine Ziele/);
    await expect(renew(rt, claude, "dev-manual")).rejects.toThrow(/nicht selbst erneuern/);
  });

  it("renew runs like startRun in a direct stage; a human may call it too", async () => {
    const { rt, audit } = await agentWorld();
    expect(await renew(rt, claude, "dev-hex")).toMatchObject({ status: "awaiting-review" });
    expect(await renew(rt, human, "stg-hex")).toMatchObject({ status: "awaiting-review" });
    expect(tools(audit)).toEqual(["renew:ok"]);
  });

  it("a failing run is audited as error and the error is passed on; a broken audit sink then changes nothing", async () => {
    const { rt, audit } = await agentWorld();
    rt.providers.register({ id: "boom", label: "Boom", kind: "automatic", issue: () => Promise.reject(new Error("provider said no")) });
    rt.inventory.getSecret("dev-hex")!.provider = "boom";
    await expect(startRun(rt, claude, "dev-hex")).rejects.toThrow(/provider said no/);
    expect(tools(audit)).toEqual(["start_run:ok", "start_run:error"]);
    expect(audit.entries[1]!.message).toMatch(/provider said no/);
    const appendOnce = audit.append.bind(audit);
    let n = 0;
    audit.append = (e) => (n++ === 0 ? appendOnce(e) : Promise.reject(new Error("full")));
    await expect(startRun(rt, claude, "dev-hex")).rejects.toThrow(/provider said no/);
  });

  it("an error without a message is audited with a fixed text", async () => {
    const { rt, audit } = await agentWorld();
    rt.providers.register({ id: "mute", label: "Mute", kind: "automatic", issue: () => Promise.reject(Object.assign(new Error(), { message: undefined })) });
    rt.inventory.getSecret("dev-hex")!.provider = "mute";
    await expect(startRun(rt, claude, "dev-hex")).rejects.toBeInstanceOf(Error);
    expect(audit.entries.at(-1)).toMatchObject({ outcome: "error", message: "Fehler" });
  });
});

describe("startRun in production: a pending approval", () => {
  it("answers with summary, stage, targets, deadline and mode, never a value, and runs nothing", async () => {
    const { rt, audit } = await agentWorld();
    const r = pending(await startRun(rt, claude, "prod-hex", { reason: "yearly" }));
    expect(r).toMatchObject({ stage: "production", targets: ["prod-hex"], approvalMode: "code", expiresAt: "2031-01-01T10:10:00.000Z" });
    expect(r.summary).toBe("Neuen Wert ausstellen: Secret PROD_HEX [Stage: production; Ziele: acme-app (environment production)]");
    expect(r.approveWith).toMatch(/Einmal-Code/);
    expect(JSON.stringify(r)).not.toMatch(SECRET_TEXT);
    expect(rt.issuances.list()).toHaveLength(0);
    expect(tools(audit)).toEqual(["start_run:pending-approval"]);
    expect(audit.entries[0]).toMatchObject({ approvalId: r.approvalId, mode: "code", stage: "production" });
  });

  it("the mode comes from the configuration, with its own instruction for the agent", async () => {
    for (const mode of ["portal", "chat"] as const) {
      const { rt } = await agentWorld({ policy: `policy:\n  agents: { liveApproval: ${mode} }\n` });
      const r = pending(await startRun(rt, claude, "prod-hex"));
      expect(r.approvalMode).toBe(mode);
      expect(r.approveWith).toMatch(mode === "portal" ? /im Portal frei/ : /im Chat/);
    }
  });

  it("renew in production asks for an approval of the action renew; asking twice returns the same approval", async () => {
    const { rt } = await agentWorld();
    const a = pending(await renew(rt, claude, "prod-hex"));
    expect(a.summary).toMatch(/^Wert erneuern: Secret PROD_HEX/);
    expect(rt.approvals.get(a.approvalId)).toMatchObject({ action: "renew", tool: "renew" });
    expect(pending(await renew(rt, claude, "prod-hex")).approvalId).toBe(a.approvalId);
  });

  it("when audit cannot be written, the approval request fails; without any sink too", async () => {
    const { rt, audit } = await agentWorld();
    audit.append = () => Promise.reject(new Error("full"));
    await expect(startRun(rt, claude, "prod-hex")).rejects.toThrow(/nicht beschreibbar/);
    delete (rt as { audit?: unknown }).audit;
    await expect(startRun(rt, claude, "prod-hex")).rejects.toThrow(/kein Audit-Log/);
  });
});

describe("denials", () => {
  it("the kill switch refuses every agent tool before anything is read and records the denial", async () => {
    const { rt, audit } = await agentWorld({ policy: "policy:\n  agents: { enabled: false }\n" });
    const off = /abgeschaltet/;
    await expect(startRun(rt, claude, "dev-hex")).rejects.toThrow(off);
    await expect(startRun(rt, claude, "dev-hex", { dryRun: true })).rejects.toThrow(off);
    await expect(planRun(rt, claude, "dev-hex")).rejects.toThrow(off);
    await expect(runStatus(rt, claude, "dev-hex")).rejects.toThrow(off);
    await expect(cancelRun(rt, claude, "dev-hex")).rejects.toThrow(off);
    await expect(confirmReview(rt, claude, "x", { ticks: [] })).rejects.toThrow(off);
    await expect(rejectReview(rt, claude, "x")).rejects.toThrow(off);
    await expect(revoke(rt, claude, "x")).rejects.toThrow(off);
    await expect(applyVariableAs(rt, claude, "v-dev")).rejects.toThrow(off);
    await expect(syncToGitHub(rt, claude, { dryRun: true })).rejects.toThrow(off);
    await expect(teamPull(rt, claude)).rejects.toThrow(off);
    await expect(teamPush(rt, claude)).rejects.toThrow(off);
    await expect(executeApproval(rt, claude, { approvalId: "x" })).rejects.toThrow(off);
    await expect(listPendingApprovals(rt, claude)).rejects.toThrow(off);
    await expect(describeAgentPolicy(rt, claude)).rejects.toThrow(off);
    await expect(agentAuditLog(rt, claude)).rejects.toThrow(off);
    await expect(agentEvidence(rt, claude, "dev-hex", "r")).rejects.toThrow(off);
    expect(audit.entries.every((e) => e.outcome === "denied")).toBe(true);
    expect(audit.entries.length).toBeGreaterThan(10);
    expect(vi.mocked(team.checkTeamSync)).not.toHaveBeenCalled();
    expect(await planRun(rt, human, "dev-hex")).toMatchObject({ status: "dry-run" });
  });

  it("the host variable SECRET_DESK_AGENTS_OFF=1 refuses as well", async () => {
    const { rt } = await agentWorld({ env: { SECRET_DESK_AGENTS_OFF: "1" } });
    await expect(startRun(rt, claude, "dev-hex")).rejects.toThrow(/abgeschaltet/);
  });

  it("a refusal is still a refusal when the audit sink is broken", async () => {
    const { rt, audit } = await agentWorld({ policy: "policy:\n  agents: { enabled: false }\n" });
    audit.append = () => Promise.reject(new Error("full"));
    await expect(startRun(rt, claude, "dev-hex")).rejects.toThrow(/abgeschaltet/);
  });

  it("a token scope without the tool or the stage refuses, and says so in the audit log", async () => {
    const { rt, audit } = await agentWorld();
    const noRuns: Actor = { ...claude, tokenScope: { name: "reader", tools: ["plan_run"], stages: ["*"] } };
    await expect(startRun(rt, noRuns, "dev-hex")).rejects.toThrow(/Werkzeug nicht/);
    const devOnly: Actor = { ...claude, tokenScope: { name: "dev", tools: ["start_run", "plan_run"], stages: ["dev"] } };
    await expect(startRun(rt, devOnly, "stg-hex")).rejects.toThrow(/Stage nicht/);
    await expect(planRun(rt, devOnly, "stg-hex")).rejects.toThrow(/Stage nicht/);
    expect(await startRun(rt, devOnly, "dev-hex")).toMatchObject({ status: "awaiting-review" });
    expect(tools(audit, "denied")).toEqual(["start_run:denied", "start_run:denied", "plan_run:denied"]);
  });

  it("an action that cannot be logged does not happen: no review is created", async () => {
    const { rt, audit } = await agentWorld();
    audit.append = () => Promise.reject(new Error("disk full"));
    await expect(startRun(rt, claude, "dev-hex")).rejects.toThrow(/nicht beschreibbar/);
    expect(rt.issuances.list()).toHaveLength(0);
  });

  it("decideStages combines: a denial wins over an approval, an approval over allow, no stage is allowed", async () => {
    const { rt } = await agentWorld();
    const scoped: Actor = { ...claude, tokenScope: { name: "t", tools: ["*"], stages: ["dev", "production"] } };
    expect(decideStages(rt, claude, "sync_to_github", ["dev", "staging"]).decision).toBe("allow");
    expect(decideStages(rt, claude, "sync_to_github", ["dev", "production"]).decision).toBe("approval");
    expect(decideStages(rt, scoped, "sync_to_github", ["production", "staging"]).decision).toBe("deny");
    expect(decideStages(rt, claude, "sync_to_github", []).decision).toBe("allow");
  });
});

/** Asks for an approval in production and lets the human show the code. */
async function prodRun(opts: Parameters<typeof agentWorld>[0] = {}) {
  const w = await agentWorld(opts);
  const req = pending(await startRun(w.rt, claude, "prod-hex"));
  return { ...w, req };
}

describe("executeApproval: code mode", () => {
  it("runs the action after the right code, once; the plain code is never in a result, a view or the audit log", async () => {
    const { rt, audit, req } = await prodRun();
    const shown = await revealApprovalCode(rt, human, req.approvalId);
    expect(shown.code).toMatch(/^[A-Z2-9]{8}$/);
    expect(shown.summary).toBe(req.summary);
    const done = await executeApproval(rt, claude, { approvalId: req.approvalId, code: shown.code.toLowerCase() });
    expect(done).toMatchObject({ status: "executed", action: "issue", result: { status: "awaiting-review", issuance: { secretId: "prod-hex" } } });
    expect(rt.issuances.list()).toHaveLength(1);
    expect(rt.approvals.get(req.approvalId)).toMatchObject({ state: "approved", used: true, approver: "code", approvalMode: "code" });
    const everything = JSON.stringify([done, await listPendingApprovals(rt, claude), audit.entries, req, rt.approvals.get(req.approvalId)]);
    expect(everything).not.toContain(shown.code);
    expect(tools(audit)).toEqual(["start_run:pending-approval", "start_run:ok"]);
    expect(audit.entries[1]).toMatchObject({ approvalId: req.approvalId, mode: "code", message: "approver: code", stage: "production" });
  });

  it("an agent can neither reveal the code nor read it anywhere", async () => {
    const { rt, req } = await prodRun();
    await expect(revealApprovalCode(rt, claude, req.approvalId)).rejects.toThrow(/nur ein Mensch/);
    const view = await getAgentApproval(rt, claude, req.approvalId);
    expect(Object.keys(view)).not.toContain("code");
    expect(JSON.stringify(view)).not.toMatch(/"code":|hash|salt/i);
    await revealApprovalCode(rt, human, req.approvalId);
    expect(JSON.stringify(await listPendingApprovals(rt, claude))).not.toMatch(/"code":|hash|salt/i);
  });

  it("a replay of a used approval fails, with and without the code", async () => {
    const { rt, req } = await prodRun();
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    await executeApproval(rt, claude, { approvalId: req.approvalId, code });
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toThrow(/schon benutzt/);
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId })).rejects.toThrow(/schon benutzt/);
    expect(rt.issuances.list()).toHaveLength(1);
  });

  it("without a code, before the code was shown, with an unknown approval: refused, nothing runs", async () => {
    const { rt, req } = await prodRun();
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId })).rejects.toThrow(/fehlt der Code/);
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code: "AAAAAAAA" })).rejects.toThrow(/noch nicht angezeigt/);
    await expect(executeApproval(rt, claude, { approvalId: "nope" })).rejects.toThrow(/nicht gefunden/);
    expect(rt.issuances.list()).toHaveLength(0);
  });

  it("a wrong code is refused; the third wrong code denies the approval for good, also for the right code", async () => {
    const { rt, audit, req } = await prodRun();
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code: "WRONG222" })).rejects.toThrow(/Code ist falsch/);
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code: "WRONG333" })).rejects.toThrow(/Code ist falsch/);
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code: "WRONG444" })).rejects.toThrow(/Zu viele falsche Codes/);
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toThrow(/abgelehnt/);
    expect(rt.approvals.get(req.approvalId)!.state).toBe("denied");
    expect(rt.issuances.list()).toHaveLength(0);
    expect(tools(audit, "denied")).toHaveLength(4);
  });

  it("an expired code is refused; a new code works", async () => {
    const { rt, clock, req } = await prodRun();
    const first = await revealApprovalCode(rt, human, req.approvalId);
    clock.t += 5 * 60_000 + 1;
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code: first.code })).rejects.toThrow(/Code ist abgelaufen/);
    const second = await revealApprovalCode(rt, human, req.approvalId);
    expect(await executeApproval(rt, claude, { approvalId: req.approvalId, code: second.code })).toMatchObject({ status: "executed" });
  });

  it("an expired approval is refused whatever the code", async () => {
    const { rt, clock, req } = await prodRun();
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    clock.t += 10 * 60_000 + 1;
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toThrow(/abgelaufen/);
    expect(rt.approvals.get(req.approvalId)!.state).toBe("expired");
    await expect(revealApprovalCode(rt, human, req.approvalId)).rejects.toThrow(/keinen Code/);
  });

  it("a stale binding (the entry changed since the request) refuses and marks the approval stale", async () => {
    const { rt, req } = await prodRun();
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    rt.inventory.getSecret("prod-hex")!.places.push({ repo: "acme-other", scope: "repository" } as never);
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toThrow(/verfallen/);
    expect(rt.approvals.get(req.approvalId)!.state).toBe("stale");
    expect(rt.issuances.list()).toHaveLength(0);
    // The target is gone altogether.
    const again = pending(await startRun(rt, claude, "prod-hex"));
    const shown = await revealApprovalCode(rt, human, again.approvalId);
    rt.inventory.data.secrets.splice(rt.inventory.data.secrets.findIndex((x) => x.id === "prod-hex"), 1);
    await expect(executeApproval(rt, claude, { approvalId: again.approvalId, code: shown.code })).rejects.toThrow(/verfallen/);
  });

  it("only the agent that asked may execute: another name, session or token is refused as if the approval did not exist", async () => {
    const { rt, req } = await prodRun();
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    for (const who of [codex, { ...claude, session: "other" }, { ...claude, tokenScope: { name: "ci", tools: ["*"], stages: ["*"] } }] as Actor[]) {
      await expect(executeApproval(rt, who, { approvalId: req.approvalId, code })).rejects.toThrow(/nicht gefunden/);
      expect(await listPendingApprovals(rt, who)).toEqual([]);
      await expect(getAgentApproval(rt, who, req.approvalId)).rejects.toThrow(/nicht gefunden/);
    }
    expect(rt.approvals.get(req.approvalId)!.state).toBe("pending");
    expect(await executeApproval(rt, claude, { approvalId: req.approvalId, code })).toMatchObject({ status: "executed" });
  });

  it("the policy is asked again when the approval is executed: kill switch and a token scope that lost the tool", async () => {
    const { rt, req } = await prodRun();
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    rt.config.policy.agents.enabled = false;
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toThrow(/abgeschaltet/);
    // The switch also ended the approval: it does not come back when the switch is turned on again (SD-129 review 2, MEDIUM-3).
    expect(rt.approvals.get(req.approvalId)).toMatchObject({ state: "expired" });
    rt.config.policy.agents.enabled = true;
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toThrow(/abgelaufen/);
    const second = pending(await startRun(rt, claude, "prod-hex"));
    const secondCode = (await revealApprovalCode(rt, human, second.approvalId)).code;
    const narrow = { ...claude, tokenScope: { name: "n", tools: ["execute_approval"], stages: ["*"] } } as Actor;
    // The approval belongs to the unscoped identity, so a scoped token is another agent.
    await expect(executeApproval(rt, narrow, { approvalId: second.approvalId, code: secondCode })).rejects.toThrow(/nicht gefunden/);
    expect(await executeApproval(rt, claude, { approvalId: second.approvalId, code: secondCode })).toMatchObject({ status: "executed" });
  });

  it("a scoped token that asked keeps its scope: executing needs the original tool in the scope, too", async () => {
    const { rt } = await agentWorld();
    const full: Actor = { ...claude, tokenScope: { name: "ci", tools: ["start_run", "execute_approval"], stages: ["*"] } };
    const req = pending(await startRun(rt, full, "prod-hex"));
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    full.tokenScope = { name: "ci", tools: ["execute_approval"], stages: ["*"] };
    await expect(executeApproval(rt, full, { approvalId: req.approvalId, code })).rejects.toThrow(/Werkzeug nicht/);
    full.tokenScope = { name: "ci", tools: ["start_run", "execute_approval"], stages: ["*"] };
    expect(await executeApproval(rt, full, { approvalId: req.approvalId, code })).toMatchObject({ status: "executed" });
  });

  it("a human cannot execute (they approve in the portal); a human decision is no execution either", async () => {
    const { rt, req } = await prodRun();
    await expect(executeApproval(rt, human, { approvalId: req.approvalId })).rejects.toThrow(/fuehrt ein Agent aus/);
  });

  it("an approval of the original flow cannot be executed through this door", async () => {
    const { rt } = await agentWorld();
    const legacy = await requestIssuance(rt, claude, "prod-hex");
    if (legacy.status !== "pending-approval") throw new Error("expected an approval");
    await expect(executeApproval(rt, claude, { approvalId: legacy.approvalId })).rejects.toThrow(/nicht gefunden/);
  });

  it("an audit log that cannot be written stops the execution before anything runs, and the approval stays usable", async () => {
    const { rt, audit, req } = await prodRun();
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    const append = audit.append.bind(audit);
    audit.append = () => Promise.reject(new Error("full"));
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toThrow(/nicht beschreibbar/);
    expect(rt.issuances.list()).toHaveLength(0);
    expect(rt.approvals.get(req.approvalId)).toMatchObject({ state: "approved", approver: "code" });
    expect(rt.approvals.get(req.approvalId)!.used).toBeUndefined();
    audit.append = append;
    expect(await executeApproval(rt, claude, { approvalId: req.approvalId })).toMatchObject({ status: "executed" });
  });

  it("a failing action marks the approval failed and used; it cannot be repeated", async () => {
    const { rt, audit, req } = await prodRun();
    rt.providers.register({ id: "boom", label: "Boom", kind: "automatic", issue: () => Promise.reject(new Error("provider said no")) });
    rt.inventory.getSecret("prod-hex")!.provider = "boom";
    // The provider change alters the binding, so ask again with the failing provider in place.
    const again = pending(await startRun(rt, claude, "prod-hex"));
    const { code } = await revealApprovalCode(rt, human, again.approvalId);
    await expect(executeApproval(rt, claude, { approvalId: again.approvalId, code })).rejects.toThrow(/provider said no/);
    expect(rt.approvals.get(again.approvalId)).toMatchObject({ state: "failed", used: true, result: expect.stringContaining("provider said no") });
    await expect(executeApproval(rt, claude, { approvalId: again.approvalId, code })).rejects.toThrow(/schon benutzt/);
    expect(tools(audit, "error")).toEqual(["start_run:error"]);
    expect(req.approvalId).not.toBe(again.approvalId);
  });

  it("an approval that failed and one that was denied say so", async () => {
    const { rt, req } = await prodRun();
    await resolveApproval(rt, human, req.approvalId, "deny");
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId })).rejects.toThrow(/abgelehnt/);
    rt.approvals.get(req.approvalId)!.state = "failed";
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId })).rejects.toThrow(/gescheitert/);
  });
});

describe("executeApproval: portal and chat modes", () => {
  it("portal: refused until the human decides in the portal, then runs without a code", async () => {
    const { rt, req } = await prodRun({ policy: "policy:\n  agents: { liveApproval: portal }\n" });
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId })).rejects.toThrow(/noch nicht erteilt/);
    await expect(revealApprovalCode(rt, human, req.approvalId)).rejects.toThrow(/keinen Code/);
    const decided = await resolveApproval(rt, human, req.approvalId, "approve");
    expect(decided).toMatchObject({ state: "approved", approver: "alice", decidedBy: { name: "alice", kind: "human" } });
    expect(rt.issuances.list()).toHaveLength(0); // the human's approval starts nothing
    expect(await executeApproval(rt, claude, { approvalId: req.approvalId })).toMatchObject({ status: "executed" });
    expect(rt.approvals.get(req.approvalId)).toMatchObject({ approver: "alice", approvalMode: "portal", used: true });
  });

  it("a human decision in the portal is also proof in code mode; a denial ends the approval", async () => {
    const { rt, req } = await prodRun();
    await resolveApproval(rt, human, req.approvalId, "approve");
    expect(await executeApproval(rt, claude, { approvalId: req.approvalId })).toMatchObject({ status: "executed" });
    const second = pending(await renew(rt, claude, "prod-hex"));
    expect(await resolveApproval(rt, human, second.approvalId, "deny")).toMatchObject({ state: "denied" });
    await expect(resolveApproval(rt, human, second.approvalId, "deny")).rejects.toThrow(/schon erledigt/);
  });

  it("an expired approval cannot be decided in the portal", async () => {
    const { rt, clock, req } = await prodRun();
    clock.t += 11 * 60_000;
    await expect(resolveApproval(rt, human, req.approvalId, "approve")).rejects.toThrow(/schon erledigt: expired/);
  });

  it("chat: runs without any proof when the configuration allows the chat; refused when it no longer does", async () => {
    const { rt, req } = await prodRun({ policy: "policy:\n  agents: { liveApproval: chat }\n" });
    rt.config.policy.agents.liveApproval = "code";
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId })).rejects.toThrow(/Chat-Modus ist in der Konfiguration nicht/);
    rt.config.policy.agents.liveApproval = "chat";
    expect(await executeApproval(rt, claude, { approvalId: req.approvalId })).toMatchObject({ status: "executed" });
    expect(rt.approvals.get(req.approvalId)).toMatchObject({ approver: "chat", approvalMode: "chat" });
  });

  it("two executions at once: one runs, the other is refused", async () => {
    const { rt, req } = await prodRun({ policy: "policy:\n  agents: { liveApproval: chat }\n" });
    const results = await Promise.allSettled([executeApproval(rt, claude, { approvalId: req.approvalId }), executeApproval(rt, claude, { approvalId: req.approvalId })]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(rt.issuances.list()).toHaveLength(1);
  });

  it("in code mode the chat is not proof", async () => {
    const { rt, req } = await prodRun();
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId })).rejects.toThrow(/fehlt der Code/);
  });
});

describe("approval views and the code reveal", () => {
  it("listPendingApprovals shows own open approvals only: not used, not expired, not of another agent", async () => {
    const { rt, clock, req } = await prodRun();
    const other = pending(await startRun(rt, codex, "prod-hex"));
    expect((await listPendingApprovals(rt, claude)).map((a) => a.id)).toEqual([req.approvalId]);
    expect((await listPendingApprovals(rt, codex)).map((a) => a.id)).toEqual([other.approvalId]);
    expect(await listPendingApprovals(rt, human)).toEqual([]);
    expect(await getAgentApproval(rt, claude, req.approvalId)).toMatchObject({ id: req.approvalId, state: "pending", summary: req.summary, approvalMode: "code", used: false });
    await expect(getAgentApproval(rt, human, req.approvalId)).rejects.toThrow(/nicht gefunden/);
    await expect(getAgentApproval(rt, claude, "nope")).rejects.toThrow(/nicht gefunden/);
    const legacy = await requestIssuance(rt, claude, "prod-hex");
    if (legacy.status !== "pending-approval") throw new Error("expected an approval");
    await expect(getAgentApproval(rt, claude, legacy.approvalId)).rejects.toThrow(/nicht gefunden/);
    expect((await listPendingApprovals(rt, claude)).map((a) => a.id)).toEqual([req.approvalId]);
    clock.t += 11 * 60_000;
    expect(await listPendingApprovals(rt, claude)).toEqual([]);
  });

  it("revealApprovalCode: an unknown, finished or portal-mode approval has no code; the hook is asked", async () => {
    const { rt, req } = await prodRun();
    await expect(revealApprovalCode(rt, human, "nope")).rejects.toThrow(/nicht gefunden/);
    const seen: string[] = [];
    rt.authorize = (request) => void seen.push(request.action);
    await revealApprovalCode(rt, human, req.approvalId);
    expect(seen).toEqual(["approval.resolve"]);
    rt.authorize = () => {
      throw new PolicyError("no");
    };
    await expect(revealApprovalCode(rt, human, req.approvalId)).rejects.toThrow(/no/);
    delete rt.authorize;
    await resolveApproval(rt, human, req.approvalId, "deny");
    await expect(revealApprovalCode(rt, human, req.approvalId)).rejects.toThrow(/keinen Code/);
  });

  it("the policy view names the resolved rules and the scope of the token, nothing else", async () => {
    const { rt } = await agentWorld({ policy: "policy:\n  agents: { requireSeparateConfirmer: false }\n" });
    expect(await describeAgentPolicy(rt, claude)).toEqual({ enabled: true, directStages: ["dev", "staging", "shared"], liveApproval: "code", approvalTtlMinutes: 10, separateConfirmer: { live: false, other: false }, tokenScope: null });
    const scoped: Actor = { ...claude, tokenScope: { name: "ci", tools: ["agent_policy"], stages: ["dev"] } };
    expect((await describeAgentPolicy(rt, scoped)).tokenScope).toEqual({ name: "ci", tools: ["agent_policy"], stages: ["dev"] });
    const defaults = await agentWorld();
    expect((await describeAgentPolicy(defaults.rt, claude)).separateConfirmer).toEqual({ live: true, other: false });
  });

  it("the audit log view filters by item key and agent, and needs a sink that can be read", async () => {
    const { rt, audit } = await agentWorld();
    await startRun(rt, claude, "dev-hex");
    await startRun(rt, { ...codex, itemKey: "SD-7" }, "stg-hex");
    // An agent reads its own entries only (see agent-hardening.test.ts for the token and the audit_all scope).
    expect((await agentAuditLog(rt, claude)).map((e) => e.agentName)).toEqual(["claude"]);
    expect((await agentAuditLog(rt, claude, { itemKey: "SD-7" }))).toEqual([]);
    expect((await agentAuditLog(rt, { ...codex, itemKey: "SD-7" }, { itemKey: "SD-7" })).map((e) => e.agentName)).toEqual(["codex"]);
    expect((await agentAuditLog(rt, claude, { agentName: "claude" })).map((e) => e.agentName)).toEqual(["claude"]);
    const writeOnly = { append: audit.append.bind(audit) };
    (rt as { audit?: unknown }).audit = writeOnly;
    await expect(agentAuditLog(rt, claude)).rejects.toThrow(/nicht gelesen/);
  });
});

/** A review of a secret, started by `who`; returns its id, report id and the checklist to tick. */
async function review(rt: Awaited<ReturnType<typeof agentWorld>>["rt"], who: Actor, secretId: string) {
  const r = await requestIssuance(rt, who, secretId);
  if (r.status !== "awaiting-review") throw new Error("expected a review");
  return { id: r.issuance.id, reportId: r.issuance.report.id, ticks: r.issuance.report.checklist.map((c) => c.id) };
}

describe("confirmReview and writeTargets", () => {
  it("an agent confirms a review in a direct stage: the actor is recorded as agent:<name>, the audit entry names stage and target", async () => {
    const { rt, audit } = await agentWorld();
    const rv = await review(rt, claude, "dev-hex");
    const done = await confirmReview(rt, codex, rv.id, { ticks: rv.ticks, note: "looks right" });
    expect(done).toMatchObject({ ok: true, secretId: "dev-hex" });
    const report = await agentEvidence(rt, claude, "dev-hex", rv.reportId);
    expect(report.confirmation).toMatchObject({ by: "agent:codex" });
    expect(tools(audit)).toEqual(["confirm_review:ok"]);
    expect(audit.entries[0]).toMatchObject({ agentName: "codex", stage: "dev", targetIds: ["dev-hex"] });
    expect(rt.issuances.get(rv.id)).toBeUndefined();
  });

  it("writeTargets is the same write step under its own tool name; a scope that lacks it refuses", async () => {
    const { rt, audit } = await agentWorld();
    const rv = await review(rt, claude, "stg-hex");
    const onlyConfirm: Actor = { ...codex, tokenScope: { name: "c", tools: ["confirm_review"], stages: ["*"] } };
    await expect(writeTargets(rt, onlyConfirm, rv.id, { ticks: rv.ticks })).rejects.toThrow(/Werkzeug nicht/);
    expect(await writeTargets(rt, codex, rv.id, { ticks: rv.ticks })).toMatchObject({ ok: true });
    expect(tools(audit)).toEqual(["write_targets:denied", "write_targets:ok"]);
  });

  it("an agent cannot force, cannot tick items the report does not have, and cannot confirm a review that is gone", async () => {
    const { rt, audit } = await agentWorld();
    const rv = await review(rt, claude, "dev-hex");
    await expect(confirmReview(rt, codex, rv.id, { ticks: rv.ticks, force: true })).rejects.toThrow(/nur ein Mensch/);
    await expect(confirmReview(rt, codex, rv.id, { ticks: ["made-up-item"] })).rejects.toThrow(/gibt es im Bericht nicht: made-up-item/);
    expect(audit.entries.at(-1)).toMatchObject({ tool: "confirm_review", outcome: "denied", message: "force ist Menschen vorbehalten" });
    await expect(confirmReview(rt, codex, "nope", { ticks: [] })).rejects.toThrow(IssuanceGoneError);
    expect(rt.issuances.get(rv.id)).toBeDefined();
  });

  it("a human may force; the human path needs no policy", async () => {
    const { rt } = await agentWorld();
    const rv = await review(rt, human, "dev-hex");
    expect(await confirmReview(rt, human, rv.id, { ticks: rv.ticks, note: "n", force: true })).toMatchObject({ ok: true });
  });

  it("the confirming agent must differ from the starting one where the setting says so (live by default)", async () => {
    const { rt, audit } = await agentWorld({ policy: "policy:\n  agents: { requireSeparateConfirmer: true }\n" });
    const rv = await review(rt, claude, "dev-hex");
    await expect(confirmReview(rt, claude, rv.id, { ticks: rv.ticks })).rejects.toThrow(/ein anderer sein/);
    expect(audit.entries.at(-1)).toMatchObject({ outcome: "denied", message: "derselbe Agent hat gestartet und bestaetigt" });
    expect(await confirmReview(rt, codex, rv.id, { ticks: rv.ticks })).toMatchObject({ ok: true });
    // A review a human started has no agent to differ from.
    const byHuman = await review(rt, human, "stg-hex");
    expect(await confirmReview(rt, claude, byHuman.id, { ticks: byHuman.ticks })).toMatchObject({ ok: true });
  });

  it("in production the user approves first; executing writes with the recorded actor; the approval is bound to the review and the ticks", async () => {
    const { rt } = await agentWorld();
    const rv = await review(rt, human, "prod-hex");
    const req = pending(await confirmReview(rt, claude, rv.id, { ticks: rv.ticks, note: "ok" }));
    expect(req.summary).toBe("Pruefung bestaetigen und den neuen Wert in die Ziele schreiben: Secret PROD_HEX [Stage: production; Ziele: prod-hex]");
    expect(rt.approvals.get(req.approvalId)).toMatchObject({ action: "confirm-review", tool: "confirm_review", targetId: rv.id });
    expect(rt.issuances.get(rv.id)).toBeDefined(); // nothing written yet
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    const done = await executeApproval(rt, claude, { approvalId: req.approvalId, code });
    expect(done).toMatchObject({ status: "executed", action: "confirm-review", result: { ok: true } });
    expect((await agentEvidence(rt, claude, "prod-hex", rv.reportId)).confirmation).toMatchObject({ by: "agent:claude" });
  });

  it("writeTargets in production asks for an approval of the action write-targets", async () => {
    const { rt } = await agentWorld();
    const rv = await review(rt, human, "prod-hex");
    const req = pending(await writeTargets(rt, claude, rv.id, { ticks: rv.ticks }));
    expect(rt.approvals.get(req.approvalId)).toMatchObject({ action: "write-targets", tool: "write_targets" });
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    expect(await executeApproval(rt, claude, { approvalId: req.approvalId, code })).toMatchObject({ action: "write-targets", result: { ok: true } });
  });

  it("an agent that started a production run cannot confirm it (separate confirmer is on for live)", async () => {
    const { rt } = await agentWorld();
    const req = pending(await startRun(rt, claude, "prod-hex"));
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    const done = await executeApproval(rt, claude, { approvalId: req.approvalId, code });
    const id = (done.result as { issuance: { id: string; report: { checklist: { id: string }[] } } }).issuance;
    await expect(confirmReview(rt, claude, id.id, { ticks: id.report.checklist.map((c) => c.id) })).rejects.toThrow(/ein anderer sein/);
  });

  it("the approval goes stale when the review is gone or the ticks would differ", async () => {
    const { rt } = await agentWorld();
    const rv = await review(rt, human, "prod-hex");
    const req = pending(await confirmReview(rt, claude, rv.id, { ticks: rv.ticks }));
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    rt.issuances.delete(rv.id);
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toThrow(/verfallen/);
  });

  it("the approval goes stale when the secret of the review was removed or changed", async () => {
    const { rt } = await agentWorld();
    const rv = await review(rt, human, "prod-hex");
    const req = pending(await confirmReview(rt, claude, rv.id, { ticks: rv.ticks }));
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    rt.inventory.data.secrets.splice(rt.inventory.data.secrets.findIndex((x) => x.id === "prod-hex"), 1);
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toThrow(/verfallen/);
  });

  it("a confirmation that fails is audited and passed on", async () => {
    const { rt, audit } = await agentWorld();
    const rv = await review(rt, claude, "dev-hex");
    rt.inventory.getSecret("dev-hex")!.places.push({ repo: "acme-other", scope: "repository" } as never);
    await expect(confirmReview(rt, codex, rv.id, { ticks: rv.ticks })).rejects.toThrow();
    expect(tools(audit)).toEqual(["confirm_review:ok", "confirm_review:error"]);
  });
});

describe("rejectReview and revoke", () => {
  it("rejectReview in a direct stage discards the review; an unknown review is gone", async () => {
    const { rt, audit } = await agentWorld();
    const rv = await review(rt, claude, "dev-hex");
    expect(await rejectReview(rt, codex, rv.id, "not needed")).toMatchObject({ revokedNew: false });
    expect(rt.issuances.get(rv.id)).toBeUndefined();
    expect(tools(audit)).toEqual(["reject_review:ok"]);
    await expect(rejectReview(rt, codex, rv.id)).rejects.toThrow(IssuanceGoneError);
    await expect(revoke(rt, codex, "nope")).rejects.toThrow(IssuanceGoneError);
  });

  it("a human rejects through the same door without a policy", async () => {
    const { rt } = await agentWorld();
    const rv = await review(rt, human, "prod-hex");
    expect(await rejectReview(rt, human, rv.id)).toMatchObject({ revokedNew: false });
  });

  it("rejectReview in production needs the approval; executing revokes the new value and records agent:<name>", async () => {
    const { rt } = await agentWorld();
    const rv = await review(rt, human, "prod-revokable");
    const req = pending(await rejectReview(rt, claude, rv.id, "wrong target"));
    expect(req.summary).toBe("Neuen Wert verwerfen und beim Anbieter widerrufen: Secret PROD_REVOKABLE [Stage: production; Ziele: prod-revokable]");
    expect(rt.approvals.get(req.approvalId)).toMatchObject({ action: "revoke", tool: "reject_review" });
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    expect(await executeApproval(rt, claude, { approvalId: req.approvalId, code })).toMatchObject({ status: "executed", action: "revoke", result: { revokedNew: true } });
    expect(rt.issuances.get(rv.id)).toBeUndefined();
  });

  it("revoke needs an approval in every stage, also dev; a provider that cannot revoke is refused", async () => {
    const { rt, audit } = await agentWorld();
    const rv = await review(rt, claude, "dev-revokable");
    const req = pending(await revoke(rt, claude, rv.id));
    expect(req).toMatchObject({ stage: "dev", approvalMode: "code" });
    expect(rt.approvals.get(req.approvalId)).toMatchObject({ action: "revoke", tool: "revoke" });
    expect(rt.issuances.get(rv.id)).toBeDefined();
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    expect(await executeApproval(rt, claude, { approvalId: req.approvalId, code })).toMatchObject({ result: { revokedNew: true } });
    expect(tools(audit)).toEqual(["revoke:pending-approval", "revoke:ok"]);
    const plain = await review(rt, claude, "dev-hex");
    await expect(revoke(rt, claude, plain.id)).rejects.toThrow(/nicht widerrufen/);
    await expect(revoke(rt, human, plain.id)).rejects.toThrow(/nicht widerrufen/);
  });
});

describe("applyVariableAs", () => {
  it("applies a dev variable now; production needs the approval; executing applies it", async () => {
    const { rt, audit } = await agentWorld();
    expect(await applyVariableAs(rt, claude, "v-dev", { reason: "config" })).toMatchObject({ status: "applied" });
    const req = pending(await applyVariableAs(rt, claude, "v-prod"));
    expect(req.summary).toBe("Variable V_PROD in GitHub setzen [Stage: production; Ziele: acme-app (environment production)]");
    expect(rt.approvals.get(req.approvalId)).toMatchObject({ action: "apply-variable", tool: "apply_variable" });
    const seen: string[] = [];
    rt.authorize = (request) => void seen.push(`${request.action}:${request.subject?.approvalId ?? ""}`);
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    const done = await executeApproval(rt, claude, { approvalId: req.approvalId, code });
    expect(done).toMatchObject({ result: { status: "applied", outcomes: [{ outcome: expect.any(String) }] } });
    expect(seen).toContain(`variable.apply:${req.approvalId}`);
    expect(tools(audit)).toEqual(["apply_variable:ok", "apply_variable:pending-approval", "apply_variable:ok"]);
  });

  it("a variable without targets, an unknown one and a changed one are refused; a human applies directly", async () => {
    const { rt } = await agentWorld();
    await expect(applyVariableAs(rt, claude, "nope")).rejects.toThrow(InventoryError);
    const req = pending(await applyVariableAs(rt, claude, "v-prod"));
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    rt.inventory.getVariable("v-prod")!.value = "https://other.example.com";
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toThrow(/verfallen/);
    rt.inventory.getVariable("v-dev")!.places = [];
    await expect(applyVariableAs(rt, claude, "v-dev")).rejects.toThrow(/keine Ziele/);
    const second = pending(await applyVariableAs(rt, claude, "v-prod"));
    const shown = await revealApprovalCode(rt, human, second.approvalId);
    rt.inventory.data.variables.splice(rt.inventory.data.variables.findIndex((v) => v.id === "v-prod"), 1);
    await expect(executeApproval(rt, claude, { approvalId: second.approvalId, code: shown.code })).rejects.toThrow(/verfallen/);
    expect(await applyVariableAs(rt, human, "v-dev")).toMatchObject({ status: "applied" });
  });
});

describe("syncToGitHub", () => {
  it("dryRun returns the plan lines: names, places, actions and reasons, no values", async () => {
    const { rt, audit } = await agentWorld();
    const r = await syncToGitHub(rt, claude, { dryRun: true });
    if (r.status !== "dry-run") throw new Error("expected a plan");
    expect(r.lines.map((l) => [l.entryId, l.action, l.reason, l.stage, l.production])).toContainEqual(["v-dev", "set", "missing", "dev", false]);
    expect(r.hasProduction).toBe(true);
    expect(r.counts.set).toBeGreaterThan(0);
    expect(JSON.stringify(r)).not.toContain("localhost");
    expect(audit.entries).toEqual([]);
  });

  it("applies the chosen lines of direct stages now; the default is what the plan marks as on", async () => {
    const { rt, audit } = await agentWorld({ inventory: INVENTORY_NO_LIVE });
    const plan = await syncToGitHub(rt, claude, { dryRun: true, repo: "acme-app" });
    if (plan.status !== "dry-run") throw new Error("expected a plan");
    const key = plan.lines.find((l) => l.entryId === "v-dev")!.key;
    const one = await syncToGitHub(rt, claude, { keys: [key], repo: "acme-app" });
    expect(one).toMatchObject({ status: "synced", result: { ok: 1, failed: 0, outcomes: [{ key, outcome: "updated" }] } });
    const all = await syncToGitHub(rt, claude);
    expect(all).toMatchObject({ status: "synced" });
    expect(tools(audit)).toEqual(["sync_to_github:ok", "sync_to_github:ok"]);
    expect(audit.entries[0]).toMatchObject({ stage: "dev", targetIds: ["v-dev"] });
  });

  it("a line that is not in the plan, or is skipped, is refused", async () => {
    const { rt } = await agentWorld({ inventory: INVENTORY_NO_LIVE });
    await expect(syncToGitHub(rt, claude, { keys: ["variable:made-up"] })).rejects.toThrow(/gibt es im Plan nicht/);
    const plan = await syncToGitHub(rt, claude, { dryRun: true });
    if (plan.status !== "dry-run") throw new Error("expected a plan");
    const skipped = plan.lines.find((l) => l.action === "skip")!;
    await expect(syncToGitHub(rt, claude, { keys: [skipped.key] })).rejects.toThrow(/gibt es im Plan nicht oder sie wird uebersprungen/);
  });

  it("a production line needs the approval; the agent runs it after the code, with the production confirmation", async () => {
    const { rt } = await agentWorld();
    const plan = await syncToGitHub(rt, claude, { dryRun: true });
    if (plan.status !== "dry-run") throw new Error("expected a plan");
    const key = plan.lines.find((l) => l.entryId === "v-prod")!.key;
    const req = pending(await syncToGitHub(rt, claude, { keys: [key], repo: "acme-app" }));
    expect(req.summary).toBe("1 Zeilen nach GitHub schreiben [Stage: production; Ziele: v-prod]");
    expect(rt.approvals.get(req.approvalId)).toMatchObject({ action: "sync-to-github", tool: "sync_to_github", targetId: "github-sync" });
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    expect(await executeApproval(rt, claude, { approvalId: req.approvalId, code })).toMatchObject({ result: { ok: 1, outcomes: [{ key, outcome: "updated" }] } });
    // Without a repository filter the plan covers everything.
    const all = pending(await syncToGitHub(rt, claude, { keys: [key] }));
    const shown = await revealApprovalCode(rt, human, all.approvalId);
    expect(await executeApproval(rt, claude, { approvalId: all.approvalId, code: shown.code })).toMatchObject({ result: { ok: 1 } });
  });

  it("the approval goes stale when the line is not in the plan any more; a repo filter is kept", async () => {
    const { rt } = await agentWorld();
    const plan = await syncToGitHub(rt, claude, { dryRun: true, repo: "acme-app" });
    if (plan.status !== "dry-run") throw new Error("expected a plan");
    const key = plan.lines.find((l) => l.entryId === "v-prod")!.key;
    const req = pending(await syncToGitHub(rt, claude, { keys: [key], repo: "acme-app" }));
    expect(rt.approvals.get(req.approvalId)).toBeDefined();
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    (rt.inventory.getVariable("v-prod")!.places[0] as { repo: string }).repo = "elsewhere";
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toThrow(/verfallen/);
  });

  it("a human syncs with the production confirmation when a production line is chosen", async () => {
    const { rt } = await agentWorld();
    const plan = await syncToGitHub(rt, human, { dryRun: true });
    if (plan.status !== "dry-run") throw new Error("expected a plan");
    const keys = plan.lines.filter((l) => l.entryId === "v-prod").map((l) => l.key);
    expect(await syncToGitHub(rt, human, { keys })).toMatchObject({ status: "synced" });
    const devKeys = plan.lines.filter((l) => l.entryId === "v-dev").map((l) => l.key);
    expect(await syncToGitHub(rt, human, { keys: devKeys })).toMatchObject({ status: "synced" });
  });
});

describe("team pull and push", () => {
  const remote = { state: "remote-new", remoteSha: "sha-1", diff: null, checkedAt: "2031-01-01T10:00:00.000Z" };
  const plan = { diff: { empty: false }, remoteSha: "remote-1", localHash: "local-1", strategy: "direct", targetBranch: "main" };
  /** The repository holds a team file with this sha (null: none) and this content: what the pull reads and what the binding checks later. */
  const mockRemote = (sha: string | null, bundle = parseTeamBundle("version: 1\n")): void => {
    vi.mocked(team.checkTeamSync).mockResolvedValue({ ...remote, remoteSha: sha } as never);
    vi.mocked(team.readTeamBundle).mockResolvedValue(sha === null ? null : { sha, bundle });
  };

  it("teamPull merges the team file now when no live stage holds entries; the hook is asked", async () => {
    const { rt, audit } = await agentWorld({ inventory: INVENTORY_NO_LIVE });
    mockRemote("sha-1");
    vi.mocked(team.applyTeamSync).mockResolvedValue({ added: ["x"], skipped: [], resolution: "merge" } as never);
    const seen: string[] = [];
    rt.authorize = (request) => void seen.push(`${request.action}:${request.subject?.mode ?? ""}`);
    expect(await teamPull(rt, claude)).toEqual({ added: ["x"], skipped: [], resolution: "merge" });
    expect(vi.mocked(team.applyTeamSync)).toHaveBeenCalledWith(rt, { expectSha: "sha-1", resolution: "merge", verify: expect.any(Function) });
    expect(seen).toEqual(["team.sync.apply:merge"]);
    expect(tools(audit)).toEqual(["team_pull:ok"]);
    expect(await teamPull(rt, human, { resolution: "merge" })).toMatchObject({ resolution: "merge" });
  });

  it("replace stays human: an agent that asks for it is refused and the denial is recorded; a missing team file is refused", async () => {
    const { rt, audit } = await agentWorld({ inventory: INVENTORY_NO_LIVE });
    await expect(teamPull(rt, claude, { resolution: "replace" })).rejects.toThrow(/nur ein Mensch im Portal/);
    await expect(teamPull(rt, human, { resolution: "replace" })).rejects.toThrow(/nur ein Mensch im Portal/);
    expect(audit.entries.map((e) => [e.tool, e.outcome, e.actorKind])).toEqual([["team_pull", "denied", "agent"], ["team_pull", "denied", "human"]]);
    expect(vi.mocked(team.readTeamBundle)).not.toHaveBeenCalled();
    mockRemote(null);
    await expect(teamPull(rt, claude)).rejects.toThrow(/keine Team-Datei/);
  });

  it("with entries in a live stage the pull needs the approval; executing re-reads the repository and merges only when it is unchanged", async () => {
    const { rt } = await agentWorld();
    mockRemote("sha-1");
    vi.mocked(team.applyTeamSync).mockResolvedValue({ added: [], skipped: [], resolution: "merge" } as never);
    const req = pending(await teamPull(rt, claude));
    expect(req).toMatchObject({ stage: "production", targets: [] });
    expect(req.summary).toBe("Team-Datei aus dem Repository in das Inventar uebernehmen (nur Hinzufuegen) [Stage: production; Ziele: -]");
    expect(rt.approvals.get(req.approvalId)).toMatchObject({ action: "team-pull", tool: "team_pull" });
    expect(vi.mocked(team.applyTeamSync)).not.toHaveBeenCalled();
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    const seen: string[] = [];
    rt.authorize = (request) => void seen.push(request.action);
    expect(await executeApproval(rt, claude, { approvalId: req.approvalId, code })).toMatchObject({ status: "executed", action: "team-pull" });
    expect(vi.mocked(team.applyTeamSync)).toHaveBeenCalledWith(rt, { expectSha: "sha-1", resolution: "merge", verify: expect.any(Function) });
    expect(seen).toContain("team.sync.apply");
    // The repository moved on after the request: stale.
    const again = pending(await teamPull(rt, claude));
    const shown = await revealApprovalCode(rt, human, again.approvalId);
    mockRemote("sha-2");
    await expect(executeApproval(rt, claude, { approvalId: again.approvalId, code: shown.code })).rejects.toThrow(/verfallen/);
    // The team file is gone.
    const third = pending(await teamPull(rt, claude));
    const gone = await revealApprovalCode(rt, human, third.approvalId);
    mockRemote(null);
    await expect(executeApproval(rt, claude, { approvalId: third.approvalId, code: gone.code })).rejects.toThrow(/verfallen/);
  });

  it("teamPush pushes the plan it saw now when no live stage holds entries", async () => {
    const { rt, audit } = await agentWorld({ inventory: INVENTORY_NO_LIVE });
    vi.mocked(team.planTeamPush).mockResolvedValue(plan as never);
    vi.mocked(team.pushTeamSync).mockResolvedValue({ pushed: true, strategy: "direct" } as never);
    const seen: string[] = [];
    rt.authorize = (request) => void seen.push(request.action);
    expect(await teamPush(rt, claude)).toEqual({ pushed: true, strategy: "direct" });
    expect(vi.mocked(team.pushTeamSync)).toHaveBeenCalledWith(rt, { confirm: true, expectLocalHash: "local-1", expectRemoteSha: "remote-1" });
    expect(seen).toEqual(["team.sync.push"]);
    expect(tools(audit)).toEqual(["team_push:ok"]);
  });

  it("with entries in a live stage the push needs the approval; it goes stale when the plan changed; a missing remote file is null", async () => {
    const { rt } = await agentWorld();
    vi.mocked(team.planTeamPush).mockResolvedValue({ ...plan, remoteSha: null } as never);
    vi.mocked(team.pushTeamSync).mockResolvedValue({ pushed: false, strategy: "direct" } as never);
    const req = pending(await teamPush(rt, claude));
    expect(req.summary).toMatch(/^Inventar \(ohne Werte\) als Team-Datei ins Repository schieben/);
    expect(rt.approvals.get(req.approvalId)).toMatchObject({ action: "team-push", tool: "team_push" });
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    expect(await executeApproval(rt, claude, { approvalId: req.approvalId, code })).toMatchObject({ status: "executed", action: "team-push" });
    expect(vi.mocked(team.pushTeamSync)).toHaveBeenCalledWith(rt, { confirm: true, expectLocalHash: "local-1", expectRemoteSha: null });
    const again = pending(await teamPush(rt, claude));
    const shown = await revealApprovalCode(rt, human, again.approvalId);
    vi.mocked(team.planTeamPush).mockResolvedValue({ ...plan, localHash: "local-2" } as never);
    await expect(executeApproval(rt, claude, { approvalId: again.approvalId, code: shown.code })).rejects.toThrow(/verfallen/);
  });
});

describe("browser runs", () => {
  /** A browser provider without a browser: `run` just calls the work. */
  async function browserWorld() {
    const w = await agentWorld();
    vi.spyOn(w.rt.automation, "isBrowserProvider").mockReturnValue(true as never);
    vi.spyOn(w.rt.automation, "run").mockImplementation(async (_id, _provider, work) => work());
    vi.spyOn(w.rt.automation, "attach").mockResolvedValue(0);
    return w;
  }

  it("an agent starts a browser run in a direct stage: the call returns at once, the review appears when the run is done", async () => {
    const { rt, audit } = await browserWorld();
    const r = await startRun(rt, claude, "dev-hex");
    expect(r).toMatchObject({ status: "run-started", secretId: "dev-hex" });
    expect(rt.instance.agentRuns.get("dev-hex")).toEqual({ name: "claude", session: "s1", itemKey: "SD-129" });
    await vi.waitFor(() => expect(rt.issuances.list()).toHaveLength(1));
    expect(tools(audit)).toEqual(["start_run:ok"]);
  });

  it("a second run while one holds the browser answers run-in-progress", async () => {
    const { rt } = await browserWorld();
    vi.spyOn(rt.automation, "isBusy").mockReturnValue(true);
    const err = await startRun(rt, claude, "dev-hex").then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RunInProgressError);
    expect(err).toMatchObject({ code: "run-in-progress" });
    expect(rt.instance.agentRuns.size).toBe(0);
  });

  it("a run that fails in the background ends in the audit log", async () => {
    const { rt, audit } = await browserWorld();
    vi.spyOn(rt.automation, "run").mockRejectedValue(new Error("window closed"));
    await startRun(rt, claude, "dev-hex");
    await vi.waitFor(() => expect(tools(audit)).toEqual(["start_run:ok", "start_run:error"]));
    expect(audit.entries[1]!.message).toBe("window closed");
  });

  it("a human starts a browser run and waits for it", async () => {
    const { rt } = await browserWorld();
    expect(await startRun(rt, human, "dev-hex")).toMatchObject({ status: "awaiting-review" });
    expect(rt.instance.agentRuns.size).toBe(0);
  });

  it("in production the browser run is a pending approval first; a busy browser does not use the approval up", async () => {
    const { rt } = await browserWorld();
    const req = pending(await startRun(rt, claude, "prod-hex"));
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    const busy = vi.spyOn(rt.automation, "isBusy").mockReturnValue(true);
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toBeInstanceOf(RunInProgressError);
    expect(rt.approvals.get(req.approvalId)!.used).toBeUndefined();
    busy.mockReturnValue(false);
    expect(await executeApproval(rt, claude, { approvalId: req.approvalId })).toMatchObject({ status: "executed", result: { status: "run-started" } });
    await vi.waitFor(() => expect(rt.issuances.list()).toHaveLength(1));
  });

  it("only the agent that started a run cancels it; a run a human started is theirs; a human may cancel any", async () => {
    const { rt, audit } = await browserWorld();
    const cancel = vi.spyOn(rt.automation, "cancel").mockReturnValue({} as never);
    await startRun(rt, claude, "dev-hex");
    await expect(cancelRun(rt, codex, "dev-hex")).rejects.toThrow(/nur der Agent ab|bricht nur der Agent ab/);
    await expect(cancelRun(rt, claude, "stg-hex")).rejects.toThrow(/bricht nur der Agent ab/);
    expect(cancel).not.toHaveBeenCalled();
    expect(await cancelRun(rt, claude, "dev-hex")).toMatchObject({ secretId: "dev-hex" });
    expect(await cancelRun(rt, human, "dev-hex")).toMatchObject({ secretId: "dev-hex" });
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(tools(audit)).toEqual(["start_run:ok", "cancel_run:ok", "cancel_run:error", "cancel_run:ok", "cancel_run:error", "cancel_run:ok"]);
  });

  it("runStatus names why a human is needed: sign-in, 2fa, paste-in; and carries no value", async () => {
    const { rt } = await agentWorld();
    const state = vi.spyOn(rt.automation, "state");
    const base = { secretId: "dev-hex", providerId: "p", text: "t", host: "github.com", step: { index: 1, total: 3 }, startedAt: "", updatedAt: "" };
    state.mockReturnValue({ ...base, status: "waiting-human", needs: "mfa-code" });
    expect(await runStatus(rt, claude, "dev-hex")).toEqual({ secretId: "dev-hex", state: "waiting-human", reason: "2fa", text: "t", host: "github.com", step: { index: 1, total: 3 }, issuanceId: null, failure: null, pageOutline: null });
    state.mockReturnValue({ ...base, status: "waiting-human", needs: null });
    expect(await runStatus(rt, claude, "dev-hex")).toMatchObject({ state: "waiting-human", reason: "sign-in" });
    state.mockReturnValue({ ...base, status: "failed", failure: { code: "needs-sign-in", message: "Anmelden", messageEn: "Sign in" } });
    expect(await runStatus(rt, claude, "dev-hex")).toMatchObject({ state: "waiting-human", reason: "sign-in", failure: { kind: "needs-sign-in", message: "Anmelden" } });
    state.mockReturnValue({ ...base, status: "failed", failure: { code: "x", message: "kaputt", messageEn: "broken" } });
    expect(await runStatus(rt, claude, "dev-hex")).toMatchObject({ state: "failed", reason: null, failure: { kind: "x" } });
    state.mockReturnValue({ ...base, status: "done", issuanceId: "rev-1" });
    expect(await runStatus(rt, human, "dev-hex")).toMatchObject({ state: "done", issuanceId: "rev-1", reason: null });
    state.mockReturnValue({ ...base, status: "idle" });
    expect(await runStatus(rt, claude, "dev-manual")).toMatchObject({ state: "waiting-human", reason: "paste-in" });
    expect(await runStatus(rt, claude, "dev-hex")).toMatchObject({ state: "idle", reason: null });
    expect(await runStatus(rt, claude, "nope")).toMatchObject({ state: "idle" });
  });

  it("runStatus hands a failed run's value-free page outline to the agent (SD-155)", async () => {
    const { rt } = await agentWorld();
    const state = vi.spyOn(rt.automation, "state");
    const base = { secretId: "dev-hex", providerId: "p", text: "Schritt 10 (waitFor) fehlgeschlagen", host: null, step: null, startedAt: "", updatedAt: "" };
    state.mockReturnValue({ ...base, status: "failed", failure: { code: "key", message: "x", messageEn: "x" }, pageOutline: 'page title "Keys"\nframe 1 developer.example.test/keys\n  button "Configure"' });
    expect(await runStatus(rt, claude, "dev-hex")).toMatchObject({ state: "failed", pageOutline: expect.stringContaining('button "Configure"') });
  });
});

describe("the older agent routes", () => {
  it("honor the kill switch for an agent and not for a human", async () => {
    const { rt } = await agentWorld({ policy: "policy:\n  agents: { enabled: false }\n" });
    await expect(requestIssuance(rt, claude, "dev-hex")).rejects.toThrow(/abgeschaltet/);
    await expect(requestApplyVariable(rt, claude, "v-dev")).rejects.toThrow(/abgeschaltet/);
    expect(await requestApplyVariable(rt, human, "v-dev")).toMatchObject({ status: "applied" });
  });

  it("issueWithApproval needs an entry that exists", async () => {
    const { rt } = await agentWorld();
    await expect(issueWithApproval(rt, claude, "nope", { requestedBy: { name: "claude", kind: "agent" }, approvalId: "a" })).rejects.toThrow(InventoryError);
  });

  it("a human decision on an approval of another action than a run or a variable only records the decision", async () => {
    const { rt } = await agentWorld({ policy: "policy:\n  agents: { liveApproval: portal }\n" });
    const rv = await review(rt, human, "prod-hex");
    const req = pending(await confirmReview(rt, claude, rv.id, { ticks: rv.ticks }));
    const seen: string[] = [];
    rt.authorize = (request) => void seen.push(`${request.action}:${JSON.stringify(request.subject?.secretId ?? request.subject?.variableId ?? null)}`);
    await resolveApproval(rt, human, req.approvalId, "approve");
    expect(seen).toEqual(["approval.resolve:null"]);
    expect(rt.issuances.get(rv.id)).toBeDefined();
  });

  it("two denials at once: the second one is refused", async () => {
    const { rt, req } = await prodRun();
    rt.authorize = async () => undefined;
    const results = await Promise.allSettled([resolveApproval(rt, human, req.approvalId, "deny"), resolveApproval(rt, human, req.approvalId, "deny")]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  });
});
