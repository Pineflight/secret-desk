import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretValue, type Provider } from "@secret-desk/core";
import { AgentTokenStore, MemoryAuditSink, createLocalRuntime } from "@secret-desk/runtime";
import sodium from "libsodium-wrappers";
import { route, type RouterDeps } from "../../src/server/router.js";
import { PortalSession, allowedHosts } from "../../src/server/security.js";
import { BASE, HOST, uiRequest } from "./router-fixture.js";

export const LEGACY_TOKEN = "legacy-agent-token-1234567890-legacy-agent-token";

/** A GitHub that accepts everything and lists nothing (no request leaves the process). */
const fakeGitHub = (publicKey: string) =>
  (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? "GET";
    if (u.endsWith("/public-key")) return new Response(JSON.stringify({ key_id: "k", key: publicKey }), { status: 200 });
    if (method === "GET" && /\/(secrets|variables)/.test(u)) return new Response(JSON.stringify({ secrets: [], variables: [] }), { status: 200 });
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;

export const INVENTORY = `version: 1
providers:
  - { id: my-manual, label: My manual, url: "https://example.com/keys", steps: ["Create the key by hand"] }
secrets:
  - { id: dev-hex, name: DEV_HEX, stage: dev, service: x, provider: random-hex, expiry: none, places: [{ repo: acme-app, scope: repository }] }
  - { id: prod-hex, name: PROD_HEX, stage: production, service: x, provider: random-hex, expiry: none, places: [{ repo: acme-app, scope: environment }] }
  - { id: dev-manual, name: DEV_MANUAL, stage: dev, service: x, provider: my-manual, expiry: none, places: [{ repo: acme-docs, scope: repository }] }
  - { id: dev-revokable, name: DEV_REVOKABLE, stage: dev, service: x, provider: revokable, expiry: none, places: [{ repo: acme-app, scope: repository }] }
variables:
  - { id: v-dev, name: V_DEV, stage: dev, value: "http://localhost", places: [{ repo: acme-app, scope: repository }] }
  - { id: v-prod, name: V_PROD, stage: production, value: "https://prod.example.com", places: [{ repo: acme-app, scope: environment }] }
`;

let publicKey = "";

/** A portal router on a temp runtime with a memory audit log, a scoped token store and a fake GitHub. */
export async function agentFixture(opts: { policy?: string; env?: Record<string, string>; hosts?: Set<string> } = {}) {
  await sodium.ready;
  publicKey ||= sodium.to_base64(sodium.crypto_box_keypair().publicKey, sodium.base64_variants.ORIGINAL);
  const dir = await mkdtemp(join(tmpdir(), "sd-agent-v2-"));
  await writeFile(join(dir, "inventory.yaml"), INVENTORY);
  await writeFile(join(dir, "c.yaml"), `inventory: ./inventory.yaml\nevidenceDir: ./evidence\nautomation:\n  enabled: false\ngithub:\n  owner: acme\n  auth: { type: pat, source: { type: env, name: GH_TEST } }\npolicy:\n  envRoots: [${JSON.stringify(dir)}]\n${opts.policy ?? ""}`);
  const audit = new MemoryAuditSink();
  const rt = await createLocalRuntime(join(dir, "c.yaml"), {
    vault: null,
    env: { GH_TEST: "gh_made_up_value_1", ...(opts.env ?? {}) } as unknown as NodeJS.ProcessEnv,
    bundledRecipes: null,
    fetch: fakeGitHub(publicKey),
    audit,
  });
  rt.providers.register({
    id: "revokable",
    label: "Revokable",
    kind: "automatic",
    issue: async () => ({ value: SecretValue.from("made_up_issued_value_1"), externalId: "ext-1" }),
    revoke: async () => undefined,
  } as Provider);
  const store = new AgentTokenStore(join(dir, "tokens"));
  const deps: RouterDeps = { rt, session: new PortalSession(), agentToken: LEGACY_TOKEN, agentTokens: store, hosts: opts.hosts ?? allowedHosts(4747) };

  /** The bearer secret of a scoped token (the file is written by the store; tests read it like an agent environment would). */
  const scoped = async (name: string, tools: string[], stages: string[], expires?: string): Promise<string> => {
    const made = await store.create({ name, tools, stages, ...(expires ? { expires } : {}) });
    return (await readFile(made.file, "utf8")).trim();
  };
  /** An agent request: bearer token, an agent name and session, optional JSON body. */
  const agent = (method: string, path: string, body?: unknown, extra: { token?: string; headers?: Record<string, string> } = {}): Request =>
    new Request(`${BASE}/api/agent/${path}`, {
      method,
      headers: { host: HOST, authorization: `Bearer ${extra.token ?? LEGACY_TOKEN}`, "x-agent-name": "claude", "x-agent-session": "s1", "x-item-key": "SD-129", ...(body !== undefined ? { "content-type": "application/json" } : {}), ...extra.headers },
      ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    });
  const call = async (req: Request): Promise<{ status: number; body: any; text: string }> => {
    const res = await route(req, deps);
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, text };
  };
  const as = async (method: string, path: string, body?: unknown, extra: { token?: string; headers?: Record<string, string> } = {}) => call(agent(method, path, body, extra));
  const ui = (method: string, path: string, body?: unknown) => call(uiRequest(deps, method, path, body));
  return { rt, deps, dir, audit, store, scoped, agent, as, ui, call };
}

export type AgentFixture = Awaited<ReturnType<typeof agentFixture>>;
