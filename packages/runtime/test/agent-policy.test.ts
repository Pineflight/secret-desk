import { InventoryStoreCore, MemoryInventoryBackend, parseConfig, type DeskConfig } from "@secret-desk/core/portable";
import { describe, expect, it } from "vitest";
import type { Actor } from "../src/agent-api-core.js";
import {
  DESTRUCTIVE_TOOLS,
  FULL_AGENT_SCOPE,
  HUMAN_ONLY_TOOLS,
  MUTATING_TOOLS,
  READ_TOOLS,
  agentDirectStages,
  agentIdentityOf,
  agentsDisabled,
  decideAgentAction,
  isLiveStage,
  sameAgent,
  sanitizeAgentLabel,
  separateConfirmerRequired,
  toolId,
} from "../src/agent-policy.js";

const BASE = "inventory: ./i.yaml\ngithub:\n  owner: acme\n  auth: { type: pat }\n";
const INVENTORY = `version: 1
stages:
  - { id: dev, kind: dev }
  - { id: staging, kind: test }
  - { id: production, kind: live }
  - { id: shared, kind: shared }
secrets: []
`;

function world(policy = "", env: Record<string, string> = {}, withHost = true) {
  const config: DeskConfig = parseConfig(`${BASE}${policy}`);
  const inventory = InventoryStoreCore.withBackend(new MemoryInventoryBackend(INVENTORY));
  return { config, inventory, ...(withHost ? { host: { env: (name: string) => env[name] } } : {}) };
}

const human: Actor = { kind: "human", name: "alice" };
const agent: Actor = { kind: "agent", name: "claude" };

describe("decideAgentAction: the policy matrix", () => {
  const rt = world();

  it("a human is always allowed", () => {
    expect(decideAgentAction(rt, human, { tool: "revoke", stage: "production" })).toMatchObject({ decision: "allow", code: "human" });
  });

  it("every read tool is allowed in every stage, a token scope that lists it included", () => {
    for (const tool of READ_TOOLS) {
      for (const stage of ["dev", "staging", "production", "shared", undefined]) {
        expect(decideAgentAction(rt, agent, { tool, stage })).toMatchObject({ decision: "allow", code: "read" });
      }
    }
  });

  it("every mutating tool is allowed in the direct stages, needs an approval in production, and an unknown stage is not direct", () => {
    for (const tool of MUTATING_TOOLS) {
      if ((DESTRUCTIVE_TOOLS as readonly string[]).includes(tool)) continue;
      for (const stage of ["dev", "staging", "shared"]) expect(decideAgentAction(rt, agent, { tool, stage })).toMatchObject({ decision: "allow", code: "direct-stage" });
      expect(decideAgentAction(rt, agent, { tool, stage: "production" })).toMatchObject({ decision: "approval", code: "approval-stage" });
      expect(decideAgentAction(rt, agent, { tool, stage: "nowhere" })).toMatchObject({ decision: "approval", code: "approval-stage" });
      expect(decideAgentAction(rt, agent, { tool })).toMatchObject({ decision: "allow", code: "no-stage" });
    }
  });

  it("revoke and anything flagged destructive need an approval in every stage", () => {
    for (const stage of ["dev", "staging", "shared", "production", undefined]) {
      expect(decideAgentAction(rt, agent, { tool: "revoke", stage })).toMatchObject({ decision: "approval", code: "destructive" });
      expect(decideAgentAction(rt, agent, { tool: "start_run", stage, destructive: true })).toMatchObject({ decision: "approval", code: "destructive" });
    }
    expect((DESTRUCTIVE_TOOLS as readonly string[]).includes("delete")).toBe(true);
  });

  it("human-only actions and unknown tools are denied, also with a full token scope", () => {
    for (const tool of HUMAN_ONLY_TOOLS) expect(decideAgentAction(rt, { ...agent, tokenScope: FULL_AGENT_SCOPE }, { tool })).toMatchObject({ decision: "deny", code: "human-only" });
    expect(decideAgentAction(rt, agent, { tool: "make_coffee" })).toMatchObject({ decision: "deny", code: "unknown-tool" });
    expect(decideAgentAction(rt, agent, { tool: "delete" })).toMatchObject({ decision: "deny", code: "unknown-tool" });
  });

  it("the desk_ prefix of an MCP tool name is ignored", () => {
    expect(toolId("desk_start_run")).toBe("start_run");
    expect(toolId("start_run")).toBe("start_run");
    expect(decideAgentAction(rt, agent, { tool: "desk_start_run", stage: "dev" }).decision).toBe("allow");
  });
});

describe("decideAgentAction: kill switch", () => {
  it("policy.agents.enabled: false denies every agent action and no human action", () => {
    const off = world("policy:\n  agents: { enabled: false }\n");
    expect(agentsDisabled(off)).toBe(true);
    for (const tool of [...READ_TOOLS, ...MUTATING_TOOLS]) expect(decideAgentAction(off, agent, { tool, stage: "dev" })).toMatchObject({ decision: "deny", code: "kill-switch" });
    expect(decideAgentAction(off, human, { tool: "start_run", stage: "dev" }).decision).toBe("allow");
  });

  it("the host variable SECRET_DESK_AGENTS_OFF=1 does the same, any other value does not", () => {
    expect(decideAgentAction(world("", { SECRET_DESK_AGENTS_OFF: "1" }), agent, { tool: "plan_run" })).toMatchObject({ decision: "deny", code: "kill-switch" });
    expect(agentsDisabled(world("", { SECRET_DESK_AGENTS_OFF: "0" }))).toBe(false);
    expect(agentsDisabled(world("", {}))).toBe(false);
  });

  it("without a host the variable is not read (the process environment is never consulted)", () => {
    expect(agentsDisabled(world("", { SECRET_DESK_AGENTS_OFF: "1" }, false))).toBe(false);
  });
});

describe("decideAgentAction: token scope", () => {
  const scoped = (tools: string[], stages: string[]): Actor => ({ ...agent, tokenScope: { name: "t", tools, stages } });
  const rt = world();

  it("a tool that is not listed is denied, also a read tool", () => {
    expect(decideAgentAction(rt, scoped(["plan_run"], ["*"]), { tool: "start_run", stage: "dev" })).toMatchObject({ decision: "deny", code: "scope-tool" });
    expect(decideAgentAction(rt, scoped(["start_run"], ["*"]), { tool: "plan_run", stage: "dev" })).toMatchObject({ decision: "deny", code: "scope-tool" });
  });

  it("a stage that is not listed is denied; an action without a stage is not checked against the stages", () => {
    expect(decideAgentAction(rt, scoped(["start_run"], ["dev"]), { tool: "start_run", stage: "staging" })).toMatchObject({ decision: "deny", code: "scope-stage" });
    expect(decideAgentAction(rt, scoped(["start_run"], ["dev"]), { tool: "start_run", stage: "dev" }).decision).toBe("allow");
    expect(decideAgentAction(rt, scoped(["team_pull"], ["dev"]), { tool: "team_pull" }).decision).toBe("allow");
  });

  it("a listed tool is allowed in a listed stage, `*` stands for everything, and the scope can never grant what the policy refuses", () => {
    expect(decideAgentAction(rt, scoped(["desk_start_run"], ["*"]), { tool: "start_run", stage: "staging" }).decision).toBe("allow");
    expect(decideAgentAction(rt, scoped(["*"], ["*"]), { tool: "start_run", stage: "production" }).decision).toBe("approval");
    expect(decideAgentAction(rt, scoped(["*"], ["*"]), { tool: "revoke", stage: "dev" }).decision).toBe("approval");
    expect(decideAgentAction(rt, scoped(["*"], ["*"]), { tool: "paste_in" }).decision).toBe("deny");
  });
});

describe("the resolved policy", () => {
  it("direct stages follow directKinds; live is never direct; explicit agentStages override", () => {
    expect(agentDirectStages(world())).toEqual(["dev", "staging", "shared"]);
    expect(agentDirectStages(world("policy:\n  agents: { directKinds: [dev] }\n"))).toEqual(["dev"]);
    expect(agentDirectStages(world("policy:\n  agentStages: [staging, production]\n"))).toEqual(["staging"]);
    expect(isLiveStage(world(), "production")).toBe(true);
    expect(isLiveStage(world(), "dev")).toBe(false);
  });

  it("a staging-only policy turns dev actions into approvals", () => {
    expect(decideAgentAction(world("policy:\n  agents: { directKinds: [test] }\n"), agent, { tool: "start_run", stage: "dev" }).decision).toBe("approval");
  });

  it("the separate confirmer defaults to off outside live and on in live; the setting overrides both", () => {
    expect(separateConfirmerRequired(world(), "dev")).toBe(false);
    expect(separateConfirmerRequired(world(), "production")).toBe(true);
    expect(separateConfirmerRequired(world("policy:\n  agents: { requireSeparateConfirmer: true }\n"), "dev")).toBe(true);
    expect(separateConfirmerRequired(world("policy:\n  agents: { requireSeparateConfirmer: false }\n"), "production")).toBe(false);
  });
});

describe("agent identity", () => {
  it("sanitizes labels: harmless characters only, at most 40, a fallback", () => {
    expect(sanitizeAgentLabel("claude<script>")).toBe("claudescript");
    expect(sanitizeAgentLabel("  a   b  ")).toBe("a b");
    expect(sanitizeAgentLabel("x".repeat(60))).toHaveLength(40);
    expect(sanitizeAgentLabel("")).toBe("agent");
    expect(sanitizeAgentLabel(null)).toBe("agent");
    expect(sanitizeAgentLabel("<>", "none")).toBe("none");
    expect(sanitizeAgentLabel("SD-129")).toBe("SD-129");
  });

  it("an identity carries name, and session, item key and token name when there are any", () => {
    expect(agentIdentityOf({ name: "claude" })).toEqual({ name: "claude" });
    expect(agentIdentityOf({ name: "claude", session: "s1", itemKey: "SD-1", tokenScope: { name: "ci", tools: ["*"], stages: ["*"] } })).toEqual({ name: "claude", session: "s1", itemKey: "SD-1", token: "ci" });
  });

  it("two identities are the same agent only when name, session and token all match", () => {
    const a = { name: "claude", session: "s1", token: "ci" };
    expect(sameAgent(a, { ...a, itemKey: "other-item" })).toBe(true);
    expect(sameAgent(a, { ...a, name: "other" })).toBe(false);
    expect(sameAgent(a, { ...a, session: "s2" })).toBe(false);
    expect(sameAgent(a, { name: "claude", session: "s1" })).toBe(false);
    expect(sameAgent({ name: "claude" }, { name: "claude" })).toBe(true);
  });

  it("the legacy scope is frozen and allows everything", () => {
    expect(Object.isFrozen(FULL_AGENT_SCOPE)).toBe(true);
    expect(FULL_AGENT_SCOPE.tools).toEqual(["*"]);
    expect(FULL_AGENT_SCOPE.stages).toEqual(["*"]);
  });
});
