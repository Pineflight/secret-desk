import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeskApiError, DeskClient, headerSafe, insecureUrlProblem, resolveAgentToken } from "../src/client.js";

const TOKEN = "made-up-agent-token";
const json = { "content-type": "application/json" };
const reply = (status: number, body: unknown, headers: Record<string, string> = json) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
const headersOf = (fetchFn: ReturnType<typeof vi.fn>) => (fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>;
const make = (fetchFn: ReturnType<typeof vi.fn>, options = {}) => new DeskClient({ baseUrl: "https://192.0.2.88", token: TOKEN, fetch: fetchFn as unknown as typeof fetch, ...options });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("agent headers", () => {
  it("sends name, session, language and item key; defaults the name to claude and uses one random session per process", async () => {
    vi.stubEnv("SECRET_DESK_AGENT_NAME", "");
    vi.stubEnv("SECRET_DESK_AGENT_SESSION", "");
    const a = vi.fn(async () => reply(200, {}));
    const b = vi.fn(async () => reply(200, {}));
    await make(a).request("POST", "/runs", { secretId: "x" }, { itemKey: "SD-129", reason: "expires soon" });
    await make(b).request("GET", "/policy");
    expect(headersOf(a)).toMatchObject({ "x-agent-name": "claude", "x-secret-desk-lang": "en", "x-item-key": "SD-129", "x-agent-reason": "expires soon" });
    expect(headersOf(a)["x-agent-session"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(headersOf(b)["x-agent-session"]).toBe(headersOf(a)["x-agent-session"]);
    expect(headersOf(b)).not.toHaveProperty("x-item-key");
    expect(headersOf(b)).not.toHaveProperty("x-agent-reason");
  });

  it("takes name and session from the environment", async () => {
    vi.stubEnv("SECRET_DESK_AGENT_NAME", "release-bot");
    vi.stubEnv("SECRET_DESK_AGENT_SESSION", "sess-1");
    const fetchFn = vi.fn(async () => reply(200, {}));
    await make(fetchFn).request("GET", "/policy");
    expect(headersOf(fetchFn)).toMatchObject({ "x-agent-name": "release-bot", "x-agent-session": "sess-1" });
  });

  it("lets options override the environment and sanitizes header values", async () => {
    const fetchFn = vi.fn(async () => reply(200, {}));
    await make(fetchFn, { agentName: "bot\r\nx-evil: 1", agentSession: "s".repeat(100) }).request("GET", "/policy", undefined, { itemKey: "SD\n-1" });
    const h = headersOf(fetchFn);
    expect(h["x-agent-name"]).toBe("bot x-evil: 1");
    expect(h["x-agent-session"]).toHaveLength(64);
    expect(h["x-item-key"]).toBe("SD -1");
    expect(headerSafe("  ä ö  ", 10)).toBe("");
  });
});

describe("token resolution", () => {
  it("reads the file named by SECRET_DESK_AGENT_TOKEN_FILE", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sd-mcp-token-"));
    const file = join(dir, "scoped.token");
    await writeFile(file, `${TOKEN}\n`);
    expect(await resolveAgentToken({ SECRET_DESK_AGENT_TOKEN_FILE: file })).toBe(TOKEN);
  });

  it("prefers the variable over the file and never puts the token in the error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sd-mcp-token-"));
    const file = join(dir, "empty.token");
    await writeFile(file, "\n");
    expect(await resolveAgentToken({ SECRET_DESK_AGENT_TOKEN: TOKEN, SECRET_DESK_AGENT_TOKEN_FILE: file })).toBe(TOKEN);
    await expect(resolveAgentToken({ SECRET_DESK_AGENT_TOKEN_FILE: file })).rejects.toThrow(file);
    await expect(resolveAgentToken({ SECRET_DESK_AGENT_TOKEN_FILE: join(dir, "missing") })).rejects.not.toThrow(TOKEN);
  });
});

describe("status handling", () => {
  it("answers 202 pending-approval with the body plus instructions for the agent", async () => {
    const body = { status: "pending-approval", approvalId: "ap1", summary: "Write WEB_KEY in production", stage: "production", targets: ["web"], expiresAt: "2026-12-01T10:00:00Z", approveWith: "Ask the user for the code shown in the portal" };
    const result = await make(vi.fn(async () => reply(202, body))).request<Record<string, unknown>>("POST", "/runs", {});
    expect(result).toMatchObject(body);
    expect(String(result.agentInstructions)).toMatch(/Show the summary to the user.*never invent, guess or reuse a code/i);
  });

  it("returns other 202 bodies unchanged", async () => {
    expect(await make(vi.fn(async () => reply(202, { status: "run-started" }))).request("POST", "/runs", {})).toEqual({ status: "run-started" });
  });

  it.each([
    [409, /run-in-progress/],
    [503, /disabled.*kill switch.*Do not retry/],
    [403, /token scope or the stage policy/],
    [401, /missing, expired or revoked/],
  ])("explains HTTP %i", async (status, pattern) => {
    const err = await make(vi.fn(async () => reply(status, { error: "portal text" }))).request("GET", "/policy").catch((e) => e);
    expect(err).toBeInstanceOf(DeskApiError);
    expect(err).toMatchObject({ status, message: expect.stringContaining("portal text") });
    expect(err.message).toMatch(pattern);
    expect(err.message).not.toContain(TOKEN);
  });

  it("uses a generic prefix when the portal sends no error text for 403, 409, 503 and 401", async () => {
    for (const [status, start] of [[409, "Conflict"], [503, "Unavailable"], [403, "Forbidden"], [401, "Unauthorized"]] as const) {
      const err = await make(vi.fn(async () => reply(status, "{}", {}))).request("GET", "/policy").catch((e) => e);
      expect(err.message.startsWith(start)).toBe(true);
    }
  });
});

describe("response filter in the client", () => {
  it.each(["value", "secretValue", "oneTimeCode", "tokenHash", "api_token", "password"])("refuses an answer of a v2 route that has a field named %s", async (field) => {
    const fetchFn = vi.fn(async () => reply(200, { items: [{ id: "a", [field]: "made-up" }] }));
    const err = await make(fetchFn).request("GET", "/policy").catch((e) => e);
    expect(err).toBeInstanceOf(DeskApiError);
    expect(err.message).toContain(`items[0].${field}`);
    expect(err.message).not.toContain("made-up");
  });

  it("lets approveWith and id fields (secretId, approvalId) pass", async () => {
    const body = { status: "pending-approval", approvalId: "a", secretId: "s", approveWith: "ask the user for the code" };
    expect(await make(vi.fn(async () => reply(202, body))).request("GET", "/approvals/a")).toMatchObject(body);
  });

  it("does not check older routes, which answer variable values by design", async () => {
    expect(await make(vi.fn(async () => reply(200, { variables: [{ id: "v", value: "https://example.test" }] }))).request("GET", "/variables")).toEqual({ variables: [{ id: "v", value: "https://example.test" }] });
  });

  it("does not check plain text answers", async () => {
    expect(await make(vi.fn(async () => reply(200, "token: x", { "content-type": "text/plain" }))).request("GET", "/audit?limit=5")).toBe("token: x");
  });
});

describe("response filter accepts what the router really sends", () => {
  const answers: [string, string, number, unknown][] = [
    ["GET", "/policy", 200, { enabled: true, directStages: ["dev"], liveApproval: "code", approvalTtlMinutes: 10, separateConfirmer: { live: false, other: false }, tokenScope: { name: "ci", tools: ["agent_policy"], stages: ["dev"] } }],
    ["GET", "/approvals", 200, [{ id: "a1", action: "renew", state: "pending", summary: "Renew dev key", stage: "production", targets: ["dev-key"], createdAt: "2026-12-01T10:00:00Z", expiresAt: "2026-12-01T10:10:00Z", approvalMode: "code", used: false, result: null }]],
    ["POST", "/secrets/dev-key/renew", 202, { status: "pending-approval", approvalId: "a1", summary: "Renew dev key", stage: "production", targets: ["dev-key"], expiresAt: "2026-12-01T10:10:00Z", approvalMode: "code", approveWith: "Ask the user for the one-time code shown in the portal." }],
    ["GET", "/runs/dev-key", 200, { secretId: "dev-key", state: "waiting-human", reason: "sign-in", text: "Sign in", host: "example.com", step: { index: 1, total: 3 }, issuanceId: null, failure: { kind: "needs-sign-in", message: "Sign in" } }],
    ["GET", "/audit", 200, [{ time: "2026-12-01T10:00:00Z", tool: "renew", actorKind: "agent", agentName: "claude", session: "s1", itemKey: "SD-129", stage: "dev", targetIds: ["dev-key"], approvalId: "a1", mode: "code", outcome: "pending-approval" }]],
  ];
  it.each(answers)("%s %s", async (method, path, status, body) => {
    const fetchFn = vi.fn(async () => reply(status, body));
    await expect(make(fetchFn).request(method, path, method === "POST" ? {} : undefined)).resolves.toMatchObject(Array.isArray(body) ? [{}] : {});
  });
});

describe("a plain http:// URL to another machine", () => {
  it("is refused before the token is read or sent, unless the owner allows it", async () => {
    const fetchFn = vi.fn(async () => reply(200, {}));
    const client = new DeskClient({ baseUrl: "http://192.0.2.88:4747", token: TOKEN, fetch: fetchFn as unknown as typeof fetch });
    await expect(client.request("GET", "/policy")).rejects.toMatchObject({ status: 0, message: expect.stringContaining("SECRET_DESK_ALLOW_INSECURE_HTTP=1") });
    expect(fetchFn).not.toHaveBeenCalled();
    await expect(new DeskClient({ baseUrl: "http://192.0.2.88:4747", token: TOKEN, fetch: fetchFn as unknown as typeof fetch, allowInsecureHttp: true }).request("GET", "/policy")).resolves.toEqual({});
    vi.stubEnv("SECRET_DESK_ALLOW_INSECURE_HTTP", "1");
    await expect(new DeskClient({ baseUrl: "http://192.0.2.88:4747", token: TOKEN, fetch: fetchFn as unknown as typeof fetch }).request("GET", "/policy")).resolves.toEqual({});
  });

  it("loopback and https are always fine; a broken URL is named", () => {
    for (const url of ["http://127.0.0.1:4747", "http://localhost:4747", "http://[::1]:4747", "http://127.0.0.2", "https://pi.example:4747"]) expect(insecureUrlProblem(url, false)).toBeNull();
    expect(insecureUrlProblem("http://pi.local:4747", false)).toContain("pi.local:4747");
    expect(insecureUrlProblem("http://pi.local:4747", true)).toBeNull();
    expect(insecureUrlProblem("not a url", false)).toContain("not a valid URL");
  });
});
