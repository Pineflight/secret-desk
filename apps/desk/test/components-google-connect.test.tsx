import { screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GoogleConnect } from "@/components/GoogleConnect";
import { IntegrationPicker } from "@/components/IntegrationDialogs";
import type { Connection } from "@/lib/connections-shared";
import { fakePortal } from "./helpers/portal";
import { card, key } from "./helpers/cards";
import { renderApp } from "./helpers/render";
import { pickOption } from "./helpers/select";

// Every value is made up. The client secret and the pasted address go to the server once and are wiped from the form.
const CLIENT_ID = "123456789012-abcdefghijklmnop.apps.googleusercontent.com";
const CLIENT_SECRET = "made-up-client-secret-0001";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=s1";
const PASTED = "http://127.0.0.1:53682/?state=s1&code=made-up-code-0004";

const google = (over: Partial<Connection> = {}): Connection => ({
  id: "google",
  connected: false,
  source: "none",
  label: "Google",
  vendor: "google",
  role: "primary",
  description: "Signs in at Google.",
  url: "https://console.cloud.google.com/apis/credentials",
  openUrl: "https://console.cloud.google.com/apis/credentials",
  steps: ["Create the client", "Open the link"],
  permissions: ["https://www.googleapis.com/auth/cloud-platform"],
  canRemember: true,
  ...over,
});

const routes = {
  "POST connections/google/oauth/start": { authUrl: AUTH_URL, redirectUri: "http://127.0.0.1:53682", expiresAt: "2026-12-02T10:10:00.000Z" },
  "POST connections/google/oauth/finish": google({ connected: true }),
  "POST connections/google/oauth/cancel": { ok: true },
  "POST connections/google/check": { id: "google", ok: true, checks: [] },
  "GET connections/google/resources": { connection: "google", connected: true, defaultSpecs: [], defaults: {}, resources: {} },
  "GET resource-map": { kinds: [], entries: [] },
};

beforeEach(() => {
  fakePortal(routes);
});

const type = async (user: ReturnType<typeof renderApp>["user"], label: string, text: string) => user.type(screen.getByLabelText(label), text);

describe("GoogleConnect", () => {
  it("creates the sign-in link, wipes the client secret, then connects with the pasted address", async () => {
    const portal = fakePortal(routes);
    const onChanged = vi.fn();
    const onDone = vi.fn();
    const { user } = renderApp(<GoogleConnect c={google()} onChanged={onChanged} onDone={onDone} />);
    expect(screen.getByText("Create the client")).toBeInTheDocument();
    expect(screen.getByText("https://www.googleapis.com/auth/cloud-platform")).toBeInTheDocument();
    const create = screen.getByRole("button", { name: "Anmeldelink erzeugen" });
    expect(create).toBeDisabled();
    await type(user, "Client-ID", ` ${CLIENT_ID} `);
    await type(user, "Client-Secret", CLIENT_SECRET);
    expect(screen.getByLabelText("Client-Secret")).toHaveAttribute("type", "password");
    expect(screen.getByRole("checkbox", { name: "Verschlüsselt auf diesem Rechner speichern" })).toBeChecked();
    await user.click(create);
    await waitFor(() => expect(portal.callsTo("POST", "connections/google/oauth/start")).toHaveLength(1));
    expect(portal.callsTo("POST", "connections/google/oauth/start")[0]!.body).toEqual({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
    // The link opens in the owner's own browser; the address is not followed by the portal.
    const open = await screen.findByRole("link", { name: /Bei Google anmelden/ });
    expect(open).toHaveAttribute("href", AUTH_URL);
    expect(open).toHaveAttribute("target", "_blank");
    expect(open).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.getByLabelText("Anmeldelink")).toHaveValue(AUTH_URL);
    // A click on the link text selects it all, to copy it by hand.
    await user.click(screen.getByLabelText("Anmeldelink"));
    expect((screen.getByLabelText("Anmeldelink") as HTMLInputElement).selectionEnd).toBe(AUTH_URL.length);
    expect(screen.getByText(/lädt die Seite nicht \(http:\/\/127\.0\.0\.1:53682\)/)).toBeInTheDocument();
    // The secret is not in the page any more.
    expect(document.body.innerHTML).not.toContain(CLIENT_SECRET);
    const connect = screen.getByRole("button", { name: "Verbinden" });
    expect(connect).toBeDisabled();
    await user.type(screen.getByLabelText("Adresse der Seite nach der Anmeldung"), PASTED);
    await user.click(connect);
    await waitFor(() => expect(portal.callsTo("POST", "connections/google/oauth/finish")).toHaveLength(1));
    expect(portal.callsTo("POST", "connections/google/oauth/finish")[0]!.body).toEqual({ pasted: PASTED, remember: true, expires: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    expect(await screen.findByText("Verbunden. Das Portal liest jetzt, was diese Integration hergibt.")).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Verbindung testen" }));
    expect(await screen.findByText("Die Verbindung funktioniert.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Fertig" }));
    expect(onDone).toHaveBeenCalled();
  });

  it("connects for the session with no expiry, and shows no vault option without a vault", async () => {
    const portal = fakePortal(routes);
    const { user } = renderApp(<GoogleConnect c={google({ canRemember: false, vendor: null, steps: [], permissions: [] })} onChanged={() => {}} onDone={() => {}} />);
    expect(screen.queryByRole("checkbox")).toBeNull();
    await pickOption(user, "Gültigkeit der Verbindung", "Läuft nie ab");
    expect(screen.getByText("Ohne Ablauf (nicht empfohlen).")).toBeInTheDocument();
    await type(user, "Client-ID", CLIENT_ID);
    await type(user, "Client-Secret", CLIENT_SECRET);
    await user.click(screen.getByRole("button", { name: "Anmeldelink erzeugen" }));
    await user.type(await screen.findByLabelText("Adresse der Seite nach der Anmeldung"), "4/0Amade-up-code-0004");
    await user.click(screen.getByRole("button", { name: "Verbinden" }));
    await waitFor(() => expect(portal.callsTo("POST", "connections/google/oauth/finish")).toHaveLength(1));
    expect(portal.callsTo("POST", "connections/google/oauth/finish")[0]!.body).toEqual({ pasted: "4/0Amade-up-code-0004", neverExpires: true });
    expect(await screen.findByText("Google ist für diese Sitzung verbunden.")).toBeInTheDocument();
  });

  it("shows what the server says when the link or the connection fails, and starts over", async () => {
    const portal = fakePortal({
      ...routes,
      "POST connections/google/oauth/start": { status: 400, body: { error: "Die Client-ID sieht nicht richtig aus." } },
    });
    const { user, unmount } = renderApp(<GoogleConnect c={google()} onChanged={() => {}} onDone={() => {}} />);
    await type(user, "Client-ID", "nope");
    await type(user, "Client-Secret", CLIENT_SECRET);
    await user.click(screen.getByRole("button", { name: "Anmeldelink erzeugen" }));
    expect(await screen.findByText("Die Client-ID sieht nicht richtig aus.")).toBeInTheDocument();
    expect(portal.callsTo("POST", "connections/google/oauth/start")).toHaveLength(1);
    unmount();

    const second = fakePortal({
      ...routes,
      "POST connections/google/oauth/finish": { status: 400, body: { error: "Es laeuft keine Google-Anmeldung (mehr)." } },
      "POST connections/google/oauth/cancel": { status: 500, body: { error: "boom" } },
    });
    const view = renderApp(<GoogleConnect c={google()} onChanged={() => {}} onDone={() => {}} />);
    await type(view.user, "Client-ID", CLIENT_ID);
    await type(view.user, "Client-Secret", CLIENT_SECRET);
    await view.user.click(screen.getByRole("button", { name: "Anmeldelink erzeugen" }));
    await view.user.type(await screen.findByLabelText("Adresse der Seite nach der Anmeldung"), PASTED);
    await view.user.click(screen.getByRole("button", { name: "Verbinden" }));
    expect(await screen.findByText("Es laeuft keine Google-Anmeldung (mehr).")).toBeInTheDocument();
    // The address that was sent is gone from the field.
    expect(screen.getByLabelText("Adresse der Seite nach der Anmeldung")).toHaveValue("");
    await view.user.click(screen.getByRole("button", { name: "Neu beginnen" }));
    await waitFor(() => expect(second.callsTo("POST", "connections/google/oauth/cancel")).toHaveLength(1));
    expect(await screen.findByRole("button", { name: "Anmeldelink erzeugen" })).toBeInTheDocument();
    expect(screen.getByLabelText("Client-Secret")).toHaveValue("");
  });

  it("opens from the picker for the connection google, in the footer-hosted dialog", async () => {
    const stage = card({ id: "google", label: "Google", category: "other", keys: [key({ id: "google", label: "Google", connected: false, daysLeft: null, expires: undefined, level: null })] });
    renderApp(<IntegrationPicker initial={{ vendor: "google", key: "google" }} cards={[stage]} conns={[google()]} facades={[]} categories={["other"]} signedIn={new Set()} onClose={() => {}} onChanged={() => {}} onNewProvider={() => {}} />);
    expect(await screen.findByRole("button", { name: "Anmeldelink erzeugen" })).toBeInTheDocument();
    expect(screen.getByText(/Du meldest dich einmal bei Google an/)).toBeInTheDocument();
  });
});
