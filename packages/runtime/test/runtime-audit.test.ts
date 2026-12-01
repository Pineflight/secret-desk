import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startRun } from "../src/agent-actions.js";
import { createLocalRuntime } from "../src/runtime.js";
import { INVENTORY, claude } from "./helpers/agent-world.js";

async function local(policy: string) {
  const dir = await mkdtemp(join(tmpdir(), "sd-runtime-audit-"));
  await writeFile(join(dir, "inventory.yaml"), INVENTORY);
  await writeFile(join(dir, "c.yaml"), `inventory: ./inventory.yaml\nautomation:\n  enabled: false\ngithub:\n  owner: acme\n  auth: { type: pat, source: { type: env, name: GH_TEST } }\n${policy}`);
  const rt = await createLocalRuntime(join(dir, "c.yaml"), { vault: null, env: { GH_TEST: "gh_made_up_value_1" } as unknown as NodeJS.ProcessEnv, bundledRecipes: null });
  return { rt, dir };
}

describe("the audit log of the local runtime", () => {
  it("is audit.jsonl next to the inventory by default, mode 600, written by the agent actions", async () => {
    const { rt, dir } = await local("");
    await startRun(rt, claude, "prod-hex");
    const file = join(dir, "audit.jsonl");
    const entry = JSON.parse((await readFile(file, "utf8")).trim()) as Record<string, unknown>;
    expect(entry).toMatchObject({ tool: "start_run", agentName: "claude", session: "s1", itemKey: "SD-129", stage: "production", outcome: "pending-approval" });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(rt.audit).toBeDefined();
  });

  it("follows policy.agents.auditFile, relative to the configuration file", async () => {
    const { rt, dir } = await local("policy:\n  agents: { auditFile: ./logs/agents.jsonl }\n");
    await startRun(rt, claude, "prod-hex");
    expect(await readFile(join(dir, "logs", "agents.jsonl"), "utf8")).toContain("start_run");
  });
});
