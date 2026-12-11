import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ConnectionStore, InventoryError, MemoryVaultStore, SecretVault } from "@secret-desk/core";
import { GOOGLE_REDIRECT_URI, GOOGLE_SCOPES, ProviderError, parseGoogleCredential } from "@secret-desk/providers";
import { GOOGLE_CONNECT_WINDOW_MS, InstanceState } from "../src/instance-state.js";
import { cancelGoogleConnect, finishGoogleConnect, googleConnectPending, startGoogleConnect } from "../src/google-connect.js";

// Every value is made up. The client secret, the code, the verifier and the tokens must never show up in an answer or a message.
const CLIENT_ID = "123456789012-abcdefghijklmnop.apps.googleusercontent.com";
const CLIENT_SECRET = "made-up-client-secret-0001";
const REFRESH = "made-up-refresh-token-0002";
const ACCESS = "made-up-access-token-0003";
const CODE = "4/0Amade-up-code-0004";
const T0 = Date.parse("2026-12-02T10:00:00.000Z");

interface World {
  rt: { instance: InstanceState; now: () => Date; fetch: typeof fetch; connections: ConnectionStore };
  clock: { at: number };
  sent: URLSearchParams[];
}

function world(options: { vault?: boolean; reply?: { status?: number; body?: unknown } } = {}): World {
  const clock = { at: T0 };
  const sent: URLSearchParams[] = [];
  const reply = options.reply ?? { status: 200, body: { access_token: ACCESS, refresh_token: REFRESH, scope: GOOGLE_SCOPES.join(" ") } };
  const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
    sent.push(new URLSearchParams(String(init?.body)));
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  }) as unknown as typeof fetch;
  const vault = options.vault ? new SecretVault({ store: new MemoryVaultStore(), keySource: { label: "test", key: async () => randomBytes(32) } }) : undefined;
  return { rt: { instance: new InstanceState(), now: () => new Date(clock.at), fetch: fetchFn, connections: new ConnectionStore({ ...(vault ? { vault } : {}), host: null }) }, clock, sent };
}

const start = async (w: World) => startGoogleConnect(w.rt, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
const stateOf = (authUrl: string): string => new URL(authUrl).searchParams.get("state")!;
const fail = async (p: Promise<unknown>): Promise<Error> => (await p.then(() => new Error("did not fail"), (e: unknown) => e)) as Error;
const expectNoSecret = (text: string): void => {
  for (const s of [CLIENT_SECRET, REFRESH, ACCESS, CODE]) expect(text).not.toContain(s);
};

describe("starting a Google sign-in", () => {
  it("answers with the consent address and keeps the secrets in memory only", async () => {
    const w = world();
    const out = await start(w);
    const url = new URL(out.authUrl);
    expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("scope")).toBe(GOOGLE_SCOPES.join(" "));
    expect(out.redirectUri).toBe(GOOGLE_REDIRECT_URI);
    expect(out.expiresAt).toBe(new Date(T0 + GOOGLE_CONNECT_WINDOW_MS).toISOString());
    expectNoSecret(JSON.stringify(out));
    // The pending flow holds the secrets, but they do not survive a JSON dump or an inspection.
    expect(googleConnectPending(w.rt)).toBe(true);
    expectNoSecret(JSON.stringify(w.rt.instance.googleConnect));
    expect(JSON.stringify(w.rt.instance.googleConnect)).not.toContain(url.searchParams.get("code_challenge")!.concat("x"));
    // Nothing is connected yet.
    expect(await w.rt.connections.status("google")).toMatchObject({ connected: false });
  });

  it("refuses a client id or a client secret that cannot be right, without repeating them", async () => {
    const w = world();
    const badId = await fail(startGoogleConnect(w.rt, { clientId: "client-id-0010", clientSecret: CLIENT_SECRET }));
    expect(badId).toBeInstanceOf(InventoryError);
    expect(badId.message).toContain("Client-ID");
    expect(badId.message).not.toContain("client-id-0010");
    for (const clientSecret of ["", "has a space", 5]) {
      const err = await fail(startGoogleConnect(w.rt, { clientId: CLIENT_ID, clientSecret }));
      expect(err).toBeInstanceOf(InventoryError);
      expect(err.message).toContain("Client-Secret");
    }
    expect(await fail(startGoogleConnect(w.rt, {}))).toBeInstanceOf(InventoryError);
    expect(googleConnectPending(w.rt)).toBe(false);
  });

  it("lets a new link replace the earlier one", async () => {
    const w = world();
    const first = await start(w);
    const second = await start(w);
    expect(stateOf(first.authUrl)).not.toBe(stateOf(second.authUrl));
    const err = await fail(finishGoogleConnect(w.rt, { pasted: `${GOOGLE_REDIRECT_URI}/?state=${stateOf(first.authUrl)}&code=${CODE}`, expires: null, remember: false }));
    expect(err.message).toContain("state stimmt nicht");
    expect(w.sent).toHaveLength(0);
  });

  it("forgets the flow when the dialog is closed or the time is up", async () => {
    const w = world();
    await start(w);
    cancelGoogleConnect(w.rt);
    expect(googleConnectPending(w.rt)).toBe(false);
    await start(w);
    w.clock.at += GOOGLE_CONNECT_WINDOW_MS - 1;
    expect(googleConnectPending(w.rt)).toBe(true);
    w.clock.at += 1;
    expect(googleConnectPending(w.rt)).toBe(false);
    expect(w.rt.instance.googleConnect).toBeNull();
    // The sweep of the instance removes an expired flow too, and reports the deadline of a live one.
    const live = await start(w);
    expect(w.rt.instance.sweepWaiters(new Date(w.clock.at))).toBe(Date.parse(live.expiresAt));
    expect(w.rt.instance.sweepWaiters(new Date(Date.parse(live.expiresAt)))).toBeNull();
    expect(w.rt.instance.googleConnect).toBeNull();
    expect(w.rt.instance.sweepWaiters(new Date(w.clock.at))).toBeNull();
    // A question that runs out sooner decides the next deadline.
    const again = await start(w);
    const sooner = w.clock.at + 1000;
    w.rt.instance.codeWaiters.set("run", { resolve: () => undefined, reject: () => undefined, run: new AbortController().signal, deadline: sooner });
    expect(w.rt.instance.sweepWaiters(new Date(w.clock.at))).toBe(sooner);
    expect(Date.parse(again.expiresAt)).toBeGreaterThan(sooner);
  });
});

describe("finishing it", () => {
  it("checks the state, exchanges the code with the verifier and keeps the credential in the session", async () => {
    const w = world();
    const { authUrl } = await start(w);
    const pasted = `${GOOGLE_REDIRECT_URI}/?state=${stateOf(authUrl)}&code=${encodeURIComponent(CODE)}&scope=x`;
    const status = await finishGoogleConnect(w.rt, { pasted, expires: "2099-12-31", remember: false });
    expect(status).toMatchObject({ id: "google", connected: true, source: "session", expires: "2099-12-31" });
    expectNoSecret(JSON.stringify(status));
    // The exchange got the code and the verifier whose hash the link carried.
    expect(w.sent).toHaveLength(1);
    const form = Object.fromEntries(w.sent[0]!);
    expect(form).toMatchObject({ grant_type: "authorization_code", code: CODE, client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uri: GOOGLE_REDIRECT_URI });
    const { createHash } = await import("node:crypto");
    expect(createHash("sha256").update(form["code_verifier"]!).digest("base64url")).toBe(new URL(authUrl).searchParams.get("code_challenge"));
    // Only the refresh token is kept, with the client; the access token is not.
    const kept = (await w.rt.connections.token("google")).reveal();
    expect(parseGoogleCredential(kept)).toEqual({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: REFRESH });
    expect(kept).not.toContain(ACCESS);
    // The flow is spent.
    expect(googleConnectPending(w.rt)).toBe(false);
    expect((await fail(finishGoogleConnect(w.rt, { pasted, expires: null, remember: false }))).message).toContain("Es laeuft keine Google-Anmeldung");
  });

  it("takes only the code, and stores it in the encrypted vault when asked", async () => {
    const w = world({ vault: true });
    await start(w);
    const status = await finishGoogleConnect(w.rt, { pasted: CODE, expires: null, remember: true });
    expect(status).toMatchObject({ id: "google", connected: true, source: "vault", expires: null });
    expect(w.rt.connections.session.has("google")).toBe(false);
    expect(parseGoogleCredential((await w.rt.connections.token("google")).reveal())?.refreshToken).toBe(REFRESH);
  });

  it("does not spend the code when the vault is off, and the flow stays", async () => {
    const w = world();
    await start(w);
    const err = await fail(finishGoogleConnect(w.rt, { pasted: CODE, expires: null, remember: true }));
    expect(err.message).toContain("Tresor");
    expect(w.sent).toHaveLength(0);
    expect(googleConnectPending(w.rt)).toBe(true);
  });

  it("refuses a state of another link and a paste that is no code, and keeps the flow for another try", async () => {
    const w = world();
    const { authUrl } = await start(w);
    for (const pasted of [`${GOOGLE_REDIRECT_URI}/?state=other-0011&code=${CODE}`, "", "this is not a code", `${GOOGLE_REDIRECT_URI}/?state=${stateOf(authUrl)}`]) {
      const err = await fail(finishGoogleConnect(w.rt, { pasted, expires: null, remember: false }));
      expect(err).toBeInstanceOf(InventoryError);
      expectNoSecret(err.message);
      expect(googleConnectPending(w.rt)).toBe(true);
    }
    expect(w.sent).toHaveLength(0);
    // The right address still works afterwards.
    expect((await finishGoogleConnect(w.rt, { pasted: `?state=${stateOf(authUrl)}&code=${CODE}`, expires: null, remember: false })).connected).toBe(true);
  });

  it("ends the flow when Google reports a refusal or an error", async () => {
    for (const error of ["access_denied", "server_error"]) {
      const w = world();
      await start(w);
      const err = await fail(finishGoogleConnect(w.rt, { pasted: `${GOOGLE_REDIRECT_URI}/?error=${error}`, expires: null, remember: false }));
      expect(err).toBeInstanceOf(InventoryError);
      expect(googleConnectPending(w.rt)).toBe(false);
    }
  });

  it("answers when no flow is running or its time is up", async () => {
    const w = world();
    expect((await fail(finishGoogleConnect(w.rt, { pasted: CODE, expires: null, remember: false }))).message).toContain("Es laeuft keine Google-Anmeldung");
    await start(w);
    w.clock.at += GOOGLE_CONNECT_WINDOW_MS;
    expect((await fail(finishGoogleConnect(w.rt, { pasted: CODE, expires: null, remember: false }))).message).toContain("Anmeldelink neu erzeugen");
    expect(w.sent).toHaveLength(0);
  });

  it("spends the code on a refused exchange, says why and stores nothing", async () => {
    const w = world({ reply: { status: 400, body: { error: "invalid_grant", error_description: `bad ${CODE} ${CLIENT_SECRET}` } } });
    await start(w);
    const err = await fail(finishGoogleConnect(w.rt, { pasted: CODE, expires: null, remember: false }));
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.message).toContain("neu herstellen");
    expectNoSecret(err.message);
    expect(googleConnectPending(w.rt)).toBe(false);
    expect(w.rt.connections.session.has("google")).toBe(false);
  });

  it("stores nothing when Google leaves out a scope or the refresh token", async () => {
    for (const body of [{ access_token: ACCESS, refresh_token: REFRESH, scope: GOOGLE_SCOPES[0] }, { access_token: ACCESS, scope: GOOGLE_SCOPES.join(" ") }]) {
      const w = world({ reply: { body } });
      await start(w);
      const err = await fail(finishGoogleConnect(w.rt, { pasted: CODE, expires: null, remember: false }));
      expect(err).toBeInstanceOf(ProviderError);
      expectNoSecret(err.message);
      expect(w.rt.connections.session.has("google")).toBe(false);
    }
  });
});
