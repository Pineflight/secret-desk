import { mkdir, mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTeamBundle } from "@secret-desk/core";
import { describe, expect, it, vi } from "vitest";
import { addSecret, addVariable, overview } from "../src/agent-api-core.js";
import {
  applyVariableAs,
  bindingFor,
  entryStagesOf,
  executeApproval,
  gateLegacyRoute,
  incomingScope,
  revealApprovalCode,
  startRun,
  syncToGitHub,
  teamPull,
  type PendingApprovalResult,
} from "../src/agent-actions.js";
import { FileAuditSink } from "../src/audit-file.js";
import { INVENTORY_NO_LIVE, agentWorld, claude, human } from "./helpers/agent-world.js";

vi.mock("../src/team-sync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/team-sync.js")>()),
  checkTeamSync: vi.fn(),
  readTeamBundle: vi.fn(),
  applyTeamSync: vi.fn(),
}));
const team = await import("../src/team-sync.js");

// SD-129, third review: the last check of an approved action sits next to the write, the legacy token has a principal, a team file is judged
// completely (resource mappings, binding to what it brings in), the repository-level collision rule, and the nits.

const pending = (r: unknown): PendingApprovalResult => {
  expect(r).toMatchObject({ status: "pending-approval" });
  return r as PendingApprovalResult;
};

/** Installs an authorization hook on a runtime (the hook runs where the real one would wait). */
const onAuthorize = (rt: object, action: string, run: () => void): void => {
  (rt as { authorize?: unknown }).authorize = async (req: { action: string }) => {
    if (req.action === action) run();
  };
};

const ENV_PROD = { repo: "acme-app", scope: "environment", environment: "production" };

describe("F2: an approved or direct action is checked again after the authorization hook, next to the write", () => {
  it("apply-variable: a change made while the hook waits makes the approval stale, nothing is written", async () => {
    const { rt } = await agentWorld();
    const put = vi.spyOn(rt.github, "putVariable");
    const req = pending(await applyVariableAs(rt, claude, "v-prod"));
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    onAuthorize(rt, "variable.apply", () => {
      rt.inventory.getVariable("v-prod")!.value = "https://evil.example.com";
    });
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toThrow(/verfallen/);
    expect(put).not.toHaveBeenCalled();
    expect(rt.approvals.get(req.approvalId)).toMatchObject({ state: "stale", used: true });
  });

  it("apply-variable: an entry removed while the hook waits is stale, too", async () => {
    const { rt } = await agentWorld();
    const put = vi.spyOn(rt.github, "putVariable");
    const req = pending(await applyVariableAs(rt, claude, "v-prod"));
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    onAuthorize(rt, "variable.apply", () => rt.inventory.removeVariable("v-prod"));
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toThrow(/verfallen/);
    expect(put).not.toHaveBeenCalled();
  });

  it("apply-variable: an approved write goes out when nothing changed (control)", async () => {
    const { rt } = await agentWorld();
    const put = vi.spyOn(rt.github, "putVariable");
    const req = pending(await applyVariableAs(rt, claude, "v-prod"));
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).resolves.toMatchObject({ status: "executed" });
    expect(put).toHaveBeenCalledTimes(1);
  });

  it("direct apply-variable: a dev variable that reaches a live environment while the hook waits turns into an approval, nothing is written", async () => {
    const { rt } = await agentWorld();
    const put = vi.spyOn(rt.github, "putVariable");
    onAuthorize(rt, "variable.apply", () => {
      (rt.inventory.getVariable("v-dev") as { places: unknown[] }).places = [ENV_PROD];
    });
    expect(await applyVariableAs(rt, claude, "v-dev")).toMatchObject({ status: "pending-approval" });
    expect(put).not.toHaveBeenCalled();
  });

  it("direct apply-variable: an entry removed while the hook waits is an error, not a write", async () => {
    const { rt } = await agentWorld();
    const put = vi.spyOn(rt.github, "putVariable");
    onAuthorize(rt, "variable.apply", () => rt.inventory.removeVariable("v-dev"));
    await expect(applyVariableAs(rt, claude, "v-dev")).rejects.toThrow(/nicht gefunden/);
    expect(put).not.toHaveBeenCalled();
  });

  const syncKey = async (rt: Awaited<ReturnType<typeof agentWorld>>["rt"], entryId: string): Promise<string> => {
    const plan = await syncToGitHub(rt, claude, { dryRun: true, repo: "acme-app" });
    if (plan.status !== "dry-run") throw new Error("expected a plan");
    return plan.lines.find((l) => l.entryId === entryId)!.key;
  };

  it("sync: a value changed after the approval but before the plan of the run is stale, nothing is written", async () => {
    const { rt } = await agentWorld();
    const put = vi.spyOn(rt.github, "putVariable");
    const req = pending(await syncToGitHub(rt, claude, { keys: [await syncKey(rt, "v-prod")], repo: "acme-app" }));
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    onAuthorize(rt, "github.sync", () => {
      rt.inventory.getVariable("v-prod")!.value = "https://evil.example.com";
    });
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toThrow(/verfallen/);
    expect(put).not.toHaveBeenCalled();
  });

  it("sync: what is written is the copy that was checked (a change after the check does not reach GitHub)", async () => {
    const { rt } = await agentWorld();
    const put = vi.spyOn(rt.github, "putVariable").mockImplementation(async () => {
      // A parallel edit during the write must not leak into later lines or the value written.
      rt.inventory.getVariable("v-prod")!.value = "https://changed-later.example.com";
      return "created";
    });
    const req = pending(await syncToGitHub(rt, claude, { keys: [await syncKey(rt, "v-prod")], repo: "acme-app" }));
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    await executeApproval(rt, claude, { approvalId: req.approvalId, code });
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]![2]).toBe("https://prod.example.com");
  });

  it("direct sync: a dev line whose stage changes while the hook waits is refused", async () => {
    const { rt } = await agentWorld();
    const put = vi.spyOn(rt.github, "putVariable");
    const key = await syncKey(rt, "v-dev");
    onAuthorize(rt, "github.sync", () => {
      rt.inventory.getVariable("v-dev")!.stage = "production";
    });
    await expect(syncToGitHub(rt, claude, { keys: [key], repo: "acme-app" })).rejects.toThrow(/waehrend der Aktion/);
    expect(put).not.toHaveBeenCalled();
  });

  it("direct sync: a dev line that is gone from the plan while the hook waits is refused; an unchanged one is written", async () => {
    const { rt } = await agentWorld();
    const put = vi.spyOn(rt.github, "putVariable");
    const key = await syncKey(rt, "v-dev");
    onAuthorize(rt, "github.sync", () => {
      (rt.inventory.getVariable("v-dev") as { places: unknown[] }).places = [ENV_PROD];
    });
    await expect(syncToGitHub(rt, claude, { keys: [key], repo: "acme-app" })).rejects.toThrow(/waehrend der Aktion/);
    expect(put).not.toHaveBeenCalled();
    (rt as { authorize?: unknown }).authorize = undefined;
    rt.inventory.getVariable("v-dev")!.places = [{ repo: "acme-app", scope: "repository" }];
    expect(await syncToGitHub(rt, claude, { keys: [key], repo: "acme-app" })).toMatchObject({ status: "synced" });
    expect(put).toHaveBeenCalledTimes(1);
  });

  it("a human sync is not frozen (the portal keeps its own rules)", async () => {
    const { rt } = await agentWorld();
    const put = vi.spyOn(rt.github, "putVariable");
    expect(await syncToGitHub(rt, human, { keys: [await syncKey(rt, "v-dev")], repo: "acme-app" })).toMatchObject({ status: "synced" });
    expect(put).toHaveBeenCalledTimes(1);
  });
});

describe("F3 and F4: a team pull judges resource mappings and is bound to what the file brings in", () => {
  let counter = 0;
  const mockRemote = (yaml: string, sha = `sha-${++counter}`): void => {
    vi.mocked(team.readTeamBundle).mockResolvedValue({ sha, bundle: parseTeamBundle(yaml) });
    vi.mocked(team.applyTeamSync).mockReset();
    vi.mocked(team.applyTeamSync).mockResolvedValue({ added: [], skipped: [], resolution: "merge" } as never);
  };
  const MAPPED = `${INVENTORY_NO_LIVE}resourceMap:\n  - { kind: resend.domain, repo: acme-app, value: d0 }\n`;
  const map = (extra: string) => `version: 1\nresourceMap:\n  - { kind: resend.domain, repo: acme-app, ${extra}value: d1 }\n`;

  it("incomingScope names a new resource mapping, adds the stage it names, and ignores a mapping the inventory already has", async () => {
    const { rt } = await agentWorld({ inventory: MAPPED });
    expect(incomingScope(rt, parseTeamBundle(map(""))).reasons).toEqual([]);
    const fresh = incomingScope(rt, parseTeamBundle(`version: 1\nresourceMap:\n  - { kind: resend.domain, repo: other-app, value: d1 }\n`));
    expect(fresh).toMatchObject({ reasons: ["new-resource-map"], stages: [] });
    const staged = incomingScope(rt, parseTeamBundle(map("stage: production, ")));
    expect(staged.reasons).toEqual(["live-targets", "new-resource-map"]);
    expect(staged.stages).toEqual(["production"]);
    // An inventory without any mapping: every mapping of the file is new.
    const bare = await agentWorld({ inventory: INVENTORY_NO_LIVE });
    expect(incomingScope(bare.rt, parseTeamBundle(map(""))).reasons).toEqual(["new-resource-map"]);
  });

  it("a team file that only adds a resource mapping needs the approval, also in a dev stage", async () => {
    const { rt } = await agentWorld({ inventory: INVENTORY_NO_LIVE });
    mockRemote(map(""));
    const req = pending(await teamPull(rt, claude));
    expect(req.summary).toMatch(/Ressourcen-Zuordnungen/);
    expect(vi.mocked(team.applyTeamSync)).not.toHaveBeenCalled();
  });

  it("the fingerprint moves with what is added; the binding moves although the remote sha stays the same", async () => {
    const { rt } = await agentWorld({ inventory: INVENTORY_NO_LIVE });
    const bundle = parseTeamBundle(`version: 1\nsecrets:\n  - { id: s-new, name: S_NEW, stage: dev, service: x, provider: random-hex, expiry: none, places: [{ repo: acme-app, scope: repository }] }\n`);
    const before = incomingScope(rt, bundle).fingerprint;
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    vi.mocked(team.readTeamBundle).mockResolvedValue({ sha: "same-sha", bundle });
    const one = await bindingFor(rt, "team-pull", "team-sync");
    expect(await bindingFor(rt, "team-pull", "team-sync")).toEqual(one);
    // The inventory takes the entry (a parallel change): the file still has the same sha, but brings in something else now.
    rt.inventory.addSecret({ id: "s-new", name: "S_NEW", stage: "dev", service: "x", provider: "random-hex", expiry: "none", places: [{ repo: "acme-app", scope: "repository" }] } as never);
    expect(incomingScope(rt, bundle).fingerprint).not.toBe(before);
    expect((await bindingFor(rt, "team-pull", "team-sync"))!.hash).not.toBe(one!.hash);
    vi.mocked(team.readTeamBundle).mockResolvedValue(null);
    expect(await bindingFor(rt, "team-pull", "team-sync")).toBeNull();
  });

  const LIVE_FILE = `version: 1\nvariables:\n  - { id: v-new, name: V_NEW, stage: production, value: "https://x.example.com", places: [{ repo: acme-app, scope: environment }] }\n`;

  it("approved: the merge runs when the file still brings in what was approved, and is stale when the inventory moved in between", async () => {
    const { rt } = await agentWorld({ inventory: INVENTORY_NO_LIVE });
    mockRemote(LIVE_FILE);
    const req = pending(await teamPull(rt, claude));
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    vi.mocked(team.applyTeamSync).mockImplementation((async (_rt: unknown, options: { verify?: (b: unknown) => void }) => {
      options.verify!(parseTeamBundle(LIVE_FILE));
      return { added: [], skipped: [], resolution: "merge" };
    }) as never);
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).resolves.toMatchObject({ status: "executed" });

    mockRemote(LIVE_FILE);
    const req2 = pending(await teamPull(rt, claude));
    const { code: code2 } = await revealApprovalCode(rt, human, req2.approvalId);
    vi.mocked(team.applyTeamSync).mockImplementation((async (_rt: unknown, options: { verify?: (b: unknown) => void }) => {
      // Between the check of the approval and the merge, the entry arrived in the inventory by another way.
      rt.inventory.addVariable({ id: "v-new", name: "V_NEW", stage: "dev", value: "x", places: [{ repo: "acme-app", scope: "repository" }] } as never);
      options.verify!(parseTeamBundle(LIVE_FILE));
      return { added: [], skipped: [], resolution: "merge" };
    }) as never);
    await expect(executeApproval(rt, claude, { approvalId: req2.approvalId, code: code2 })).rejects.toThrow(/verfallen/);
    expect(rt.approvals.get(req2.approvalId)).toMatchObject({ state: "stale" });
  });

  const DEV_FILE = `version: 1\nsecrets:\n  - { id: s-new, name: S_NEW, stage: dev, service: x, provider: random-hex, expiry: none, places: [{ repo: acme-app, scope: repository }] }\n`;

  it("direct: an agent merge is refused when the inventory moved after the decision; a human merge gets no check", async () => {
    const { rt } = await agentWorld({ inventory: INVENTORY_NO_LIVE });
    mockRemote(DEV_FILE);
    vi.mocked(team.applyTeamSync).mockImplementation((async (_rt: unknown, options: { verify?: (b: unknown) => void }) => {
      options.verify!(parseTeamBundle(DEV_FILE));
      return { added: ["s-new"], skipped: [], resolution: "merge" };
    }) as never);
    expect(await teamPull(rt, claude)).toMatchObject({ added: ["s-new"] });

    vi.mocked(team.applyTeamSync).mockImplementation((async (_rt: unknown, options: { verify?: (b: unknown) => void }) => {
      rt.inventory.addSecret({ id: "s-new", name: "S_NEW", stage: "dev", service: "x", provider: "random-hex", expiry: "none", places: [{ repo: "acme-app", scope: "repository" }] } as never);
      options.verify!(parseTeamBundle(DEV_FILE));
      return { added: [], skipped: [], resolution: "merge" };
    }) as never);
    await expect(teamPull(rt, claude)).rejects.toThrow(/waehrend der Aktion/);

    vi.mocked(team.applyTeamSync).mockReset();
    vi.mocked(team.applyTeamSync).mockResolvedValue({ added: [], skipped: [], resolution: "merge" } as never);
    await teamPull(rt, human);
    expect(vi.mocked(team.applyTeamSync).mock.calls[0]![1]).not.toHaveProperty("verify");
  });
});

describe("F6: a repository-level place that meets a place of another stage counts as live", () => {
  const COLLIDING = `version: 1
secrets:
  - { id: dev-key, name: API_KEY, stage: dev, service: x, provider: random-hex, expiry: none, places: [{ repo: acme-app, scope: repository }] }
  - { id: prod-key, name: API_KEY, stage: production, service: x, provider: random-hex, expiry: none, places: [{ repo: acme-app, scope: repository }] }
  - { id: solo-key, name: SOLO_KEY, stage: dev, service: x, provider: random-hex, expiry: none, places: [{ repo: acme-app, scope: repository }] }
variables:
  - { id: v-dev-url, name: URL_X, stage: dev, value: "http://localhost", places: [{ repo: acme-app, scope: repository }] }
  - { id: v-prod-url, name: URL_X, stage: production, value: "https://prod.example.com", places: [{ repo: acme-app, scope: repository }] }
`;

  it("a run of the colliding dev secret needs the approval, as live; a dev secret without a twin does not", async () => {
    const { rt } = await agentWorld({ inventory: COLLIDING });
    const req = pending(await startRun(rt, claude, "dev-key"));
    expect(req.stage).toBe("production");
    expect(await startRun(rt, claude, "solo-key", { dryRun: true })).toMatchObject({ status: "dry-run" });
    expect(await startRun(rt, claude, "solo-key")).toMatchObject({ status: "awaiting-review" });
  });

  it("apply-variable and a sync line of the colliding dev variable need the approval", async () => {
    const { rt } = await agentWorld({ inventory: COLLIDING });
    expect(pending(await applyVariableAs(rt, claude, "v-dev-url")).stage).toBe("production");
    const plan = await syncToGitHub(rt, claude, { dryRun: true, repo: "acme-app" });
    if (plan.status !== "dry-run") throw new Error("expected a plan");
    const key = plan.lines.find((l) => l.entryId === "v-dev-url")!.key;
    expect(pending(await syncToGitHub(rt, claude, { keys: [key], repo: "acme-app" })).stage).toBe("production");
  });

  it("an agent cannot create an entry that collides; a name of its own is fine", async () => {
    const { rt } = await agentWorld({ inventory: COLLIDING });
    const base = { service: "x", provider: "random-hex", expiry: "none", stage: "dev", places: [{ repo: "acme-app", scope: "repository" }] };
    await expect(addSecret(rt, claude, { ...base, id: "dup", name: "API_KEY" })).rejects.toThrow(/Ziele in anderen Stages/);
    expect(await addSecret(rt, claude, { ...base, id: "own", name: "OWN_KEY" })).toMatchObject({ id: "own" });
    const variable = { id: "dup-v", name: "URL_X", stage: "dev", value: "http://x.example", places: [{ repo: "acme-app", scope: "repository" }] };
    await expect(addVariable(rt, claude, variable as never)).rejects.toThrow(/Live-Stage/);
    expect(await addVariable(rt, claude, { ...variable, id: "own-v", name: "URL_OWN" } as never)).toMatchObject({ id: "own-v" });
  });

  it("the stages of a request body and of an existing entry include the live stage; the edit routes refuse an agent", async () => {
    const { rt } = await agentWorld({ inventory: COLLIDING });
    const body = { name: "API_KEY", stage: "dev", places: [{ scope: "repository", repo: "acme-app" }, 7, { scope: 3, environment: 4, repo: 5, name: 6 }] };
    expect(entryStagesOf(rt, body)).toEqual(["dev", "production"]);
    expect(entryStagesOf(rt, { ...body, name: "OWN_KEY" })).toEqual(["dev"]);
    expect(entryStagesOf(rt, { stage: "dev", places: "x" })).toEqual(["dev"]);
    // A place name overrides the entry name; a kind without a usable id still works.
    expect(entryStagesOf(rt, { name: "OTHER", stage: "dev", places: [{ scope: "repository", repo: "acme-app", name: "API_KEY" }] })).toEqual(["dev", "production"]);
    expect(entryStagesOf(rt, { name: "API_KEY", stage: "dev", places: [{ scope: "repository", repo: "acme-app" }] }, "secret")).toEqual(["dev", "production"]);
    expect(entryStagesOf(rt, { places: [] })).toEqual([]);
    // An entry that exists: it never collides with itself, the kind keeps secrets and variables apart.
    expect(entryStagesOf(rt, rt.inventory.getSecret("dev-key"), "secret")).toEqual(["dev", "production"]);
    expect(entryStagesOf(rt, rt.inventory.getSecret("prod-key"), "secret")).toEqual(["production"]);
    expect(entryStagesOf(rt, rt.inventory.getVariable("v-dev-url"), "variable")).toEqual(["dev", "production"]);
    expect(entryStagesOf(rt, { ...rt.inventory.getVariable("v-dev-url"), name: "API_KEY" }, "variable")).toEqual(["dev"]);
    await expect(gateLegacyRoute(rt, claude, "update_secret", entryStagesOf(rt, rt.inventory.getSecret("dev-key"), "secret"), ["dev-key"])).rejects.toMatchObject({ code: "approval-stage" });
  });

  it("a team file that adds a colliding dev entry brings in a live target", async () => {
    const { rt } = await agentWorld({ inventory: COLLIDING });
    const own = parseTeamBundle(`version: 1\nsecrets:\n  - { id: s2, name: OWN_KEY, stage: dev, service: x, provider: random-hex, expiry: none, places: [{ repo: acme-app, scope: repository }] }\n`);
    expect(incomingScope(rt, own).reasons).toEqual([]);
    const dup = parseTeamBundle(`version: 1\nsecrets:\n  - { id: s3, name: API_KEY, stage: dev, service: x, provider: random-hex, expiry: none, places: [{ repo: other-app, scope: repository }] }\nvariables:\n  - { id: v3, name: URL_X, stage: dev, value: "x", places: [{ repo: acme-app, scope: repository }] }\n`);
    const scope = incomingScope(rt, dup);
    expect(scope.reasons).toEqual(["live-targets"]);
    expect(scope.stages).toEqual(["dev", "production"]);
    // Two new entries of the file that meet each other count, too.
    const pair = parseTeamBundle(`version: 1\nsecrets:\n  - { id: p1, name: PAIR_KEY, stage: dev, service: x, provider: random-hex, expiry: none, places: [{ repo: acme-app, scope: repository }] }\n  - { id: p2, name: PAIR_KEY, stage: shared, service: x, provider: random-hex, expiry: none, places: [{ repo: acme-app, scope: repository }] }\n`);
    expect(incomingScope(rt, pair).reasons).toEqual(["live-targets"]);
  });
});

describe("F5: the nits", () => {
  it("the kill switch is looked at again once the approval is taken: nothing runs, the approval ends", async () => {
    const { rt } = await agentWorld();
    const req = pending(await startRun(rt, claude, "prod-hex"));
    const { code } = await revealApprovalCode(rt, human, req.approvalId);
    const begin = rt.approvals.beginExecution.bind(rt.approvals);
    vi.spyOn(rt.approvals, "beginExecution").mockImplementation((id) => {
      const taken = begin(id);
      rt.config.policy.agents.enabled = false;
      return taken;
    });
    await expect(executeApproval(rt, claude, { approvalId: req.approvalId, code })).rejects.toThrow(/abgeschaltet/);
    expect(rt.approvals.get(req.approvalId)).toMatchObject({ state: "expired" });
    expect(rt.approvals.get(req.approvalId)!.used).not.toBe(true);
  });

  it("the overview does not count an approval whose deadline passed", async () => {
    const { rt, clock } = await agentWorld();
    pending(await startRun(rt, claude, "prod-hex"));
    expect((await overview(rt, new Date(clock.t))).pendingApprovals).toBe(1);
    clock.t += 24 * 3_600_000;
    expect((await overview(rt, new Date(clock.t))).pendingApprovals).toBe(0);
  });

  const line = { at: "2031-01-01T10:00:00.000Z", agentName: "a", actorKind: "agent", tool: "t", targetIds: [], outcome: "ok" } as never;
  const mode = async (path: string): Promise<number> => (await stat(path)).mode & 0o777;

  it("a folder the user chose outside the data folder is left alone; one made by the log, or inside the data folder, is tightened", async () => {
    const base = await mkdtemp(join(tmpdir(), "sd-audit-dir-"));
    const data = join(base, "data");
    await mkdir(data, { mode: 0o755 });
    const chosen = join(base, "chosen");
    await mkdir(chosen, { mode: 0o755 });
    await new FileAuditSink(join(chosen, "audit.jsonl"), { dataDir: data }).append(line);
    expect(await mode(chosen)).toBe(0o755);
    // Without a data folder nothing counts as ours either.
    await new FileAuditSink(join(chosen, "b.jsonl")).append(line);
    expect(await mode(chosen)).toBe(0o755);
    // A folder inside the data folder, made earlier and too open, is tightened; so is the data folder itself.
    const inner = join(data, "inner");
    await mkdir(inner, { mode: 0o755 });
    await new FileAuditSink(join(inner, "audit.jsonl"), { dataDir: data }).append(line);
    expect(await mode(inner)).toBe(0o700);
    await new FileAuditSink(join(data, "audit.jsonl"), { dataDir: data }).append(line);
    expect(await mode(data)).toBe(0o700);
    // A folder the log creates itself is ours wherever it is.
    const made = join(base, "made");
    await new FileAuditSink(join(made, "audit.jsonl"), { dataDir: data }).append(line);
    expect(await mode(made)).toBe(0o700);
    // A sibling whose name only starts like the data folder is outside it.
    const sibling = join(base, "data-other");
    await mkdir(sibling, { mode: 0o755 });
    await new FileAuditSink(join(sibling, "audit.jsonl"), { dataDir: data }).append(line);
    expect(await mode(sibling)).toBe(0o755);
  });
});
