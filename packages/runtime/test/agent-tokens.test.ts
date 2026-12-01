import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PolicyError } from "../src/agent-api-core.js";
import { AgentTokenStore } from "../src/agent-tokens.js";

async function store(now = () => new Date("2031-01-01T10:00:00Z")) {
  const dir = await mkdtemp(join(tmpdir(), "sd-tokens-"));
  return { dir, store: new AgentTokenStore(dir, { now }) };
}
const secretOf = async (s: AgentTokenStore, name: string): Promise<string> => (await readFile(s.tokenFile(name), "utf8")).trim();

describe("AgentTokenStore.create", () => {
  it("writes the secret to a file of mode 600 and returns only the name and the path, never the secret", async () => {
    const { dir, store: s } = await store();
    const created = await s.create({ name: "ci-agent", tools: ["desk_start_run", "plan_run"], stages: ["dev"] });
    expect(created).toEqual({ name: "ci-agent", file: join(dir, "agent-tokens", "ci-agent.token") });
    const secret = await secretOf(s, "ci-agent");
    expect(secret).toMatch(/^sdat_[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(created)).not.toContain(secret);
    expect((await stat(created.file)).mode & 0o777).toBe(0o600);
    expect((await stat(s.file)).mode & 0o777).toBe(0o600);
  });

  it("keeps the token folders to the owner (mode 700) and reserves the name of the legacy token", async () => {
    const { dir, store: s } = await store();
    const created = await s.create({ name: "mode-check", tools: ["start_run"], stages: ["dev"] });
    expect((await stat(join(dir, "agent-tokens"))).mode & 0o777).toBe(0o700);
    expect((await stat(created.file)).mode & 0o777).toBe(0o600);
    await expect(s.create({ name: "legacy", tools: ["start_run"], stages: ["dev"] })).rejects.toThrow(/legacy/);
    // A new store folder is created closed, too.
    const fresh = new AgentTokenStore(join(dir, "fresh", "inner"));
    await fresh.create({ name: "n", tools: ["*"], stages: ["*"] });
    expect((await stat(join(dir, "fresh", "inner"))).mode & 0o777).toBe(0o700);
  });

  it("keeps only a hash and metadata in agent-tokens.json", async () => {
    const { store: s } = await store();
    await s.create({ name: "ci", tools: ["start_run", "desk_start_run"], stages: ["dev", "dev"], expires: "2032-01-01T00:00:00Z" });
    const secret = await secretOf(s, "ci");
    const text = await readFile(s.file, "utf8");
    expect(text).not.toContain(secret);
    expect(JSON.parse(text)).toEqual({ version: 1, tokens: [{ name: "ci", id: expect.stringMatching(/^[0-9a-f]{16}$/), tools: ["start_run"], stages: ["dev"], expires: "2032-01-01T00:00:00Z", createdAt: "2031-01-01T10:00:00.000Z", revoked: false, hash: expect.stringMatching(/^[0-9a-f]{64}$/) }] });
  });

  it("refuses a bad name, unknown or human-only tools, an empty scope, a bad date and a duplicate", async () => {
    const { store: s } = await store();
    const ok = { name: "ok", tools: ["start_run"], stages: ["dev"] };
    for (const name of ["", "../x", "a b", "-x", "x".repeat(41)]) await expect(s.create({ ...ok, name })).rejects.toThrow(/Name des Tokens/);
    await expect(s.create({ ...ok, tools: ["make_coffee"] })).rejects.toThrow(/Unbekannte Werkzeuge: make_coffee/);
    await expect(s.create({ ...ok, tools: ["paste_in"] })).rejects.toThrow(/Unbekannte Werkzeuge/);
    await expect(s.create({ ...ok, tools: [] })).rejects.toThrow(/mindestens ein Werkzeug/);
    await expect(s.create({ ...ok, stages: [] })).rejects.toThrow(/mindestens ein Werkzeug/);
    await expect(s.create({ ...ok, expires: "soon" })).rejects.toThrow(/Ablaufdatum/);
    await s.create(ok);
    await expect(s.create(ok)).rejects.toThrow(/gibt es schon: ok/);
    await expect(s.create(ok)).rejects.toThrow(PolicyError);
  });

  it("accepts * for all tools and all stages", async () => {
    const { store: s } = await store();
    await s.create({ name: "all", tools: ["*"], stages: ["*"] });
    expect(await s.verify(await secretOf(s, "all"))).toEqual({ name: "all", id: expect.any(String), tools: ["*"], stages: ["*"] });
  });

  it("never overwrites an existing token file, also of a revoked token with the same name", async () => {
    const { store: s } = await store();
    await s.create({ name: "x", tools: ["plan_run"], stages: ["dev"] });
    const first = await secretOf(s, "x");
    await s.revoke("x");
    await expect(s.create({ name: "x", tools: ["plan_run"], stages: ["dev"] })).rejects.toThrow(/Token-Datei gibt es schon/);
    expect(await secretOf(s, "x")).toBe(first);
  });
});

describe("AgentTokenStore.verify", () => {
  it("answers with the scope for the right secret and null for anything else", async () => {
    const { store: s } = await store();
    await s.create({ name: "a", tools: ["plan_run"], stages: ["dev"] });
    await s.create({ name: "b", tools: ["start_run"], stages: ["staging"] });
    expect(await s.verify(await secretOf(s, "a"))).toEqual({ name: "a", id: expect.any(String), tools: ["plan_run"], stages: ["dev"] });
    expect(await s.verify(`${await secretOf(s, "b")}\n`)).toEqual({ name: "b", id: expect.any(String), tools: ["start_run"], stages: ["staging"] });
    expect(await s.verify("sdat_wrong")).toBeNull();
    expect(await s.verify("")).toBeNull();
  });

  it("does not accept a revoked or an expired token, and an unreadable store has no tokens", async () => {
    const clock = { t: Date.parse("2031-01-01T10:00:00Z") };
    const { store: s, dir } = await store(() => new Date(clock.t));
    await s.create({ name: "short", tools: ["plan_run"], stages: ["dev"], expires: "2031-01-02T00:00:00Z" });
    await s.create({ name: "gone", tools: ["plan_run"], stages: ["dev"] });
    const short = await secretOf(s, "short");
    const gone = await secretOf(s, "gone");
    expect(await s.verify(short)).not.toBeNull();
    clock.t = Date.parse("2031-01-02T00:00:01Z");
    expect(await s.verify(short)).toBeNull();
    expect(await s.revoke("gone")).toBe(true);
    expect(await s.verify(gone)).toBeNull();
    expect(await new AgentTokenStore(join(dir, "elsewhere")).verify(short)).toBeNull();
  });

  it("returns a copy: changing the scope does not change the store", async () => {
    const { store: s } = await store();
    await s.create({ name: "a", tools: ["plan_run"], stages: ["dev"] });
    const scope = (await s.verify(await secretOf(s, "a")))!;
    (scope.tools as string[]).push("start_run");
    expect((await s.verify(await secretOf(s, "a")))!.tools).toEqual(["plan_run"]);
  });
});

describe("AgentTokenStore.list and revoke", () => {
  it("lists names and metadata without the hash; revoke is true once", async () => {
    const { store: s } = await store();
    expect(await s.list()).toEqual([]);
    await s.create({ name: "a", tools: ["plan_run"], stages: ["dev"] });
    const listed = await s.list();
    expect(listed).toEqual([{ name: "a", id: expect.any(String), tools: ["plan_run"], stages: ["dev"], expires: null, createdAt: "2031-01-01T10:00:00.000Z", revoked: false }]);
    expect(JSON.stringify(listed)).not.toMatch(/hash/);
    expect(await s.revoke("a")).toBe(true);
    expect(await s.revoke("a")).toBe(false);
    expect(await s.revoke("nobody")).toBe(false);
    expect((await s.list())[0]!.revoked).toBe(true);
  });

  it("a document without a token list reads as empty", async () => {
    const { store: s } = await store();
    await writeFile(s.file, JSON.stringify({ version: 1 }));
    expect(await s.list()).toEqual([]);
  });
});
