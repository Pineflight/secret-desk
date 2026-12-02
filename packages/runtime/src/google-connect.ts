import { InventoryError, SecretValue, type ConnectionStatus } from "@secret-desk/core/portable";
import { GOOGLE_CONNECTION, GOOGLE_REDIRECT_URI, type GoogleRedirectError, exchangeGoogleCode, googleAuthorizationUrl, isGoogleClientId, newGoogleState, newPkce, parseGoogleRedirect, serializeGoogleCredential } from "@secret-desk/providers/portable";
import { GOOGLE_CONNECT_WINDOW_MS } from "./instance-state.js";
import type { RuntimeCore } from "./runtime-core.js";

/**
 * Connecting Google in the portal (SD-142), two steps:
 *
 *  1. `startGoogleConnect`: the owner gives the client id and the client secret of the OAuth client they created in the Cloud console.
 *     The portal answers with the consent address (PKCE S256, state, both scopes). The client secret and the PKCE verifier stay in the
 *     memory of this runtime for ten minutes; nothing is stored yet.
 *  2. `finishGoogleConnect`: the owner signed in at Google in their own browser, landed on a page that did not load
 *     (`http://127.0.0.1:53682/?code=...`) and pastes that address (or only the code). The state is checked, the code is exchanged on
 *     the server, and only then the credential (client id, client secret, refresh token) is kept: in the session memory or, when asked,
 *     in the encrypted vault, like every other connection token.
 *
 * Nothing here logs, returns or throws a value: answers hold the consent address (public) and the connection status (never a token).
 */

const NO_FLOW = "Es laeuft keine Google-Anmeldung (mehr). Den Anmeldelink neu erzeugen.";

export interface GoogleConnectStart {
  /** The address the owner opens at Google (contains the client id and the state, no secret). */
  authUrl: string;
  /** The address Google redirects to; it does not load, and the owner copies what the browser shows. */
  redirectUri: string;
  /** ISO time after which the flow is gone. */
  expiresAt: string;
}

const text = (body: Record<string, unknown>, key: string): string => {
  const v = body[key];
  return typeof v === "string" ? v.trim() : "";
};

/** Starts a Google sign-in: validates the client, remembers the secrets in memory and returns the consent address. */
export async function startGoogleConnect(rt: Pick<RuntimeCore, "instance" | "now">, body: Record<string, unknown>): Promise<GoogleConnectStart> {
  const clientId = text(body, "clientId");
  const clientSecret = text(body, "clientSecret");
  if (!isGoogleClientId(clientId)) throw new InventoryError("Die Client-ID sieht nicht richtig aus. Sie endet auf .apps.googleusercontent.com und steht im OAuth-Client der Cloud-Konsole.");
  if (clientSecret === "" || /\s/.test(clientSecret)) throw new InventoryError("Das Client-Secret fehlt oder enthaelt Leerzeichen.");
  const state = newGoogleState();
  const pkce = await newPkce();
  const deadline = rt.now().getTime() + GOOGLE_CONNECT_WINDOW_MS;
  // A new link replaces an earlier one: only the last link can be completed.
  rt.instance.googleConnect = { state, verifier: new SecretValue(pkce.verifier), clientId, clientSecret: new SecretValue(clientSecret), deadline };
  return { authUrl: googleAuthorizationUrl({ clientId, state, challenge: pkce.challenge }), redirectUri: GOOGLE_REDIRECT_URI, expiresAt: new Date(deadline).toISOString() };
}

/** Drops a started sign-in (the owner closed the dialog). */
export function cancelGoogleConnect(rt: Pick<RuntimeCore, "instance">): void {
  rt.instance.googleConnect = null;
}

/** Whether a started sign-in is waiting (an expired one is removed and counts as absent). */
export function googleConnectPending(rt: Pick<RuntimeCore, "instance" | "now">): boolean {
  const flow = rt.instance.googleConnect;
  if (flow && flow.deadline <= rt.now().getTime()) rt.instance.googleConnect = null;
  return rt.instance.googleConnect !== null;
}

export interface GoogleConnectFinish {
  /** What the owner pasted: the whole address, its query part or only the code. */
  pasted: string;
  /** Day until which the connection is valid (YYYY-MM-DD) or null for no expiry; checked by the caller. */
  expires: string | null;
  /** Keep the credential in the encrypted vault instead of the session memory. */
  remember: boolean;
}

/** Completes the sign-in: checks the state, exchanges the code, stores the credential and returns the status of the connection. */
export async function finishGoogleConnect(rt: Pick<RuntimeCore, "instance" | "now" | "fetch" | "connections">, input: GoogleConnectFinish): Promise<ConnectionStatus> {
  if (!googleConnectPending(rt)) throw new InventoryError(NO_FLOW);
  const flow = rt.instance.googleConnect!;
  let parsed;
  try {
    parsed = parseGoogleRedirect(input.pasted);
  } catch (err) {
    // A refusal or an error at Google ends the flow; an unusable paste can be repeated.
    const reason = (err as GoogleRedirectError).reason;
    if (reason === "denied" || reason === "error") rt.instance.googleConnect = null;
    throw new InventoryError((err as Error).message);
  }
  // The state is the one of this flow, or the paste is not the answer to the link the portal made. The flow stays: the right address can still be pasted.
  if (parsed.state !== null && parsed.state !== flow.state) throw new InventoryError("Die eingefuegte Adresse gehoert nicht zu diesem Anmeldelink (state stimmt nicht). Den Anmeldelink dieses Dialogs oeffnen und dessen Adresse einfuegen.");
  // Before the code is spent: a vault that is off must not cost the owner the code.
  if (input.remember && !rt.connections.vault) throw new InventoryError("Der Tresor ist ausgeschaltet (vault.enabled in der Konfiguration).");
  // A code is good for one exchange: whatever the answer is, the flow ends here.
  rt.instance.googleConnect = null;
  const { refreshToken } = await exchangeGoogleCode(rt.fetch, { clientId: flow.clientId, clientSecret: flow.clientSecret.reveal(), code: parsed.code, verifier: flow.verifier.reveal() });
  const credential = serializeGoogleCredential({ clientId: flow.clientId, clientSecret: flow.clientSecret.reveal(), refreshToken });
  if (input.remember) {
    await rt.connections.vault!.set(GOOGLE_CONNECTION, credential, input.expires);
    rt.connections.session.delete(GOOGLE_CONNECTION);
  } else {
    rt.connections.session.set(GOOGLE_CONNECTION, credential, input.expires);
  }
  return rt.connections.status(GOOGLE_CONNECTION);
}
