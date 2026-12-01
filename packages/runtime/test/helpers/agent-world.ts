import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sodium from "libsodium-wrappers";
import type { Provider } from "@secret-desk/core";
import { SecretValue } from "@secret-desk/core";
import type { Actor } from "../../src/agent-api-core.js";
import { MemoryAuditSink, type AuditSink } from "../../src/audit.js";
import { createLocalRuntime } from "../../src/runtime.js";

/** A GitHub that accepts everything and lists nothing. */
export const fakeGitHub = (publicKey: string) =>
  (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? "GET";
    if (u.endsWith("/public-key")) return new Response(JSON.stringify({ key_id: "k", key: publicKey }), { status: 200 });
    if (method === "GET" && /\/(secrets|variables)/.test(u)) return new Response(JSON.stringify({ secrets: [], variables: [] }), { status: 200 });
    if (method === "PUT" || method === "POST" || method === "PATCH") return new Response(null, { status: 204 });
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;

export const INVENTORY = `version: 1
providers:
  - { id: my-manual, label: My manual, url: "https://example.com/keys", steps: ["Create the key by hand"] }
secrets:
  - { id: dev-hex, name: DEV_HEX, stage: dev, service: x, provider: random-hex, expiry: none, places: [{ repo: acme-app, scope: repository }] }
  - { id: stg-hex, name: STG_HEX, stage: staging, service: x, provider: random-hex, expiry: none, places: [{ repo: acme-app, scope: repository }] }
  - { id: prod-hex, name: PROD_HEX, stage: production, service: x, provider: random-hex, expiry: none, places: [{ repo: acme-app, scope: environment }] }
  - { id: shared-hex, name: SHARED_HEX, stage: shared, service: x, provider: random-hex, expiry: none, places: [{ repo: acme-app, scope: repository }] }
  - { id: dev-manual, name: DEV_MANUAL, stage: dev, service: x, provider: my-manual, expiry: none, places: [{ repo: acme-app, scope: repository }] }
  - { id: dev-revokable, name: DEV_REVOKABLE, stage: dev, service: x, provider: revokable, expiry: none, places: [{ repo: acme-app, scope: repository }] }
  - { id: prod-revokable, name: PROD_REVOKABLE, stage: production, service: x, provider: revokable, expiry: none, places: [{ repo: acme-app, scope: environment }] }
variables:
  - { id: v-dev, name: V_DEV, stage: dev, value: "http://localhost", places: [{ repo: acme-app, scope: repository }] }
  - { id: v-prod, name: V_PROD, stage: production, value: "https://prod.example.com", places: [{ repo: acme-app, scope: environment }] }
`;

/** Inventory without any entry in a live stage: team actions are direct there. */
export const INVENTORY_NO_LIVE = `version: 1
secrets:
  - { id: dev-hex, name: DEV_HEX, stage: dev, service: x, provider: random-hex, expiry: none, places: [{ repo: acme-app, scope: repository }] }
variables:
  - { id: v-dev, name: V_DEV, stage: dev, value: "http://localhost", places: [{ repo: acme-app, scope: repository }] }
`;

export const human: Actor = { kind: "human", name: "alice" };
export const claude: Actor = { kind: "agent", name: "claude", session: "s1", itemKey: "SD-129" };
export const codex: Actor = { kind: "agent", name: "codex", session: "s2" };

let publicKey = "";

export async function agentWorld(opts: { policy?: string; inventory?: string; audit?: AuditSink | null; env?: Record<string, string>; startAt?: string } = {}) {
  await sodium.ready;
  publicKey ||= sodium.to_base64(sodium.crypto_box_keypair().publicKey, sodium.base64_variants.ORIGINAL);
  const dir = await mkdtemp(join(tmpdir(), "sd-agent-actions-"));
  await writeFile(join(dir, "inventory.yaml"), opts.inventory ?? INVENTORY);
  await writeFile(join(dir, "c.yaml"), `inventory: ./inventory.yaml\nautomation:\n  enabled: false\ngithub:\n  owner: acme\n  auth: { type: pat, source: { type: env, name: GH_TEST } }\n${opts.policy ?? ""}`);
  const clock = { t: Date.parse(opts.startAt ?? "2031-01-01T10:00:00Z") };
  const audit = opts.audit === undefined ? new MemoryAuditSink() : opts.audit;
  const rt = await createLocalRuntime(join(dir, "c.yaml"), {
    vault: null,
    env: { GH_TEST: "gh_made_up_value_1", ...(opts.env ?? {}) } as unknown as NodeJS.ProcessEnv,
    bundledRecipes: null,
    fetch: fakeGitHub(publicKey),
    now: () => new Date(clock.t),
    ...(audit ? { audit } : {}),
  });
  if (!audit) delete (rt as { audit?: AuditSink }).audit;
  const revokable: Provider = {
    id: "revokable",
    label: "Revokable",
    kind: "automatic",
    issue: async () => ({ value: SecretValue.from("made_up_issued_value_1"), externalId: "ext-1" }),
    revoke: async () => undefined,
  } as Provider;
  rt.providers.register(revokable);
  return { rt, dir, clock, audit: audit as MemoryAuditSink };
}
