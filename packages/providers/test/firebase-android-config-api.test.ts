import { describe, expect, it, vi } from "vitest";
import { ConnectionStore, ParamsInvalidError, SecretValue, type IssueContext, type VerifyContext } from "@secret-desk/core";
import { GOOGLE_SCOPES, ProviderError, createDefaultRegistry, createFirebaseAndroidConfigApi, firebaseAndroidConfigProviders, serializeGoogleCredential } from "../src/index.js";
import { FIREBASE_ANDROID_CONFIG_PROVIDER, FIREBASE_REQUIRED_API } from "../src/firebase-android-config-api.js";
import { issueCtx, routeFetch, secretEntry, type Call, type Route } from "./helpers.js";

// Every value is made up. No test calls Google: each API call is answered by a fixture.
const CLIENT_SECRET = "made-up-client-secret-0001";
const REFRESH = "made-up-refresh-token-0002";
const ACCESS = "made-up-access-token-0003";
const CONFIG_VALUE = "made-up-config-value-0004";
const OTHER_CONFIG_VALUE = "made-up-config-value-0005";
const PROJECT = "example-project-1";
const APP = "com.example.app";
const OTHER = "com.example.other";
const APP_ID = "1:1234567890:android:abcdef0123456789";
const OTHER_APP_ID = "1:1234567890:android:fedcba9876543210";
const SERVICE_USAGE = "serviceusage.googleapis.com/v1";
const FIREBASE = "firebase.googleapis.com/v1beta1";
const APPS_PATH = `${FIREBASE}/projects/${PROJECT}/androidApps`;
const enc = encodeURIComponent;
const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

/** A google-services.json of the app; the key sits in a field of its own. */
const configFile = (packageName: string, key = CONFIG_VALUE): string =>
  JSON.stringify({ project_info: { project_id: PROJECT }, client: [{ client_info: { mobilesdk_app_id: APP_ID, android_client_info: { package_name: packageName } }, api_key: [{ current_key: key }] }] });
const FILE = configFile(APP);

const ALL_SECRETS = [CLIENT_SECRET, REFRESH, ACCESS, CONFIG_VALUE, OTHER_CONFIG_VALUE];
const expectNoSecret = (text: string): void => {
  for (const s of ALL_SECRETS) expect(text).not.toContain(s);
};

const exact = (path: string): RegExp => new RegExp(`^https://${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
const firstPage = new RegExp(`^https://${APPS_PATH.replace(/\./g, "\\.")}\\?pageSize=100$`);
const configPath = (appId: string): string => `${APPS_PATH}/${enc(appId)}/config`;

const PARAMS = { projectId: PROJECT, packageName: APP };
const sleep = vi.fn(async () => undefined);
const provider = createFirebaseAndroidConfigApi({ sleep });

const store = (): ConnectionStore => {
  const s = new ConnectionStore();
  s.session.set("google", serializeGoogleCredential({ clientId: "123456789012-abcdefghijklmnop.apps.googleusercontent.com", clientSecret: CLIENT_SECRET, refreshToken: REFRESH }));
  return s;
};

const token: Route = { method: "POST", url: exact("oauth2.googleapis.com/token"), reply: { body: { access_token: ACCESS, scope: GOOGLE_SCOPES.join(" "), expires_in: 3599 } } };
const enable: Route = { method: "POST", url: exact(`${SERVICE_USAGE}/projects/${PROJECT}/services/${FIREBASE_REQUIRED_API}:enable`), reply: { body: { name: "operations/op-1", done: true } } };
const apps: Route = {
  method: "GET",
  url: firstPage,
  reply: { body: { apps: [{ appId: APP_ID, packageName: APP, projectId: PROJECT }, { appId: OTHER_APP_ID, packageName: OTHER, projectId: PROJECT }] } },
};
const config = (file: string): Route => ({ method: "GET", url: exact(configPath(APP_ID)), reply: { body: { configFileContents: b64(file) } } });

/** The routes of a project with the app: enable, list, read the config. */
const fresh = (over: Route[] = [], file = FILE): Route[] => [...over, token, enable, apps, config(file)];

const ctx = (f: typeof fetch, params: Record<string, unknown> = {}): IssueContext => ({ ...issueCtx(f, { ...PARAMS, ...params }), connections: store() });
const urls = (calls: Call[]): string[] => calls.map((c) => `${c.method} ${c.url.replace("https://", "")}`);
const fail = async (p: Promise<unknown>): Promise<Error> => (await p.then(() => new Error("did not fail"), (e: unknown) => e)) as Error;

describe("the provider as registered", () => {
  it("is part of the default registry, reads through the connection google and has no revoke", () => {
    const p = createDefaultRegistry().get(FIREBASE_ANDROID_CONFIG_PROVIDER)!;
    expect(p).toBe(firebaseAndroidConfigProviders[0]);
    expect(p).toMatchObject({ id: "firebase-android-config-api", kind: "automatic", connection: "google", readOnly: true });
    expect(p.params!.map((x) => x.key)).toEqual(["projectId", "packageName"]);
    // Nothing is created for the value, so there is nothing to revoke: the gate reports `no-revoke`.
    expect(p.revoke).toBeUndefined();
  });

  it("lists what the review has to look at, and names what is missing for an incomplete entry", () => {
    const items = provider.reviewChecklist!(secretEntry({ params: PARAMS }));
    expect(items[0]).toContain(`${APP} gehoert zum Firebase-Projekt ${PROJECT}`);
    expect(items.join("\n")).toContain("ein Widerruf entfaellt");
    const bare = provider.reviewChecklist!(secretEntry({ params: {} }));
    expect(bare[0]).toContain("<packageName>");
    expect(bare[0]).toContain("<projectId>");
  });
});

describe("parameters and the connection", () => {
  it("names every missing parameter before any call", async () => {
    const { fetch, calls } = routeFetch(...fresh());
    const err = (await fail(provider.issue!({ ...issueCtx(fetch, {}), params: {}, connections: store() }))) as ParamsInvalidError;
    expect(err).toBeInstanceOf(ParamsInvalidError);
    expect(err.problems.map((p) => [p.key, p.code])).toEqual([
      ["projectId", "missing"],
      ["packageName", "missing"],
    ]);
    expect(calls).toHaveLength(0);
  });

  it("refuses a malformed project id or package name before any call", async () => {
    const { fetch, calls } = routeFetch(...fresh());
    const err = (await fail(provider.issue!(ctx(fetch, { projectId: "Example_Project", packageName: "com" })))) as ParamsInvalidError;
    expect(err.problems.map((p) => [p.key, p.code])).toEqual([
      ["projectId", "wrong_type"],
      ["packageName", "wrong_type"],
    ]);
    expect(calls).toHaveLength(0);
  });

  it("accepts the package spelled with underscores and digits, and refuses spaces", () => {
    const spec = provider.params!.find((x) => x.key === "packageName")!;
    const re = new RegExp(spec.pattern!);
    expect(re.test("com.example_app.v2")).toBe(true);
    expect(re.test("com.example .app")).toBe(false);
    expect(re.test(`${APP},${OTHER}`)).toBe(false);
  });

  it("needs the connection google", async () => {
    const { fetch } = routeFetch(...fresh());
    const bare = { ...ctx(fetch), connections: new ConnectionStore() };
    expect((await fail(provider.issue!(bare))).name).toBe("NotConnectedError");
  });
});

describe("issuing", () => {
  it("enables the API, finds the app and returns the config file as the value", async () => {
    const { fetch, calls } = routeFetch(...fresh());
    const out = await provider.issue!(ctx(fetch));
    expect(out.value).toBeInstanceOf(SecretValue);
    expect(out.value.reveal()).toBe(FILE);
    expect(out.expiresAt).toBeNull();
    expect(out.externalId).toBeUndefined();
    expect(out.companions).toBeUndefined();
    expect(urls(calls)).toEqual([
      "POST oauth2.googleapis.com/token",
      `POST ${SERVICE_USAGE}/projects/${PROJECT}/services/${FIREBASE_REQUIRED_API}:enable`,
      `GET ${APPS_PATH}?pageSize=100`,
      `GET ${configPath(APP_ID)}`,
    ]);
    expect(calls[2]!.headers["Authorization"]).toBe(`Bearer ${ACCESS}`);
  });

  it("reads every page of the app list and finds the app on a later page", async () => {
    const page2 = new RegExp(`^https://${APPS_PATH.replace(/\./g, "\\.")}\\?pageSize=100&pageToken=page-two-token$`);
    const { fetch, calls } = routeFetch(
      token,
      enable,
      { method: "GET", url: firstPage, reply: { body: { apps: [{ appId: OTHER_APP_ID, packageName: OTHER }], nextPageToken: "page-two-token" } } },
      { method: "GET", url: page2, reply: { body: { apps: [{ appId: APP_ID, packageName: APP }] } } },
      config(FILE),
    );
    const out = await provider.issue!(ctx(fetch));
    expect(out.value.reveal()).toBe(FILE);
    expect(urls(calls)).toContain(`GET ${APPS_PATH}?pageSize=100&pageToken=page-two-token`);
  });

  it("refuses an app list with more pages than the limit instead of guessing", async () => {
    const more = new RegExp(`^https://${APPS_PATH.replace(/\./g, "\\.")}\\?pageSize=100(&pageToken=more)?$`);
    const { fetch, calls } = routeFetch(token, enable, { method: "GET", url: more, reply: { body: { apps: [], nextPageToken: "more" } } });
    const err = await fail(provider.issue!(ctx(fetch)));
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.message).toContain("mehr als 20 Seiten");
    expect(calls.filter((c) => c.url.includes("androidApps"))).toHaveLength(20);
  });

  it("refuses when no app has the package name, and reads no config", async () => {
    const { fetch, calls } = routeFetch(token, enable, { method: "GET", url: firstPage, reply: { body: { apps: [{ appId: OTHER_APP_ID, packageName: OTHER }] } } }, config(FILE));
    const err = await fail(provider.issue!(ctx(fetch)));
    expect(err.message).toContain(`keine Android-App mit dem Paketnamen ${APP}`);
    expect(calls.some((c) => c.url.includes("/config"))).toBe(false);
    expectNoSecret(err.message);
  });

  it("refuses when more than one app has the package name", async () => {
    const { fetch } = routeFetch(
      token,
      enable,
      { method: "GET", url: firstPage, reply: { body: { apps: [{ appId: APP_ID, packageName: APP }, { appId: OTHER_APP_ID, packageName: APP }] } } },
      config(FILE),
    );
    const err = await fail(provider.issue!(ctx(fetch)));
    expect(err.message).toContain(`2 Android-Apps mit dem Paketnamen ${APP}`);
    expectNoSecret(err.message);
  });

  it("refuses a config file that names another package", async () => {
    const { fetch } = routeFetch(...fresh([], configFile(OTHER)));
    const err = await fail(provider.issue!(ctx(fetch)));
    expect(err.message).toContain(`nennt nicht das Paket ${APP}`);
    expectNoSecret(err.message);
  });

  it("refuses a config file without a client entry for the package", async () => {
    const { fetch } = routeFetch(...fresh([], JSON.stringify({ project_info: {}, client: [] })));
    expect((await fail(provider.issue!(ctx(fetch)))).message).toContain(`nennt nicht das Paket ${APP}`);
  });

  it("refuses an answer without a config file, with a value-free message", async () => {
    const { fetch } = routeFetch(token, enable, apps, { method: "GET", url: exact(configPath(APP_ID)), reply: { body: {} } });
    expect((await fail(provider.issue!(ctx(fetch)))).message).toContain("keine Konfigurationsdatei geliefert");
  });

  it("refuses text that is not Base64, not UTF-8 and not JSON, without echoing it", async () => {
    const notBase64 = routeFetch(token, enable, apps, { method: "GET", url: exact(configPath(APP_ID)), reply: { body: { configFileContents: "not base64 !!" } } });
    expect((await fail(provider.issue!(ctx(notBase64.fetch)))).message).toContain("kein Base64 mit UTF-8-Text");

    const binary = routeFetch(token, enable, apps, { method: "GET", url: exact(configPath(APP_ID)), reply: { body: { configFileContents: Buffer.from([0xff, 0xfe, 0xfd]).toString("base64") } } });
    expect((await fail(provider.issue!(ctx(binary.fetch)))).message).toContain("kein Base64 mit UTF-8-Text");

    const notJson = routeFetch(...fresh([], "made-up-not-json-0006"));
    const err = await fail(provider.issue!(ctx(notJson.fetch)));
    expect(err.message).toContain("kein gueltiges JSON");
    expect(err.message).not.toContain("made-up-not-json");
  });

  it("waits for an enable operation that is not done yet", async () => {
    const poll = vi.fn(async () => undefined);
    const p = createFirebaseAndroidConfigApi({ sleep: poll });
    const { fetch, calls } = routeFetch(
      token,
      { method: "POST", url: exact(`${SERVICE_USAGE}/projects/${PROJECT}/services/${FIREBASE_REQUIRED_API}:enable`), reply: { body: { name: "operations/op-1", done: false } } },
      { method: "GET", url: exact(`${SERVICE_USAGE}/operations/op-1`), reply: { body: { name: "operations/op-1", done: true } } },
      apps,
      config(FILE),
    );
    await p.issue!(ctx(fetch));
    expect(poll).toHaveBeenCalledTimes(1);
    expect(urls(calls)).toContain(`GET ${SERVICE_USAGE}/operations/op-1`);
  });

  it("reports an enable operation that ended with an error, cleaned of secrets", async () => {
    const { fetch } = routeFetch(
      token,
      { method: "POST", url: exact(`${SERVICE_USAGE}/projects/${PROJECT}/services/${FIREBASE_REQUIRED_API}:enable`), reply: { body: { done: true, error: { message: `Billing disabled ${ACCESS}` } } } },
      apps,
      config(FILE),
    );
    const err = await fail(provider.issue!(ctx(fetch)));
    expect(err.message).toContain(`API ${FIREBASE_REQUIRED_API} konnte nicht aktiviert werden: Billing disabled`);
    expectNoSecret(err.message);
  });

  it("gives up when the operation never finishes, or when there is nothing to poll", async () => {
    const pending = routeFetch(
      token,
      { method: "POST", url: exact(`${SERVICE_USAGE}/projects/${PROJECT}/services/${FIREBASE_REQUIRED_API}:enable`), reply: { body: { name: "operations/op-1", done: false } } },
      { method: "GET", url: exact(`${SERVICE_USAGE}/operations/op-1`), reply: { body: { name: "operations/op-1", done: false } } },
    );
    expect((await fail(provider.issue!(ctx(pending.fetch)))).message).toContain("noch nicht aktiv");
    const nothing = routeFetch(token, { method: "POST", url: exact(`${SERVICE_USAGE}/projects/${PROJECT}/services/${FIREBASE_REQUIRED_API}:enable`), reply: { body: { done: false } } });
    expect((await fail(provider.issue!(ctx(nothing.fetch)))).message).toContain("noch nicht aktiv");
  });

  it("retries the app list once after a fresh enable answers SERVICE_DISABLED", async () => {
    const poll = vi.fn(async () => undefined);
    const p = createFirebaseAndroidConfigApi({ sleep: poll });
    let listed = 0;
    const { fetch } = routeFetch(
      token,
      enable,
      {
        method: "GET",
        url: firstPage,
        reply: () => {
          listed += 1;
          return listed === 1 ? { status: 403, body: { error: { message: "SERVICE_DISABLED: the API is not enabled yet" } } } : apps.reply as { body: unknown };
        },
      },
      config(FILE),
    );
    const out = await p.issue!(ctx(fetch));
    expect(out.value.reveal()).toBe(FILE);
    expect(listed).toBe(2);
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it("explains a refused app list with the role that is missing", async () => {
    const { fetch } = routeFetch(token, enable, { method: "GET", url: firstPage, reply: { status: 403, body: { error: { message: "permission denied" } } } }, config(FILE));
    const err = await fail(provider.issue!(ctx(fetch)));
    expect(err.message).toContain("Android-Apps lesen: Google verweigert den Zugriff");
    expect(err.message).toContain("Firebase Viewer");
  });

  it("explains a refused enable of the API and lists nothing", async () => {
    const { fetch, calls } = routeFetch(token, { method: "POST", url: exact(`${SERVICE_USAGE}/projects/${PROJECT}/services/${FIREBASE_REQUIRED_API}:enable`), reply: { status: 403, body: { error: { message: "permission denied" } } } }, apps, config(FILE));
    const err = await fail(provider.issue!(ctx(fetch)));
    expect(err.message).toContain(`API ${FIREBASE_REQUIRED_API} aktivieren: Google verweigert den Zugriff`);
    expect(err.message).toContain("serviceusage.services.enable");
    expect(calls.some((c) => c.url.includes("androidApps"))).toBe(false);
    expectNoSecret(err.message);
  });

  it("refuses an empty answer to the enable call", async () => {
    const { fetch } = routeFetch(token, { method: "POST", url: exact(`${SERVICE_USAGE}/projects/${PROJECT}/services/${FIREBASE_REQUIRED_API}:enable`), reply: { status: 204 } }, apps, config(FILE));
    expect((await fail(provider.issue!(ctx(fetch)))).message).toContain("Unerwartete Antwort des Anbieters");
  });

  it("names a failed enable operation without a message as unknown", async () => {
    const { fetch } = routeFetch(token, { method: "POST", url: exact(`${SERVICE_USAGE}/projects/${PROJECT}/services/${FIREBASE_REQUIRED_API}:enable`), reply: { body: { done: true, error: {} } } }, apps, config(FILE));
    expect((await fail(provider.issue!(ctx(fetch)))).message).toContain("unbekannter Fehler");
  });

  it("skips list entries without an app id or a package name, and treats an empty list as none", async () => {
    const partial = routeFetch(token, enable, { method: "GET", url: firstPage, reply: { body: { apps: [{ packageName: APP }, { appId: OTHER_APP_ID }, { appId: APP_ID, packageName: APP }] } } }, config(FILE));
    expect((await provider.issue!(ctx(partial.fetch))).value.reveal()).toBe(FILE);
    const empty = routeFetch(token, enable, { method: "GET", url: firstPage, reply: { status: 204 } }, config(FILE));
    expect((await fail(provider.issue!(ctx(empty.fetch)))).message).toContain(`keine Android-App mit dem Paketnamen ${APP}`);
  });

  it("refuses an empty answer for the config file, and client entries without android client info", async () => {
    const empty = routeFetch(token, enable, apps, { method: "GET", url: exact(configPath(APP_ID)), reply: { status: 204 } });
    expect((await fail(provider.issue!(ctx(empty.fetch)))).message).toContain("keine Konfigurationsdatei geliefert");
    const bare = routeFetch(...fresh([], JSON.stringify({ client: [{}, { client_info: {} }] })));
    expect((await fail(provider.issue!(ctx(bare.fetch)))).message).toContain(`nennt nicht das Paket ${APP}`);
  });

  it("waits between polls with the real timer when no sleep is given", async () => {
    vi.useFakeTimers();
    try {
      const real = createFirebaseAndroidConfigApi();
      const { fetch } = routeFetch(
        token,
        { method: "POST", url: exact(`${SERVICE_USAGE}/projects/${PROJECT}/services/${FIREBASE_REQUIRED_API}:enable`), reply: { body: { name: "operations/op-1", done: false } } },
        { method: "GET", url: exact(`${SERVICE_USAGE}/operations/op-1`), reply: { body: { done: true } } },
        apps,
        config(FILE),
      );
      const pending = real.issue!(ctx(fetch));
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await pending).value.reveal()).toBe(FILE);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names the refused config read and cleans the answer of known secrets", async () => {
    const { fetch } = routeFetch(token, enable, apps, { method: "GET", url: exact(configPath(APP_ID)), reply: { status: 500, body: { message: `boom ${ACCESS} ${CLIENT_SECRET} ${REFRESH}` } } });
    const err = await fail(provider.issue!(ctx(fetch)));
    expect(err.message).toContain("HTTP 500");
    expectNoSecret(err.message);
  });
});

describe("the checks after issuing", () => {
  const verifyCtxOf = (f: typeof fetch, value = FILE, params: Record<string, unknown> = PARAMS): VerifyContext => ({
    secret: secretEntry({}),
    params,
    stage: "dev",
    value: new SecretValue(value),
    connections: store(),
    fetch: f,
    now: new Date("2026-12-09T10:00:00Z"),
  });
  const enabled: Route = { method: "GET", url: exact(`${SERVICE_USAGE}/projects/${PROJECT}/services/${FIREBASE_REQUIRED_API}`), reply: { body: { state: "ENABLED" } } };
  const statusOf = (checks: { id: string; status: string }[]) => Object.fromEntries(checks.map((c) => [c.id, c.status]));
  const good = (file = FILE, over: Route[] = []): Route[] => [...over, token, enabled, apps, config(file)];

  it("passes when Firebase still holds the same file", async () => {
    const { fetch } = routeFetch(...good());
    const checks = await provider.verify!(verifyCtxOf(fetch));
    expect(statusOf(checks)).toEqual({ "config-file": "pass", "api-enabled": "pass", "config-current": "pass" });
    expectNoSecret(JSON.stringify(checks));
  });

  it("fails when Firebase holds another file for the app, without showing either", async () => {
    const { fetch } = routeFetch(...good(configFile(APP, OTHER_CONFIG_VALUE)));
    const checks = await provider.verify!(verifyCtxOf(fetch));
    expect(statusOf(checks)).toMatchObject({ "config-current": "fail" });
    expectNoSecret(JSON.stringify(checks));
    expect(JSON.stringify(checks)).not.toContain(OTHER_CONFIG_VALUE);
  });

  it("fails the file check for a stored file that names another package", async () => {
    const { fetch } = routeFetch(...good(configFile(OTHER)));
    const checks = await provider.verify!(verifyCtxOf(fetch, configFile(OTHER)));
    expect(statusOf(checks)["config-file"]).toBe("fail");
    expectNoSecret(JSON.stringify(checks));
  });

  it("fails when the API is off in the project", async () => {
    const off: Route = { method: "GET", url: exact(`${SERVICE_USAGE}/projects/${PROJECT}/services/${FIREBASE_REQUIRED_API}`), reply: { body: { state: "DISABLED" } } };
    const { fetch } = routeFetch(token, off, apps, config(FILE));
    const checks = await provider.verify!(verifyCtxOf(fetch));
    expect(statusOf(checks)["api-enabled"]).toBe("fail");
  });

  it("fails the file check for a stored text that is not JSON, without showing it", async () => {
    const { fetch } = routeFetch(...good());
    const checks = await provider.verify!(verifyCtxOf(fetch, "made-up-not-json-0007"));
    expect(statusOf(checks)["config-file"]).toBe("fail");
    expect(JSON.stringify(checks)).not.toContain("made-up-not-json");
  });

  it("compares a stored file with short strings and other JSON types the same way", async () => {
    const shaped = JSON.stringify({ ...JSON.parse(FILE) as object, short: "ab", count: 5, flags: [true, null, 7] });
    const { fetch } = routeFetch(...good(shaped));
    const checks = await provider.verify!(verifyCtxOf(fetch, shaped));
    expect(statusOf(checks)).toEqual({ "config-file": "pass", "api-enabled": "pass", "config-current": "pass" });
  });

  it("warns when the app cannot be found again, with the reason and no value", async () => {
    const { fetch } = routeFetch(token, enabled, { method: "GET", url: firstPage, reply: { body: { apps: [] } } });
    const checks = await provider.verify!(verifyCtxOf(fetch));
    expect(statusOf(checks)["config-current"]).toBe("warn");
    expect(checks.find((c) => c.id === "config-current")!.detail).toContain("keine Android-App");
    expectNoSecret(JSON.stringify(checks));
  });

  it("keeps values out of warnings when the answer echoes a key of the file", async () => {
    const { fetch } = routeFetch(token, enabled, apps, { method: "GET", url: exact(configPath(APP_ID)), reply: { status: 500, body: { message: `echo ${CONFIG_VALUE} ${ACCESS}` } } });
    const checks = await provider.verify!(verifyCtxOf(fetch));
    expect(statusOf(checks)["config-current"]).toBe("warn");
    expectNoSecret(JSON.stringify(checks));
  });
});
