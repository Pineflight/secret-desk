import { describe, expect, it, vi } from "vitest";
import { ConnectionStore, IssuedButFailedError, ParamsInvalidError, SecretValue, type IssueContext, type RevokeContext, type VerifyContext } from "@secret-desk/core";
import {
  GOOGLE_PLAY_API_PROVIDER,
  GOOGLE_PLAY_REQUIRED_APIS,
  GOOGLE_SCOPES,
  PLAY_PRODUCTION_PERMISSION,
  PLAY_TESTING_PERMISSIONS,
  ProviderError,
  createDefaultRegistry,
  createGooglePlayServiceAccountApi,
  googlePlayProviders,
  playPermissions,
  serializeGoogleCredential,
} from "../src/index.js";
import { issueCtx, routeFetch, secretEntry, type Call, type Route } from "./helpers.js";

// Every value is made up. No test calls Google: each API call is answered by a fixture.
const CLIENT_SECRET = "made-up-client-secret-0001";
const REFRESH = "made-up-refresh-token-0002";
const ACCESS = "made-up-access-token-0003";
const PROJECT = "example-project-1";
const ACCOUNT = "play-publisher";
const EMAIL = `${ACCOUNT}@${PROJECT}.iam.gserviceaccount.com`;
const DEVELOPER = "1234567890123456";
const APP = "com.example.app";
const APP2 = "com.example.other";
const KEY_ID = "0123456789abcdef0123456789abcdef01234567";
const PRIVATE_KEY = "made-up-private-key-body-0009";
const KEY_FILE = JSON.stringify({ type: "service_account", project_id: PROJECT, client_email: EMAIL, private_key: PRIVATE_KEY });
const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

const sleep = vi.fn(async () => undefined);
const provider = createGooglePlayServiceAccountApi({ sleep });
const enc = encodeURIComponent;

const store = (): ConnectionStore => {
  const s = new ConnectionStore();
  s.session.set("google", serializeGoogleCredential({ clientId: "123456789012-abcdefghijklmnop.apps.googleusercontent.com", clientSecret: CLIENT_SECRET, refreshToken: REFRESH }));
  return s;
};

const PARAMS = { projectId: PROJECT, accountId: ACCOUNT, displayName: "Play Publisher", developerId: DEVELOPER, appPackages: APP, productionRelease: "no" };

const exact = (path: string): RegExp => new RegExp(`^https://${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
const IAM = "iam.googleapis.com/v1";
const accountPath = `${IAM}/projects/${PROJECT}/serviceAccounts/${enc(EMAIL)}`;
const PLAY = `androidpublisher.googleapis.com/androidpublisher/v3/developers/${DEVELOPER}/users`;
const usersList = `${PLAY}?pageSize=-1`;
const grantsPath = `${PLAY}/${enc(EMAIL)}/grants`;
const serviceUrl = (api: string): string => `serviceusage.googleapis.com/v1/projects/${PROJECT}/services/${api}`;

const done = { status: 200, body: { name: "operations/x", done: true } };
const token: Route = { method: "POST", url: exact("oauth2.googleapis.com/token"), reply: { body: { access_token: ACCESS, scope: GOOGLE_SCOPES.join(" "), expires_in: 3599 } } };
const enables: Route[] = GOOGLE_PLAY_REQUIRED_APIS.map((api) => ({ method: "POST", url: exact(`${serviceUrl(api)}:enable`), reply: done }));
const createdKey = { status: 200, body: { name: `projects/${PROJECT}/serviceAccounts/${EMAIL}/keys/${KEY_ID}`, privateKeyData: b64(KEY_FILE), validBeforeTime: "2036-12-01T00:00:00Z" } };

/** The routes of a project that has nothing yet: the account, the user and the key are created. */
const fresh = (over: Route[] = []): Route[] => [
  ...over,
  token,
  ...enables,
  { method: "GET", url: exact(accountPath), reply: { status: 404, body: { error: { message: "not found" } } } },
  { method: "POST", url: exact(`${IAM}/projects/${PROJECT}/serviceAccounts`), reply: { body: { email: EMAIL } } },
  { method: "GET", url: exact(`${accountPath}/keys?keyTypes=USER_MANAGED`), reply: { body: {} } },
  { method: "GET", url: exact(usersList), reply: { body: {} } },
  { method: "POST", url: exact(PLAY), reply: { body: { email: EMAIL } } },
  { method: "POST", url: exact(grantsPath), reply: { body: {} } },
  { method: "POST", url: exact(`${accountPath}/keys`), reply: createdKey },
];

const ctx = (f: typeof fetch, params: Record<string, unknown> = {}): IssueContext => ({ ...issueCtx(f, { ...PARAMS, ...params }), connections: store() });
const bodyOf = (c: Call): Record<string, unknown> => JSON.parse(c.body ?? "{}") as Record<string, unknown>;
const urls = (calls: Call[]): string[] => calls.map((c) => `${c.method} ${c.url.replace("https://", "")}`);
const fail = async (p: Promise<unknown>): Promise<Error> => (await p.then(() => new Error("did not fail"), (e: unknown) => e)) as Error;

const ALL_SECRETS = [CLIENT_SECRET, REFRESH, ACCESS, PRIVATE_KEY];
const expectNoSecret = (text: string): void => {
  for (const s of ALL_SECRETS) expect(text).not.toContain(s);
};

describe("the provider as registered", () => {
  it("is part of the default registry, uses the connection google and keeps the RevenueCat hand-off parameters", () => {
    const p = createDefaultRegistry().get(GOOGLE_PLAY_API_PROVIDER)!;
    expect(p).toBe(googlePlayProviders[0]);
    expect(p).toMatchObject({ id: "google-play-service-account-api", kind: "automatic", connection: "google", companionParams: ["serviceAccountEmailVariable"] });
    expect(p.params!.map((x) => x.key)).toEqual(["projectId", "accountId", "displayName", "developerId", "appPackages", "productionRelease", "rotate", "serviceAccountEmailVariable", "revenuecatSync", "revenuecatProject", "revenuecatAppName", "packageName"]);
    expect(p.guide!.steps.length).toBeGreaterThan(0);
  });

  it("checks the package list pattern", () => {
    const spec = createGooglePlayServiceAccountApi().params!.find((x) => x.key === "appPackages")!;
    const re = new RegExp(spec.pattern!);
    expect(re.test(APP)).toBe(true);
    expect(re.test(`${APP},${APP2}`)).toBe(true);
    expect(re.test(`${APP}, ${APP2}`)).toBe(false);
    expect(re.test("com")).toBe(false);
    expect(re.test("")).toBe(false);
  });

  it("grants the testing set, and production only on request", () => {
    expect(playPermissions(false)).toEqual([...PLAY_TESTING_PERMISSIONS]);
    expect(playPermissions(true)).toEqual([...PLAY_TESTING_PERMISSIONS, PLAY_PRODUCTION_PERMISSION]);
    expect(PLAY_TESTING_PERMISSIONS).not.toContain(PLAY_PRODUCTION_PERMISSION);
  });

  it("lists what the review has to look at", () => {
    const entry = secretEntry({ params: { ...PARAMS, appPackages: `${APP},${APP2}` } });
    const items = provider.reviewChecklist!(entry);
    expect(items[0]).toContain(EMAIL);
    expect(items[1]).toContain(`${APP}, ${APP2}`);
    expect(items[2]).toContain("ohne Produktions-Release");
    expect(provider.reviewChecklist!(secretEntry({ params: { ...PARAMS, productionRelease: "yes" } }))[2]).toContain("mit Produktions-Release");
    // An entry whose parameters are not complete yet still gets a list: it names what is missing.
    const bare = provider.reviewChecklist!(secretEntry({ params: {} }));
    expect(bare[0]).toContain("play-publisher@<projectId>.iam.gserviceaccount.com");
    expect(bare[1]).toContain("<appPackages>");
  });
});

describe("issuing on a fresh project", () => {
  it("enables the APIs, creates the account, grants the app and creates the key last", async () => {
    const { fetch, calls } = routeFetch(...fresh());
    const out = await provider.issue!(ctx(fetch, { serviceAccountEmailVariable: "var-example-email" }));
    expect(out.value.reveal()).toBe(KEY_FILE);
    expect(out.externalId).toBe(KEY_ID);
    expect(out.expiresAt).toBeNull();
    expect(out.companions?.map((c) => [c.entryId, c.value.reveal(), c.kind])).toEqual([["var-example-email", EMAIL, "variable"]]);
    expect(urls(calls)).toEqual([
      "POST oauth2.googleapis.com/token",
      `POST ${serviceUrl("iam.googleapis.com")}:enable`,
      `POST ${serviceUrl("androidpublisher.googleapis.com")}:enable`,
      `GET ${accountPath}`,
      `POST ${IAM}/projects/${PROJECT}/serviceAccounts`,
      `GET ${accountPath}/keys?keyTypes=USER_MANAGED`,
      `GET ${usersList}`,
      `POST ${PLAY}`,
      `POST ${accountPath}/keys`,
    ]);
    const byUrl = (u: string, m: string) => calls.find((c) => c.method === m && c.url.endsWith(u))!;
    expect(bodyOf(byUrl("/serviceAccounts", "POST"))).toEqual({ accountId: ACCOUNT, serviceAccount: { displayName: "Play Publisher" } });
    // The user is created together with its app grants; no separate grant call follows.
    expect(bodyOf(byUrl("/users", "POST"))).toEqual({ email: EMAIL, grants: [{ packageName: APP, appLevelPermissions: [...PLAY_TESTING_PERMISSIONS] }] });
    expect(calls.filter((c) => c.url.endsWith("/grants"))).toHaveLength(0);
    expect(bodyOf(byUrl("/keys", "POST"))).toEqual({ privateKeyType: "TYPE_GOOGLE_CREDENTIALS_FILE", keyAlgorithm: "KEY_ALG_RSA_2048" });
    // Every Google call carries the access token as bearer; the token call carries none.
    for (const c of calls.slice(1)) expect(c.headers["Authorization"]).toBe(`Bearer ${ACCESS}`);
    // No address holds a secret.
    for (const c of calls) expectNoSecret(c.url);
  });

  it("answers without a companion when no variable entry is named, applies defaults and removes duplicates", async () => {
    const { fetch, calls } = routeFetch(...fresh());
    const params = { projectId: PROJECT, developerId: DEVELOPER, appPackages: `${APP},${APP},${APP2}`, productionRelease: "yes" };
    const out = await provider.issue!({ ...issueCtx(fetch, params), params, connections: store() });
    expect(out.companions).toBeUndefined();
    const created = calls.find((c) => c.method === "POST" && c.url.endsWith(`/developers/${DEVELOPER}/users`))!;
    const grants = bodyOf(created)["grants"] as { packageName: string; appLevelPermissions: string[] }[];
    expect(grants.map((g) => g.packageName)).toEqual([APP, APP2]);
    expect(grants[0]!.appLevelPermissions).toEqual([...PLAY_TESTING_PERMISSIONS, PLAY_PRODUCTION_PERMISSION]);
    expect(calls.filter((c) => c.url.endsWith("/grants"))).toHaveLength(0);
    expect(bodyOf(calls.find((c) => c.url.endsWith("/serviceAccounts") && c.method === "POST")!)).toEqual({ accountId: ACCOUNT, serviceAccount: { displayName: "Play Publisher" } });
  });

  it("waits with the real timer when none is injected", async () => {
    const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => {
      fn();
      return 0;
    }) as unknown as typeof setTimeout);
    try {
      let polls = 0;
      const { fetch } = routeFetch(
        ...fresh([
          { method: "POST", url: exact(`${serviceUrl("iam.googleapis.com")}:enable`), reply: { body: { name: "operations/abc", done: false } } },
          { method: "GET", url: exact("serviceusage.googleapis.com/v1/operations/abc"), reply: () => (polls++ < 1 ? { body: { name: "operations/abc" } } : { body: { done: true } }) },
        ]),
      );
      await createGooglePlayServiceAccountApi().issue!(ctx(fetch));
      expect(timer).toHaveBeenCalledWith(expect.any(Function), 2000);
    } finally {
      timer.mockRestore();
    }
  });

  it("reads a user list that is no object as empty", async () => {
    const { fetch, calls } = routeFetch(...fresh([{ method: "GET", url: exact(usersList), reply: { status: 200, body: "[1]" } }]));
    await provider.issue!(ctx(fetch));
    expect(urls(calls)).toContain(`POST ${PLAY}`);
  });

  it("returns a key without an id when Google names none", async () => {
    for (const name of ["", 5]) {
      const { fetch } = routeFetch(...fresh([{ method: "POST", url: exact(`${accountPath}/keys`), reply: { body: { name, privateKeyData: b64(KEY_FILE) } } }]));
      expect((await provider.issue!(ctx(fetch))).externalId).toBeUndefined();
    }
  });

  it("returns a key without an id when Google names none (no name at all)", async () => {
    const { fetch } = routeFetch(...fresh([{ method: "POST", url: exact(`${accountPath}/keys`), reply: { body: { privateKeyData: b64(KEY_FILE) } } }]));
    const out = await provider.issue!(ctx(fetch));
    expect(out.externalId).toBeUndefined();
    expect(out.value.reveal()).toBe(KEY_FILE);
  });
});

describe("issuing on a project that has some of it", () => {
  const existingUser = (grants: unknown[], extra: Record<string, unknown> = {}) => ({ users: [{ email: EMAIL.toUpperCase(), accessState: "ACCESS_GRANTED", grants, ...extra }, { name: "no e-mail" }] });
  const reuse = (users: unknown, over: Route[] = []): Route[] => [
    ...over,
    token,
    ...enables,
    { method: "GET", url: exact(accountPath), reply: { body: { email: EMAIL } } },
    { method: "GET", url: exact(`${accountPath}/keys?keyTypes=USER_MANAGED`), reply: { body: { keys: [] } } },
    { method: "GET", url: exact(usersList), reply: { body: users } },
    { method: "POST", url: exact(grantsPath), reply: { body: {} } },
    { method: "PATCH", url: exact(`${PLAY}/${enc(EMAIL)}/grants/${enc(APP)}?updateMask=appLevelPermissions`), reply: { body: {} } },
    { method: "POST", url: exact(`${accountPath}/keys`), reply: createdKey },
  ];

  it("reuses the account and the user and only adds a missing app", async () => {
    const { fetch, calls } = routeFetch(...reuse(existingUser([{ packageName: APP2, appLevelPermissions: [...PLAY_TESTING_PERMISSIONS] }, { appLevelPermissions: ["x"] }])));
    await provider.issue!(ctx(fetch, { appPackages: `${APP},${APP2}` }));
    expect(urls(calls)).not.toContain(`POST ${PLAY}`);
    expect(urls(calls)).not.toContain(`POST ${IAM}/projects/${PROJECT}/serviceAccounts`);
    const grants = calls.filter((c) => c.url.endsWith("/grants"));
    expect(grants).toHaveLength(1);
    expect(bodyOf(grants[0]!)["packageName"]).toBe(APP);
  });

  it("adds only the missing permissions of an app and keeps those the owner added", async () => {
    const have = [PLAY_TESTING_PERMISSIONS[0]!, "CAN_REPLY_TO_REVIEWS"];
    const { fetch, calls } = routeFetch(...reuse(existingUser([{ packageName: APP, appLevelPermissions: have }])));
    await provider.issue!(ctx(fetch));
    const patch = calls.find((c) => c.method === "PATCH")!;
    expect(bodyOf(patch)["appLevelPermissions"]).toEqual([...have, ...PLAY_TESTING_PERMISSIONS.slice(1)]);
    expect(urls(calls)).not.toContain(`POST ${grantsPath}`);
  });

  it("changes nothing at Play when the app is already fully granted", async () => {
    const { fetch, calls } = routeFetch(...reuse(existingUser([{ packageName: APP, appLevelPermissions: [...PLAY_TESTING_PERMISSIONS] }])));
    await provider.issue!(ctx(fetch));
    expect(calls.filter((c) => c.url.includes(`/developers/${DEVELOPER}/users`) && c.method !== "GET")).toHaveLength(0);
  });

  it("reads every page of the user list and finds the user on a later page", async () => {
    let page = 0;
    const list: Route = {
      method: "GET",
      url: /users\?pageSize=-1/,
      reply: () => (page++ === 0 ? { body: { users: [{ email: "someone@example.com" }], nextPageToken: "tok/1" } } : { body: { users: [{ email: EMAIL, grants: [{ packageName: APP, appLevelPermissions: [...PLAY_TESTING_PERMISSIONS] }] }] } }),
    };
    const { fetch, calls } = routeFetch(list, ...reuse({}));
    await provider.issue!(ctx(fetch));
    expect(calls.filter((c) => c.method === "GET" && c.url.includes("users?")).map((c) => c.url)).toEqual([`https://${usersList}`, `https://${usersList}&pageToken=${enc("tok/1")}`]);
    expect(urls(calls)).not.toContain(`POST ${PLAY}`);
  });

  it("asks for the user list with pageSize -1, the only size Google accepts", async () => {
    const { fetch, calls } = routeFetch(...reuse(existingUser([{ packageName: APP, appLevelPermissions: [...PLAY_TESTING_PERMISSIONS] }])));
    await provider.issue!(ctx(fetch));
    expect(calls.filter((c) => c.method === "GET" && c.url.includes("/users?")).map((c) => c.url)).toEqual([`https://${usersList}`]);
  });

  it("gives an existing user without any grant the app grant by POST", async () => {
    const { fetch, calls } = routeFetch(...reuse(existingUser([])));
    await provider.issue!(ctx(fetch));
    expect(urls(calls)).not.toContain(`POST ${PLAY}`);
    const grant = calls.find((c) => c.method === "POST" && c.url.endsWith("/grants"))!;
    expect(bodyOf(grant)).toEqual({ packageName: APP, appLevelPermissions: [...PLAY_TESTING_PERMISSIONS] });
  });

  it("stops reading the user list after the page limit", async () => {
    const endless: Route = { method: "GET", url: /users\?pageSize=-1/, reply: { body: { users: [], nextPageToken: "more" } } };
    const { fetch, calls } = routeFetch(endless, ...fresh());
    await provider.issue!(ctx(fetch));
    expect(calls.filter((c) => c.method === "GET" && c.url.includes("users?"))).toHaveLength(20);
  });

  it("treats a grant without a permission list as having none", async () => {
    const { fetch, calls } = routeFetch(...reuse(existingUser([{ packageName: APP }])));
    await provider.issue!(ctx(fetch));
    expect(bodyOf(calls.find((c) => c.method === "PATCH")!)["appLevelPermissions"]).toEqual([...PLAY_TESTING_PERMISSIONS]);
  });
});

describe("an account that already has a key", () => {
  const withKey = (): Route[] => fresh([{ method: "GET", url: exact(`${accountPath}/keys?keyTypes=USER_MANAGED`), reply: { body: { keys: [{ name: `projects/${PROJECT}/serviceAccounts/${EMAIL}/keys/${KEY_ID}` }, {}] } } }]);

  it("refuses without changing anything at Play or creating a key", async () => {
    const { fetch, calls } = routeFetch(...withKey());
    const err = await fail(provider.issue!(ctx(fetch)));
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.message).toContain("schon einen Schluessel");
    expect(err.message).toContain("rotate");
    expect(urls(calls).some((u) => u.includes(PLAY) || u.endsWith("/keys") || u.startsWith("POST") && u.includes("/keys"))).toBe(false);
    expect(calls.filter((c) => c.method === "POST" && c.url.endsWith("/keys"))).toHaveLength(0);
  });

  it("creates a new key with rotate confirmed and leaves the old one for the revoke gate", async () => {
    const { fetch, calls } = routeFetch(...withKey());
    const out = await provider.issue!(ctx(fetch, { rotate: "confirmed" }));
    expect(out.externalId).toBe(KEY_ID);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });
});

describe("enabling the APIs", () => {
  it("waits for an operation that is not done yet", async () => {
    sleep.mockClear();
    let polls = 0;
    const routes = fresh([
      { method: "POST", url: exact(`${serviceUrl("iam.googleapis.com")}:enable`), reply: { body: { name: "operations/abc", done: false } } },
      { method: "GET", url: exact("serviceusage.googleapis.com/v1/operations/abc"), reply: () => (polls++ < 1 ? { body: { name: "operations/abc" } } : { body: { name: "operations/abc", done: true } }) },
    ]);
    const { fetch } = routeFetch(...routes);
    await provider.issue!(ctx(fetch));
    expect(polls).toBe(2);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("reports an operation that ended with an error, cleaned of secrets", async () => {
    const { fetch } = routeFetch(...fresh([{ method: "POST", url: exact(`${serviceUrl("iam.googleapis.com")}:enable`), reply: { body: { done: true, error: { message: `Billing disabled ${ACCESS}` } } } }]));
    const err = await fail(provider.issue!(ctx(fetch)));
    expect(err.message).toContain("API iam.googleapis.com konnte nicht aktiviert werden: Billing disabled");
    expectNoSecret(err.message);
    const unknown = routeFetch(...fresh([{ method: "POST", url: exact(`${serviceUrl("iam.googleapis.com")}:enable`), reply: { body: { done: true, error: {} } } }]));
    expect((await fail(provider.issue!(ctx(unknown.fetch)))).message).toContain("unbekannter Fehler");
  });

  it("gives up when the API never becomes active, or when there is nothing to poll", async () => {
    const never = routeFetch(
      ...fresh([
        { method: "POST", url: exact(`${serviceUrl("iam.googleapis.com")}:enable`), reply: { body: { name: "operations/slow", done: false } } },
        { method: "GET", url: exact("serviceusage.googleapis.com/v1/operations/slow"), reply: { body: { name: "operations/slow", done: false } } },
      ]),
    );
    expect((await fail(provider.issue!(ctx(never.fetch)))).message).toContain("noch nicht aktiv");
    const unnamed = routeFetch(...fresh([{ method: "POST", url: exact(`${serviceUrl("iam.googleapis.com")}:enable`), reply: { body: { done: false } } }]));
    expect((await fail(provider.issue!(ctx(unnamed.fetch)))).message).toContain("noch nicht aktiv");
    // An operation name that is not a plain `operations/<id>` is never followed (it would steer the next call to another path).
    const steering = routeFetch(...fresh([{ method: "POST", url: exact(`${serviceUrl("iam.googleapis.com")}:enable`), reply: { body: { name: "operations/../../v1/projects", done: false } } }]));
    expect((await fail(provider.issue!(ctx(steering.fetch)))).message).toContain("noch nicht aktiv");
    expect(steering.calls.filter((c) => c.method === "GET")).toHaveLength(0);
    const odd = routeFetch(...fresh([{ method: "POST", url: exact(`${serviceUrl("iam.googleapis.com")}:enable`), reply: { status: 200, body: "[1]" } }]));
    expect((await fail(provider.issue!(ctx(odd.fetch)))).message).toContain("Unerwartete Antwort");
  });

  it("explains a refusal, and passes other errors on unchanged", async () => {
    const denied = routeFetch(...fresh([{ method: "POST", url: exact(`${serviceUrl("iam.googleapis.com")}:enable`), reply: { status: 403, body: { error: { message: "denied" } } } }]));
    const err = await fail(provider.issue!(ctx(denied.fetch)));
    expect(err.message).toContain("API iam.googleapis.com aktivieren: Google verweigert den Zugriff");
    expect(err.message).toContain("serviceusage.services.enable");
    const broken = routeFetch(...fresh([{ method: "POST", url: exact(`${serviceUrl("iam.googleapis.com")}:enable`), reply: { status: 500, body: { error: { message: "boom" } } } }]));
    expect((await fail(provider.issue!(ctx(broken.fetch)))).message).toContain("HTTP 500");
  });

  it("does not create anything when the first call fails", async () => {
    const { fetch, calls } = routeFetch(token, { method: "POST", url: /:enable$/, reply: { status: 403, body: {} } });
    await fail(provider.issue!(ctx(fetch)));
    expect(calls.filter((c) => c.url.includes("iam.googleapis.com/v1"))).toHaveLength(0);
    expect(calls.filter((c) => c.url.includes("androidpublisher"))).toHaveLength(0);
  });
});

describe("the service account", () => {
  const SERVICE_OFF = { status: 403, body: { error: { message: "Identity and Access Management (IAM) API has not been used in project 1 before or it is disabled.", status: "PERMISSION_DENIED", details: [{ reason: "SERVICE_DISABLED" }] } } };

  it("waits a little when the API was only just enabled", async () => {
    sleep.mockClear();
    let n = 0;
    const { fetch } = routeFetch(...fresh([{ method: "GET", url: exact(accountPath), reply: () => (n++ < 2 ? SERVICE_OFF : { status: 404, body: {} }) }]));
    await provider.issue!(ctx(fetch));
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("retries the creation too, then gives up with the explanation", async () => {
    sleep.mockClear();
    let created = 0;
    const flaky = routeFetch(...fresh([{ method: "POST", url: exact(`${IAM}/projects/${PROJECT}/serviceAccounts`), reply: () => (created++ < 1 ? SERVICE_OFF : { body: {} }) }]));
    await provider.issue!(ctx(flaky.fetch));
    expect(created).toBe(2);
    const hopeless = routeFetch(...fresh([{ method: "GET", url: exact(accountPath), reply: SERVICE_OFF }]));
    const err = await fail(provider.issue!(ctx(hopeless.fetch)));
    expect(err.message).toContain("Dienstkonto lesen: Google verweigert den Zugriff");
    expect(hopeless.calls.filter((c) => c.method === "GET" && c.url.endsWith(enc(EMAIL)))).toHaveLength(6);
  });

  it("explains other refusals and passes other errors on", async () => {
    const readDenied = routeFetch(...fresh([{ method: "GET", url: exact(accountPath), reply: { status: 403, body: { error: { message: "no" } } } }]));
    expect((await fail(provider.issue!(ctx(readDenied.fetch)))).message).toContain("Service Account Admin");
    const createDenied = routeFetch(...fresh([{ method: "POST", url: exact(`${IAM}/projects/${PROJECT}/serviceAccounts`), reply: { status: 403, body: {} } }]));
    expect((await fail(provider.issue!(ctx(createDenied.fetch)))).message).toContain("Dienstkonto anlegen: Google verweigert den Zugriff");
    const readBroken = routeFetch(...fresh([{ method: "GET", url: exact(accountPath), reply: { status: 500, body: { error: { message: "boom" } } } }]));
    expect((await fail(provider.issue!(ctx(readBroken.fetch)))).message).toContain("HTTP 500");
  });

  it("waits for a fresh account to show up before listing its keys", async () => {
    sleep.mockClear();
    let n = 0;
    const { fetch } = routeFetch(...fresh([{ method: "GET", url: exact(`${accountPath}/keys?keyTypes=USER_MANAGED`), reply: () => (n++ < 1 ? { status: 404, body: {} } : { body: {} }) }]));
    await provider.issue!(ctx(fetch));
    expect(sleep).toHaveBeenCalledTimes(1);
  });
});

describe("the Play Console grant", () => {
  it("explains a refusal when listing, creating the user or granting an app", async () => {
    const list = routeFetch(...fresh([{ method: "GET", url: exact(usersList), reply: { status: 403, body: {} } }]));
    const e1 = await fail(provider.issue!(ctx(list.fetch)));
    expect(e1.message).toContain("Play-Console-Zugriff: Google verweigert den Zugriff");
    const create = routeFetch(...fresh([{ method: "POST", url: exact(PLAY), reply: { status: 403, body: {} } }]));
    expect((await fail(provider.issue!(ctx(create.fetch)))).message).toContain("Play-Console-Zugriff");
    // An existing user without the app grant: the grant call is the one that is refused.
    const existing: Route = { method: "GET", url: exact(usersList), reply: { body: { users: [{ email: EMAIL, grants: [] }] } } };
    const grant = routeFetch(...fresh([existing, { method: "POST", url: exact(grantsPath), reply: { status: 403, body: {} } }]));
    const e3 = await fail(provider.issue!(ctx(grant.fetch)));
    expect(e3.message).toContain(`Zugriff auf die App ${APP}: Google verweigert den Zugriff`);
    // A failure before the key leaves no key behind.
    expect(grant.calls.filter((c) => c.url.endsWith("/keys") && c.method === "POST")).toHaveLength(0);
  });
});

describe("the key", () => {
  it("explains a refusal and names the organization policy", async () => {
    const { fetch } = routeFetch(...fresh([{ method: "POST", url: exact(`${accountPath}/keys`), reply: { status: 403, body: { error: { message: "Key creation is not allowed on this service account." } } } }]));
    const err = await fail(provider.issue!(ctx(fetch)));
    expect(err.message).toContain("Schluessel anlegen: Google verweigert den Zugriff");
    expect(err.message).toContain("iam.disableServiceAccountKeyCreation");
  });

  it("waits when the account is not visible yet", async () => {
    sleep.mockClear();
    let n = 0;
    const { fetch } = routeFetch(...fresh([{ method: "POST", url: exact(`${accountPath}/keys`), reply: () => (n++ < 1 ? { status: 404, body: {} } : createdKey) }]));
    expect((await provider.issue!(ctx(fetch))).externalId).toBe(KEY_ID);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("hands an unusable answer to the revoke gate with the key id, and never repeats the key", async () => {
    const answers: unknown[] = [
      { name: `projects/${PROJECT}/serviceAccounts/${EMAIL}/keys/${KEY_ID}` },
      { name: `projects/${PROJECT}/serviceAccounts/${EMAIL}/keys/${KEY_ID}`, privateKeyData: "!!not base64!!" },
      { name: `projects/${PROJECT}/serviceAccounts/${EMAIL}/keys/${KEY_ID}`, privateKeyData: b64("not json") },
      { name: `projects/${PROJECT}/serviceAccounts/${EMAIL}/keys/${KEY_ID}`, privateKeyData: b64(JSON.stringify({ type: "service_account", client_email: "other@example-project-1.iam.gserviceaccount.com", private_key: PRIVATE_KEY })) },
      { name: `projects/${PROJECT}/serviceAccounts/${EMAIL}/keys/${KEY_ID}`, privateKeyData: b64(JSON.stringify({ type: "authorized_user", client_email: EMAIL, private_key: PRIVATE_KEY })) },
      { name: `projects/${PROJECT}/serviceAccounts/${EMAIL}/keys/${KEY_ID}`, privateKeyData: b64(JSON.stringify({ type: "service_account", client_email: EMAIL })) },
    ];
    for (const body of answers) {
      const { fetch } = routeFetch(...fresh([{ method: "POST", url: exact(`${accountPath}/keys`), reply: { body } }]));
      const err = (await fail(provider.issue!(ctx(fetch)))) as IssuedButFailedError;
      expect(err).toBeInstanceOf(IssuedButFailedError);
      expect(err.externalId).toBe(KEY_ID);
      expect(err.replacedOld).toBe(false);
      expectNoSecret(err.message);
    }
    // No answer body at all, and no key id in the answer.
    const empty = routeFetch(...fresh([{ method: "POST", url: exact(`${accountPath}/keys`), reply: { status: 200, body: "[1]" } }]));
    const noId = (await fail(provider.issue!(ctx(empty.fetch)))) as IssuedButFailedError;
    expect(noId).toBeInstanceOf(IssuedButFailedError);
    expect(noId.externalId).toBeUndefined();
  });
});

describe("parameters and the connection", () => {
  it("names every missing parameter before any call", async () => {
    const { fetch, calls } = routeFetch(...fresh());
    const params = { accountId: ACCOUNT };
    const err = (await fail(provider.issue!({ ...issueCtx(fetch, params), params, connections: store() }))) as ParamsInvalidError;
    expect(err).toBeInstanceOf(ParamsInvalidError);
    expect(err.problems.map((p) => p.key)).toEqual(["projectId", "developerId", "appPackages"]);
    expect(calls).toHaveLength(0);
  });

  it("refuses more apps than the limit", async () => {
    const many = Array.from({ length: 21 }, (_, i) => `com.example.app${i}`).join(",");
    const { fetch, calls } = routeFetch(...fresh());
    const err = (await fail(provider.issue!(ctx(fetch, { appPackages: many })))) as ParamsInvalidError;
    expect(err.problems.map((p) => p.key)).toEqual(["appPackages"]);
    expect(calls).toHaveLength(0);
  });

  it("needs the connection google", async () => {
    const { fetch } = routeFetch(...fresh());
    const bare = { ...ctx(fetch), connections: new ConnectionStore() };
    expect((await fail(provider.issue!(bare))).name).toBe("NotConnectedError");
  });
});

describe("the checks after issuing", () => {
  const verifyCtxOf = (f: typeof fetch, over: { params?: Record<string, unknown>; value?: string; externalId?: string | null } = {}): VerifyContext => ({
    secret: secretEntry({}),
    params: { ...PARAMS, ...over.params },
    stage: "dev",
    value: new SecretValue(over.value ?? KEY_FILE),
    ...(over.externalId === null ? {} : { externalId: over.externalId ?? KEY_ID }),
    connections: store(),
    fetch: f,
    now: new Date("2026-12-02T10:00:00Z"),
  });
  const enabled = (api: string): Route => ({ method: "GET", url: exact(serviceUrl(api)), reply: { body: { state: "ENABLED" } } });
  const granted = [{ packageName: APP, appLevelPermissions: [...PLAY_TESTING_PERMISSIONS] }];
  const good = (over: Route[] = [], users: unknown = { users: [{ email: EMAIL, accessState: "ACCESS_GRANTED", grants: granted }] }): Route[] => [
    ...over,
    token,
    ...GOOGLE_PLAY_REQUIRED_APIS.map(enabled),
    { method: "GET", url: exact(`${accountPath}/keys/${KEY_ID}`), reply: { body: { name: "k" } } },
    { method: "GET", url: exact(usersList), reply: { body: users } },
  ];
  const statusOf = (checks: { id: string; status: string }[]) => Object.fromEntries(checks.map((c) => [c.id, c.status]));

  it("passes when the key, the APIs and the grant are as asked", async () => {
    const { fetch } = routeFetch(...good());
    const checks = await provider.verify!(verifyCtxOf(fetch));
    expect(statusOf(checks)).toEqual({ "key-file": "pass", "apis-enabled": "pass", "key-exists": "pass", "play-access": "pass", "key-unused": "info" });
    expect(checks.find((c) => c.id === "play-access")!.actual).toBe("ACCESS_GRANTED");
    expect(JSON.stringify(checks)).not.toContain(PRIVATE_KEY);
  });

  it("fails on a key file of another account, an API that is off, a key that is gone and a user that is missing", async () => {
    const other = JSON.stringify({ type: "service_account", client_email: "other@example-project-1.iam.gserviceaccount.com", private_key: PRIVATE_KEY });
    const { fetch } = routeFetch(
      ...good(
        [
          { method: "GET", url: exact(serviceUrl("androidpublisher.googleapis.com")), reply: { body: { state: "DISABLED" } } },
          { method: "GET", url: exact(serviceUrl("iam.googleapis.com")), reply: { body: "[1]" } },
          { method: "GET", url: exact(`${accountPath}/keys/${KEY_ID}`), reply: { status: 404, body: {} } },
        ],
        { users: [] },
      ),
    );
    const checks = await provider.verify!(verifyCtxOf(fetch, { value: other }));
    expect(statusOf(checks)).toMatchObject({ "key-file": "fail", "apis-enabled": "fail", "key-exists": "fail", "play-access": "fail" });
    expect(checks.find((c) => c.id === "apis-enabled")!.detail).toBe("iam.googleapis.com, androidpublisher.googleapis.com");
    expect(JSON.stringify(checks)).not.toContain(PRIVATE_KEY);
  });

  it("warns when it cannot ask, without a value in the detail", async () => {
    const { fetch } = routeFetch(
      ...good([
        { method: "GET", url: exact(serviceUrl("iam.googleapis.com")), reply: { status: 403, body: { message: `no ${ACCESS} ${PRIVATE_KEY}` } } },
        { method: "GET", url: exact(`${accountPath}/keys/${KEY_ID}`), reply: { status: 500, body: {} } },
        { method: "GET", url: exact(usersList), reply: { status: 500, body: { message: `x ${CLIENT_SECRET} ${PRIVATE_KEY}` } } },
      ]),
    );
    const checks = await provider.verify!(verifyCtxOf(fetch));
    expect(statusOf(checks)).toMatchObject({ "apis-enabled": "warn", "key-exists": "warn", "play-access": "warn" });
    expectNoSecret(JSON.stringify(checks));
  });

  it("says so when the key id is missing", async () => {
    const { fetch } = routeFetch(...good());
    const checks = await provider.verify!(verifyCtxOf(fetch, { externalId: null }));
    expect(statusOf(checks)["key-exists"]).toBe("warn");
  });

  it("reports missing and surplus permissions in the Play Console", async () => {
    const lacking = routeFetch(...good([], { users: [{ email: EMAIL, grants: [{ packageName: APP, appLevelPermissions: ["CAN_VIEW_NON_FINANCIAL_DATA"] }] }] }));
    const a = (await provider.verify!(verifyCtxOf(lacking.fetch))).find((c) => c.id === "play-access")!;
    expect(a.status).toBe("fail");
    expect(a.detail).toContain(`${APP}: es fehlt`);
    expect(a.actual).toBeUndefined();
    const noGrant = routeFetch(...good([], { users: [{ email: EMAIL }] }));
    expect((await provider.verify!(verifyCtxOf(noGrant.fetch))).find((c) => c.id === "play-access")!.status).toBe("fail");
    const surplus = routeFetch(...good([], { users: [{ email: EMAIL, grants: [{ packageName: APP, appLevelPermissions: [...PLAY_TESTING_PERMISSIONS, PLAY_PRODUCTION_PERMISSION] }] }] }));
    const w = (await provider.verify!(verifyCtxOf(surplus.fetch))).find((c) => c.id === "play-access")!;
    expect(w.status).toBe("warn");
    expect(w.detail).toContain("productionRelease no");
    const wanted = routeFetch(...good([], { users: [{ email: EMAIL, grants: [{ packageName: APP, appLevelPermissions: [...PLAY_TESTING_PERMISSIONS, PLAY_PRODUCTION_PERMISSION] }] }] }));
    expect((await provider.verify!(verifyCtxOf(wanted.fetch, { params: { productionRelease: "yes" } }))).find((c) => c.id === "play-access")!.status).toBe("pass");
    const wantedButMissing = routeFetch(...good([], { users: [{ email: EMAIL, grants: granted }] }));
    expect((await provider.verify!(verifyCtxOf(wantedButMissing.fetch, { params: { productionRelease: "yes" } }))).find((c) => c.id === "play-access")!.status).toBe("fail");
  });
});

describe("revoking a key", () => {
  const revokeCtx = (f: typeof fetch): RevokeContext => ({ externalId: KEY_ID, secret: secretEntry({}), params: PARAMS, connections: store(), fetch: f });

  it("deletes the key by its id", async () => {
    const { fetch, calls } = routeFetch(token, { method: "DELETE", url: exact(`${accountPath}/keys/${KEY_ID}`), reply: { status: 200, body: {} } });
    await provider.revoke!(revokeCtx(fetch));
    expect(urls(calls)).toEqual(["POST oauth2.googleapis.com/token", `DELETE ${accountPath}/keys/${KEY_ID}`]);
  });

  it("counts a key that is already gone as done, and passes other errors on", async () => {
    const gone = routeFetch(token, { method: "DELETE", url: /keys\//, reply: { status: 404, body: {} } });
    await expect(provider.revoke!(revokeCtx(gone.fetch))).resolves.toBeUndefined();
    const denied = routeFetch(token, { method: "DELETE", url: /keys\//, reply: { status: 403, body: { message: ACCESS } } });
    const err = await fail(provider.revoke!(revokeCtx(denied.fetch)));
    expect(err.message).toContain("HTTP 403");
    expectNoSecret(err.message);
  });
});

describe("the RevenueCat hand-off of the registered provider", () => {
  it("is off by default and does not call RevenueCat", async () => {
    const registered = googlePlayProviders[0]!;
    const { fetch, calls } = routeFetch(...fresh());
    const out = await registered.issue!(ctx(fetch));
    expect(out.value.reveal()).toBe(KEY_FILE);
    expect(calls.some((c) => c.url.includes("revenuecat"))).toBe(false);
  });
});
