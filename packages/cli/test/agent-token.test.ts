import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentTokenStore } from "@secret-desk/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/index.js";

const run = async (args: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(args, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join("\n"), err: err.join("\n") };
};
const dirOf = () => mkdtemp(join(tmpdir(), "sd-cli-tokens-"));

afterEach(() => vi.unstubAllEnvs());

describe("secret-desk agent-token", () => {
  it("create writes the token file (mode 600), prints the path and the scope and never the token", async () => {
    const dir = await dirOf();
    const r = await run(["agent-token", "create", "--name", "ci-bot", "--tools", "plan_run, run_status", "--stages", "dev,staging", "--expires", "2031-05-06", "--dir", dir]);
    expect(r.code).toBe(0);
    const file = join(dir, "agent-tokens", "ci-bot.token");
    expect(r.out).toContain(`Token-Datei: ${file}`);
    expect(r.out).toContain("Werkzeuge: plan_run, run_status");
    expect(r.out).toContain("Stages: dev, staging");
    expect(r.out).toContain("Gilt bis: 2031-05-06");
    const secret = (await readFile(file, "utf8")).trim();
    expect(secret).toMatch(/^sdat_/);
    expect(r.out).not.toContain(secret);
    expect(r.err).not.toContain(secret);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await new AgentTokenStore(dir).verify(secret)).toEqual({ name: "ci-bot", id: expect.any(String), tools: ["plan_run", "run_status"], stages: ["dev", "staging"] });
  });

  it("create without an expiry never expires; * stands for everything", async () => {
    const dir = await dirOf();
    const r = await run(["agent-token", "create", "--name", "all", "--tools", "*", "--stages", "*", "--dir", dir]);
    expect(r.out).toContain("Gilt bis: unbegrenzt");
    expect((await new AgentTokenStore(dir).list())[0]).toMatchObject({ name: "all", tools: ["*"], stages: ["*"], expires: null });
  });

  it("create stores the end of the expiry day, so the token still works on that day", async () => {
    const dir = await dirOf();
    await run(["agent-token", "create", "--name", "dated", "--tools", "*", "--stages", "*", "--expires", "2031-05-06", "--dir", dir]);
    expect((await new AgentTokenStore(dir).list())[0]!.expires).toBe("2031-05-06T23:59:59.999Z");
  });

  it("create refuses bad input with exit 2: missing options, a bad date, an unknown tool, a name that is taken", async () => {
    const dir = await dirOf();
    expect((await run(["agent-token", "create", "--name", "x", "--dir", dir])).code).toBe(2);
    expect((await run(["agent-token", "create", "--name", "x", "--tools", "*", "--stages", "*", "--expires", "tomorrow", "--dir", dir])).err).toMatch(/JJJJ-MM-TT/);
    expect((await run(["agent-token", "create", "--name", "x", "--tools", "*", "--stages", "*", "--expires", "2031-13-45", "--dir", dir])).code).toBe(2);
    expect((await run(["agent-token", "create", "--name", "x", "--tools", "made_up", "--stages", "*", "--dir", dir])).err).toMatch(/Unbekannte Werkzeuge/);
    expect((await run(["agent-token", "create", "--name", "x", "--tools", "*", "--stages", "*", "--dir", dir])).code).toBe(0);
    expect((await run(["agent-token", "create", "--name", "x", "--tools", "*", "--stages", "*", "--dir", dir])).err).toMatch(/gibt es schon/);
  });

  it("list shows names, scope, expiry and revoked, and no secret", async () => {
    const dir = await dirOf();
    expect((await run(["agent-token", "list", "--dir", dir])).out).toBe("Keine Agenten-Token.");
    await run(["agent-token", "create", "--name", "one", "--tools", "plan_run", "--stages", "dev", "--expires", "2031-05-06", "--dir", dir]);
    await run(["agent-token", "create", "--name", "two", "--tools", "*", "--stages", "*", "--dir", dir]);
    await run(["agent-token", "revoke", "--name", "two", "--dir", dir]);
    const secret = (await readFile(join(dir, "agent-tokens", "one.token"), "utf8")).trim();
    const r = await run(["agent-token", "list", "--dir", dir]);
    expect(r.code).toBe(0);
    const [one, two] = r.out.split("\n");
    expect(one).toMatch(/^one\s+Werkzeuge: plan_run\s+Stages: dev\s+gilt bis: 2031-05-06T23:59:59.999Z\s+angelegt: /);
    expect(one).not.toContain("WIDERRUFEN");
    expect(two).toMatch(/^two\s+Werkzeuge: \*\s+Stages: \*\s+gilt bis: unbegrenzt.*WIDERRUFEN$/);
    expect(r.out).not.toContain(secret);
    expect(r.out).not.toMatch(/hash|sdat_/);
  });

  it("revoke stops the token at once and says so for an unknown name", async () => {
    const dir = await dirOf();
    await run(["agent-token", "create", "--name", "gone", "--tools", "*", "--stages", "*", "--dir", dir]);
    const secret = (await readFile(join(dir, "agent-tokens", "gone.token"), "utf8")).trim();
    const r = await run(["agent-token", "revoke", "--name", "gone", "--dir", dir]);
    expect(r.out).toContain("widerrufen");
    expect(await new AgentTokenStore(dir).verify(secret)).toBeNull();
    expect((await run(["agent-token", "revoke", "--name", "gone", "--dir", dir])).err).toMatch(/keinen aktiven Token/);
    expect((await run(["agent-token", "revoke", "--dir", dir])).code).toBe(2);
  });

  it("an unknown or missing subcommand prints the usage with exit 2", async () => {
    const dir = await dirOf();
    expect((await run(["agent-token", "--dir", dir])).err).toMatch(/agent-token create/);
    expect((await run(["agent-token", "frobnicate", "--dir", dir])).code).toBe(2);
  });

  it("uses SECRET_DESK_AGENT_TOKENS_DIR, and ~/.secret-desk without it", async () => {
    const envDir = await dirOf();
    vi.stubEnv("SECRET_DESK_AGENT_TOKENS_DIR", envDir);
    await run(["agent-token", "create", "--name", "from-env", "--tools", "*", "--stages", "*"]);
    expect((await new AgentTokenStore(envDir).list()).map((t) => t.name)).toEqual(["from-env"]);
    const home = await dirOf();
    vi.stubEnv("SECRET_DESK_AGENT_TOKENS_DIR", "");
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    await run(["agent-token", "create", "--name", "from-home", "--tools", "*", "--stages", "*"]);
    expect((await new AgentTokenStore(join(home, ".secret-desk")).list()).map((t) => t.name)).toEqual(["from-home"]);
  });

  it("the help text lists the command", async () => {
    const r = await run(["help"]);
    expect(r.out).toContain("agent-token");
    expect(r.out).toContain("--tools a,b|*");
  });
});
