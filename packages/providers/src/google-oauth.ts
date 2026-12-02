import type { ConnectionStoreCore, SecretValue } from "@secret-desk/core/portable";
import { callJson, JSON_HEADERS, ProviderError } from "./http.js";
import { isRecord } from "./checks.js";

/**
 * The Google connection (SD-142): OAuth 2.0 for installed applications with an OAuth client the owner created, signed in once by
 * the owner in their own browser. The credential kept in the connection `google` is ONE JSON text with the client id, the client
 * secret and the refresh token; it lives in the same session memory or encrypted vault as every other connection token and is
 * never written to the configuration, the inventory, a log or an error message. Access tokens are minted from the refresh token
 * for one run and are never stored.
 *
 * Why the authorization-code flow with a loopback redirect: the OAuth 2.0 flow for limited-input devices does not allow the Cloud
 * Platform and Play Developer scopes. The portal shows the consent URL, the owner signs in at Google and lands on
 * `http://127.0.0.1:<port>/?code=...` (nothing listens there, the page does not load), and pastes that address (or only the
 * code) back. The code is exchanged here, on the server, with a PKCE verifier (S256) that never left the server.
 */

const NAME = "google";
/** Connection id of the Google integration. */
export const GOOGLE_CONNECTION = "google";
/** The two scopes the Google integration asks for: the Cloud APIs (Service Usage, IAM) and the Play Developer API. */
export const GOOGLE_SCOPES: readonly string[] = ["https://www.googleapis.com/auth/cloud-platform", "https://www.googleapis.com/auth/androidpublisher"];
export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_TOKENINFO_URL = "https://oauth2.googleapis.com/tokeninfo";
/**
 * The redirect address of the installed-app flow. A client of the type "Desktop app" accepts any loopback port without
 * registering it. Nothing listens on it: the browser shows an error page, and its address bar holds the code.
 */
export const GOOGLE_REDIRECT_URI = "http://127.0.0.1:53682";

/** The credential of the connection `google`. All three parts are secret. */
export interface GoogleCredential {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

const CLIENT_ID = /^[0-9]+-[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/;

/** True for an OAuth client id as Google writes it (`<number>-<random>.apps.googleusercontent.com`). */
export const isGoogleClientId = (value: string): boolean => CLIENT_ID.test(value.trim());

export const serializeGoogleCredential = (c: GoogleCredential): string => JSON.stringify({ clientId: c.clientId, clientSecret: c.clientSecret, refreshToken: c.refreshToken });

/** The credential in a connection value, or undefined when the text is not the JSON of all three parts. Never throws. */
export function parseGoogleCredential(raw: string): GoogleCredential | undefined {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(json)) return undefined;
  const { clientId, clientSecret, refreshToken } = json;
  if (typeof clientId !== "string" || !isGoogleClientId(clientId)) return undefined;
  if (typeof clientSecret !== "string" || clientSecret.trim() === "" || /\s/.test(clientSecret)) return undefined;
  if (typeof refreshToken !== "string" || refreshToken.trim() === "" || /\s/.test(refreshToken)) return undefined;
  return { clientId: clientId.trim(), clientSecret, refreshToken };
}

/** The reason a value for the connection `google` is refused, or undefined. Names no part of the value. */
export const googleCredentialProblem = (raw: string): string | undefined =>
  parseGoogleCredential(raw) ? undefined : "Das ist kein Google-Zugang (erwartet: JSON mit clientId, clientSecret und refreshToken). Besser ueber \"Mit Google anmelden\" im Dialog verbinden.";

// ---------------------------------------------------------------------------
// The authorization request: state, PKCE, the consent URL
// ---------------------------------------------------------------------------

const base64Url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

/** Random bytes from the platform's secure source (injectable for tests). */
export type RandomBytes = (length: number) => Uint8Array;
const platformRandom: RandomBytes = (length) => crypto.getRandomValues(new Uint8Array(length));

/** An unguessable state value (32 random bytes, Base64URL). */
export const newGoogleState = (random: RandomBytes = platformRandom): string => base64Url(random(32));

export interface Pkce {
  /** Secret half: stays on the server until the code is exchanged. 43 characters of the unreserved alphabet. */
  verifier: string;
  /** `BASE64URL(SHA-256(verifier))`, the S256 method of RFC 7636. */
  challenge: string;
}

/** A PKCE pair for one authorization (RFC 7636, method S256). */
export async function newPkce(random: RandomBytes = platformRandom): Promise<Pkce> {
  const verifier = base64Url(random(32));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: base64Url(new Uint8Array(digest)) };
}

/**
 * The address the owner opens at Google. `access_type=offline` and `prompt=consent` make Google hand out a refresh token every time
 * (without them a second consent returns none).
 */
export function googleAuthorizationUrl(input: { clientId: string; state: string; challenge: string }): string {
  const q = new URLSearchParams({
    client_id: input.clientId,
    redirect_uri: GOOGLE_REDIRECT_URI,
    response_type: "code",
    scope: GOOGLE_SCOPES.join(" "),
    state: input.state,
    code_challenge: input.challenge,
    code_challenge_method: "S256",
    access_type: "offline",
    prompt: "consent",
  });
  return `${GOOGLE_AUTH_URL}?${q.toString()}`;
}

// ---------------------------------------------------------------------------
// What the owner pastes back
// ---------------------------------------------------------------------------

/** Why pasted text cannot be used. `denied`: the owner refused at Google. */
export type GoogleRedirectProblem = "empty" | "denied" | "no-code" | "error";

export class GoogleRedirectError extends Error {
  constructor(
    readonly reason: GoogleRedirectProblem,
    message: string,
  ) {
    super(message);
    this.name = "GoogleRedirectError";
  }
}

export interface ParsedRedirect {
  code: string;
  /** Absent when only the code was pasted. */
  state: string | null;
}

const decode = (v: string): string => {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
};

/**
 * Takes what the owner pasted after the sign-in: the whole address of the page that did not load
 * (`http://127.0.0.1:53682/?state=...&code=...`), its query part, or only the code (`4/0A...`, also as copied in URL-encoded
 * form `4%2F0A...`). Never throws anything else than `GoogleRedirectError`, and no message repeats the pasted text.
 */
export function parseGoogleRedirect(pasted: string): ParsedRedirect {
  const text = pasted.trim();
  if (text === "") throw new GoogleRedirectError("empty", "Nichts eingefuegt: die Adresse der Seite nach der Anmeldung oder der Code fehlt.");
  let query: string | undefined;
  const mark = text.indexOf("?");
  if (mark >= 0) query = text.slice(mark + 1).split("#")[0]!;
  else if (/^(code|state|error)=/.test(text)) query = text;
  if (query === undefined) {
    // Only the code: it has no whitespace and no `=`, and it is not an address (an address without a code in it is no code).
    if (/[\s=&]/.test(text) || /^([a-z][a-z0-9+.-]*:\/\/|127\.0\.0\.1|localhost)/i.test(text)) throw new GoogleRedirectError("no-code", "Das ist weder die Adresse der Seite nach der Anmeldung noch ein Code.");
    return { code: decode(text), state: null };
  }
  const params = new URLSearchParams(query);
  if (params.get("error")) {
    const denied = params.get("error") === "access_denied";
    throw new GoogleRedirectError(denied ? "denied" : "error", denied ? "Die Anmeldung wurde bei Google abgelehnt." : "Google hat die Anmeldung mit einem Fehler beendet.");
  }
  const code = params.get("code");
  if (!code) throw new GoogleRedirectError("no-code", "In der eingefuegten Adresse steht kein Code (code=...).");
  return { code, state: params.get("state") };
}

// ---------------------------------------------------------------------------
// Token endpoint
// ---------------------------------------------------------------------------

type FetchFn = typeof fetch;

const FORM_HEADERS = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };

/** Message of a refused token request. Google's `error` code is a fixed word (never a value) and picks the sentence. */
function tokenProblem(err: ProviderError): ProviderError {
  const code = /\b(invalid_grant|invalid_client|invalid_request|unauthorized_client|redirect_uri_mismatch)\b/.exec(err.message)?.[1];
  if (code === "invalid_grant") return new ProviderError(NAME, err.status, "Google lehnt den Code oder das Refresh-Token ab (abgelaufen, widerrufen oder schon benutzt). Die Verbindung google neu herstellen.");
  if (code === "invalid_client" || code === "unauthorized_client") return new ProviderError(NAME, err.status, "Google lehnt die Client-ID oder das Client-Secret ab. Beides im OAuth-Client der Cloud-Konsole pruefen.");
  if (code === "redirect_uri_mismatch") return new ProviderError(NAME, err.status, "Der OAuth-Client erlaubt diese Weiterleitung nicht: Er muss vom Typ Desktop-App sein.");
  // Any other answer: the message was already cleaned of every secret by the call.
  return err;
}

async function tokenRequest(fetchFn: FetchFn, form: Record<string, string>, secrets: string[]): Promise<Record<string, unknown>> {
  try {
    const json = await callJson<unknown>(NAME, fetchFn, GOOGLE_TOKEN_URL, { method: "POST", headers: FORM_HEADERS, body: new URLSearchParams(form).toString() }, secrets);
    if (!isRecord(json) || typeof json["access_token"] !== "string") throw new ProviderError(NAME, null, "Unerwartete Antwort des Anbieters");
    return json;
  } catch (err) {
    // `callJson` throws nothing but `ProviderError`; the one thrown above for a bad answer passes through unchanged.
    throw tokenProblem(err as ProviderError);
  }
}

const scopesOf = (json: Record<string, unknown>): string[] => (typeof json["scope"] === "string" ? json["scope"].split(/\s+/).filter(Boolean) : []);

/** The scopes this integration needs that a token lacks. */
export const missingGoogleScopes = (granted: readonly string[]): string[] => GOOGLE_SCOPES.filter((s) => !granted.includes(s));

/**
 * Exchanges the code of the consent screen for the refresh token (server side, with the PKCE verifier). The three inputs are secret
 * and are redacted from every error. Refuses a token that lacks one of the two scopes (the consent screen lets the owner untick them).
 */
export async function exchangeGoogleCode(fetchFn: FetchFn, input: { clientId: string; clientSecret: string; code: string; verifier: string }): Promise<{ refreshToken: string; scopes: string[] }> {
  const secrets = [input.clientSecret, input.code, input.verifier];
  const json = await tokenRequest(
    fetchFn,
    { grant_type: "authorization_code", client_id: input.clientId, client_secret: input.clientSecret, code: input.code, code_verifier: input.verifier, redirect_uri: GOOGLE_REDIRECT_URI },
    secrets,
  );
  const scopes = scopesOf(json);
  const refreshToken = json["refresh_token"];
  // The access token of this exchange is not kept: only the refresh token is.
  if (typeof refreshToken !== "string" || refreshToken === "") throw new ProviderError(NAME, null, "Google hat kein Refresh-Token geliefert. Die App unter Berechtigungen des Google-Kontos entfernen und neu anmelden.");
  const missing = missingGoogleScopes(scopes);
  if (missing.length > 0) throw new ProviderError(NAME, null, `Nicht alle Rechte wurden erteilt (es fehlen ${missing.map((s) => s.split("/").pop()).join(", ")}). Beim Anmelden alle Haken setzen.`);
  return { refreshToken, scopes };
}

/** A session at Google for one run: the access token minted from the refresh token, and every value an error must not repeat. */
export interface GoogleSession {
  accessToken: string;
  scopes: string[];
  /** Client secret, refresh token and access token: pass them as `secrets` to every call. */
  secrets: string[];
}

interface Ctx {
  fetch: FetchFn;
  connections: ConnectionStoreCore;
}

/** The stored credential of the connection `google`. A missing connection throws `NotConnectedError` (not caught here). */
export async function readGoogleCredential(ctx: Pick<Ctx, "connections">): Promise<GoogleCredential> {
  const token: SecretValue = await ctx.connections.token(GOOGLE_CONNECTION);
  const credential = parseGoogleCredential(token.reveal());
  if (!credential) throw new ProviderError(NAME, null, "Die Verbindung google enthaelt keinen gueltigen Zugang. Sie neu herstellen.");
  return credential;
}

/** Mints an access token from the refresh token of the connection `google`. */
export async function openGoogleSession(ctx: Ctx): Promise<GoogleSession> {
  const credential = await readGoogleCredential(ctx);
  const base = [credential.clientSecret, credential.refreshToken];
  const json = await tokenRequest(ctx.fetch, { grant_type: "refresh_token", client_id: credential.clientId, client_secret: credential.clientSecret, refresh_token: credential.refreshToken }, base);
  const accessToken = json["access_token"] as string;
  return { accessToken, scopes: scopesOf(json), secrets: [...base, accessToken] };
}

/** A JSON call to a Google API with the session's access token. Errors are cleaned of every secret of the session. */
export function googleApi<T = unknown>(provider: string, ctx: Pick<Ctx, "fetch">, session: GoogleSession, method: string, url: string, body?: unknown): Promise<T | undefined> {
  return callJson<T>(provider, ctx.fetch, url, { method, headers: { Authorization: `Bearer ${session.accessToken}`, ...JSON_HEADERS, Accept: "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, session.secrets);
}

/** What Google says about an access token: its scopes and lifetime. Read-only (`POST tokeninfo`, the token goes in the body, not in the address). */
export async function googleTokenInfo(fetchFn: FetchFn, accessToken: string, secrets: string[]): Promise<{ scopes: string[]; expiresIn: number | null }> {
  const json = await callJson<unknown>(NAME, fetchFn, GOOGLE_TOKENINFO_URL, { method: "POST", headers: FORM_HEADERS, body: new URLSearchParams({ access_token: accessToken }).toString() }, secrets);
  if (!isRecord(json)) throw new ProviderError(NAME, null, "Unerwartete Antwort des Anbieters");
  const expires = Number(json["expires_in"]);
  return { scopes: scopesOf(json), expiresIn: Number.isFinite(expires) ? expires : null };
}
