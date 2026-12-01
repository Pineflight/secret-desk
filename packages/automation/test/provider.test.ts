import { describe, expect, it } from "vitest";
import { SecretSchema, type IssueContext, type RevokeContext } from "@secret-desk/core";
import { FakeDriver, createBrowserProvider, recipeVars, runStamp, tokenName } from "../src/index.js";
import { FORM_VISIBLE, TOKEN, sampleRecipe } from "./helpers.js";

const secret = SecretSchema.parse({
  id: "demo",
  name: "DEMO_TOKEN",
  service: "example",
  stage: "dev",
  ttlDays: 30,
  owner: "team",
  description: "Zum Testen",
  params: { owner: "acme", permissions: { contents: "read", metadata: "read" } },
  places: [{ repo: "acme/alpha", scope: "repository" }, { repo: "beta", scope: "repository" }],
});
const now = new Date("2026-10-27T10:00:00Z");

describe("tokenName", () => {
  it("cuts the id, never the date and time, and stays within 40 characters", () => {
    const n = tokenName("acme-api-key-example-app-production", now);
    expect(n.length).toBeLessThanOrEqual(40);
    expect(n.startsWith("acme-api-key~")).toBe(true);
    expect(n.endsWith("production-20261027-1000")).toBe(true);
    expect(tokenName("acme-api-key-example-app-production", new Date("2026-10-27T10:01:00Z"))).not.toBe(n);
  });
  it("keeps the stage apart when two long ids share their start", () => {
    expect(tokenName("acme-api-key-example-app-staging", now)).not.toBe(tokenName("acme-api-key-example-app-production", now).replace("production", "staging"));
    expect(tokenName("acme-api-key-example-app-staging", now).includes("staging")).toBe(true);
    expect(tokenName("short-id", now)).toBe("short-id-20261027-1000");
  });
});

describe("runStamp (SD-127)", () => {
  it("is the start time in UTC as YYYYMMDD HHmm, 13 characters, from the injected clock", () => {
    expect(runStamp(new Date("2026-12-01T12:57:30.250Z"))).toBe("20261201 1257");
    expect(runStamp(new Date("2026-12-01T00:05:00Z"))).toBe("20261201 0005");
    expect(runStamp(new Date("2026-12-31T23:59:59Z"))).toBe("20261231 2359");
    expect(runStamp(now)).toHaveLength(13);
  });
  it("is the same for every variable set of one run and follows the clock passed in", () => {
    expect(recipeVars(secret, "dev", now).stamp).toBe("20261027 1000");
    expect(recipeVars(secret, "dev", new Date("2026-11-30T08:15:00Z")).stamp).toBe("20261130 0815");
  });
});

describe("recipeVars", () => {
  it("builds variables from the entry", () => {
    expect(recipeVars(secret, "dev", now)).toMatchObject({
      name: "demo-20261027-1000",
      owner: "acme",
      days: "30",
      date: "2026-10-27",
      repos: "alpha,beta",
      permissions: "contents=read,metadata=read",
      permissionsQuery: "contents=read&metadata=read",
      stage: "dev",
      secretId: "demo",
    });
  });
  it("takes the repositories from params.repos over the places", () => {
    expect(recipeVars({ ...secret, params: { ...secret.params, repos: ["org/gamma", "delta", "gamma"] } }, "dev", now).repos).toBe("gamma,delta");
    expect(recipeVars({ ...secret, params: { ...secret.params, repos: " gamma , delta " } }, "dev", now).repos).toBe("gamma,delta");
  });
});

describe("createBrowserProvider", () => {
  const make = () =>
    createBrowserProvider({
      recipe: sampleRecipe(),
      driverFactory: () =>
        new FakeDriver({
          visible: FORM_VISIBLE,
          on: (e, d) => {
            if (e.action === "goto") d.url = "https://example.test/tokens/new";
            if (e.action === "click") {
              d.visible.add("css #tok");
              d.texts.set("css #tok", TOKEN);
            }
          },
        }),
    });

  it("matches the provider interface and creates", async () => {
    const p = make();
    expect(p).toMatchObject({ id: "sample-token", kind: "automatic", automation: { recipeId: "sample-token" } });
    const issued = await p.issue?.({ secret, params: secret.params, stage: "dev", now, label: "x" } as unknown as IssueContext);
    expect(issued?.value.reveal()).toBe(TOKEN);
    expect(issued?.externalId).toBe("demo-20261027-1000");
    expect(issued?.expiresAt).toBe("2026-11-26");
    expect(p.takeScreenshots("demo").map((s) => s.name)).toEqual(["vorher", "nach-erzeugen"]);
    expect(p.takeScreenshots("demo")).toEqual([]);
  });

  it("revoke without recipe says to revoke by hand", async () => {
    await expect(make().revoke?.({ externalId: "abc", secret } as unknown as RevokeContext)).rejects.toThrow(/von Hand/);
  });
});
