import { mkdtemp, readFile, stat, writeFile, chmod, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileAuditSink } from "../src/audit-file.js";
import type { AuditEntry } from "../src/audit.js";

const entry = (n: number, over: Partial<AuditEntry> = {}): AuditEntry => ({ time: `t${n}`, tool: "start_run", actorKind: "agent", agentName: "claude", session: null, itemKey: null, stage: null, targetIds: [], outcome: "ok", ...over });

describe("FileAuditSink", () => {
  it("appends one JSON line per entry to a file of mode 600, creating the folder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sd-audit-"));
    const sink = new FileAuditSink(join(dir, "nested", "audit.jsonl"));
    await sink.append(entry(1));
    await sink.append(entry(2));
    const text = await readFile(sink.path, "utf8");
    expect(text.trimEnd().split("\n").map((l) => (JSON.parse(l) as AuditEntry).time)).toEqual(["t1", "t2"]);
    expect((await stat(sink.path)).mode & 0o777).toBe(0o600);
    // The folder the log made is closed to everybody but the owner.
    expect((await stat(join(dir, "nested"))).mode & 0o777).toBe(0o700);
  });

  it("tightens a file that was created with a looser mode, and never rewrites what is there", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sd-audit-"));
    const path = join(dir, "audit.jsonl");
    await writeFile(path, `${JSON.stringify(entry(0))}\n`);
    await chmod(path, 0o644);
    await new FileAuditSink(path).append(entry(1));
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await readFile(path, "utf8")).split("\n").filter(Boolean)).toHaveLength(2);
  });

  it("fails when the file cannot be written (that fails the agent action)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sd-audit-"));
    await mkdir(join(dir, "audit.jsonl"));
    await expect(new FileAuditSink(join(dir, "audit.jsonl")).append(entry(1))).rejects.toThrow();
  });

  it("reads back newest first with the filter; a missing file is empty; a torn line and blank lines are skipped", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sd-audit-"));
    const sink = new FileAuditSink(join(dir, "audit.jsonl"));
    expect(await sink.recent()).toEqual([]);
    await sink.append(entry(1, { itemKey: "A" }));
    await writeFile(sink.path, `${await readFile(sink.path, "utf8")}\n{"time": "torn\n`);
    await sink.append(entry(2, { itemKey: "B" }));
    expect((await sink.recent()).map((e) => e.time)).toEqual(["t2", "t1"]);
    expect((await sink.recent({ itemKey: "A" })).map((e) => e.time)).toEqual(["t1"]);
  });
});
