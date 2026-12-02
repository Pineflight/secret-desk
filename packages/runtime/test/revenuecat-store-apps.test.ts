import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeDriver } from "@secret-desk/automation";
import { describe, expect, it } from "vitest";
import { createRuntime } from "../src/runtime.js";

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
