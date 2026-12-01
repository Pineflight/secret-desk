import { describe, expect, it } from "vitest";
import { PolicyError } from "../src/agent-api-core.js";
import { executeApproval, getAgentApproval, planRun, revealApprovalCode, startRun } from "../src/agent-actions.js";
import type { Actor } from "../src/agent-api-core.js";
import { agentWorld, claude, human } from "./helpers/agent-world.js";

// The router maps a refusal by its code (scope -> 403 scope, kill switch -> 503, unknown approval -> 404): the codes must come with it.
const codeOf = async (p: Promise<unknown>): Promise<string | undefined> => {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(PolicyError);
    return (err as PolicyError).code;
  }
  throw new Error("expected a refusal");
};
const scoped = (tools: string[], stages: string[]): Actor => ({ ...claude, tokenScope: { name: "t", tools, stages } });

describe("PolicyError codes", () => {
  it("a refusal by the token scope carries scope-tool or scope-stage", async () => {
    const { rt } = await agentWorld();
    expect(await codeOf(startRun(rt, scoped(["plan_run"], ["*"]), "dev-hex"))).toBe("scope-tool");
    expect(await codeOf(planRun(rt, scoped(["plan_run"], ["dev"]), "prod-hex"))).toBe("scope-stage");
    expect(await codeOf(startRun(rt, scoped(["start_run"], ["staging"]), "dev-hex"))).toBe("scope-stage");
  });

  it("the kill switch carries kill-switch, also when an approval is executed", async () => {
    const { rt } = await agentWorld({ env: { SECRET_DESK_AGENTS_OFF: "1" } });
    expect(await codeOf(startRun(rt, claude, "dev-hex"))).toBe("kill-switch");
    expect(await codeOf(executeApproval(rt, claude, { approvalId: "x" }))).toBe("kill-switch");
  });

  it("an approval that is not there, or not the caller's, carries approval-not-found", async () => {
    const { rt } = await agentWorld();
    expect(await codeOf(executeApproval(rt, claude, { approvalId: "nope" }))).toBe("approval-not-found");
    expect(await codeOf(getAgentApproval(rt, claude, "nope"))).toBe("approval-not-found");
    expect(await codeOf(revealApprovalCode(rt, human, "nope"))).toBe("approval-not-found");
  });

  it("a refusal without a machine readable reason has no code", async () => {
    expect(new PolicyError("x").code).toBeUndefined();
    const { rt } = await agentWorld();
    expect(await codeOf(revealApprovalCode(rt, claude, "x"))).toBeUndefined();
  });

  it("an execute that the policy turns down after the lookup carries the code of the decision", async () => {
    const { rt } = await agentWorld({ policy: "policy:\n  agents:\n    liveApproval: code\n" });
    const pending = (await startRun(rt, claude, "prod-hex")) as { approvalId: string };
    rt.config.policy.agents.enabled = false;
    expect(await codeOf(executeApproval(rt, claude, { approvalId: pending.approvalId, code: "ABCD2345" }))).toBe("kill-switch");
  });
});
