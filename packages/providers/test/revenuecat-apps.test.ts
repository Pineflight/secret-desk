import { describe, expect, it, vi } from "vitest";
import { IssuedButFailedError, ParamsInvalidError, SecretValue, type IssueContext, type IssuedSecret, type Provider } from "@secret-desk/core";
import { REVENUECAT_STORE_APP_RECIPES, REVENUECAT_WRITE_CONNECTION, probeWrite, revenueCatStoreAppParams, secretFragments, upsertStoreApp, withRevenueCatStoreApp } from "../src/index.js";
import { CONN_TOKEN, connections, issueCtx, routeFetch, secretEntry, verifyCtx, type Call } from "./helpers.js";

// Made-up key material, assembled at run time so that no file holds a key header literal (scripts/scan-values.sh).
const DASHES = "-".repeat(5);
const PEM = `${DASHES}BEGIN PRIVATE KEY${DASHES}\nMIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQgfakeBodyLine\nAQID\n${DASHES}END PRIVATE KEY${DASHES}\n`;
const BODY_LINE = "MIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQgfakeBodyLine";
const SA_JSON = JSON.stringify({ type: "service_account", client_email: "play@acme.iam.gserviceaccount.com", private_key: "made-up-private-key-material-1234567890" });
const KEY_ID = "ABCDE12345";
const ISSUER = "11111111-2222-3333-4444-555555555555";
const PROJECT = "projexample1";
const APPS = `/v2/projects/${PROJECT}/apps`;

const list = (items: unknown[], next: string | null = null) => ({ status: 200, body: { object: "list", items, next_page: next } });
const playApp = { id: "appplay000001", name: "Example App (Play Store)", type: "play_store", play_store: { package_name: "com.example.app", play_service_account_credentials_configured: false } };
const webApp = { id: "appweb000001", name: "Example Billing", type: "rc_billing", rc_billing: { app_name: "x" } };
const iosApp = (configured: boolean) => ({ id: "appios1", name: "Example App (App Store)", type: "app_store", app_store: { bundle_id: "com.example.app", subscription_key_configured: configured } });

const iapIssued = (): IssuedSecret => ({
  value: new SecretValue(PEM),
  externalId: KEY_ID,
  companions: [
    { entryId: "app-store-connect-iap-key-id", value: new SecretValue(KEY_ID), kind: "variable" },
    { entryId: "app-store-connect-iap-issuer-id", value: new SecretValue(ISSUER), kind: "variable" },
  ],
});

function base(issued: IssuedSecret) {
  const issue = vi.fn(async (_ctx: IssueContext) => issued);
  const provider: Provider = { id: "x-browser", label: "X", kind: "automatic", params: [{ key: "keyName", label: "Name", labelEn: "Name", type: "string", required: false, help: "", helpEn: "" }], issue };
  return { provider, issue };
}

const ctxFor = (f: typeof fetch, params: Record<string, unknown>, conns: string[] = [REVENUECAT_WRITE_CONNECTION]): IssueContext => ({ ...issueCtx(f, params, { conns }), params });
const bodyOf = (c: Call): Record<string, unknown> => JSON.parse(c.body ?? "{}") as Record<string, unknown>;

const SYNC_IOS = { revenuecatSync: "yes", revenuecatProject: PROJECT, bundleId: "com.example.app", revenuecatAppName: "Example App (App Store)" };
const SYNC_PLAY = { revenuecatSync: "yes", revenuecatProject: PROJECT, packageName: "com.example.app" };

describe("withRevenueCatStoreApp: parameters and switch", () => {
  it("maps the two recipes to the kind of app they feed", () => {
    expect(REVENUECAT_STORE_APP_RECIPES).toEqual({ "app-store-connect-in-app-purchase-key": "app_store", "google-play-service-account": "play_store" });
  });
  it("adds the sync parameters: required only when the sync is on", () => {
    const { provider } = base(iapIssued());
    const ios = withRevenueCatStoreApp(provider, "app_store");
    expect(ios.params!.map((p) => p.key)).toEqual(["keyName", "revenuecatSync", "revenuecatProject", "revenuecatAppName", "bundleId"]);
    const play = revenueCatStoreAppParams("play_store");
    expect(play.map((p) => p.key)).toEqual(["revenuecatSync", "revenuecatProject", "revenuecatAppName", "packageName"]);
    for (const p of [...revenueCatStoreAppParams("app_store"), ...play]) {
      if (p.key === "revenuecatSync") expect(p).toMatchObject({ defaultValue: "no", required: false });
      else if (p.key === "revenuecatAppName") expect(p.requiredWhen).toBeUndefined();
      else expect(p.requiredWhen).toEqual({ key: "revenuecatSync", equals: "yes" });
    }
    const project = revenueCatStoreAppParams("app_store").find((p) => p.key === "revenuecatProject")!;
    expect(new RegExp(project.pattern!).test(PROJECT)).toBe(true);
    expect(new RegExp(project.pattern!).test("ae726134")).toBe(false);
  });
  it("without the switch it is the plain recipe provider: no call to RevenueCat", async () => {
    const { provider, issue } = base(iapIssued());
    const { fetch, calls } = routeFetch();
    const p = withRevenueCatStoreApp(provider, "app_store");
    const out = await p.issue!(ctxFor(fetch, { keyName: "x" }, []));
    expect(out.value.reveal()).toBe(PEM);
    expect(issue).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
    // Also with an explicit no.
    await p.issue!(ctxFor(fetch, { revenuecatSync: "no" }, []));
    expect(calls).toHaveLength(0);
  });
});

describe("withRevenueCatStoreApp: App Store app", () => {
  it("creates the app with the key, key id and issuer id when no app of the bundle id exists", async () => {
    const { provider, issue } = base(iapIssued());
    const { fetch, calls } = routeFetch(
      { method: "POST", url: `${APPS}/appweb000001`, reply: { body: { id: "appweb000001" } } },
      { method: "POST", url: APPS, reply: { status: 201, body: { id: "appnew1", type: "app_store" } } },
      { url: `${APPS}?`, reply: list([webApp, playApp]) },
    );
    const p = withRevenueCatStoreApp(provider, "app_store");
    const out = await p.issue!(ctxFor(fetch, SYNC_IOS));
    expect(out.value.reveal()).toBe(PEM);
    expect(issue).toHaveBeenCalledTimes(1);
    const posts = calls.filter((c) => c.method === "POST");
    // The probe renames the first app to its own name: a write that changes nothing.
    expect(posts[0]!.url).toContain(`${APPS}/appweb000001`);
    expect(bodyOf(posts[0]!)).toEqual({ name: "Example Billing" });
    const create = posts[1]!;
    expect(create.url).toBe(`https://api.revenuecat.com${APPS}`);
    expect(create.headers["Authorization"]).toBe(`Bearer ${CONN_TOKEN}`);
    expect(bodyOf(create)).toEqual({
      name: "Example App (App Store)",
      type: "app_store",
      app_store: { bundle_id: "com.example.app", subscription_private_key: PEM, subscription_key_id: KEY_ID, subscription_key_issuer: ISSUER },
    });
  });

  it("updates the existing app of the bundle id and does not send name, type or bundle id again", async () => {
    const { provider } = base(iapIssued());
    const { fetch, calls } = routeFetch(
      { method: "POST", url: `${APPS}/appios1`, reply: { body: { id: "appios1" } } },
      { url: `${APPS}?`, reply: list([iosApp(false), playApp]) },
    );
    const p = withRevenueCatStoreApp(provider, "app_store");
    await p.issue!(ctxFor(fetch, SYNC_IOS));
    const updates = calls.filter((c) => c.method === "POST" && bodyOf(c)["app_store"] !== undefined);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.url).toContain(`${APPS}/appios1`);
    expect(bodyOf(updates[0]!)).toEqual({ app_store: { subscription_private_key: PEM, subscription_key_id: KEY_ID, subscription_key_issuer: ISSUER } });
    expect(calls.every((c) => c.url.startsWith("https://api.revenuecat.com/v2/") && c.redirect === "manual")).toBe(true);
  });

  it("reads the key id and issuer id from the entries the recipe parameters name", async () => {
    const issued = iapIssued();
    issued.companions = [
      { entryId: "my-key-id", value: new SecretValue("ZZZZZ99999"), kind: "variable" },
      { entryId: "my-issuer", value: new SecretValue("99999999-2222-3333-4444-555555555555"), kind: "variable" },
    ];
    const { provider } = base(issued);
    const { fetch, calls } = routeFetch({ method: "POST", url: `${APPS}/appios1`, reply: { body: {} } }, { url: `${APPS}?`, reply: list([iosApp(false)]) });
    await withRevenueCatStoreApp(provider, "app_store").issue!(ctxFor(fetch, { ...SYNC_IOS, keyIdEntry: "my-key-id", issuerIdEntry: "my-issuer" }));
    const update = calls.filter((c) => c.method === "POST").pop()!;
    expect(bodyOf(update)["app_store"]).toMatchObject({ subscription_key_id: "ZZZZZ99999", subscription_key_issuer: "99999999-2222-3333-4444-555555555555" });
  });

  it("a project without any app skips the probe and creates the app; the name falls back to the bundle id", async () => {
    const { provider } = base(iapIssued());
    const { fetch, calls } = routeFetch({ method: "POST", url: APPS, reply: { status: 201, body: { id: "appnew1" } } }, { url: `${APPS}?`, reply: list([]) });
    const { revenuecatAppName: _name, ...params } = SYNC_IOS;
    await withRevenueCatStoreApp(provider, "app_store").issue!(ctxFor(fetch, params));
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(1);
    expect(bodyOf(posts[0]!)["name"]).toBe("com.example.app");
  });

  it("refuses before the recipe runs when the write connection is missing", async () => {
    const { provider, issue } = base(iapIssued());
    const { fetch, calls } = routeFetch();
    await expect(withRevenueCatStoreApp(provider, "app_store").issue!(ctxFor(fetch, SYNC_IOS, []))).rejects.toThrow(/revenuecat-write/);
    expect(issue).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("refuses before the recipe runs when the key may not write (403 on the probe)", async () => {
    const { provider, issue } = base(iapIssued());
    const { fetch } = routeFetch(
      { method: "POST", url: `${APPS}/appweb000001`, reply: { status: 403, body: { message: "forbidden" } } },
      { url: `${APPS}?`, reply: list([webApp]) },
    );
    await expect(withRevenueCatStoreApp(provider, "app_store").issue!(ctxFor(fetch, SYNC_IOS))).rejects.toThrow(/Read & write/);
    expect(issue).not.toHaveBeenCalled();
  });

  it("refuses before the recipe runs when the read-only key lists nothing (401)", async () => {
    const { provider, issue } = base(iapIssued());
    const { fetch } = routeFetch({ url: `${APPS}?`, reply: { status: 401, body: {} } });
    await expect(withRevenueCatStoreApp(provider, "app_store").issue!(ctxFor(fetch, SYNC_IOS))).rejects.toThrow(/Read & write/);
    expect(issue).not.toHaveBeenCalled();
  });

  it("requires the project and the bundle id when the sync is on (before anything happens)", async () => {
    const { provider, issue } = base(iapIssued());
    const { fetch } = routeFetch();
    const err = await withRevenueCatStoreApp(provider, "app_store").issue!(ctxFor(fetch, { revenuecatSync: "yes" })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ParamsInvalidError);
    expect((err as ParamsInvalidError).problems.map((p) => p.key)).toEqual(["revenuecatProject", "bundleId"]);
    expect(issue).not.toHaveBeenCalled();
  });

  it("a failed hand-off after the key exists is IssuedButFailedError with the key id and no key text anywhere", async () => {
    const { provider } = base(iapIssued());
    // RevenueCat echoes the request body in its error: the key text must not reach the message.
    const { fetch } = routeFetch(
      { method: "POST", url: `${APPS}/appweb000001`, reply: { body: {} } },
      { method: "POST", url: APPS, reply: (c) => ({ status: 422, body: { message: `invalid ${String(c.body)} ${BODY_LINE}` } }) },
      { url: `${APPS}?`, reply: list([webApp]) },
    );
    const err = (await withRevenueCatStoreApp(provider, "app_store").issue!(ctxFor(fetch, SYNC_IOS)).catch((e: unknown) => e)) as IssuedButFailedError;
    expect(err).toBeInstanceOf(IssuedButFailedError);
    expect(err.externalId).toBe(KEY_ID);
    expect(err.replacedOld).toBe(false);
    for (const text of [err.message, JSON.stringify(err)]) {
      expect(text).not.toContain(BODY_LINE);
      expect(text).not.toContain(CONN_TOKEN);
    }
  });

  it("a recipe answer without the key id or issuer id is IssuedButFailedError and sends nothing", async () => {
    const issued = iapIssued();
    issued.companions = issued.companions!.slice(0, 1);
    const { provider } = base(issued);
    const { fetch, calls } = routeFetch({ method: "POST", url: `${APPS}/appweb000001`, reply: { body: {} } }, { url: `${APPS}?`, reply: list([webApp]) });
    const err = (await withRevenueCatStoreApp(provider, "app_store").issue!(ctxFor(fetch, SYNC_IOS)).catch((e: unknown) => e)) as IssuedButFailedError;
    expect(err).toBeInstanceOf(IssuedButFailedError);
    expect(err.externalId).toBe(KEY_ID);
    expect(calls.filter((c) => c.method === "POST" && bodyOf(c)["app_store"] !== undefined)).toHaveLength(0);
  });

  it("an answer of the create call without an app id is a failed hand-off", async () => {
    const { provider } = base(iapIssued());
    const { fetch } = routeFetch({ method: "POST", url: APPS, reply: { status: 201, body: {} } }, { url: `${APPS}?`, reply: list([]) });
    await expect(withRevenueCatStoreApp(provider, "app_store").issue!(ctxFor(fetch, SYNC_IOS))).rejects.toBeInstanceOf(IssuedButFailedError);
  });
});

describe("withRevenueCatStoreApp: Play Store app", () => {
  const saIssued = (): IssuedSecret => ({ value: new SecretValue(SA_JSON), externalId: "a".repeat(40) });

  it("hands the service account JSON to the existing app of the package name", async () => {
    const { provider } = base(saIssued());
    const { fetch, calls } = routeFetch(
      { method: "POST", url: `${APPS}/appplay000001`, reply: { body: { id: "appplay000001" } } },
      { method: "POST", url: `${APPS}/appweb000001`, reply: { body: {} } },
      { url: `${APPS}?`, reply: list([webApp, playApp]) },
    );
    await withRevenueCatStoreApp(provider, "play_store").issue!(ctxFor(fetch, SYNC_PLAY));
    const update = calls.filter((c) => c.method === "POST" && bodyOf(c)["play_store"] !== undefined);
    expect(update).toHaveLength(1);
    expect(bodyOf(update[0]!)).toEqual({ play_store: { play_service_account_credentials_json: SA_JSON } });
  });

  it("creates the Play app when none has the package name", async () => {
    const { provider } = base(saIssued());
    const { fetch, calls } = routeFetch({ method: "POST", url: APPS, reply: { status: 201, body: { id: "appnew2" } } }, { url: `${APPS}?`, reply: list([iosApp(true)]) });
    await withRevenueCatStoreApp(provider, "play_store").issue!(ctxFor(fetch, { ...SYNC_PLAY, revenuecatAppName: "Example App (Play Store)" }));
    const create = calls.filter((c) => c.method === "POST").pop()!;
    expect(bodyOf(create)).toEqual({ name: "Example App (Play Store)", type: "play_store", play_store: { package_name: "com.example.app", play_service_account_credentials_json: SA_JSON } });
  });

  it("an app of another type with the same identifier is not taken for the Play app", async () => {
    const lookalike = { id: "appx", name: "x", type: "app_store", app_store: { bundle_id: "com.example.app" } };
    const { provider } = base(saIssued());
    const { fetch, calls } = routeFetch({ method: "POST", url: APPS, reply: { status: 201, body: { id: "appnew3" } } }, { method: "POST", url: `${APPS}/appx`, reply: { body: {} } }, { url: `${APPS}?`, reply: list([lookalike]) });
    await withRevenueCatStoreApp(provider, "play_store").issue!(ctxFor(fetch, SYNC_PLAY));
    expect(calls.filter((c) => c.method === "POST" && c.url.endsWith(`${APPS}`)).length).toBe(1);
  });
});

describe("verify after the hand-off", () => {
  it("reports a pass when RevenueCat now holds the key and never mentions a value", async () => {
    const { provider } = base(iapIssued());
    const issueFetch = routeFetch({ method: "POST", url: `${APPS}/appios1`, reply: { body: {} } }, { url: `${APPS}?`, reply: list([iosApp(false)]) });
    const p = withRevenueCatStoreApp(provider, "app_store");
    const ctx = ctxFor(issueFetch.fetch, SYNC_IOS);
    await p.issue!(ctx);
    const verifyFetch = routeFetch({ url: `${APPS}?`, reply: list([iosApp(true)]) });
    const checks = await p.verify!({ ...verifyCtx(verifyFetch.fetch, SYNC_IOS, { conns: [REVENUECAT_WRITE_CONNECTION], value: PEM }), secret: ctx.secret });
    expect(checks).toEqual([{ id: "revenuecat-handoff", label: expect.stringContaining("appios1 aktualisiert"), status: "pass" }]);
    expect(JSON.stringify(checks)).not.toContain(BODY_LINE);
    // The note is used once.
    expect(await p.verify!({ ...verifyCtx(verifyFetch.fetch, SYNC_IOS, { conns: [REVENUECAT_WRITE_CONNECTION] }), secret: ctx.secret })).toEqual([]);
  });

  it("reports a fail when RevenueCat shows no key, and an info when the app cannot be read", async () => {
    const { provider } = base(iapIssued());
    const p = withRevenueCatStoreApp(provider, "app_store");
    for (const [reply, status] of [
      [list([iosApp(false)]), "fail"],
      [{ status: 500, body: {} }, "info"],
    ] as const) {
      const issueFetch = routeFetch({ method: "POST", url: `${APPS}/appios1`, reply: { body: {} } }, { url: `${APPS}?`, reply: list([iosApp(false)]) });
      const ctx = ctxFor(issueFetch.fetch, SYNC_IOS);
      await p.issue!(ctx);
      const vf = routeFetch({ url: `${APPS}?`, reply });
      const checks = await p.verify!({ ...verifyCtx(vf.fetch, SYNC_IOS, { conns: [REVENUECAT_WRITE_CONNECTION] }), secret: ctx.secret });
      expect(checks.map((c) => c.status)).toEqual([status]);
    }
  });

  it("keeps the checks of the wrapped provider and adds nothing without a hand-off", async () => {
    const { provider } = base(iapIssued());
    provider.verify = async () => [{ id: "own", label: "own", status: "pass" }];
    const p = withRevenueCatStoreApp(provider, "app_store");
    const vf = routeFetch();
    expect((await p.verify!(verifyCtx(vf.fetch, {}))).map((c) => c.id)).toEqual(["own"]);
    expect(vf.calls).toHaveLength(0);
  });
});

describe("tolerance and edge cases", () => {
  it("skips list items without an id, a type, a name or the type block", async () => {
    const odd = [{ name: "no id" }, { id: "appbare" }, { id: "appnoblock", name: "n", type: "app_store" }, { id: "appnull", name: "n", type: "play_store", play_store: "x" }];
    const { fetch, calls } = routeFetch({ method: "POST", url: APPS, reply: { status: 201, body: { id: "appnew1" } } }, { method: "POST", url: `${APPS}/appbare`, reply: { body: {} } }, { url: `${APPS}?`, reply: list(odd) });
    const { provider } = base(iapIssued());
    await withRevenueCatStoreApp(provider, "app_store").issue!(ctxFor(fetch, SYNC_IOS));
    // None of them is the bundle id: the app is created.
    expect(calls.filter((c) => c.method === "POST" && c.url.endsWith(APPS))).toHaveLength(1);
  });
  it("an empty answer of the create call is a failed hand-off", async () => {
    const { provider } = base(iapIssued());
    const { fetch } = routeFetch({ method: "POST", url: APPS, reply: { status: 204 } }, { url: `${APPS}?`, reply: list([]) });
    await expect(withRevenueCatStoreApp(provider, "app_store").issue!(ctxFor(fetch, SYNC_IOS))).rejects.toBeInstanceOf(IssuedButFailedError);
  });
  it("a failed hand-off without a key identifier still says that the key exists", async () => {
    const { provider } = base({ value: new SecretValue(SA_JSON) });
    const { fetch } = routeFetch({ method: "POST", url: APPS, reply: { status: 500, body: {} } }, { url: `${APPS}?`, reply: list([]) });
    const err = (await withRevenueCatStoreApp(provider, "play_store").issue!(ctxFor(fetch, SYNC_PLAY)).catch((e: unknown) => e)) as IssuedButFailedError;
    expect(err).toBeInstanceOf(IssuedButFailedError);
    expect(err.externalId).toBeUndefined();
    expect(err.message).toMatch(/Schluessel besteht beim Anbieter/);
  });
  it("a provider without parameters of its own gets the sync parameters only", () => {
    const bare: Provider = { id: "y", label: "Y", kind: "automatic" };
    expect(withRevenueCatStoreApp(bare, "play_store").params!.map((p) => p.key)).toEqual(["revenuecatSync", "revenuecatProject", "revenuecatAppName", "packageName"]);
  });
  it("names the package name when it is missing for the Play app, and reports a created app in the check", async () => {
    const { provider } = base({ value: new SecretValue(SA_JSON), externalId: "k" });
    const f0 = routeFetch();
    const err = (await withRevenueCatStoreApp(provider, "play_store").issue!(ctxFor(f0.fetch, { revenuecatSync: "yes", revenuecatProject: PROJECT })).catch((e: unknown) => e)) as ParamsInvalidError;
    expect(err.problems.map((p) => p.key)).toEqual(["packageName"]);
    const f1 = routeFetch({ method: "POST", url: APPS, reply: { status: 201, body: { id: "appnew1" } } }, { url: `${APPS}?`, reply: list([]) });
    const p = withRevenueCatStoreApp(provider, "play_store");
    const ctx = ctxFor(f1.fetch, SYNC_PLAY);
    await p.issue!(ctx);
    const f2 = routeFetch({ url: `${APPS}?`, reply: list([{ id: "appnew1", name: "n", type: "play_store", play_store: { package_name: "com.example.app", play_service_account_credentials_configured: true } }]) });
    const checks = await p.verify!({ ...verifyCtx(f2.fetch, SYNC_PLAY, { conns: [REVENUECAT_WRITE_CONNECTION] }), secret: ctx.secret });
    expect(checks[0]).toMatchObject({ status: "pass", label: expect.stringContaining("appnew1 angelegt") });
  });
  it("a read-only or revoked key on the update is reported as the write connection problem", async () => {
    const { provider } = base(iapIssued());
    const { fetch } = routeFetch(
      { method: "POST", url: `${APPS}/appios1`, reply: (c) => ((c.body ?? "").includes("subscription_private_key") ? { status: 403, body: {} } : { body: {} }) },
      { url: `${APPS}?`, reply: list([webApp, iosApp(false)]) },
    );
    const err = (await withRevenueCatStoreApp(provider, "app_store").issue!(ctxFor(fetch, SYNC_IOS)).catch((e: unknown) => e)) as IssuedButFailedError;
    expect(err).toBeInstanceOf(IssuedButFailedError);
    expect(err.message).toMatch(/Read & write/);
  });
});

describe("list and error handling of upsertStoreApp", () => {
  it("stops after 20 pages even when RevenueCat keeps offering more", async () => {
    let n = 0;
    const { fetch, calls } = routeFetch(
      { method: "POST", url: APPS, reply: { status: 201, body: { id: "appnew1" } } },
      { url: `${APPS}?`, reply: () => ({ status: 200, body: { items: [{ id: `app${(n += 1)}`, name: "n", type: "rc_billing" }], next_page: "more" } }) },
    );
    const out = await upsertStoreApp({ fetch, connections: connections(REVENUECAT_WRITE_CONNECTION) }, PROJECT, { kind: "play_store", identity: "com.x.y", name: "n", secret: SA_JSON });
    expect(out).toEqual({ appId: "appnew1", created: true });
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(20);
  });
  it("a key that cannot even list the apps is the write connection problem", async () => {
    const { fetch } = routeFetch({ url: `${APPS}?`, reply: { status: 401, body: {} } });
    await expect(upsertStoreApp({ fetch, connections: connections(REVENUECAT_WRITE_CONNECTION) }, PROJECT, { kind: "play_store", identity: "com.x.y", name: "n", secret: SA_JSON })).rejects.toThrow(/Read & write/);
  });
});

describe("helpers", () => {
  it("follows pagination with starting_after and never follows the next_page address", async () => {
    const { fetch, calls } = routeFetch(
      { method: "POST", url: `${APPS}/appplay000001`, reply: { body: { id: "appplay000001" } } },
      { url: "starting_after=appweb000001", reply: list([playApp]) },
      { url: `${APPS}?limit=100`, reply: list([webApp], "https://evil.example/next") },
    );
    const out = await upsertStoreApp({ fetch, connections: connections(REVENUECAT_WRITE_CONNECTION) }, PROJECT, { kind: "play_store", identity: "com.example.app", name: "n", secret: SA_JSON });
    // The Play app sits on the second page: it is found there and updated, not created.
    expect(out).toEqual({ appId: "appplay000001", created: false });
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(2);
    expect(calls.some((c) => c.url.includes("evil.example"))).toBe(false);
  });

  it("probeWrite does nothing for a project without apps", async () => {
    const { fetch, calls } = routeFetch({ url: `${APPS}?`, reply: list([]) });
    await probeWrite({ fetch, connections: connections(REVENUECAT_WRITE_CONNECTION) }, PROJECT);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });
});

describe("review follow-ups", () => {
  // A Google service account document as the console issues it: the private key is one JSON string with line breaks.
  const PLAY_JSON = JSON.stringify({ type: "service_account", client_email: "play@example.iam.gserviceaccount.com", private_key: PEM });
  const PLAY_ESCAPED = JSON.stringify(PLAY_JSON).slice(1, -1);
  const HEADER = `${DASHES}BEGIN PRIVATE KEY${DASHES}`;
  // The probe is a name-only write to the same app: only the write that carries the credential fails.
  const failOn = (needle: string, body: unknown) => (c: Call) => ((c.body ?? "").includes(needle) ? { status: 422, body } : { body: {} });

  it("the Play failure that echoes the request body leaks neither the JSON, its escaped forms, nor the private key", async () => {
    const { provider } = base({ value: new SecretValue(PLAY_JSON), externalId: "k" });
    // RevenueCat echoes the body raw, once JSON-escaped and with literal line breaks: every form must be redacted.
    const echo = `raw ${String(PLAY_JSON)} escaped ${PLAY_ESCAPED} literal ${PEM.replace(/\n/g, "\\n")} line ${BODY_LINE}`;
    const { fetch } = routeFetch({ url: `${APPS}?`, reply: list([playApp]) }, { method: "POST", url: `${APPS}/appplay000001`, reply: failOn("play_service_account_credentials_json", echo) });
    const err = (await withRevenueCatStoreApp(provider, "play_store").issue!(ctxFor(fetch, SYNC_PLAY)).catch((e: unknown) => e)) as IssuedButFailedError;
    expect(err).toBeInstanceOf(IssuedButFailedError);
    // The message carries the redacted echo; the error's own fields carry no text at all.
    expect(err.message).toContain("***");
    for (const text of [err.message, JSON.stringify(err)]) {
      for (const bad of [PLAY_JSON, PLAY_ESCAPED, BODY_LINE, HEADER, "made-up-private-key-material"]) expect(text).not.toContain(bad);
    }
  });

  it("the Play failure with the one-line service account (no line breaks) is redacted too", async () => {
    const { provider } = base({ value: new SecretValue(SA_JSON), externalId: "k" });
    const { fetch } = routeFetch({ url: `${APPS}?`, reply: list([playApp]) }, { method: "POST", url: `${APPS}/appplay000001`, reply: (c) => failOn("play_service_account_credentials_json", { message: `invalid ${String(c.body)}` })(c) });
    const err = (await withRevenueCatStoreApp(provider, "play_store").issue!(ctxFor(fetch, SYNC_PLAY)).catch((e: unknown) => e)) as IssuedButFailedError;
    for (const text of [err.message, JSON.stringify(err)]) {
      expect(text).not.toContain("made-up-private-key-material-1234567890");
      expect(text).not.toContain(SA_JSON);
    }
  });

  it("secretFragments lists the whole text, the private key and their escaped lines, longest first, never short pieces", () => {
    const fragments = secretFragments(PLAY_JSON);
    expect(fragments[0]!.length).toBe(Math.max(...fragments.map((f) => f.length)));
    expect(fragments).toEqual(expect.arrayContaining([PLAY_ESCAPED, PEM.split("\n")[0], BODY_LINE]));
    expect(fragments.every((f) => f.length >= 12)).toBe(true);
    expect(fragments.map((f) => f.length)).toEqual([...fragments.map((f) => f.length)].sort((a, b) => b - a));
    // Not JSON: the text itself and its lines only. JSON without an object (an array) has no private key either.
    expect(secretFragments(PEM)).toEqual(expect.arrayContaining([PEM, BODY_LINE]));
    expect(secretFragments('["made-up-array-value-1234567890"]')).toEqual(expect.arrayContaining(['["made-up-array-value-1234567890"]']));
  });

  it("a failed issue clears the earlier hand-off of the entry: verify adds no hand-off check (probe failure)", async () => {
    const { provider } = base(iapIssued());
    const p = withRevenueCatStoreApp(provider, "app_store");
    const ok = routeFetch({ method: "POST", url: `${APPS}/appios1`, reply: { body: {} } }, { url: `${APPS}?`, reply: list([iosApp(false)]) });
    const ctx = ctxFor(ok.fetch, SYNC_IOS);
    await p.issue!(ctx);
    const refused = routeFetch({ method: "POST", url: `${APPS}/appios1`, reply: { status: 403, body: {} } }, { url: `${APPS}?`, reply: list([iosApp(false)]) });
    await expect(p.issue!({ ...ctxFor(refused.fetch, SYNC_IOS), secret: ctx.secret })).rejects.toThrow(/Read & write/);
    const vf = routeFetch({ url: `${APPS}?`, reply: list([iosApp(true)]) });
    expect(await p.verify!({ ...verifyCtx(vf.fetch, SYNC_IOS), secret: ctx.secret })).toEqual([]);
    expect(vf.calls).toHaveLength(0);
  });

  it("a failed hand-off after a successful one clears the entry too: verify adds no hand-off check", async () => {
    const { provider } = base(iapIssued());
    const p = withRevenueCatStoreApp(provider, "app_store");
    const ok = routeFetch({ method: "POST", url: `${APPS}/appios1`, reply: { body: {} } }, { url: `${APPS}?`, reply: list([iosApp(false)]) });
    const ctx = ctxFor(ok.fetch, SYNC_IOS);
    await p.issue!(ctx);
    const rejected = routeFetch({ method: "POST", url: `${APPS}/appios1`, reply: failOn("subscription_private_key", {}) }, { url: `${APPS}?`, reply: list([iosApp(false)]) });
    await expect(p.issue!({ ...ctxFor(rejected.fetch, SYNC_IOS), secret: ctx.secret })).rejects.toBeInstanceOf(IssuedButFailedError);
    const vf = routeFetch({ url: `${APPS}?`, reply: list([iosApp(true)]) });
    expect(await p.verify!({ ...verifyCtx(vf.fetch, SYNC_IOS), secret: ctx.secret })).toEqual([]);
  });

  it("bounds the hand-off map: the oldest entry is forgotten after 50 newer hand-offs, the newest is still checked", async () => {
    const { provider } = base(iapIssued());
    const p = withRevenueCatStoreApp(provider, "app_store");
    const f = routeFetch({ method: "POST", url: `${APPS}/appios1`, reply: { body: {} } }, { url: `${APPS}?`, reply: list([iosApp(false)]) });
    for (let i = 0; i < 51; i += 1) await p.issue!({ ...ctxFor(f.fetch, SYNC_IOS), secret: secretEntry({ id: `entry-${i}` }) });
    const vf = routeFetch({ url: `${APPS}?`, reply: list([iosApp(true)]) });
    const conns = [REVENUECAT_WRITE_CONNECTION];
    const oldest = await p.verify!({ ...verifyCtx(vf.fetch, SYNC_IOS, { conns }), secret: secretEntry({ id: "entry-0" }) });
    expect(oldest).toEqual([]);
    const newest = await p.verify!({ ...verifyCtx(vf.fetch, SYNC_IOS, { conns }), secret: secretEntry({ id: "entry-50" }) });
    expect(newest.map((c) => c.id)).toEqual(["revenuecat-handoff"]);
  });

  it("the review text says that the hand-off already happened, only when the sync is on", () => {
    const recipe: Provider = { ...base(iapIssued()).provider, reviewChecklist: () => ["own item"] };
    const p = withRevenueCatStoreApp(recipe, "app_store");
    expect(p.reviewChecklist!(secretEntry({ params: SYNC_IOS }))).toEqual(["own item", expect.stringContaining("schon vor dieser Pruefung")]);
    expect(p.reviewChecklist!(secretEntry({ params: { revenuecatSync: "no" } }))).toEqual(["own item"]);
    // A recipe without its own checklist keeps the core default: no checklist of this provider.
    expect(withRevenueCatStoreApp(base(iapIssued()).provider, "app_store").reviewChecklist).toBeUndefined();
  });

  it("the probe prefers an app of the target type: a Play hand-off probes the Play app", async () => {
    const { provider } = base({ value: new SecretValue(SA_JSON), externalId: "k" });
    const { fetch, calls } = routeFetch({ method: "POST", url: `${APPS}/appplay000001`, reply: { body: {} } }, { method: "POST", url: `${APPS}/appweb000001`, reply: { body: {} } }, { url: `${APPS}?`, reply: list([webApp, playApp]) });
    await withRevenueCatStoreApp(provider, "play_store").issue!(ctxFor(fetch, SYNC_PLAY));
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts[0]!.url).toContain(`${APPS}/appplay000001`);
    expect(bodyOf(posts[0]!)).toEqual({ name: playApp.name });
    await probeWrite({ fetch, connections: connections(REVENUECAT_WRITE_CONNECTION) }, PROJECT, "app_store");
    expect(calls.filter((c) => c.method === "POST").at(-1)!.url).toContain(`${APPS}/appweb000001`);
  });
});
