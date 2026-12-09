import { describe, expect, it } from "vitest";
import { VENDOR_CATEGORIES, VENDORS, connectionRole, vendorById, vendorOfConnection, vendorOfProvider, vendorOfRecipe } from "../src/vendors.js";

describe("vendor catalog", () => {
  it("has unique ids and only known categories", () => {
    expect(new Set(VENDORS.map((v) => v.id)).size).toBe(VENDORS.length);
    for (const v of VENDORS) expect(VENDOR_CATEGORIES).toContain(v.category);
  });
  it("assigns every connection, provider and recipe to exactly one vendor", () => {
    const seen = new Map<string, string>();
    for (const v of VENDORS) {
      for (const key of [...v.connections, ...v.legacyConnections, ...v.optionalConnections].map((c) => `connection:${c}`).concat(v.providers.map((p) => `provider:${p}`), v.recipes.map((r) => `recipe:${r}`))) {
        expect(seen.get(key), key).toBeUndefined();
        seen.set(key, v.id);
      }
    }
  });
  it("counts the OpenAI facade connection, provider and both recipes under the OpenAI card", () => {
    const o = vendorById("openai")!;
    expect(o).toMatchObject({ connections: ["openai"], providers: ["openai"], recipes: ["openai-admin-key", "openai-api-key"] });
    expect(vendorOfConnection("openai")?.id).toBe("openai");
    expect(vendorOfProvider("openai")?.id).toBe("openai");
    expect(vendorOfProvider("openai-admin-key-browser")?.id).toBe("openai");
    expect(vendorOfRecipe("openai-admin-key")?.id).toBe("openai");
  });
  it("counts the Anthropic connection, the key provider and both recipes under the Anthropic card", () => {
    const a = vendorById("anthropic")!;
    expect(a).toMatchObject({ category: "ai", connections: ["anthropic"], providers: ["anthropic-api-key-browser"], recipes: ["anthropic-admin-key", "anthropic-api-key"] });
    expect(vendorOfConnection("anthropic")?.id).toBe("anthropic");
    expect(vendorOfProvider("anthropic-api-key-browser")?.id).toBe("anthropic");
    expect(vendorOfProvider("anthropic-admin-key-browser")?.id).toBe("anthropic");
    expect(vendorOfRecipe("anthropic-api-key")?.id).toBe("anthropic");
  });
  it("counts both Grafana connections, both providers and the Cloud recipe under the Grafana card", () => {
    const g = vendorById("grafana")!;
    expect(g).toMatchObject({ connections: ["grafana"], optionalConnections: ["grafana-cloud"], providers: ["grafana-service-account-token", "grafana-access-policy-token"], recipes: ["grafana-cloud-access-policy"] });
    expect(vendorOfConnection("grafana-cloud")?.id).toBe("grafana");
    expect(connectionRole(g, "grafana-cloud")).toBe("optional");
    expect(vendorOfRecipe("grafana-cloud-access-policy")?.id).toBe("grafana");
    expect(vendorOfProvider("grafana-cloud-access-policy-browser")?.id).toBe("grafana");
  });
  it("covers every category from the brief", () => {
    expect(new Set(VENDORS.map((v) => v.category))).toEqual(new Set(["code", "hosting", "database", "payments", "messaging", "observability", "ai", "data", "print", "other"]));
  });
  it("maps technical connections onto their vendor", () => {
    expect(vendorOfConnection("github-app-key")?.id).toBe("github");
    expect(vendorOfConnection("team-sync")?.id).toBe("github");
    expect(vendorOfConnection("cloudflare-turnstile")?.id).toBe("cloudflare");
    expect(vendorOfConnection("stripe-test")?.id).toBe("stripe");
    expect(vendorOfConnection("stripe-live")?.id).toBe("stripe");
    expect(vendorOfConnection("stripe")?.id).toBe("stripe");
    expect(vendorOfConnection("stripe:acct_1AbC:sandbox")?.id).toBe("stripe");
    expect(vendorOfConnection("unknown-thing")).toBeUndefined();
  });
  it("assigns the role of a connection under its card", () => {
    const stripe = vendorById("stripe")!;
    expect(connectionRole(stripe, "stripe-live")).toBe("legacy");
    expect(connectionRole(stripe, "stripe")).toBe("legacy");
    expect(connectionRole(stripe, "stripe:acct_1AbC:live")).toBe("primary");
    expect(connectionRole(vendorById("github")!, "github-app-key")).toBe("optional");
    expect(connectionRole(vendorById("github")!, "github")).toBe("primary");
  });
  it("maps providers, browser providers and recipes", () => {
    expect(vendorOfProvider("supabase-db-password")?.id).toBe("supabase");
    expect(vendorOfProvider("supabase-access-token-browser")?.id).toBe("supabase");
    expect(vendorOfProvider("vesselapi-api-key-browser")?.id).toBe("vesselapi");
    expect(vendorOfProvider("telegram-bot")?.id).toBe("telegram");
    expect(vendorOfProvider("random-hex")).toBeUndefined();
    expect(vendorOfRecipe("revenuecat-secret-api-key")?.id).toBe("revenuecat");
    expect(vendorOfRecipe("nope")).toBeUndefined();
  });
  it("keeps the RevenueCat write connection optional on the RevenueCat card (hand-off)", () => {
    const v = vendorById("revenuecat")!;
    expect(v.optionalConnections).toEqual(["revenuecat-write"]);
    expect(connectionRole(v, "revenuecat-write")).toBe("optional");
    expect(connectionRole(v, "revenuecat")).toBe("primary");
  });
  it("gives Peecho a card whose only way in is the read-only recipe", () => {
    const p = vendorById("peecho")!;
    expect([p.connections, p.providers].every((x) => x.length === 0)).toBe(true);
    expect(p.recipes).toEqual(["peecho-api-keys"]);
    expect(p.category).toBe("print");
    expect(vendorOfProvider("peecho-api-keys-browser")?.id).toBe("peecho");
    expect(vendorOfRecipe("peecho-api-keys")?.id).toBe("peecho");
  });
});

describe("App Store Connect", () => {
  it("has a card whose ways in are the team key and In-App Purchase key recipes", () => {
    const v = vendorById("app-store-connect")!;
    expect(v.recipes).toEqual(["app-store-connect-team-key", "app-store-connect-in-app-purchase-key"]);
    expect(v.category).toBe("other");
    expect(vendorOfProvider("app-store-connect-team-key-browser")?.id).toBe("app-store-connect");
    expect(vendorOfRecipe("app-store-connect-team-key")?.id).toBe("app-store-connect");
  });
});

describe("Apple Developer", () => {
  it("has a card with the push key and the Sign in with Apple key recipes", () => {
    const v = vendorById("apple-developer")!;
    expect(v.recipes).toEqual(["apple-push-key", "apple-sign-in-key"]);
    expect(v.category).toBe("other");
    expect(vendorOfProvider("apple-push-key-browser")?.id).toBe("apple-developer");
    expect(vendorOfRecipe("apple-sign-in-key")?.id).toBe("apple-developer");
  });
});

describe("Google", () => {
  it("has one card: the connection google, the API provider and the browser recipe of the Play service account", () => {
    const v = vendorById("google")!;
    expect(v.connections).toEqual(["google"]);
    expect(v.providers).toEqual(["google-play-service-account-api", "google-service-account-api", "firebase-android-config-api"]);
    expect(v.recipes).toEqual(["google-oauth-web-client", "google-play-service-account"]);
    expect(v.category).toBe("other");
    expect(vendorOfConnection("google")?.id).toBe("google");
    expect(vendorOfProvider("google-play-service-account-api")?.id).toBe("google");
    expect(vendorOfProvider("google-service-account-api")?.id).toBe("google");
    expect(vendorOfProvider("firebase-android-config-api")?.id).toBe("google");
    expect(vendorOfProvider("google-play-service-account-browser")?.id).toBe("google");
    expect(vendorOfRecipe("google-play-service-account")?.id).toBe("google");
    expect(vendorById("google-play")).toBeUndefined();
  });
});

describe("planned sign-in", () => {
  it("is set only where no recipe exists yet", () => {
    for (const v of VENDORS) if (v.signInPlanned) expect(v.recipes).toEqual([]);
    expect(vendorById("peecho")!.signInPlanned).toBe(false);
  });
});
