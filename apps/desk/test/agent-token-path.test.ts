import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentTokenPath, agentTokensDir } from "../src/server/security.js";

describe("agent token path", () => {
  it("is built from the home folder it is given", () => {
    expect(agentTokenPath(join("/made-up-home"))).toBe(join("/made-up-home", ".secret-desk", "agent-token"));
  });

  it("is refused when the host reports no home folder, instead of falling back to the home of the process", () => {
    expect(() => agentTokenPath(undefined)).toThrow(/home folder/);
    expect(() => agentTokenPath("")).toThrow(/home folder/);
  });

  it("the security module does not look up the home folder itself", async () => {
    const text = await readFile(fileURLToPath(new URL("../src/server/security.ts", import.meta.url)), "utf8");
    expect(text).not.toMatch(/homedir|node:os/);
  });
});

describe("scoped agent token folder", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is the folder of the legacy token file unless SECRET_DESK_AGENT_TOKENS_DIR names another", () => {
    const legacy = agentTokenPath("/made-up-home");
    expect(agentTokensDir(legacy, {})).toBe(join("/made-up-home", ".secret-desk"));
    expect(agentTokensDir(legacy, { SECRET_DESK_AGENT_TOKENS_DIR: "  " })).toBe(join("/made-up-home", ".secret-desk"));
    expect(agentTokensDir(legacy, { SECRET_DESK_AGENT_TOKENS_DIR: " /data/agent-tokens " })).toBe("/data/agent-tokens");
  });

  it("reads the process environment by default", () => {
    vi.stubEnv("SECRET_DESK_AGENT_TOKENS_DIR", "/from-env");
    expect(agentTokensDir("/x/.secret-desk/agent-token")).toBe("/from-env");
  });
});
