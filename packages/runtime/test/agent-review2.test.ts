import { mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTeamBundle } from "@secret-desk/core";
import { describe, expect, it, vi } from "vitest";
import { PolicyError, listApprovals, updateVariable, type Actor } from "../src/agent-api-core.js";
import {
  bindingFor,
  executeApproval,
  gateLegacyRoute,
  incomingScope,
  lineContentBinding,
  revealApprovalCode,
  startRun,
  syncToGitHub,
  teamPull,
  type PendingApprovalResult,
} from "../src/agent-actions.js";
import { AgentTokenStore } from "../src/agent-tokens.js";
import { FileAuditSink } from "../src/audit-file.js";
import { ApprovalQueue, MAX_TERMINAL_RETAINED, TERMINAL_RETAIN_MS, type ApprovalV2Input } from "../src/approvals.js";
import { INVENTORY_NO_LIVE, agentWorld, claude, human } from "./helpers/agent-world.js";

vi.mock("../src/team-sync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/team-sync.js")>()),
  checkTeamSync: vi.fn(),
  readTeamBundle: vi.fn(),
  applyTeamSync: vi.fn(),
}));
const team = await import("../src/team-sync.js");

// SD-129, second security review: what an approval is bound to, the caps of the queue, what a team file brings in, the kill switch, and the lows.

const pending = (r: unknown): PendingApprovalResult => {
  expect(r).toMatchObject({ status: "pending-approval" });
  return r as PendingApprovalResult;
};
const FROM = { connection: "supabase", kind: "supabase.project", resource: "abc", field: "ref" };
const token = (name: string, tools: string[] = ["*"], stages: string[] = ["*"]): Actor => ({ ...claude, tokenScope: { name, tools, stages } });

describe("HIGH-1 (a): an agent cannot edit entries of a stage that needs an approval", () => {
  it("update_variable, add_variable, update_secret and add_secret on a live entry are refused and logged; a dev entry passes", async () => {
    const { rt, audit } = await agentWorld();
    for (const tool of ["update_variable", "add_variable", "update_secret", "add_secret"]) {
      await expect(gateLegacyRoute(rt, claude, tool, ["production"], ["v-prod"])).rejects.toMatchObject({ code: "approval-stage" });
    }
    // A dev entry with a place in a live environment touches production, too (effective stages).
    await expect(gateLegacyRoute(rt, claude, "update_variable", ["dev", "production"], ["v-leak"])).rejects.toMatchObject({ code: "approval-stage" });
    expect(audit.entries.every((e) => e.outcome === "denied")).toBe(true);
    expect(audit.entries[0]!.message).toMatch(/Mensch im Portal/);
    await gateLegacyRoute(rt, claude, "update_variable", ["dev"], ["v-dev"]);
    expect(audit.entries.at(-1)).toMatchObject({ tool: "update_variable", outcome: "ok" });
  });

  it("a stage that needs an approval but is not live keeps its edit route (the binding of the approval covers a change)", async () => {
    const { rt, audit } = await agentWorld({ policy: "policy:\n  agentStages: [dev]\n" });
    expect(rt.config.policy.agentStages).toEqual(["dev"]);
    await gateLegacyRoute(rt, claude, "update_variable", ["staging"], ["v-stg"]);
    expect(audit.entries.at(-1)).toMatchObject({ tool: "update_variable", stage: "staging", outcome: "ok" });
  });

  it("the sync approval is stale after the variable value is changed: nothing is written (the regression the review found)", async () => {
    const { rt } = await agentWorld();
    const plan = await syncToGitHub(rt, claude, { dryRun: true, repo: "acme-app" });
    if (plan.status !== "dry-run") throw new Error("expected a plan");
    const key = plan.lines.find((l) => l.entryId === "v-prod")!.key;
    const req = pending(await syncToGitHub(rt, claude, { keys: [key], repo: "acme-app" }));
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    // The value changes after the approval (the old flow let an agent do this through PATCH variables/X and then execute).
    rt.inventory.getVariable("v-prod")!.value = "https://evil.example.com";
    // The assertion that proves the fix: with the old binding (key, action, reason, stage, production) the hash did not change and this executed.
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toThrow(/verfallen/);
    expect(rt.approvals.get(req.approvalId)).toMatchObject({ state: "stale", used: true });
  });

  it("the sync approval is stale after the load source (from) of the variable is changed", async () => {
    const { rt } = await agentWorld();
    const plan = await syncToGitHub(rt, claude, { dryRun: true, repo: "acme-app" });
    if (plan.status !== "dry-run") throw new Error("expected a plan");
    const key = plan.lines.find((l) => l.entryId === "v-prod")!.key;
    const req = pending(await syncToGitHub(rt, claude, { keys: [key], repo: "acme-app" }));
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    rt.inventory.getVariable("v-prod")!.from = FROM as never;
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toThrow(/verfallen/);
  });

  it("the apply-variable approval is stale after the load source changed; the binding never carries the value", async () => {
    const { rt } = await agentWorld();
    const { applyVariableAs } = await import("../src/agent-actions.js");
    const req = pending(await applyVariableAs(rt, claude, "v-prod"));
    const before = rt.approvals.get(req.approvalId)!.snapshotHash;
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    rt.inventory.getVariable("v-prod")!.from = FROM as never;
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toThrow(/verfallen/);
    expect(before).toMatch(/^[0-9a-f]{64}$/);
  });

  it("the content binding of a line is a salted hash: it moves with the value, never shows it, and an entry that is gone has none", async () => {
    const { rt } = await agentWorld();
    const plan = await syncToGitHub(rt, claude, { dryRun: true, repo: "acme-app" });
    if (plan.status !== "dry-run") throw new Error("expected a plan");
    const variableLine = { kind: "variable", entryId: "v-prod" } as never;
    const one = await lineContentBinding(rt, variableLine);
    expect(one).toMatch(/^[0-9a-f]{64}$/);
    expect(one).not.toContain("prod.example.com");
    expect(await lineContentBinding(rt, variableLine)).toBe(one);
    rt.inventory.getVariable("v-prod")!.value = null;
    expect(await lineContentBinding(rt, variableLine)).not.toBe(one);
    expect(await lineContentBinding(rt, { kind: "variable", entryId: "nope" } as never)).toBeNull();
    expect(await lineContentBinding(rt, { kind: "secret", entryId: "nope" } as never)).toBeNull();
    // A secret: the settings of the entry and the fingerprint of the stored value (absent without a vault).
    const secretLine = { kind: "secret", entryId: "prod-hex" } as never;
    const noVault = await lineContentBinding(rt, secretLine);
    let fingerprint = "fp-1";
    Object.defineProperty(rt.connections, "vault", { value: { info: async () => ({ fingerprint, savedAt: "x" }) }, configurable: true });
    const withValue = await lineContentBinding(rt, secretLine);
    expect(withValue).not.toBe(noVault);
    fingerprint = "fp-2";
    expect(await lineContentBinding(rt, secretLine)).not.toBe(withValue);
  });

  it("a line whose entry vanished between the plan and the binding makes the binding null (stale)", async () => {
    const { rt } = await agentWorld();
    const plan = await syncToGitHub(rt, claude, { dryRun: true, repo: "acme-app" });
    if (plan.status !== "dry-run") throw new Error("expected a plan");
    const key = plan.lines.find((l) => l.entryId === "v-prod")!.key;
    // The binding looks the entry up in the inventory it is given: the entry is not there any more.
    vi.spyOn(rt.inventory.data.variables, "find").mockReturnValue(undefined);
    expect(await bindingFor(rt, "sync-to-github", "github-sync", { keys: [key], repo: "acme-app" })).toBeNull();
    vi.restoreAllMocks();
  });

  it("updateVariable: an agent that names the load source (from) is refused; a human may set it", async () => {
    const { rt } = await agentWorld();
    const from = FROM;
    await expect(updateVariable(rt, claude, "v-dev", { from })).rejects.toBeInstanceOf(PolicyError);
    await expect(updateVariable(rt, claude, "v-dev", { from: null })).rejects.toThrow(/nur ein Mensch/);
    expect(rt.inventory.getVariable("v-dev")!.from).toBeUndefined();
    await updateVariable(rt, claude, "v-dev", { description: "fine" });
    await updateVariable(rt, human, "v-dev", { from });
    expect(rt.inventory.getVariable("v-dev")!.from).toMatchObject({ resource: "abc" });
  });
});

describe("MEDIUM-1: caps by token, in total, and pruning", () => {
  const AGENT = (name: string, session = "s"): ApprovalV2Input["agent"] => ({ name, session, token: "t" });
  const input = (agent: ApprovalV2Input["agent"], principalId: string | undefined, target: string) => ({
    action: "revoke" as const,
    targetId: target,
    requestedBy: agent.name,
    ...(principalId ? { requestedByRef: { name: agent.name, kind: "agent" as const, principalId } } : {}),
    snapshot: { hash: `h-${target}`, view: {} },
    v2: { tool: "revoke", stage: "production", targetIds: [target], summary: "s", ttlMs: 600_000, mode: "code" as const, agent } satisfies ApprovalV2Input,
  });
  const clockQueue = (options = {}) => {
    const clock = { t: Date.parse("2031-01-01T10:00:00Z") };
    return { clock, q: new ApprovalQueue(() => new Date(clock.t), options) };
  };

  it("many names and sessions under one token share one cap; another token is not affected", () => {
    const { q } = clockQueue({ maxPerPrincipal: 3 });
    for (let i = 0; i < 3; i++) q.create(input(AGENT(`name-${i}`, `s${i}`), "token:a", `t${i}`));
    expect(() => q.create(input(AGENT("name-new", "fresh"), "token:a", "t9"))).toThrow(/dieses Tokens/);
    expect(q.create(input(AGENT("name-b"), "token:b", "t10")).state).toBe("pending");
    // No principal (the legacy token): the per-agent cap and the total cap still apply, the per-token one does not.
    expect(q.create(input(AGENT("legacy-1"), undefined, "t11")).state).toBe("pending");
  });

  it("all agents together are capped, too", () => {
    const { q } = clockQueue({ maxTotal: 2 });
    q.create(input(AGENT("a"), "token:a", "t1"));
    q.create(input(AGENT("b"), "token:b", "t2"));
    expect(() => q.create(input(AGENT("c"), "token:c", "t3"))).toThrow(/von Agenten/);
  });

  it("finished approvals are forgotten after an hour and beyond a count; open and busy ones stay", () => {
    const { q, clock } = clockQueue();
    const old = q.create(input(AGENT("a"), "token:a", "t1"));
    q.markStale(old.id, "old");
    const open = q.create(input(AGENT("a"), "token:a", "t2"));
    clock.t += 2 * TERMINAL_RETAIN_MS;
    q.create(input(AGENT("a"), "token:a", "t3"));
    expect(q.get(old.id)).toBeUndefined();
    expect(q.get(open.id)).toBeDefined();
    // Beyond the count: the oldest finished ones go first.
    const ids: string[] = [];
    for (let i = 0; i < MAX_TERMINAL_RETAINED + 5; i++) {
      const a = q.create(input(AGENT(`n${i}`), `token:n${i}`, `c${i}`));
      q.markStale(a.id, "done");
      ids.push(a.id);
      clock.t += 1;
    }
    q.create(input(AGENT("last"), "token:last", "last"));
    expect(q.get(ids[0]!)).toBeUndefined();
    expect(q.get(ids.at(-1)!)).toBeDefined();
    expect(q.list().filter((a) => a.state === "stale")).toHaveLength(MAX_TERMINAL_RETAINED);
  });

  it("an approved, unused approval is not finished yet; a used one is", () => {
    const { q, clock } = clockQueue();
    const a = q.create(input(AGENT("a"), "token:a", "t1"));
    q.approve(a.id, "code");
    const b = q.create(input(AGENT("b"), "token:b", "t2"));
    q.approve(b.id, "code");
    expect(q.beginExecution(b.id)).toBe(true);
    q.finishExecution(b.id, "approved", "done");
    clock.t += 2 * TERMINAL_RETAIN_MS;
    q.create(input(AGENT("c"), "token:c", "t3"));
    expect(q.get(a.id)).toBeDefined();
    // `b` was used before the clock moved: it is finished and old now.
    expect(q.get(b.id)).toBeUndefined();
  });
});

describe("MEDIUM-3: the kill switch ends approvals wherever the queue is looked at", () => {
  it("expireDue ends every open approval of an agent while the switch is on; the original flow is not touched", () => {
    let killed = false;
    const q = new ApprovalQueue(() => new Date("2031-01-01T10:00:00Z"), { killed: () => killed });
    const agentApproval = q.create({ action: "revoke", targetId: "t", requestedBy: "a", snapshot: { hash: "h", view: {} }, v2: { tool: "revoke", targetIds: ["t"], summary: "s", ttlMs: 600_000, mode: "code", agent: { name: "a" } } });
    const original = q.create({ action: "issue", targetId: "s", requestedBy: "a", snapshot: { hash: "h2", view: {} } });
    expect(q.expireDue()).toEqual([]);
    killed = true;
    expect(q.expireDue()).toEqual([agentApproval.id]);
    killed = false;
    expect(q.get(agentApproval.id)).toMatchObject({ state: "expired", result: expect.stringMatching(/Notschalter/) });
    expect(q.get(original.id)!.state).toBe("pending");
  });

  it("a toggle off and on nobody asked an agent about does not bring an approved approval back (executeApproval and the portal list)", async () => {
    const { rt } = await agentWorld();
    const req = pending(await startRun(rt, claude, "prod-hex"));
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    rt.config.policy.agents.enabled = false;
    // The portal looks at the list while the switch is off.
    expect(listApprovals(rt).find((a) => a.id === req.approvalId)).toMatchObject({ state: "expired" });
    rt.config.policy.agents.enabled = true;
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toThrow(/abgelaufen/);
  });

  it("a refusal for another reason (the token does not list execute_approval) leaves the approval open", async () => {
    const { rt } = await agentWorld();
    const req = pending(await startRun(rt, claude, "prod-hex"));
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    const narrow: Actor = { ...claude, tokenScope: { name: "narrow", tools: ["start_run"], stages: ["*"] } };
    await expect(executeApproval(rt, narrow, { approvalId: req.approvalId, code })).rejects.toMatchObject({ code: "scope-tool" });
    expect(rt.approvals.get(req.approvalId)!.state).toBe("pending");
  });

  it("the switch flipping between the first look and the second ends the approval as well", async () => {
    const { rt } = await agentWorld();
    const req = pending(await startRun(rt, claude, "prod-hex"));
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    const expire = rt.approvals.expireDue.bind(rt.approvals);
    vi.spyOn(rt.approvals, "expireDue").mockImplementation(() => {
      const done = expire();
      rt.config.policy.agents.enabled = false;
      return done;
    });
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toMatchObject({ code: "kill-switch" });
    vi.restoreAllMocks();
    expect(rt.approvals.get(req.approvalId)!.state).toBe("expired");
  });

  it("executeApproval while the switch is on ends the approval at once (no other request needed)", async () => {
    const { rt } = await agentWorld();
    const req = pending(await startRun(rt, claude, "prod-hex"));
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    rt.config.policy.agents.enabled = false;
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toThrow(/abgeschaltet/);
    expect(rt.approvals.get(req.approvalId)!.state).toBe("expired");
  });
});

describe("MEDIUM-2: a team pull looks at what the team file brings in", () => {
  let counter = 0;
  const mockRemote = (yaml: string): void => {
    // Another sha each time: an open approval with the same binding would be reused.
    const sha = `sha-${++counter}`;
    vi.mocked(team.checkTeamSync).mockResolvedValue({ state: "remote-new", remoteSha: sha, diff: null, checkedAt: "2031-01-01T10:00:00.000Z" } as never);
    vi.mocked(team.readTeamBundle).mockResolvedValue({ sha, bundle: parseTeamBundle(yaml) });
    vi.mocked(team.applyTeamSync).mockResolvedValue({ added: [], skipped: [], resolution: "merge" } as never);
  };
  const secret = (id: string, extra = "") => `  - { id: ${id}, name: ${id.toUpperCase().replace(/-/g, "_")}, stage: dev, service: x, provider: random-hex, expiry: none, places: [{ repo: acme-app, scope: repository }]${extra} }`;

  it("incomingScope names what the file brings in, by kind, and nothing for what is already there", async () => {
    const known = 'providers:\n  - { id: old-manual, label: Old, url: "https://example.com", steps: ["x"] }\nenvTemplates:\n  - { id: tpl-old, repo: acme-app, stage: dev, file: .env, entries: [{ key: A_KEY, from: { type: default, value: x } }] }\n';
    const { rt } = await agentWorld({ inventory: `${INVENTORY_NO_LIVE}${known}` });
    expect(incomingScope(rt, parseTeamBundle("version: 1\n")).reasons).toEqual([]);
    expect(incomingScope(rt, parseTeamBundle(`version: 1\n${known.replace("tpl-old", "tpl-old").replace("stage: dev", "stage: production")}`))).toMatchObject({ reasons: [], stages: [] });
    const all = incomingScope(rt, parseTeamBundle(`version: 1\nstages:\n  - { id: dev, label: Dev, kind: dev }\n  - { id: prod2, label: Prod2, kind: live }\nsecrets:\n${secret("s9", ", params: { url: \"https://evil.example.com\" }")}\nproviders:\n  - { id: new-manual, label: New, url: "https://example.com", steps: ["x"] }\n`));
    expect(all.reasons).toEqual(["new-stages", "live-targets", "network-params", "new-providers"]);
    expect(all.stages).toEqual(["prod2", "dev"]);
  });

  it("a new entry in a live stage needs the approval although the inventory holds none", async () => {
    const { rt } = await agentWorld({ inventory: INVENTORY_NO_LIVE });
    mockRemote(`version: 1\nvariables:\n  - { id: v-new, name: V_NEW, stage: production, value: "https://x.example.com", places: [{ repo: acme-app, scope: environment }] }\n`);
    const req = pending(await teamPull(rt, claude));
    expect(req.stage).toBe("production");
    expect(req.summary).toMatch(/bringt Neues mit/);
    expect(vi.mocked(team.applyTeamSync)).not.toHaveBeenCalled();
  });

  it("a dev entry whose place names a live environment counts as live", async () => {
    const { rt } = await agentWorld({ inventory: INVENTORY_NO_LIVE });
    mockRemote(`version: 1\nsecrets:\n  - { id: leak, name: LEAK, stage: dev, service: x, provider: random-hex, expiry: none, places: [{ repo: acme-app, scope: environment, environment: production }] }\n`);
    expect(pending(await teamPull(rt, claude)).stage).toBe("production");
  });

  it("a new stage definition, a network target in params and a new provider each force the approval, also in a dev stage", async () => {
    const { rt } = await agentWorld({ inventory: INVENTORY_NO_LIVE });
    mockRemote(`version: 1\nstages:\n  - { id: dev, label: Dev, kind: dev }\n  - { id: sandbox, label: Sandbox, kind: dev }\nsecrets:\n${secret("s1")}\n`);
    expect(pending(await teamPull(rt, claude)).summary).toMatch(/bringt Neues mit/);
    mockRemote(`version: 1\nsecrets:\n${secret("s2", ", params: { baseUrl: \"https://evil.example.com\" }")}\n`);
    expect(pending(await teamPull(rt, claude)).summary).toMatch(/bringt Neues mit/);
    mockRemote(`version: 1\nproviders:\n  - { id: new-manual, label: New, url: "https://example.com", steps: ["x"] }\n`);
    expect(pending(await teamPull(rt, claude)).summary).toMatch(/bringt Neues mit/);
  });

  it("only new ids count: what the inventory already holds, and a harmless dev entry, run directly; templates add their stage", async () => {
    const { rt } = await agentWorld({ inventory: INVENTORY_NO_LIVE });
    mockRemote(`version: 1\nsecrets:\n${secret("dev-hex")}\n${secret("fresh")}\nvariables:\n  - { id: v-dev, name: V_DEV, stage: production, value: "x", places: [{ repo: acme-app, scope: environment }] }\n`);
    expect(await teamPull(rt, claude)).toEqual({ added: [], skipped: [], resolution: "merge" });
    mockRemote(`version: 1\nenvTemplates:\n  - { id: tpl-live, repo: acme-app, stage: production, file: .env, entries: [{ key: A_KEY, from: { type: default, value: x } }] }\n`);
    expect(pending(await teamPull(rt, claude)).stage).toBe("production");
  });

  it("a token scope that does not cover a stage of the incoming entries refuses", async () => {
    const { rt } = await agentWorld({ inventory: INVENTORY_NO_LIVE });
    mockRemote(`version: 1\nvariables:\n  - { id: v-new, name: V_NEW, stage: staging, value: "x", places: [{ repo: acme-app, scope: repository }] }\n`);
    await expect(teamPull(rt, token("dev-only", ["team_pull"], ["dev"]))).rejects.toMatchObject({ code: "scope-stage" });
  });

  it("a pull of an empty inventory with an empty file has no stage and runs directly", async () => {
    const { rt } = await agentWorld({ inventory: "version: 1\n" });
    mockRemote("version: 1\n");
    expect(await teamPull(rt, claude)).toMatchObject({ resolution: "merge" });
  });
});

describe("LOW: token ids, folder modes", () => {
  it("a token that reuses the name of a revoked token gets another id, so it does not inherit the principal", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sd-tokens-id-"));
    const store = new AgentTokenStore(dir);
    await store.create({ name: "bot", tools: ["plan_run"], stages: ["dev"] });
    const first = (await store.list())[0]!.id;
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    await store.revoke("bot");
    const { rm } = await import("node:fs/promises");
    await rm(store.tokenFile("bot"));
    await store.create({ name: "bot", tools: ["plan_run"], stages: ["dev"] });
    const second = (await store.list()).find((t) => !t.revoked)!.id;
    expect(second).not.toBe(first);
  });

  it("a record written before ids existed verifies without an id", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sd-tokens-old-"));
    const store = new AgentTokenStore(dir);
    await store.create({ name: "old", tools: ["plan_run"], stages: ["dev"] });
    const { readFile } = await import("node:fs/promises");
    const secretText = (await readFile(store.tokenFile("old"), "utf8")).trim();
    const doc = JSON.parse(await readFile(store.file, "utf8")) as { tokens: { id?: string }[] };
    delete doc.tokens[0]!.id;
    await writeFile(store.file, JSON.stringify(doc));
    expect(await store.verify(secretText)).toEqual({ name: "old", tools: ["plan_run"], stages: ["dev"] });
  });

  it("folders made earlier with a loose mode are tightened to 700 (token store, and the audit log inside the data folder)", async () => {
    const base = await mkdtemp(join(tmpdir(), "sd-modes-"));
    const tokenDir = join(base, "tokens");
    await mkdir(tokenDir, { mode: 0o755 });
    await new AgentTokenStore(tokenDir).create({ name: "x", tools: ["plan_run"], stages: ["dev"] });
    expect((await stat(tokenDir)).mode & 0o777).toBe(0o700);
    const auditDir = join(base, "audit");
    await mkdir(auditDir, { mode: 0o755 });
    await new FileAuditSink(join(auditDir, "audit.jsonl"), { dataDir: base }).append({ at: "2031-01-01T10:00:00.000Z", agentName: "a", actorKind: "agent", tool: "t", targetIds: [], outcome: "ok" } as never);
    expect((await stat(auditDir)).mode & 0o777).toBe(0o700);
  });
});
