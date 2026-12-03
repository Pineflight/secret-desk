import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GOOGLE_SCOPES, serializeGoogleCredential } from "@secret-desk/providers";
import { checkConnection } from "../src/connection-check.js";
import { connectionGuide, tokenPrefixProblem } from "../src/connection-guides.js";
import { createRuntime } from "../src/runtime.js";
import { listConnections } from "../src/agent-api.js";

// Every value is made up. The test connection reads only: it never creates or changes anything at Google.
const CLIENT_ID = "123456789012-abcdefghijklmnop.apps.googleusercontent.com";
const CLIENT_SECRET = "made-up-client-secret-0001";
const REFRESH = "made-up-refresh-token-0002";
const ACCESS = "made-up-access-token-0003";
const CREDENTIAL = serializeGoogleCredential({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: REFRESH });
const NOW = new Date("2026-12-02T10:00:00Z");
const ALL = GOOGLE_SCOPES.join(" ");

type Reply = { status?: number; body?: unknown };
interface Calls {
  method: string;
  url: string;
  body: string | undefined;
}

async function setup(answers: { token?: Reply; info?: Reply; projects?: Reply }, connected = true) {
  const calls: Calls[] = [];
  const fetchMock = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    calls.push({ method: init?.method ?? "GET", url: u, body: init?.body as string | undefined });
    const r = (u.includes("tokeninfo") ? answers.info : u.includes("/token") ? answers.token : answers.projects) ?? { status: 599 };
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
  const dir = await mkdtemp(join(tmpdir(), "sd-google-check-"));
  await writeFile(join(dir, "inventory.yaml"), "version: 1\nsecrets: []\nvariables: []\n");
  await writeFile(join(dir, "c.yaml"), "inventory: ./inventory.yaml\ngithub:\n  owner: acme\n  auth: { type: pat, source: { type: session } }\n");
  const rt = await createRuntime(join(dir, "c.yaml"), { vault: null, host: { label: "test" }, fetch: fetchMock, bundledRecipes: null });
  if (connected) rt.connections.session.set("google", CREDENTIAL, null);
  return { rt, calls };
}

const minted = { status: 200, body: { access_token: ACCESS, scope: ALL, expires_in: 3599 } };
const info = { status: 200, body: { scope: ALL, expires_in: "3000" } };
const status = (r: { checks: { id: string; status: string }[] }, id: string) => r.checks.find((c) => c.id === id)?.status;
const expectNoSecret = (value: unknown): void => {
  const text = JSON.stringify(value);
  for (const s of [CLIENT_SECRET, REFRESH, ACCESS]) expect(text).not.toContain(s);
};

describe("the Google connection test", () => {
  it("passes when the token can be minted, both scopes are granted and a read call answers", async () => {
    const { rt, calls } = await setup({ token: minted, info, projects: { status: 200, body: { projects: [] } } });
    const r = await checkConnection(rt, "google", {}, NOW);
    expect(r.ok).toBe(true);
    expect(r.scopes).toEqual([...GOOGLE_SCOPES]);
    expect(r.checks.map((c) => [c.id, c.status])).toEqual([["token", "pass"], ["scopes", "pass"], ["projects", "pass"]]);
    // Read-only: only the token exchange, the token info and one GET.
    expect(calls.map((c) => c.method)).toEqual(["POST", "POST", "GET"]);
    expect(calls[2]!.url).toBe("https://cloudresourcemanager.googleapis.com/v1/projects?pageSize=1");
    expect(calls[1]!.url).not.toContain(ACCESS);
    expectNoSecret(r);
  });

  it("is a failure when the client or the refresh token is refused, with no secret in the message", async () => {
    const { rt } = await setup({ token: { status: 400, body: { error: "invalid_grant", error_description: `gone ${REFRESH} ${CLIENT_SECRET}` } } });
    const r = await checkConnection(rt, "google", {}, NOW);
    expect(r.ok).toBe(false);
    expect(r.checks).toHaveLength(1);
    expect(r.checks[0]!.detail).toContain("neu herstellen");
    expectNoSecret(r);
  });

  it("is a failure when a stored value is not a Google credential, and says so when nothing is stored", async () => {
    const { rt } = await setup({ token: minted });
    rt.connections.session.set("google", "garbage-value-0006", null);
    const bad = await checkConnection(rt, "google", {}, NOW);
    expect(bad.ok).toBe(false);
    expect(JSON.stringify(bad)).not.toContain("garbage-value-0006");
    const none = await setup({}, false);
    expect(await checkConnection(none.rt, "google", {}, NOW)).toMatchObject({ ok: false, checks: [{ id: "connected", status: "fail" }] });
  });

  it("fails when a scope was not granted (read from the token info)", async () => {
    const { rt } = await setup({ token: minted, info: { status: 200, body: { scope: GOOGLE_SCOPES[0] } }, projects: { status: 200, body: {} } });
    const r = await checkConnection(rt, "google", {}, NOW);
    expect(r.ok).toBe(false);
    expect(status(r, "scopes")).toBe("fail");
    expect(r.checks.find((c) => c.id === "scopes")!.detail).toContain("androidpublisher");
  });

  it("warns when the token info cannot be read and falls back to the scopes of the token answer", async () => {
    const { rt } = await setup({ token: minted, info: { status: 500, body: { error: `x ${ACCESS}` } }, projects: { status: 200, body: {} } });
    const r = await checkConnection(rt, "google", {}, NOW);
    expect(r.ok).toBe(true);
    expect(status(r, "tokeninfo")).toBe("warn");
    expect(status(r, "scopes")).toBe("pass");
    expectNoSecret(r);
  });

  it("does not count a read call that is not allowed as an error, but rejects a refused token", async () => {
    const denied = await setup({ token: minted, info, projects: { status: 403, body: {} } });
    const a = await checkConnection(denied.rt, "google", {}, NOW);
    expect(a.ok).toBe(true);
    expect(status(a, "projects")).toBe("info");
    const rejected = await setup({ token: minted, info, projects: { status: 401, body: {} } });
    const b = await checkConnection(rejected.rt, "google", {}, NOW);
    expect(b.ok).toBe(false);
    expect(status(b, "projects")).toBe("fail");
    const odd = await setup({ token: minted, info, projects: { status: 500, body: {} } });
    const c = await checkConnection(odd.rt, "google", {}, NOW);
    expect(c.ok).toBe(true);
    expect(status(c, "projects")).toBe("warn");
  });
});

describe("the Google connection in the lists and the guide", () => {
  it("appears under the Google card with its guide and without a token", async () => {
    const { rt } = await setup({ token: minted });
    const google = (await listConnections(rt)).find((c) => c.id === "google")!;
    expect(google).toMatchObject({ vendor: "google", role: "primary", connected: true, label: "Google" });
    expect(google.permissions.join(" ")).toContain("androidpublisher");
    expect(JSON.stringify(google)).not.toContain(REFRESH);
    expect(JSON.stringify(google)).not.toContain(CLIENT_SECRET);
  });

  it("has a guide with the scopes and the steps for the OAuth client", () => {
    const g = connectionGuide("google", "acme")!;
    expect(g.url).toBe("https://console.cloud.google.com/apis/credentials");
    expect(g.permissions).toHaveLength(2);
    expect(g.steps.join("\n")).toContain("Desktop-App");
    expect(g.steps.join("\n")).toContain("http://127.0.0.1:53682");
    expect(g.steps.join("\n")).toContain("Testing");
  });

  it("accepts only a Google credential as a typed-in value, and never repeats the value", () => {
    expect(tokenPrefixProblem("google", CREDENTIAL)).toBeUndefined();
    const problem = tokenPrefixProblem("google", "garbage-value-0006");
    expect(problem).toContain("kein Google-Zugang");
    expect(problem).not.toContain("garbage-value-0006");
  });
});
