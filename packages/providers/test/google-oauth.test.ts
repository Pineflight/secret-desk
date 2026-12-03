import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ConnectionStore, NotConnectedError } from "@secret-desk/core";
import {
  GOOGLE_REDIRECT_URI,
  GOOGLE_SCOPES,
  GoogleRedirectError,
  ProviderError,
  exchangeGoogleCode,
  googleApi,
  googleAuthorizationUrl,
  googleCredentialProblem,
  googleTokenInfo,
  isGoogleClientId,
  missingGoogleScopes,
  newGoogleState,
  newPkce,
  openGoogleSession,
  parseGoogleCredential,
  parseGoogleRedirect,
  readGoogleCredential,
  serializeGoogleCredential,
} from "../src/index.js";
import { routeFetch } from "./helpers.js";

// Every value is made up. The client secret, the refresh token, the code and the verifier must never show up in a message.
const CLIENT_ID = "123456789012-abcdefghijklmnop.apps.googleusercontent.com";
const CLIENT_SECRET = "made-up-client-secret-0001";
const REFRESH = "made-up-refresh-token-0002";
const ACCESS = "made-up-access-token-0003";
const CODE = "4/0Amade-up-code-0004";
const VERIFIER = "made-up-verifier-0005-made-up-verifier-0005";
const CREDENTIAL = serializeGoogleCredential({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: REFRESH });
const SECRETS = [CLIENT_SECRET, REFRESH, ACCESS, CODE, VERIFIER];
const ALL_SCOPES = GOOGLE_SCOPES.join(" ");

const store = (value: string | null = CREDENTIAL): ConnectionStore => {
  const s = new ConnectionStore();
  if (value !== null) s.session.set("google", value);
  return s;
};

const expectNoSecret = (text: string): void => {
  for (const secret of SECRETS) expect(text).not.toContain(secret);
};

describe("the credential of the connection", () => {
  it("round-trips the three parts", () => {
    expect(parseGoogleCredential(CREDENTIAL)).toEqual({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: REFRESH });
    expect(googleCredentialProblem(CREDENTIAL)).toBeUndefined();
  });

  it("refuses anything else without naming a part of the value", () => {
    const bad = [
      "not json",
      "[]",
      "null",
      JSON.stringify({ clientId: "nope", clientSecret: CLIENT_SECRET, refreshToken: REFRESH }),
      JSON.stringify({ clientId: CLIENT_ID, clientSecret: "has space", refreshToken: REFRESH }),
      JSON.stringify({ clientId: CLIENT_ID, clientSecret: "", refreshToken: REFRESH }),
      JSON.stringify({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: "" }),
      JSON.stringify({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: "has space" }),
      JSON.stringify({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }),
      JSON.stringify({ clientId: 5, clientSecret: CLIENT_SECRET, refreshToken: REFRESH }),
    ];
    for (const raw of bad) {
      expect(parseGoogleCredential(raw)).toBeUndefined();
      const problem = googleCredentialProblem(raw);
      expect(problem).toContain("kein Google-Zugang");
      expectNoSecret(problem!);
    }
  });

  it("recognises a client id", () => {
    expect(isGoogleClientId(` ${CLIENT_ID} `)).toBe(true);
    expect(isGoogleClientId("example.apps.googleusercontent.com")).toBe(false);
  });

  it("reads the stored credential, and says so when the connection is missing or unusable", async () => {
    expect(await readGoogleCredential({ connections: store() })).toMatchObject({ clientId: CLIENT_ID });
    await expect(readGoogleCredential({ connections: store(null) })).rejects.toBeInstanceOf(NotConnectedError);
    const err = (await readGoogleCredential({ connections: store("garbage-value-0006") }).catch((e: unknown) => e)) as ProviderError;
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.message).toContain("keinen gueltigen Zugang");
    expect(err.message).not.toContain("garbage-value-0006");
  });
});

describe("state and PKCE", () => {
  it("makes an unguessable state of 32 random bytes", () => {
    const a = newGoogleState();
    const b = newGoogleState();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
    expect(newGoogleState(() => new Uint8Array(32))).toBe("A".repeat(43));
  });

  it("derives the S256 challenge of the RFC 7636 example", async () => {
    // RFC 7636 appendix B: this verifier is the Base64URL of these 32 bytes.
    const bytes = Uint8Array.from(Buffer.from("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk", "base64url"));
    const pkce = await newPkce(() => bytes);
    expect(pkce.verifier).toBe("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk");
    expect(pkce.challenge).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("makes a fresh pair from the platform source: the challenge is the hash of the verifier", async () => {
    const a = await newPkce();
    const b = await newPkce();
    expect(a.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.challenge).toBe(createHash("sha256").update(a.verifier).digest("base64url"));
    expect(a.verifier).not.toBe(b.verifier);
  });

  it("builds the consent address with both scopes, PKCE S256, state and a refresh token request", () => {
    const url = new URL(googleAuthorizationUrl({ clientId: CLIENT_ID, state: "state-0007", challenge: "challenge-0008" }));
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    const q = url.searchParams;
    expect(q.get("client_id")).toBe(CLIENT_ID);
    expect(q.get("redirect_uri")).toBe(GOOGLE_REDIRECT_URI);
    expect(q.get("response_type")).toBe("code");
    expect(q.get("scope")).toBe("https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/androidpublisher");
    expect(q.get("state")).toBe("state-0007");
    expect(q.get("code_challenge")).toBe("challenge-0008");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("access_type")).toBe("offline");
    expect(q.get("prompt")).toBe("consent");
    // The verifier is never part of the address, and neither is a client secret.
    expect(url.toString()).not.toContain("verifier");
    expect(url.toString()).not.toContain("secret");
  });
});

describe("what the owner pastes back", () => {
  const WHOLE = `${GOOGLE_REDIRECT_URI}/?state=state-0007&code=4%2F0Amade-up-code-0004&scope=email+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcloud-platform`;

  it("takes the whole address of the page that did not load", () => {
    expect(parseGoogleRedirect(WHOLE)).toEqual({ code: CODE, state: "state-0007" });
    expect(parseGoogleRedirect(`  ${WHOLE}#fragment  `)).toEqual({ code: CODE, state: "state-0007" });
  });

  it("takes the query part and a bare code", () => {
    expect(parseGoogleRedirect("?state=s1&code=c1")).toEqual({ code: "c1", state: "s1" });
    expect(parseGoogleRedirect("code=c2&state=s2")).toEqual({ code: "c2", state: "s2" });
    expect(parseGoogleRedirect("state=s3&code=c3")).toEqual({ code: "c3", state: "s3" });
    expect(parseGoogleRedirect("?code=c4")).toEqual({ code: "c4", state: null });
    expect(parseGoogleRedirect(CODE)).toEqual({ code: CODE, state: null });
    expect(parseGoogleRedirect("4%2F0Amade-up-code-0004")).toEqual({ code: CODE, state: null });
    // A percent sequence that cannot be decoded stays as typed.
    expect(parseGoogleRedirect("4/0A%E0%A4%A")).toEqual({ code: "4/0A%E0%A4%A", state: null });
  });

  it("reports a refusal at Google, an error and a missing code with a fixed sentence", () => {
    const denied = (() => {
      try {
        return parseGoogleRedirect(`${GOOGLE_REDIRECT_URI}/?error=access_denied&state=s`);
      } catch (e) {
        return e as GoogleRedirectError;
      }
    })() as GoogleRedirectError;
    expect(denied).toBeInstanceOf(GoogleRedirectError);
    expect(denied.reason).toBe("denied");
    expect(denied.message).toContain("abgelehnt");
    const other = (() => {
      try {
        return parseGoogleRedirect("?error=server_error");
      } catch (e) {
        return e as GoogleRedirectError;
      }
    })() as GoogleRedirectError;
    expect(other.reason).toBe("error");
    for (const [text, reason] of [
      ["", "empty"],
      ["   ", "empty"],
      ["?state=s", "no-code"],
      ["http://127.0.0.1:53682/", "no-code"],
      ["this is not a code", "no-code"],
      ["a=b&c=d", "no-code"],
    ] as const) {
      try {
        parseGoogleRedirect(text);
        throw new Error("should have thrown");
      } catch (e) {
        expect(e).toBeInstanceOf(GoogleRedirectError);
        expect((e as GoogleRedirectError).reason).toBe(reason);
        // The message never repeats what was pasted.
        if (text.trim()) expect((e as Error).message).not.toContain(text.trim());
      }
    }
  });
});

describe("exchanging the code", () => {
  const ok = (extra: Record<string, unknown> = {}) => ({ status: 200, body: { access_token: ACCESS, refresh_token: REFRESH, scope: ALL_SCOPES, expires_in: 3599, token_type: "Bearer", ...extra } });
  const input = { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, code: CODE, verifier: VERIFIER };

  it("sends the code with the PKCE verifier and the redirect, and keeps only the refresh token", async () => {
    const { fetch, calls } = routeFetch({ method: "POST", url: "oauth2.googleapis.com/token", reply: ok() });
    const out = await exchangeGoogleCode(fetch, input);
    expect(out).toEqual({ refreshToken: REFRESH, scopes: [...GOOGLE_SCOPES] });
    const sent = new URLSearchParams(calls[0]!.body);
    expect(Object.fromEntries(sent)).toEqual({ grant_type: "authorization_code", client_id: CLIENT_ID, client_secret: CLIENT_SECRET, code: CODE, code_verifier: VERIFIER, redirect_uri: GOOGLE_REDIRECT_URI });
    expect(calls[0]!.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    // The code never goes into the address of the call.
    expect(calls[0]!.url).toBe("https://oauth2.googleapis.com/token");
    expect(JSON.stringify(out)).not.toContain(ACCESS);
  });

  it("says what is wrong for each refusal, never repeating a secret", async () => {
    const refused = (error: string) => routeFetch({ method: "POST", url: "oauth2.googleapis.com/token", reply: { status: 400, body: { error, error_description: `echo ${CLIENT_SECRET} ${CODE} ${VERIFIER}` } } }).fetch;
    const cases: [string, string][] = [
      ["invalid_grant", "Code oder das Refresh-Token ab"],
      ["invalid_client", "Client-ID oder das Client-Secret ab"],
      ["unauthorized_client", "Client-ID oder das Client-Secret ab"],
      ["redirect_uri_mismatch", "Desktop-App"],
    ];
    for (const [error, sentence] of cases) {
      const err = (await exchangeGoogleCode(refused(error), input).catch((e: unknown) => e)) as ProviderError;
      expect(err).toBeInstanceOf(ProviderError);
      expect(err.status).toBe(400);
      expect(err.message).toContain(sentence);
      expectNoSecret(err.message);
    }
    // An error it has no sentence for: the call's own message, cleaned of the secrets.
    const other = (await exchangeGoogleCode(refused("invalid_scope"), input).catch((e: unknown) => e)) as ProviderError;
    expect(other.message).toContain("invalid_scope");
    expectNoSecret(other.message);
  });

  it("refuses an answer that is not a token, a missing refresh token and a missing scope", async () => {
    const route = (reply: { status?: number; body?: unknown }) => routeFetch({ method: "POST", url: "oauth2.googleapis.com/token", reply }).fetch;
    const unexpected = (await exchangeGoogleCode(route({ body: ["x"] }), input).catch((e: unknown) => e)) as ProviderError;
    expect(unexpected.message).toContain("Unerwartete Antwort");
    const noAccess = (await exchangeGoogleCode(route({ body: { refresh_token: REFRESH } }), input).catch((e: unknown) => e)) as ProviderError;
    expect(noAccess.message).toContain("Unerwartete Antwort");
    const noRefresh = (await exchangeGoogleCode(route(ok({ refresh_token: undefined })), input).catch((e: unknown) => e)) as ProviderError;
    expect(noRefresh.message).toContain("kein Refresh-Token");
    const emptyRefresh = (await exchangeGoogleCode(route(ok({ refresh_token: "" })), input).catch((e: unknown) => e)) as ProviderError;
    expect(emptyRefresh.message).toContain("kein Refresh-Token");
    const oneScope = (await exchangeGoogleCode(route(ok({ scope: GOOGLE_SCOPES[0] })), input).catch((e: unknown) => e)) as ProviderError;
    expect(oneScope.message).toContain("es fehlen androidpublisher");
    const noScope = (await exchangeGoogleCode(route(ok({ scope: undefined })), input).catch((e: unknown) => e)) as ProviderError;
    expect(noScope.message).toContain("cloud-platform, androidpublisher");
    for (const e of [unexpected, noAccess, noRefresh, emptyRefresh, oneScope, noScope]) expectNoSecret(e.message);
  });

  it("lists the scopes a token lacks", () => {
    expect(missingGoogleScopes([])).toEqual([...GOOGLE_SCOPES]);
    expect(missingGoogleScopes([...GOOGLE_SCOPES])).toEqual([]);
  });
});

describe("a session from the refresh token", () => {
  const mint = (body: unknown = { access_token: ACCESS, scope: ALL_SCOPES, expires_in: 3599 }, status = 200) => routeFetch({ method: "POST", url: "oauth2.googleapis.com/token", reply: { status, body } });

  it("mints an access token for this run and lists every secret to hide", async () => {
    const { fetch, calls } = mint();
    const session = await openGoogleSession({ fetch, connections: store() });
    expect(session).toEqual({ accessToken: ACCESS, scopes: [...GOOGLE_SCOPES], secrets: [CLIENT_SECRET, REFRESH, ACCESS] });
    expect(Object.fromEntries(new URLSearchParams(calls[0]!.body))).toEqual({ grant_type: "refresh_token", client_id: CLIENT_ID, client_secret: CLIENT_SECRET, refresh_token: REFRESH });
  });

  it("treats an answer without scope text as no scopes", async () => {
    const { fetch } = mint({ access_token: ACCESS });
    expect((await openGoogleSession({ fetch, connections: store() })).scopes).toEqual([]);
  });

  it("fails clearly when the refresh token is gone, and never repeats a secret", async () => {
    const { fetch } = mint({ error: "invalid_grant", error_description: `Token has been expired or revoked ${REFRESH}` }, 400);
    const err = (await openGoogleSession({ fetch, connections: store() }).catch((e: unknown) => e)) as ProviderError;
    expect(err.message).toContain("neu herstellen");
    expectNoSecret(err.message);
  });

  it("passes a missing connection on as NotConnectedError", async () => {
    await expect(openGoogleSession({ fetch: mint().fetch, connections: store(null) })).rejects.toBeInstanceOf(NotConnectedError);
  });

  it("calls an API with the access token as bearer and cleans an error of every secret of the session", async () => {
    const { fetch, calls } = routeFetch(
      { method: "GET", url: "/ok", reply: { body: { fine: true } } },
      { method: "POST", url: "/bad", reply: { status: 500, body: { message: `leak ${CLIENT_SECRET} ${REFRESH} ${ACCESS}` } } },
    );
    const session = { accessToken: ACCESS, scopes: [], secrets: [CLIENT_SECRET, REFRESH, ACCESS] };
    expect(await googleApi("t", { fetch }, session, "GET", "https://example.test/ok")).toEqual({ fine: true });
    expect(calls[0]!.headers["Authorization"]).toBe(`Bearer ${ACCESS}`);
    expect(calls[0]!.body).toBeUndefined();
    const err = (await googleApi("t", { fetch }, session, "POST", "https://example.test/bad", { a: 1 }).catch((e: unknown) => e)) as ProviderError;
    expect(calls[1]!.body).toBe('{"a":1}');
    expect(err.message).toContain("HTTP 500");
    expectNoSecret(err.message);
  });
});

describe("token info", () => {
  it("reads the scopes and the remaining lifetime, with the token in the body and not in the address", async () => {
    const { fetch, calls } = routeFetch({ method: "POST", url: "oauth2.googleapis.com/tokeninfo", reply: { body: { scope: ALL_SCOPES, expires_in: "3000" } } });
    expect(await googleTokenInfo(fetch, ACCESS, [ACCESS])).toEqual({ scopes: [...GOOGLE_SCOPES], expiresIn: 3000 });
    expect(calls[0]!.url).toBe("https://oauth2.googleapis.com/tokeninfo");
    expect(calls[0]!.url).not.toContain(ACCESS);
    expect(new URLSearchParams(calls[0]!.body).get("access_token")).toBe(ACCESS);
  });

  it("copes with a missing lifetime and refuses an answer that is no object", async () => {
    const noExpiry = routeFetch({ method: "POST", url: "tokeninfo", reply: { body: { scope: "a" } } });
    expect(await googleTokenInfo(noExpiry.fetch, ACCESS, [ACCESS])).toEqual({ scopes: ["a"], expiresIn: null });
    const odd = routeFetch({ method: "POST", url: "tokeninfo", reply: { body: "[1]" } });
    const err = (await googleTokenInfo(odd.fetch, ACCESS, [ACCESS]).catch((e: unknown) => e)) as ProviderError;
    expect(err.message).toContain("Unerwartete Antwort");
  });
});
