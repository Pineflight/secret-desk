import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import type { DeskClient } from "../src/client.js";
import { createServer } from "../src/server.js";
import { TOOLS } from "../src/tools.js";

type Seen = { method: string; path: string; body: unknown; meta: unknown };
function setup() {
  const seen: Seen[] = [];
  const client = { request: async (method: string, path: string, body?: unknown, meta?: unknown) => { seen.push({ method, path, body, meta }); return { ok: true }; } } as unknown as DeskClient;
  return { seen, client };
}
async function connect(client: DeskClient) {
  const mcp = new Client({ name: "test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([createServer(client).connect(a), mcp.connect(b)]);
  return mcp;
}
const text = (res: unknown): string => ((res as { content: { text: string }[] }).content[0]!).text;
const tool = (name: string) => TOOLS.find((t) => t.name === name)!;

describe("audit context", () => {
  it("sends itemKey and reason as request metadata, not in the body", async () => {
    const { seen, client } = setup();
    const mcp = await connect(client);
    await mcp.callTool({ name: "desk_cancel_run", arguments: { secretId: "web-key", itemKey: "SD-129", reason: "wrong secret" } });
    await mcp.callTool({ name: "desk_start_run", arguments: { secretId: "web-key", itemKey: "SD-129", reason: "expires" } });
    await mcp.callTool({ name: "desk_add_secret", arguments: { id: "a", name: "A", service: "s", stage: "dev", itemKey: "SD-2", reason: "new entry" } });
    await mcp.callTool({ name: "desk_request_renewal", arguments: { secretId: "a", reason: "why" } });
    expect(seen[0]).toMatchObject({ body: {}, meta: { itemKey: "SD-129", reason: "wrong secret" } });
    expect(seen[1]).toMatchObject({ body: { secretId: "web-key", reason: "expires" }, meta: { itemKey: "SD-129", reason: "expires" } });
    expect(seen[2]).toMatchObject({ body: { id: "a", name: "A", service: "s", stage: "dev" }, meta: { itemKey: "SD-2", reason: "new entry" } });
    expect(seen[3]).toMatchObject({ body: { secretId: "a", reason: "why" } });
  });

  it("sends an empty meta for a call without item key or reason", async () => {
    const { seen, client } = setup();
    await tool("desk_team_push").run(client, {});
    await tool("desk_agent_policy").run(client, {});
    expect(seen[0]!.meta).toEqual({ itemKey: undefined, reason: undefined });
    expect(seen[1]!.meta).toBeUndefined();
  });

  it("defaults dryRun to true for desk_sync_to_github and omits unset fields", async () => {
    const { seen, client } = setup();
    await tool("desk_sync_to_github").run(client, {});
    await tool("desk_team_pull").run(client, {});
    await tool("desk_execute_approval").run(client, { approvalId: "a" });
    await tool("desk_write_targets").run(client, { reviewId: "r", ticks: ["x"], note: "n" });
    await tool("desk_confirm_review").run(client, { reviewId: "r", ticks: ["x"] });
    await tool("desk_reject_review").run(client, { reviewId: "r" });
    await tool("desk_audit_log").run(client, {});
    expect(seen.map((s) => s.body)).toEqual([{ dryRun: true }, {}, {}, { ticks: ["x"], note: "n" }, { ticks: ["x"] }, {}, undefined]);
    expect(seen[6]!.path).toBe("/audit");
  });
});

describe("no secret value in tool input", () => {
  it.each(["value", "secret", "token", "password"])("rejects a field named %s on a new tool", async (field) => {
    const { seen, client } = setup();
    const res = await (await connect(client)).callTool({ name: "desk_start_run", arguments: { secretId: "web-key", [field]: "made-up" } });
    expect(res.isError).toBe(true);
    expect(text(res)).not.toContain("made-up");
    expect(seen).toEqual([]);
  });

  it("rejects value on existing tools too, except the two variable tools", async () => {
    const { seen, client } = setup();
    const mcp = await connect(client);
    const res = await mcp.callTool({ name: "desk_update_secret", arguments: { id: "a", value: "made-up" } });
    expect(res.isError).toBe(true);
    await mcp.callTool({ name: "desk_set_variable_value", arguments: { id: "v", value: "https://example.test" } });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.path).toBe("/variables/v");
    expect(Object.keys(tool("desk_add_variable").inputSchema)).toContain("value");
    const addVariable = await mcp.callTool({ name: "desk_add_variable", arguments: { id: "v", name: "V", stage: "dev", places: [{ repo: "web", scope: "repository" }], token: "made-up" } });
    expect(addVariable.isError).toBe(true);
  });

  it("tells the agent the approval rules in the tool descriptions", () => {
    for (const name of ["desk_start_run", "desk_confirm_review", "desk_renew", "desk_revoke", "desk_sync_to_github", "desk_apply_variable", "desk_write_targets", "desk_team_pull", "desk_team_push"]) {
      expect(tool(name).description, name).toMatch(/pending-approval|desk_execute_approval/);
    }
    expect(tool("desk_execute_approval").description).toMatch(/never invent, guess or reuse a code/i);
    expect(tool("desk_start_run").description).toMatch(/waiting-human/);
    expect(tool("desk_start_run").description).toMatch(/Never ask for, accept or pass a secret value/);
  });
});
