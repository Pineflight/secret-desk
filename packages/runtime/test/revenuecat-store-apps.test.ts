import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeDriver } from "@secret-desk/automation";
import { describe, expect, it } from "vitest";
import { requestIssuance } from "../src/agent-api.js";
import { createLocalRuntime, createRuntime } from "../src/runtime.js";

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "sd-store-apps-"));
  await writeFile(join(dir, "inventory.yaml"), "version: 1\nsecrets: []\n");
  await writeFile(join(dir, "secret-desk.config.yaml"), "inventory: ./inventory.yaml\ngithub:\n  owner: acme\n  auth: { type: pat, source: { type: env, name: GH_TEST } }\n");
  return createRuntime(join(dir, "secret-desk.config.yaml"), { vault: null, env: { GH_TEST: "ghp_x" } as unknown as NodeJS.ProcessEnv, fetch: (async () => new Response(null, { status: 404 })) as unknown as typeof fetch, automationDriver: () => new FakeDriver({}) });
}

describe("store credential recipes carry the RevenueCat hand-off (SD-143)", () => {
  it("registers the In-App Purchase key recipe with its companions and the hand-off parameters", async () => {
    const rt = await setup();
    const p = rt.providers.get("app-store-connect-in-app-purchase-key-browser")!;
    expect(p).toMatchObject({ id: "app-store-connect-in-app-purchase-key-browser", kind: "automatic" });
    expect(p.companionParams).toEqual(["keyIdEntry", "issuerIdEntry"]);
    expect(p.params!.map((s) => s.key)).toEqual(["keyName", "keyIdEntry", "issuerIdEntry", "revenuecatSync", "revenuecatProject", "revenuecatAppName", "bundleId"]);
    // Without the switch the provider is a plain key recipe: it does not claim a connection.
    expect(p.connection).toBeUndefined();
  });
  it("registers the Google Play service account recipe with the Play hand-off parameters", async () => {
    const rt = await setup();
    const p = rt.providers.get("google-play-service-account-browser")!;
    const keys = p.params!.map((s) => s.key);
    expect(keys).toEqual(expect.arrayContaining(["projectId", "revenuecatSync", "revenuecatProject", "revenuecatAppName", "packageName"]));
    expect(keys).not.toContain("bundleId");
  });
  it("leaves the other recipes alone", async () => {
    const rt = await setup();
    const p = rt.providers.get("app-store-connect-team-key-browser")!;
    expect(p.params!.some((s) => s.key === "revenuecatSync")).toBe(false);
  });
});

// Made-up values only: the key text, the key id, the issuer id and the RevenueCat write key.
const KEY_TEXT = "tok_madeupkeytextvalue01";
const KEY_ID = "ABCDE12345";
const ISSUER = "11111111-2222-3333-4444-555555555555";
const WRITE_KEY = "sk_made_up_revenuecat_write_key";
const APPS = "https://api.revenuecat.com/v2/projects/projexample1/apps";

/** A recipe with the same id as the real one, reading the key from the page (the real one downloads a file). */
function recipeText(id: string, companions: boolean): string {
  const params = companions
    ? `params:
  - key: keyIdEntry
    label: Variable fuer die Schluessel-ID
    pattern: "^[a-z0-9][a-z0-9-]*$"
    default: app-store-connect-iap-key-id
  - key: issuerIdEntry
    label: Variable fuer die Aussteller-ID
    pattern: "^[a-z0-9][a-z0-9-]*$"
    default: app-store-connect-iap-issuer-id
`
    : "";
  const extra = companions
    ? `  companions:
    keyId:
      find: { css: "#kid" }
      pattern: "^([A-Z0-9]{10})$"
      entryParam: keyIdEntry
      kind: variable
    issuerId:
      find: { css: "#iss" }
      pattern: "^([0-9a-f-]{36})$"
      entryParam: issuerIdEntry
      kind: variable
`
    : "";
  return `# STATUS: nicht gegen die echte Seite geprueft
id: ${id}
label: Test-Schluessel
host: example.test
${params}login:
  expect: { url: "^https://example\\\\.test/keys" }
  message: Bitte anmelden
steps:
  - goto: "https://example.test/keys/new?name={{name}}"
  - fill: { label: Name, value: "{{name}}" }
  - click: { role: button, name: Create, createsToken: true }
capture:
  token:
    find: { css: "#tok" }
    pattern: "^(tok_[a-z0-9]+)$"
    timeoutSeconds: 0.05
${extra}  externalId: { from: name }
mask: [{ css: "#tok" }]
`;
}

const IAP_INVENTORY = `version: 1
secrets:
  - id: iap-key-test
    name: APP_STORE_CONNECT_IAP_PRIVATE_KEY
    stage: production
    service: app-store-connect
    provider: app-store-connect-in-app-purchase-key-browser
    expiry: none
    params: { keyIdEntry: iap-key-id, issuerIdEntry: iap-issuer-id, revenuecatSync: "yes", revenuecatProject: projexample1, bundleId: com.example.app, revenuecatAppName: "Example App (App Store)" }
    places: [{ repo: acme-app, scope: repository }]
  - id: team-key-test
    name: APP_STORE_CONNECT_TEAM_KEY
    stage: production
    service: app-store-connect
    provider: app-store-connect-team-key-browser
    expiry: none
    places: [{ repo: acme-app, scope: repository }]
variables:
  - { id: iap-key-id, name: APP_STORE_CONNECT_IAP_KEY_ID, stage: production, places: [{ repo: acme-app, scope: repository }] }
  - { id: iap-issuer-id, name: APP_STORE_CONNECT_IAP_ISSUER_ID, stage: production, places: [{ repo: acme-app, scope: repository }] }
`;

const human = { kind: "human", name: "alice" } as const;

/** A local runtime with both store recipes, a fake browser and a mocked RevenueCat API (no apps yet, so the hand-off creates one). */
async function runtimeWithStoreRecipes() {
  const dir = await mkdtemp(join(tmpdir(), "sd-store-apps-run-"));
  await mkdir(join(dir, "recipes"));
  await writeFile(join(dir, "recipes", "iap.yaml"), recipeText("app-store-connect-in-app-purchase-key", true));
  await writeFile(join(dir, "recipes", "team.yaml"), recipeText("app-store-connect-team-key", false));
  await writeFile(join(dir, "inventory.yaml"), IAP_INVENTORY);
  await writeFile(join(dir, "secret-desk.config.yaml"), "inventory: ./inventory.yaml\ngithub:\n  owner: acme\n  auth: { type: pat, source: { type: env, name: GH_TEST } }\n");
  const rcCalls: { method: string; url: string; headers: Record<string, string>; body: string | undefined }[] = [];
  const fetchMock = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (!u.startsWith("https://api.revenuecat.com/v2/")) return new Response(null, { status: 404 });
    const method = init?.method ?? "GET";
    rcCalls.push({ method, url: u, headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body as string | undefined });
    if (method === "GET") return new Response(JSON.stringify({ object: "list", items: [], next_page: null }), { status: 200 });
    return new Response(JSON.stringify({ id: "appnew1" }), { status: 201 });
  }) as unknown as typeof fetch;
  const drivers: FakeDriver[] = [];
  const rt = await createLocalRuntime(join(dir, "secret-desk.config.yaml"), {
    vault: null,
    env: { GH_TEST: "ghp_x", SECRET_DESK_LOGIN_CHECK_TIMEOUT_MS: "20" } as unknown as NodeJS.ProcessEnv,
    fetch: fetchMock,
    bundledRecipes: null,
    automationDriver: () => {
      const d = new FakeDriver({
        url: "about:blank",
        visible: ['Feld "Name"', 'button "Create"'],
        pollMs: 5,
        on: (e, drv) => {
          if (e.action === "goto") drv.url = "https://example.test/keys/new";
          if (e.action === "click") {
            for (const [sel, text] of [["css #tok", KEY_TEXT], ["css #kid", KEY_ID], ["css #iss", ISSUER]] as const) {
              drv.visible.add(sel);
              drv.texts.set(sel, text);
            }
          }
        },
      });
      drivers.push(d);
      return d;
    },
  });
  rt.connections.session.set("revenuecat-write", WRITE_KEY, null);
  return { rt, drivers, rcCalls };
}

describe("store credential recipes: end to end through the automation manager", () => {
  it("a run with revenuecatSync yes hands the key to the RevenueCat API once, with the write key, and keeps the key text out of the result", async () => {
    const { rt, drivers, rcCalls } = await runtimeWithStoreRecipes();
    const r = await requestIssuance(rt, human, "iap-key-test");
    expect(r.status).toBe("awaiting-review");
    expect(drivers).toHaveLength(1);
    const posts = rcCalls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).toBe(APPS);
    expect(posts[0]!.headers["Authorization"]).toBe(`Bearer ${WRITE_KEY}`);
    expect(JSON.parse(posts[0]!.body!)).toEqual({
      name: "Example App (App Store)",
      type: "app_store",
      app_store: { bundle_id: "com.example.app", subscription_private_key: KEY_TEXT, subscription_key_id: KEY_ID, subscription_key_issuer: ISSUER },
    });
    for (const text of [JSON.stringify(r), JSON.stringify(rt.automation.state("iap-key-test"))]) expect(text).not.toContain(KEY_TEXT);
  });

  it("the team-key recipe makes no RevenueCat call at all", async () => {
    const { rt, rcCalls } = await runtimeWithStoreRecipes();
    const r = await requestIssuance(rt, human, "team-key-test");
    expect(r.status).toBe("awaiting-review");
    expect(rcCalls).toHaveLength(0);
  });

  it("a dry run changes nothing: no browser, no probe write, no hand-off", async () => {
    const { rt, drivers, rcCalls } = await runtimeWithStoreRecipes();
    const r = await requestIssuance(rt, human, "iap-key-test", { dryRun: true });
    expect(r.status).toBe("dry-run");
    expect(drivers).toHaveLength(0);
    expect(rcCalls).toHaveLength(0);
  });
});
