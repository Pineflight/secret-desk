import { screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RecipeSignInFlow } from "@/components/RecipeSignIn";
import type { RecipeSignInSubject } from "@/lib/facade";
import { fakePortal } from "./helpers/portal";
import { renderApp } from "./helpers/render";
import { pickOption } from "./helpers/select";
import { runState } from "./helpers/run";

/** A recipe whose sign-in happens in the browser window (login.checkUrl, no login.form). */
const checkOnly = (over: Partial<RecipeSignInSubject> = {}): RecipeSignInSubject => ({
  id: "apple-push-key",
  available: true,
  methods: [],
  passwordless: false,
  hosts: [],
  form: false,
  message: "Bei Apple anmelden, bis das Entwicklerkonto geladen ist.",
  ...over,
});
const SIGN_IN = "recipes/apple-push-key/sign-in";
const CHECK = "POST recipes/apple-push-key/check";
const flow = (props: Partial<Parameters<typeof RecipeSignInFlow>[0]> = {}) => (
  <RecipeSignInFlow subject={checkOnly()} name="Apple Developer" onChanged={() => {}} onDone={() => {}} {...props} />
);

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => vi.useRealTimers());

describe("RecipeSignInFlow for a recipe with a guided sign-in", () => {
  it("shows the email and password form", () => {
    fakePortal({ [`GET ${SIGN_IN}/state`]: { status: 404, body: {} } });
    renderApp(flow({ subject: checkOnly({ id: "apple-push-key", form: true, message: null, hosts: [] }) }));
    expect(screen.getByLabelText("E-Mail bei Apple Developer")).toBeInTheDocument();
    expect(screen.getByLabelText("Passwort bei Apple Developer")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Anmeldung prüfen" })).toBeNull();
  });

  it("shows the server's no-form refusal in the interface language, not the server text", async () => {
    const portal = fakePortal({
      [`GET ${SIGN_IN}/state`]: { status: 404, body: {} },
      [`POST ${SIGN_IN}`]: { status: 409, body: { error: "The recipe apple-push-key has no guided sign-in.", code: "no-sign-in-form" } },
    });
    const { user } = renderApp(flow({ subject: checkOnly({ form: true, message: null, hosts: [] }) }));
    await user.type(screen.getByLabelText("E-Mail bei Apple Developer"), "me@example.test");
    await user.type(screen.getByLabelText("Passwort bei Apple Developer"), "password-for-tests");
    await user.click(screen.getByRole("button", { name: "Anmelden" }));
    await waitFor(() => expect(portal.callsTo("POST", SIGN_IN)).toHaveLength(1));
    expect(await screen.findByText(/Dieses Rezept hat keine Anmeldung in secret-desk/)).toBeInTheDocument();
    expect(screen.queryByText(/has no guided sign-in/)).toBeNull();
  });

  it("keeps the server's own text for every other error", async () => {
    const portal = fakePortal({
      [`GET ${SIGN_IN}/state`]: { status: 404, body: {} },
      [`POST ${SIGN_IN}`]: { status: 409, body: { error: "a run is already going" } },
    });
    const { user } = renderApp(flow({ subject: checkOnly({ form: true, message: null, hosts: [] }) }));
    await user.type(screen.getByLabelText("E-Mail bei Apple Developer"), "me@example.test");
    await user.type(screen.getByLabelText("Passwort bei Apple Developer"), "password-for-tests");
    await user.click(screen.getByRole("button", { name: "Anmelden" }));
    await waitFor(() => expect(portal.callsTo("POST", SIGN_IN)).toHaveLength(1));
    expect(await screen.findByText("a run is already going")).toBeInTheDocument();
  });
});

describe("RecipeSignInFlow for a recipe without a guided sign-in", () => {
  it("shows the recipe's message and the check button, and no password field", () => {
    fakePortal({ [`GET ${SIGN_IN}/state`]: { status: 404, body: {} } });
    renderApp(flow());
    expect(screen.getByText("Bei Apple anmelden, bis das Entwicklerkonto geladen ist.")).toBeInTheDocument();
    expect(screen.getByText(/meldest du dich im Browser selbst an/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Anmeldung prüfen" })).toBeEnabled();
    expect(screen.queryByLabelText("Passwort bei Apple Developer")).toBeNull();
    expect(screen.queryByLabelText("E-Mail bei Apple Developer")).toBeNull();
    expect(screen.queryByRole("button", { name: "Anmelden" })).toBeNull();
  });

  it("leaves out the message when the recipe has none", () => {
    fakePortal({ [`GET ${SIGN_IN}/state`]: { status: 404, body: {} } });
    renderApp(flow({ subject: checkOnly({ message: null }) }));
    expect(screen.queryByText("Bei Apple anmelden, bis das Entwicklerkonto geladen ist.")).toBeNull();
    expect(screen.getByRole("button", { name: "Anmeldung prüfen" })).toBeEnabled();
  });

  it("checks the browser session and reports a signed-in browser", async () => {
    const portal = fakePortal({
      [`GET ${SIGN_IN}/state`]: { status: 404, body: {} },
      [CHECK]: { status: 200, body: { signedIn: true, checkedAt: "2026-11-30T08:00:00Z" } },
    });
    const onChanged = vi.fn();
    const { user } = renderApp(flow({ onChanged }));
    await user.click(screen.getByRole("button", { name: "Anmeldung prüfen" }));
    await waitFor(() => expect(portal.callsTo("POST", `recipes/apple-push-key/check`)).toHaveLength(1));
    expect(portal.callsTo("POST", `recipes/apple-push-key/check`)[0]?.body).toBeUndefined();
    expect(await screen.findByText(/Im Browser bist du bei Apple Developer angemeldet/)).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Fertig" })).toBeInTheDocument();
  });

  it("reports a browser without a sign-in and keeps the check available", async () => {
    fakePortal({
      [`GET ${SIGN_IN}/state`]: { status: 404, body: {} },
      [CHECK]: { status: 200, body: { signedIn: false, checkedAt: "2026-11-30T08:00:00Z" } },
    });
    const { user } = renderApp(flow());
    await user.click(screen.getByRole("button", { name: "Anmeldung prüfen" }));
    expect(await screen.findByText(/Im Browser ist bei Apple Developer keine Anmeldung zu sehen/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Fertig" })).toBeNull();
    expect(screen.getByRole("button", { name: "Anmeldung prüfen" })).toBeEnabled();
  });

  it("explains a check that could not be made", async () => {
    fakePortal({
      [`GET ${SIGN_IN}/state`]: { status: 404, body: {} },
      [CHECK]: { status: 200, body: { signedIn: false, checkedAt: "2026-11-30T08:00:00Z", failure: { code: "unknown-code-for-tests", message: "Die Pruefung war nicht moeglich.", messageEn: "The check was not possible." } } },
    });
    const { user } = renderApp(flow());
    await user.click(screen.getByRole("button", { name: "Anmeldung prüfen" }));
    expect(await screen.findByText("Die Pruefung war nicht moeglich.")).toBeInTheDocument();
  });

  it("shows a failed check request as an error", async () => {
    fakePortal({
      [`GET ${SIGN_IN}/state`]: { status: 404, body: {} },
      [CHECK]: { status: 500, body: { error: "The browser is not reachable." } },
    });
    const { user } = renderApp(flow());
    await user.click(screen.getByRole("button", { name: "Anmeldung prüfen" }));
    expect(await screen.findByText("The browser is not reachable.")).toBeInTheDocument();
  });

  it("names the portal to check when the recipe has several, and waits for the choice", async () => {
    const portal = fakePortal({
      [`GET ${SIGN_IN}/state`]: { status: 404, body: {} },
      [CHECK]: { status: 200, body: { signedIn: true, checkedAt: "2026-11-30T08:00:00Z" } },
    });
    const hosts = [{ value: "live", host: "live.example.test" }, { value: "test", host: "test.example.test" }];
    const { user } = renderApp(flow({ subject: checkOnly({ hosts }) }));
    const check = screen.getByRole("button", { name: "Anmeldung prüfen" });
    expect(check).toBeDisabled();
    await pickOption(user, "Portal", "test (test.example.test)");
    expect(check).toBeEnabled();
    await user.click(check);
    await waitFor(() => expect(portal.callsTo("POST", "recipes/apple-push-key/check")).toHaveLength(1));
    expect(portal.callsTo("POST", "recipes/apple-push-key/check")[0]?.body).toEqual({ host: "test" });
  });

  it("disables the check when browser automation is off", () => {
    fakePortal({ [`GET ${SIGN_IN}/state`]: { status: 404, body: {} } });
    renderApp(flow({ subject: checkOnly({ available: false }) }));
    expect(screen.getByText(/Nicht verfügbar: Die Browser-Automatisierung ist aus/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Anmeldung prüfen" })).toBeDisabled();
  });
});
