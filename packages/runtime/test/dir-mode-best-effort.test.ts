import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

// A folder that cannot be tightened (it belongs to somebody else) does not stop the token store or the audit log: the chmod is best effort.
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, chmod: vi.fn(async (path: string, mode: number) => (String(path).endsWith("-folder") || String(path).endsWith("agent-tokens") ? Promise.reject(new Error("EPERM")) : real.chmod(path as never, mode))) };
});

describe("folder modes are best effort", () => {
  it("the token store keeps working when a folder cannot be tightened", async () => {
    const { AgentTokenStore } = await import("../src/agent-tokens.js");
    const base = join(await mkdtemp(join(tmpdir(), "sd-best-effort-")), "x-folder");
    const store = new AgentTokenStore(base);
    await expect(store.create({ name: "a", tools: ["plan_run"], stages: ["dev"] })).resolves.toMatchObject({ name: "a" });
  });

  it("the audit log keeps appending when its folder cannot be tightened", async () => {
    const { FileAuditSink } = await import("../src/audit-file.js");
    const base = join(await mkdtemp(join(tmpdir(), "sd-best-effort-")), "y-folder");
    const sink = new FileAuditSink(join(base, "audit.jsonl"));
    await sink.append({ at: "2031-01-01T10:00:00.000Z", agentName: "a", actorKind: "agent", tool: "t", targetIds: [], outcome: "ok" } as never);
    expect(await sink.recent()).toHaveLength(1);
  });
});
