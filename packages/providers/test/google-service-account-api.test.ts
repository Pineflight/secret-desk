import { describe, expect, it, vi } from "vitest";
import { ConnectionStore, IssuedButFailedError, ParamsInvalidError, SecretValue, type IssueContext, type RevokeContext, type VerifyContext } from "@secret-desk/core";
import {
  GOOGLE_SCOPES,
  GOOGLE_SERVICE_ACCOUNT_API_PROVIDER,
  GOOGLE_SERVICE_ACCOUNT_REQUIRED_APIS,
  ProviderError,
  createDefaultRegistry,
  createGoogleServiceAccountApi,
  googleServiceAccountProviders,
  serializeGoogleCredential,
} from "../src/index.js";
import { issueCtx, routeFetch, secretEntry, type Call, type Route } from "./helpers.js";

// Every value is made up. No test calls Google: each API call is answered by a fixture.
const CLIENT_SECRET = "made-up-client-secret-0101";
const REFRESH = "made-up-refresh-token-0102";
const ACCESS = "made-up-access-token-0103";
const PROJECT = "example-project-1";
const ACCOUNT = "release-bot";
const EMAIL = `${ACCOUNT}@${PROJECT}.iam.gserviceaccount.com`;
const KEY_ID = "0123456789abcdef0123456789abcdef01234567";
const PRIVATE_KEY = "made-up-private-key-body-0109";
const KEY_FILE = JSON.stringify({ type: "service_account", project_id: PROJECT, client_email: EMAIL, private_key: PRIVATE_KEY });
const ROLE = "roles/example.viewer";
const ROLE2 = "roles/example.editor";
const ETAG = "etag-0001";
const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

const sleep = vi.fn(async () => undefined);
const provider = createGoogleServiceAccountApi({ sleep });
const enc = encodeURIComponent;

const store = (): ConnectionStore => {
  const s = new ConnectionStore();
  s.session.set("google", serializeGoogleCredential({ clientId: "123456789012-abcdefghijklmnop.apps.googleusercontent.com", clientSecret: CLIENT_SECRET, refreshToken: REFRESH }));
  return s;
};

const PARAMS = { projectId: PROJECT, accountId: ACCOUNT, displayName: "Release Bot" };

const exact = (path: string): RegExp => new RegExp(`^https://${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
const IAM = "iam.googleapis.com/v1";
const RM = `cloudresourcemanager.googleapis.com/v1/projects/${PROJECT}`;
const accountPath = `${IAM}/projects/${PROJECT}/serviceAccounts/${enc(EMAIL)}`;
const serviceUrl = (api: string): string => `serviceusage.googleapis.com/v1/projects/${PROJECT}/services/${api}`;

const done = { status: 200, body: { name: "operations/x", done: true } };
const token: Route = { method: "POST", url: exact("oauth2.googleapis.com/token"), reply: { body: { access_token: ACCESS, scope: GOOGLE_SCOPES.join(" "), expires_in: 3599 } } };
const enables = (apis: string[] = [...GOOGLE_SERVICE_ACCOUNT_REQUIRED_APIS]): Route[] => apis.map((api) => ({ method: "POST", url: exact(`${serviceUrl(api)}:enable`), reply: done }));
const createdKey = { status: 200, body: { name: `projects/${PROJECT}/serviceAccounts/${EMAIL}/keys/${KEY_ID}`, privateKeyData: b64(KEY_FILE), validBeforeTime: "2036-12-01T00:00:00Z" } };
const policyOf = (bindings: unknown[] = [], over: Record<string, unknown> = {}) => ({ etag: ETAG, version: 3, bindings, ...over });
const getPolicy = (bindings: unknown[] = [], over: Record<string, unknown> = {}): Route => ({ method: "POST", url: exact(`${RM}:getIamPolicy`), reply: { body: policyOf(bindings, over) } });
const setPolicy: Route = { method: "POST", url: exact(`${RM}:setIamPolicy`), reply: { body: policyOf() } };

/** The routes of a project that has nothing yet: the account and the key are created. */
const fresh = (over: Route[] = [], apis?: string[]): Route[] => [
  ...over,
  token,
  ...enables(apis),
  { method: "GET", url: exact(accountPath), reply: { status: 404, body: { error: { message: "not found" } } } },
  { method: "POST", url: exact(`${IAM}/projects/${PROJECT}/serviceAccounts`), reply: { body: { email: EMAIL } } },
  { method: "GET", url: exact(`${accountPath}/keys?keyTypes=USER_MANAGED`), reply: { body: {} } },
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
  it("is part of the default registry, uses the connection google and names the companion parameter", () => {
    const p = createDefaultRegistry().get(GOOGLE_SERVICE_ACCOUNT_API_PROVIDER)!;
    expect(p).toBe(googleServiceAccountProviders[0]);
    expect(p).toMatchObject({ id: "google-service-account-api", kind: "automatic", connection: "google", companionParams: ["serviceAccountEmailVariable"] });
    expect(p.params!.map((x) => x.key)).toEqual(["projectId", "accountId", "displayName", "enableApis", "projectRoles", "rotate", "serviceAccountEmailVariable"]);
    expect(p.guide!.steps.length).toBeGreaterThan(0);
  });

  it("checks the list patterns of the APIs and the roles", () => {
    const spec = (key: string) => new RegExp(createGoogleServiceAccountApi().params!.find((x) => x.key === key)!.pattern!);
    const apis = spec("enableApis");
    expect(apis.test("cloudresourcemanager.googleapis.com")).toBe(true);
    expect(apis.test("a.googleapis.com,b.googleapis.com")).toBe(true);
    expect(apis.test("a.googleapis.com, b.googleapis.com")).toBe(false);
    expect(apis.test("example.com")).toBe(false);
    const roles = spec("projectRoles");
    expect(roles.test(ROLE)).toBe(true);
    expect(roles.test(`${ROLE},${ROLE2}`)).toBe(true);
    expect(roles.test("viewer")).toBe(false);
    expect(roles.test("")).toBe(false);
  });

  it("lists what the review has to look at, and names what is missing in an incomplete entry", () => {
    const items = provider.reviewChecklist!(secretEntry({ params: { ...PARAMS, projectRoles: `${ROLE}, ${ROLE2}` } }));
    expect(items[0]).toContain(EMAIL);
    expect(items[1]).toBe(`Projekt-Rollen des Kontos: ${ROLE}, ${ROLE2}`);
    expect(items[2]).toContain("genau einen");
    expect(provider.reviewChecklist!(secretEntry({ params: PARAMS }))[1]).toBe("Keine Projekt-Rollen (projectRoles leer)");
    const bare = provider.reviewChecklist!(secretEntry({ params: {} }));
    expect(bare[0]).toContain("service-account@<projectId>.iam.gserviceaccount.com");
    expect(bare[1]).toContain("Keine Projekt-Rollen");
  });
});

describe("parameters", () => {
  it("names every missing or invalid parameter before any call", async () => {
    const { fetch, calls } = routeFetch(...fresh());
    const none = (await fail(provider.issue!({ ...issueCtx(fetch, {}), params: {}, connections: store() }))) as ParamsInvalidError;
    expect(none).toBeInstanceOf(ParamsInvalidError);
    expect(none.problems.map((p) => [p.key, p.code])).toEqual([["projectId", "missing"]]);
    const bad = { projectId: "Not A Project", accountId: "A", displayName: "x", enableApis: "example.com", projectRoles: "viewer" };
    const err = (await fail(provider.issue!(ctx(fetch, bad)))) as ParamsInvalidError;
    expect(err.problems.map((p) => p.key)).toEqual(["projectId", "accountId", "displayName", "enableApis", "projectRoles"]);
    expect(calls).toHaveLength(0);
  });

  it("refuses more APIs or roles than the limit", async () => {
    const { fetch, calls } = routeFetch(...fresh());
    const apis = Array.from({ length: 11 }, (_, i) => `api${i}.googleapis.com`).join(",");
    const roles = Array.from({ length: 11 }, (_, i) => `roles/example.role${i}`).join(",");
    const err = (await fail(provider.issue!(ctx(fetch, { enableApis: apis, projectRoles: roles })))) as ParamsInvalidError;
    expect(err.problems.map((p) => p.key)).toEqual(["enableApis", "projectRoles"]);
    expect(calls).toHaveLength(0);
  });

  it("applies the defaults, drops blank values and removes duplicate APIs", async () => {
    const defaultEmail = `service-account@${PROJECT}.iam.gserviceaccount.com`;
    const defaultPath = `${IAM}/projects/${PROJECT}/serviceAccounts/${enc(defaultEmail)}`;
    const defaultFile = JSON.stringify({ type: "service_account", client_email: defaultEmail, private_key: PRIVATE_KEY });
    const defaultKey = { name: `projects/${PROJECT}/serviceAccounts/${defaultEmail}/keys/${KEY_ID}`, privateKeyData: b64(defaultFile) };
    const { fetch, calls } = routeFetch(
      token,
      ...enables(["iam.googleapis.com", "cloudresourcemanager.googleapis.com"]),
      { method: "GET", url: exact(defaultPath), reply: { status: 404, body: {} } },
      { method: "POST", url: exact(`${IAM}/projects/${PROJECT}/serviceAccounts`), reply: { body: {} } },
      { method: "GET", url: exact(`${defaultPath}/keys?keyTypes=USER_MANAGED`), reply: { body: {} } },
      { method: "POST", url: exact(`${defaultPath}/keys`), reply: { body: defaultKey } },
    );
    const params = { projectId: PROJECT, accountId: "", displayName: "   ", enableApis: "iam.googleapis.com,cloudresourcemanager.googleapis.com,cloudresourcemanager.googleapis.com" };
    const out = await provider.issue!({ ...issueCtx(fetch, params), params, connections: store() });
    expect(out.value.reveal()).toBe(defaultFile);
    const enabled = calls.filter((c) => c.url.includes(":enable")).map((c) => c.url);
    expect(enabled).toEqual([`https://${serviceUrl("iam.googleapis.com")}:enable`, `https://${serviceUrl("cloudresourcemanager.googleapis.com")}:enable`]);
    expect(bodyOf(calls.find((c) => c.url.endsWith("/serviceAccounts") && c.method === "POST")!)).toEqual({ accountId: "service-account", serviceAccount: { displayName: "Service Account" } });
  });

  it("needs the connection google", async () => {
    const { fetch } = routeFetch(...fresh());
    const bare = { ...ctx(fetch), connections: new ConnectionStore() };
    expect((await fail(provider.issue!(bare))).name).toBe("NotConnectedError");
  });
});

describe("enabling the APIs", () => {
  it("enables IAM first and then the named APIs, in order", async () => {
    const { fetch, calls } = routeFetch(...fresh([], ["iam.googleapis.com", "cloudresourcemanager.googleapis.com"]));
    await provider.issue!(ctx(fetch, { enableApis: "cloudresourcemanager.googleapis.com" }));
    expect(urls(calls).slice(1, 3)).toEqual([`POST ${serviceUrl("iam.googleapis.com")}:enable`, `POST ${serviceUrl("cloudresourcemanager.googleapis.com")}:enable`]);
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
      await createGoogleServiceAccountApi().issue!(ctx(fetch));
      expect(timer).toHaveBeenCalledWith(expect.any(Function), 2000);
    } finally {
      timer.mockRestore();
    }
  });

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
    sleep.mockClear();
    const never = routeFetch(
      ...fresh([
        { method: "POST", url: exact(`${serviceUrl("iam.googleapis.com")}:enable`), reply: { body: { name: "operations/slow", done: false } } },
        { method: "GET", url: exact("serviceusage.googleapis.com/v1/operations/slow"), reply: { body: { name: "operations/slow", done: false } } },
      ]),
    );
    expect((await fail(provider.issue!(ctx(never.fetch)))).message).toContain("noch nicht aktiv");
    expect(sleep).toHaveBeenCalledTimes(30);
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
  });
});

describe("the service account", () => {
  const SERVICE_OFF = { status: 403, body: { error: { message: "Identity and Access Management (IAM) API has not been used in project 1 before or it is disabled.", status: "PERMISSION_DENIED", details: [{ reason: "SERVICE_DISABLED" }] } } };

  it("reuses an existing account and creates nothing", async () => {
    const { fetch, calls } = routeFetch(...fresh([{ method: "GET", url: exact(accountPath), reply: { body: { email: EMAIL } } }]));
    await provider.issue!(ctx(fetch));
    expect(urls(calls)).not.toContain(`POST ${IAM}/projects/${PROJECT}/serviceAccounts`);
  });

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
    const createBroken = routeFetch(...fresh([{ method: "POST", url: exact(`${IAM}/projects/${PROJECT}/serviceAccounts`), reply: { status: 500, body: {} } }]));
    expect((await fail(provider.issue!(ctx(createBroken.fetch)))).message).toContain("HTTP 500");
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

  it("reads a key list that is no object as empty", async () => {
    const { fetch, calls } = routeFetch(...fresh([{ method: "GET", url: exact(`${accountPath}/keys?keyTypes=USER_MANAGED`), reply: { status: 200, body: "[1]" } }]));
    await provider.issue!(ctx(fetch));
    expect(urls(calls)).toContain(`POST ${accountPath}/keys`);
  });
});

describe("project roles", () => {
  const withRoles = (policy: Route, over: Route[] = [], apis?: string[]): Route[] => fresh([...over, policy, setPolicy], apis);
  const member = `serviceAccount:${EMAIL}`;

  it("reads the policy at version 3 and adds the account as a member of a new role, keeping the etag", async () => {
    const { fetch, calls } = routeFetch(...withRoles(getPolicy([{ role: "roles/example.other", members: ["user:someone@example.com"] }])));
    await provider.issue!(ctx(fetch, { projectRoles: ROLE }));
    const read = calls.find((c) => c.url.endsWith(":getIamPolicy"))!;
    expect(bodyOf(read)).toEqual({ options: { requestedPolicyVersion: 3 } });
    const write = bodyOf(calls.find((c) => c.url.endsWith(":setIamPolicy"))!);
    expect(write).toEqual({
      policy: {
        etag: ETAG,
        version: 3,
        bindings: [
          { role: "roles/example.other", members: ["user:someone@example.com"] },
          { role: ROLE, members: [member] },
        ],
      },
    });
  });

  it("adds the member to an existing unconditional binding and keeps the other members", async () => {
    const { fetch, calls } = routeFetch(...withRoles(getPolicy([{ role: ROLE, members: ["user:someone@example.com"] }])));
    await provider.issue!(ctx(fetch, { projectRoles: ROLE }));
    const write = bodyOf(calls.find((c) => c.url.endsWith(":setIamPolicy"))!) as { policy: { bindings: unknown[] } };
    expect(write.policy.bindings).toEqual([{ role: ROLE, members: ["user:someone@example.com", member] }]);
  });

  it("creates a binding when only a conditional binding of the role exists, and leaves the conditional one as it is", async () => {
    const conditional = { role: ROLE, members: ["user:someone@example.com"], condition: { title: "Example" } };
    const { fetch, calls } = routeFetch(...withRoles(getPolicy([conditional])));
    await provider.issue!(ctx(fetch, { projectRoles: ROLE }));
    const write = bodyOf(calls.find((c) => c.url.endsWith(":setIamPolicy"))!) as { policy: { bindings: unknown[] } };
    expect(write.policy.bindings).toEqual([conditional, { role: ROLE, members: [member] }]);
  });

  it("replaces a binding whose member list is missing with a list that holds the account", async () => {
    const { fetch, calls } = routeFetch(...withRoles(getPolicy([{ role: ROLE }])));
    await provider.issue!(ctx(fetch, { projectRoles: ROLE }));
    const write = bodyOf(calls.find((c) => c.url.endsWith(":setIamPolicy"))!) as { policy: { bindings: unknown[] } };
    expect(write.policy.bindings).toEqual([{ role: ROLE, members: [member] }]);
  });

  it("writes nothing when every role already holds the account, and when the policy has no bindings field", async () => {
    const granted = getPolicy([{ role: ROLE, members: [member] }]);
    const a = routeFetch(...withRoles(granted));
    await provider.issue!(ctx(a.fetch, { projectRoles: ROLE }));
    expect(urls(a.calls).some((u) => u.endsWith(":setIamPolicy"))).toBe(false);
    const empty: Route = { method: "POST", url: exact(`${RM}:getIamPolicy`), reply: { body: { etag: ETAG } } };
    const b = routeFetch(...fresh([empty, setPolicy]));
    await provider.issue!(ctx(b.fetch, { projectRoles: ROLE }));
    const write = bodyOf(b.calls.find((c) => c.url.endsWith(":setIamPolicy"))!) as { policy: { bindings: unknown[] } };
    expect(write.policy.bindings).toEqual([{ role: ROLE, members: [member] }]);
  });

  it("grants every named role in one write", async () => {
    const { fetch, calls } = routeFetch(...withRoles(getPolicy([])));
    await provider.issue!(ctx(fetch, { projectRoles: `${ROLE},${ROLE2}` }));
    expect(calls.filter((c) => c.url.endsWith(":setIamPolicy"))).toHaveLength(1);
    const write = bodyOf(calls.find((c) => c.url.endsWith(":setIamPolicy"))!) as { policy: { bindings: unknown[] } };
    expect(write.policy.bindings).toEqual([
      { role: ROLE, members: [member] },
      { role: ROLE2, members: [member] },
    ]);
  });

  it("does not touch the project policy when no role is named", async () => {
    const { fetch, calls } = routeFetch(...fresh());
    await provider.issue!(ctx(fetch));
    expect(calls.filter((c) => c.url.includes("cloudresourcemanager"))).toHaveLength(0);
  });

  it("reads again and writes again when Google reports a conflicting policy change", async () => {
    sleep.mockClear();
    let writes = 0;
    const conflict: Route = { method: "POST", url: exact(`${RM}:setIamPolicy`), reply: () => (writes++ < 1 ? { status: 409, body: { error: { message: "There were concurrent policy changes" } } } : { body: policyOf() }) };
    const { fetch, calls } = routeFetch(...fresh([getPolicy([]), conflict]));
    await provider.issue!(ctx(fetch, { projectRoles: ROLE }));
    expect(calls.filter((c) => c.url.endsWith(":getIamPolicy"))).toHaveLength(2);
    expect(calls.filter((c) => c.url.endsWith(":setIamPolicy"))).toHaveLength(2);
    expect(sleep).toHaveBeenCalledWith(5000);
  });

  it("gives up after the attempts and passes the conflict on", async () => {
    sleep.mockClear();
    const conflict: Route = { method: "POST", url: exact(`${RM}:setIamPolicy`), reply: { status: 409, body: { error: { message: "concurrent" } } } };
    const { fetch, calls } = routeFetch(...fresh([getPolicy([]), conflict]));
    const err = await fail(provider.issue!(ctx(fetch, { projectRoles: ROLE })));
    expect(err.message).toContain("HTTP 409");
    expect(calls.filter((c) => c.url.endsWith(":setIamPolicy"))).toHaveLength(5);
    expect(calls.filter((c) => c.url.endsWith(":getIamPolicy"))).toHaveLength(5);
    expect(calls.filter((c) => c.url.includes("/keys"))).toHaveLength(1);
  });

  it("explains a refusal to read or to write the policy, and passes other errors on", async () => {
    const readDenied = routeFetch(...fresh([{ method: "POST", url: exact(`${RM}:getIamPolicy`), reply: { status: 403, body: {} } }]));
    const e1 = await fail(provider.issue!(ctx(readDenied.fetch, { projectRoles: ROLE })));
    expect(e1.message).toContain("Projekt-IAM lesen: Google verweigert den Zugriff");
    expect(e1.message).toContain("cloudresourcemanager.googleapis.com");
    const readBroken = routeFetch(...fresh([{ method: "POST", url: exact(`${RM}:getIamPolicy`), reply: { status: 500, body: {} } }]));
    expect((await fail(provider.issue!(ctx(readBroken.fetch, { projectRoles: ROLE })))).message).toContain("HTTP 500");
    const writeDenied = routeFetch(...withRoles(getPolicy([]), [{ method: "POST", url: exact(`${RM}:setIamPolicy`), reply: { status: 403, body: {} } }]));
    const e2 = await fail(provider.issue!(ctx(writeDenied.fetch, { projectRoles: ROLE })));
    expect(e2.message).toContain("Projekt-IAM schreiben: Google verweigert den Zugriff");
    expect(e2.message).toContain("setIamPolicy");
    // Nothing was written, so no key was created.
    expect(writeDenied.calls.filter((c) => c.url.endsWith("/keys") && c.method === "POST")).toHaveLength(0);
    const writeBroken = routeFetch(...withRoles(getPolicy([]), [{ method: "POST", url: exact(`${RM}:setIamPolicy`), reply: { status: 500, body: {} } }]));
    expect((await fail(provider.issue!(ctx(writeBroken.fetch, { projectRoles: ROLE })))).message).toContain("HTTP 500");
  });

  it("refuses an answer that cannot be written back safely, without changing anything", async () => {
    const answers: unknown[] = [
      "[1]",
      { bindings: [] },
      { etag: "", bindings: [] },
      { etag: ETAG, bindings: {} },
      { etag: ETAG, bindings: ["x"] },
    ];
    for (const body of answers) {
      const { fetch, calls } = routeFetch(...fresh([{ method: "POST", url: exact(`${RM}:getIamPolicy`), reply: { status: 200, body } }, setPolicy]));
      const err = await fail(provider.issue!(ctx(fetch, { projectRoles: ROLE })));
      expect(err.message).toContain("Unerwartete Antwort");
      expect(calls.filter((c) => c.url.endsWith(":setIamPolicy"))).toHaveLength(0);
      expect(calls.filter((c) => c.url.endsWith("/keys") && c.method === "POST")).toHaveLength(0);
    }
  });

  it("waits for the resource manager API when it was only just enabled", async () => {
    sleep.mockClear();
    let n = 0;
    const off: Route = { method: "POST", url: exact(`${RM}:getIamPolicy`), reply: () => (n++ < 1 ? { status: 403, body: { error: { message: "x", details: [{ reason: "SERVICE_DISABLED" }] } } } : { body: policyOf() }) };
    const { fetch } = routeFetch(...fresh([off, setPolicy], ["iam.googleapis.com", "cloudresourcemanager.googleapis.com"]));
    await provider.issue!(ctx(fetch, { projectRoles: ROLE, enableApis: "cloudresourcemanager.googleapis.com" }));
    expect(sleep).toHaveBeenCalledWith(5000);
  });
});

describe("an account that already has a key", () => {
  const withKey = (): Route[] => fresh([{ method: "GET", url: exact(`${accountPath}/keys?keyTypes=USER_MANAGED`), reply: { body: { keys: [{ name: `projects/${PROJECT}/serviceAccounts/${EMAIL}/keys/${KEY_ID}` }, {}] } } }]);

  it("refuses before the project policy is read, and creates no key", async () => {
    const { fetch, calls } = routeFetch(...withKey(), getPolicy([]));
    const err = await fail(provider.issue!(ctx(fetch, { projectRoles: ROLE })));
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.message).toContain("schon einen Schluessel");
    expect(err.message).toContain("rotate");
    expect(calls.filter((c) => c.url.includes("cloudresourcemanager"))).toHaveLength(0);
    expect(calls.filter((c) => c.method === "POST" && c.url.endsWith("/keys"))).toHaveLength(0);
  });

  it("creates a new key with rotate confirmed and leaves the old one for the revoke gate", async () => {
    const { fetch, calls } = routeFetch(...withKey());
    const out = await provider.issue!(ctx(fetch, { rotate: "confirmed" }));
    expect(out.externalId).toBe(KEY_ID);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("treats any other rotate value as no", async () => {
    const { fetch } = routeFetch(...withKey());
    await expect(provider.issue!(ctx(fetch, { rotate: "yes" }))).rejects.toBeInstanceOf(ProviderError);
  });
});

describe("the key", () => {
  it("explains a refusal and names the organization policy", async () => {
    const { fetch } = routeFetch(...fresh([{ method: "POST", url: exact(`${accountPath}/keys`), reply: { status: 403, body: { error: { message: "Key creation is not allowed on this service account." } } } }]));
    const err = await fail(provider.issue!(ctx(fetch)));
    expect(err.message).toContain("Schluessel anlegen: Google verweigert den Zugriff");
    expect(err.message).toContain("iam.disableServiceAccountKeyCreation");
  });

  it("passes other key errors on", async () => {
    const { fetch } = routeFetch(...fresh([{ method: "POST", url: exact(`${accountPath}/keys`), reply: { status: 500, body: { error: { message: "boom" } } } }]));
    expect((await fail(provider.issue!(ctx(fetch)))).message).toContain("HTTP 500");
  });

  it("waits when the account is not visible yet", async () => {
    sleep.mockClear();
    let n = 0;
    const { fetch } = routeFetch(...fresh([{ method: "POST", url: exact(`${accountPath}/keys`), reply: () => (n++ < 1 ? { status: 404, body: {} } : createdKey) }]));
    expect((await provider.issue!(ctx(fetch))).externalId).toBe(KEY_ID);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("hands an unusable answer to the revoke gate with the key id, and never repeats the key", async () => {
    const other = JSON.stringify({ type: "service_account", client_email: "other@example-project-1.iam.gserviceaccount.com", private_key: PRIVATE_KEY });
    const answers: unknown[] = [
      { name: `projects/${PROJECT}/serviceAccounts/${EMAIL}/keys/${KEY_ID}` },
      { name: `projects/${PROJECT}/serviceAccounts/${EMAIL}/keys/${KEY_ID}`, privateKeyData: "!!not base64!!" },
      { name: `projects/${PROJECT}/serviceAccounts/${EMAIL}/keys/${KEY_ID}`, privateKeyData: b64("not json") },
      { name: `projects/${PROJECT}/serviceAccounts/${EMAIL}/keys/${KEY_ID}`, privateKeyData: b64(other) },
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
    // No answer body at all: no key id either.
    const empty = routeFetch(...fresh([{ method: "POST", url: exact(`${accountPath}/keys`), reply: { status: 200, body: "[1]" } }]));
    const noId = (await fail(provider.issue!(ctx(empty.fetch)))) as IssuedButFailedError;
    expect(noId).toBeInstanceOf(IssuedButFailedError);
    expect(noId.externalId).toBeUndefined();
    expect(noId.replacedOld).toBe(false);
  });

  it("returns a key without an id when Google names none", async () => {
    for (const name of ["", 5]) {
      const { fetch } = routeFetch(...fresh([{ method: "POST", url: exact(`${accountPath}/keys`), reply: { body: { name, privateKeyData: b64(KEY_FILE) } } }]));
      expect((await provider.issue!(ctx(fetch))).externalId).toBeUndefined();
    }
  });

  it("returns the key with a companion only when a variable entry is named", async () => {
    const { fetch } = routeFetch(...fresh());
    const plain = await provider.issue!(ctx(fetch));
    expect(plain.companions).toBeUndefined();
    expect(plain.expiresAt).toBeNull();
    const named = await provider.issue!(ctx(fetch, { serviceAccountEmailVariable: "var-example-email" }));
    expect(named.companions?.map((c) => [c.entryId, c.value.reveal(), c.kind])).toEqual([["var-example-email", EMAIL, "variable"]]);
  });
});

describe("issuing on a fresh project", () => {
  it("enables the APIs, creates the account, grants the roles and creates the key last", async () => {
    const { fetch, calls } = routeFetch(...fresh([getPolicy([]), setPolicy]));
    const out = await provider.issue!(ctx(fetch, { serviceAccountEmailVariable: "var-example-email", projectRoles: ROLE }));
    expect(out.value.reveal()).toBe(KEY_FILE);
    expect(out.externalId).toBe(KEY_ID);
    expect(urls(calls)).toEqual([
      "POST oauth2.googleapis.com/token",
      `POST ${serviceUrl("iam.googleapis.com")}:enable`,
      `GET ${accountPath}`,
      `POST ${IAM}/projects/${PROJECT}/serviceAccounts`,
      `GET ${accountPath}/keys?keyTypes=USER_MANAGED`,
      `POST ${RM}:getIamPolicy`,
      `POST ${RM}:setIamPolicy`,
      `POST ${accountPath}/keys`,
    ]);
    const byUrl = (u: string, m: string) => calls.find((c) => c.method === m && c.url.endsWith(u))!;
    expect(bodyOf(byUrl("/serviceAccounts", "POST"))).toEqual({ accountId: ACCOUNT, serviceAccount: { displayName: "Release Bot" } });
    expect(bodyOf(byUrl("/keys", "POST"))).toEqual({ privateKeyType: "TYPE_GOOGLE_CREDENTIALS_FILE", keyAlgorithm: "KEY_ALG_RSA_2048" });
    // Every Google call carries the access token as bearer; the token call carries none.
    for (const c of calls.slice(1)) expect(c.headers["Authorization"]).toBe(`Bearer ${ACCESS}`);
    // No address holds a secret.
    for (const c of calls) expectNoSecret(c.url);
  });

  it("answers the key of a created account with no companion and an unnamed key id", async () => {
    const { fetch } = routeFetch(...fresh([{ method: "POST", url: exact(`${accountPath}/keys`), reply: { body: { privateKeyData: b64(KEY_FILE) } } }]));
    const out = await provider.issue!(ctx(fetch));
    expect(out.externalId).toBeUndefined();
    expect(out.value.reveal()).toBe(KEY_FILE);
    expect(out.companions).toBeUndefined();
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
  const good = (over: Route[] = []): Route[] => [...over, token, { method: "GET", url: exact(`${accountPath}/keys/${KEY_ID}`), reply: { body: { name: "k" } } }];
  const statusOf = (checks: { id: string; status: string }[]) => Object.fromEntries(checks.map((c) => [c.id, c.status]));

  it("passes when the key is there", async () => {
    const { fetch } = routeFetch(...good());
    const checks = await provider.verify!(verifyCtxOf(fetch));
    expect(statusOf(checks)).toEqual({ "key-file": "pass", "key-exists": "pass", "key-unused": "info" });
    expect(JSON.stringify(checks)).not.toContain(PRIVATE_KEY);
  });

  it("fails on a key file of another account and on a key that is gone", async () => {
    const other = JSON.stringify({ type: "service_account", client_email: "other@example-project-1.iam.gserviceaccount.com", private_key: PRIVATE_KEY });
    const { fetch } = routeFetch(...good([{ method: "GET", url: exact(`${accountPath}/keys/${KEY_ID}`), reply: { status: 404, body: {} } }]));
    const checks = await provider.verify!(verifyCtxOf(fetch, { value: other }));
    expect(statusOf(checks)).toMatchObject({ "key-file": "fail", "key-exists": "fail" });
    expect(JSON.stringify(checks)).not.toContain(PRIVATE_KEY);
  });

  it("checks a value that is not a key file at all, without echoing it", async () => {
    for (const value of ["not json", "[1]", JSON.stringify({ type: "service_account" })]) {
      const { fetch } = routeFetch(...good());
      const checks = await provider.verify!(verifyCtxOf(fetch, { value }));
      expect(statusOf(checks)["key-file"]).toBe("fail");
      expect(JSON.stringify(checks)).not.toContain(value);
    }
  });

  it("warns when it cannot ask, without a value in the detail", async () => {
    const { fetch } = routeFetch(
      ...good([{ method: "GET", url: exact(`${accountPath}/keys/${KEY_ID}`), reply: { status: 500, body: {} } }]),
    );
    const checks = await provider.verify!(verifyCtxOf(fetch));
    expect(statusOf(checks)["key-exists"]).toBe("warn");
    const raw = routeFetch(...good([{ method: "GET", url: exact(`${accountPath}/keys/${KEY_ID}`), reply: { status: 500, body: { message: `x ${ACCESS} ${PRIVATE_KEY} ${CLIENT_SECRET}` } } }]));
    const warned = await provider.verify!(verifyCtxOf(raw.fetch));
    expect(statusOf(warned)["key-exists"]).toBe("warn");
    expectNoSecret(JSON.stringify(warned));
  });

  it("says so when the key id is missing", async () => {
    const { fetch } = routeFetch(...good());
    const checks = await provider.verify!(verifyCtxOf(fetch, { externalId: null }));
    expect(statusOf(checks)["key-exists"]).toBe("warn");
  });

  it("checks the project roles only when some are named", async () => {
    const none = routeFetch(...good());
    expect(statusOf(await provider.verify!(verifyCtxOf(none.fetch)))["project-roles"]).toBeUndefined();
    expect(none.calls.some((c) => c.url.includes("cloudresourcemanager"))).toBe(false);
    const member = `serviceAccount:${EMAIL}`;
    const held = routeFetch(...good([getPolicy([{ role: ROLE, members: [member] }, { role: ROLE2, members: [member], condition: { title: "x" } }])]));
    const a = (await provider.verify!(verifyCtxOf(held.fetch, { params: { projectRoles: `${ROLE},${ROLE2}` } }))).find((c) => c.id === "project-roles")!;
    expect(a.status).toBe("fail");
    expect(a.detail).toBe(ROLE2);
    const all = routeFetch(...good([getPolicy([{ role: ROLE, members: [member] }])]));
    expect((await provider.verify!(verifyCtxOf(all.fetch, { params: { projectRoles: ROLE } }))).find((c) => c.id === "project-roles")!.status).toBe("pass");
    const broken = routeFetch(...good([{ method: "POST", url: exact(`${RM}:getIamPolicy`), reply: { status: 500, body: { message: `no ${CLIENT_SECRET}` } } }]));
    const w = (await provider.verify!(verifyCtxOf(broken.fetch, { params: { projectRoles: ROLE } }))).find((c) => c.id === "project-roles")!;
    expect(w.status).toBe("warn");
    expectNoSecret(JSON.stringify(w));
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

  it("refuses an entry without the project ID before any call", async () => {
    const { fetch, calls } = routeFetch(token);
    const bare = { ...revokeCtx(fetch), params: {} };
    expect(await fail(provider.revoke!(bare))).toBeInstanceOf(ParamsInvalidError);
    expect(calls).toHaveLength(0);
  });
});
