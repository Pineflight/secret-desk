import { describe, expect, it } from "vitest";
import { PolicyError } from "../src/agent-api-core.js";
import { DEFAULT_AUDIT_LIMIT, MAX_AUDIT_LIMIT, MemoryAuditSink, filterAudit, recordAudit, type AuditEntry } from "../src/audit.js";

const NOW = new Date("2031-01-01T10:00:00Z");
const agent = { kind: "agent", name: "claude", session: "s1", itemKey: "SD-129" } as const;

const entry = (n: number, over: Partial<AuditEntry> = {}): AuditEntry => ({ time: `t${n}`, tool: "start_run", actorKind: "agent", agentName: "claude", session: null, itemKey: null, stage: null, targetIds: [], outcome: "ok", ...over });

describe("recordAudit", () => {
  it("writes time, tool without the desk_ prefix, actor, session, item key, stage, targets, approval, mode, outcome and a short message", async () => {
    const audit = new MemoryAuditSink();
    await recordAudit({ audit, now: () => NOW }, agent, { tool: "desk_start_run", stage: "dev", targetIds: ["a", "b"], approvalId: "ap1", mode: "code", outcome: "pending-approval", message: "x".repeat(300) });
    expect(audit.entries).toEqual([
      { time: "2031-01-01T10:00:00.000Z", tool: "start_run", actorKind: "agent", agentName: "claude", session: "s1", itemKey: "SD-129", stage: "dev", targetIds: ["a", "b"], approvalId: "ap1", mode: "code", outcome: "pending-approval", message: "x".repeat(200) },
    ]);
  });

  it("leaves out what is absent: no approval, mode or message; a human has no agent name", async () => {
    const audit = new MemoryAuditSink();
    await recordAudit({ audit, now: () => NOW }, { kind: "human", name: "alice" }, { tool: "plan_run", outcome: "ok" });
    expect(audit.entries[0]).toEqual({ time: "2031-01-01T10:00:00.000Z", tool: "plan_run", actorKind: "human", agentName: null, session: null, itemKey: null, stage: null, targetIds: [], outcome: "ok" });
  });

  it("fails closed without a sink", async () => {
    await expect(recordAudit({ now: () => NOW }, agent, { tool: "start_run", outcome: "ok" })).rejects.toThrow(PolicyError);
    await expect(recordAudit({ now: () => NOW }, agent, { tool: "start_run", outcome: "ok" })).rejects.toThrow(/kein Audit-Log/);
  });

  it("fails when the sink throws, with a message that does not carry the sink's own text", async () => {
    const audit = { append: () => Promise.reject(new Error("disk /secret/path is full")) };
    const err = await recordAudit({ audit, now: () => NOW }, agent, { tool: "start_run", outcome: "ok" }).then(
      () => null,
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(PolicyError);
    expect(err!.message).toMatch(/nicht beschreibbar/);
    expect(err!.message).not.toContain("/secret/path");
  });

  it("accepts a sink that answers synchronously", async () => {
    const seen: AuditEntry[] = [];
    await recordAudit({ audit: { append: (e) => void seen.push(e) }, now: () => NOW }, agent, { tool: "start_run", outcome: "denied", message: "no" });
    expect(seen).toHaveLength(1);
  });
});

describe("filterAudit and the memory sink", () => {
  it("returns newest first, filtered by item key and agent, limited", () => {
    const all = [entry(1, { itemKey: "A" }), entry(2, { itemKey: "B", agentName: "other" }), entry(3, { itemKey: "A" })];
    expect(filterAudit(all).map((e) => e.time)).toEqual(["t3", "t2", "t1"]);
    expect(filterAudit(all, { itemKey: "A" }).map((e) => e.time)).toEqual(["t3", "t1"]);
    expect(filterAudit(all, { agentName: "other" }).map((e) => e.time)).toEqual(["t2"]);
    expect(filterAudit(all, { limit: 1 }).map((e) => e.time)).toEqual(["t3"]);
    expect(filterAudit(all, { limit: 0 }).map((e) => e.time)).toEqual(["t3"]);
  });

  it("caps the limit", () => {
    const many = Array.from({ length: MAX_AUDIT_LIMIT + 20 }, (_, i) => entry(i));
    expect(filterAudit(many)).toHaveLength(DEFAULT_AUDIT_LIMIT);
    expect(filterAudit(many, { limit: 10_000 })).toHaveLength(MAX_AUDIT_LIMIT);
  });

  it("the memory sink copies what it is given and reads back through the filter", () => {
    const sink = new MemoryAuditSink();
    const e = entry(1, { targetIds: ["x"] });
    sink.append(e);
    e.targetIds.push("changed");
    expect(sink.recent()[0]!.targetIds).toEqual(["x"]);
    expect(sink.recent({ itemKey: "none" })).toEqual([]);
  });
});
