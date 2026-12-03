import { describe, expect, it } from "vitest";
import { route } from "../src/server/router.js";
import { routerFixture, uiRequest, BASE, HOST } from "./helpers/router-fixture";

// Every value is made up. The portal answers for the Google sign-in carry the consent address and the connection status: no secret.
const CLIENT_ID = "123456789012-abcdefghijklmnop.apps.googleusercontent.com";
const CLIENT_SECRET = "made-up-client-secret-0001";
const REFRESH = "made-up-refresh-token-0002";
const ACCESS = "made-up-access-token-0003";
const CODE = "4/0Amade-up-code-0004";
const SECRETS = [CLIENT_SECRET, REFRESH, ACCESS, CODE];
const SCOPES = "https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/androidpublisher";

const exchange = (async (url: string | URL | Request) => {
  if (String(url) === "https://oauth2.googleapis.com/token") return new Response(JSON.stringify({ access_token: ACCESS, refresh_token: REFRESH, scope: SCOPES }), { status: 200 });
  return new Response("{}", { status: 404 });
}) as unknown as typeof fetch;

const json = async (r: Response) => (await r.json()) as Record<string, any>;
const agentReq = (deps: { agentToken: string }, method: string, path: string, body?: unknown): Request =>
  new Request(`${BASE}/api/agent/${path}`, { method, headers: { host: HOST, authorization: `Bearer ${deps.agentToken}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
const expectNoSecret = (text: string): void => {
  for (const s of SECRETS) expect(text).not.toContain(s);
};

describe("connecting Google in the portal", () => {
  it("starts with the client, finishes with the pasted address and shows the connection, without a secret in any answer", async () => {
    const { deps } = await routerFixture({ runtime: { fetch: exchange } });
    const start = await route(uiRequest(deps, "POST", "connections/google/oauth/start", { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }), deps);
    expect(start.status).toBe(200);
    const started = await json(start);
    expectNoSecret(JSON.stringify(started));
    const state = new URL(started["authUrl"]).searchParams.get("state");
    const finish = await route(uiRequest(deps, "POST", "connections/google/oauth/finish", { pasted: `http://127.0.0.1:53682/?state=${state}&code=${encodeURIComponent(CODE)}`, expires: "2099-01-01" }), deps);
    expect(finish.status).toBe(200);
    const text = await finish.text();
    expectNoSecret(text);
    expect(JSON.parse(text)).toMatchObject({ id: "google", connected: true, source: "session", expires: "2099-01-01" });
    // The connection list names it under the Google card and carries no secret either.
    const list = await route(uiRequest(deps, "GET", "connections"), deps);
    const body = await list.text();
    expectNoSecret(body);
    expect((JSON.parse(body) as { id: string; connected: boolean; vendor: string | null }[]).find((c) => c.id === "google")).toMatchObject({ connected: true, vendor: "google" });
  });

  it("keeps the credential in the vault when asked", async () => {
    const { deps, rt } = await routerFixture({ runtime: { fetch: exchange }, withVault: true });
    await route(uiRequest(deps, "POST", "connections/google/oauth/start", { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }), deps);
    const finish = await route(uiRequest(deps, "POST", "connections/google/oauth/finish", { pasted: CODE, neverExpires: true, remember: true }), deps);
    expect(await json(finish)).toMatchObject({ connected: true, source: "vault", expires: null });
    expect(rt.connections.session.has("google")).toBe(false);
  });

  it("refuses without an expiry, without a started sign-in and with a bad client, with plain sentences", async () => {
    const { deps } = await routerFixture({ runtime: { fetch: exchange } });
    const noExpiry = await route(uiRequest(deps, "POST", "connections/google/oauth/finish", { pasted: CODE }), deps);
    expect(noExpiry.status).toBe(400);
    const none = await route(uiRequest(deps, "POST", "connections/google/oauth/finish", { pasted: CODE, neverExpires: true }), deps);
    expect(none.status).toBe(400);
    expect((await json(none))["error"]).toContain("Es laeuft keine Google-Anmeldung");
    const english = await route(uiRequest(deps, "POST", "connections/google/oauth/finish", { pasted: CODE, neverExpires: true }, { "x-secret-desk-lang": "en" }), deps);
    expect((await json(english))["error"]).toBe("No Google sign-in is running (any more). Create the sign-in link again.");
    const bad = await route(uiRequest(deps, "POST", "connections/google/oauth/start", { clientId: "nope", clientSecret: CLIENT_SECRET }), deps);
    expect(bad.status).toBe(400);
    expectNoSecret(await bad.text());
    const missing = await route(uiRequest(deps, "POST", "connections/google/oauth/finish", { neverExpires: true }), deps);
    expect(missing.status).toBe(400);
  });

  it("cancels a started sign-in", async () => {
    const { deps } = await routerFixture({ runtime: { fetch: exchange } });
    await route(uiRequest(deps, "POST", "connections/google/oauth/start", { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }), deps);
    const cancel = await route(uiRequest(deps, "POST", "connections/google/oauth/cancel", {}), deps);
    expect(await json(cancel)).toEqual({ ok: true });
    const finish = await route(uiRequest(deps, "POST", "connections/google/oauth/finish", { pasted: CODE, neverExpires: true }), deps);
    expect(finish.status).toBe(400);
  });

  it("accepts a typed-in Google credential through the token route, and refuses any other text", async () => {
    const { deps } = await routerFixture({ runtime: { fetch: exchange } });
    const bad = await route(uiRequest(deps, "POST", "connections/google/token", { token: "garbage-value-0006", neverExpires: true }), deps);
    expect(bad.status).toBe(400);
    expect(await bad.text()).not.toContain("garbage-value-0006");
    const good = await route(uiRequest(deps, "POST", "connections/google/token", { token: JSON.stringify({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: REFRESH }), neverExpires: true }), deps);
    expect(good.status).toBe(200);
    expectNoSecret(await good.text());
  });

  it("is not reachable for an agent", async () => {
    const { deps } = await routerFixture({ runtime: { fetch: exchange } });
    for (const path of ["start", "finish", "cancel"]) {
      const res = await route(agentReq(deps, "POST", `connections/google/oauth/${path}`, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, pasted: CODE, neverExpires: true }), deps);
      expect(res.status).toBe(404);
    }
  });
});
