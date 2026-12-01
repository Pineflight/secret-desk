import { describe, expect, it } from "vitest";
import { CanonicalDepthError, MAX_CANONICAL_DEPTH, canonicalJson, exceedsDepth, hashOf } from "../src/snapshot.js";
import { DEFAULT_STAGES, entryStages, entryStagesIn, type CollisionContext, type CollisionEntry } from "../src/stages.js";
import { TeamBundleError, parseTeamBundle } from "../src/team.js";

// SD-129, third review: depth limit for hostile nesting, and the repository-level collision rule of the stage check.

const nest = (depth: number, leaf: unknown = 1): unknown => {
  let v: unknown = leaf;
  for (let i = 0; i < depth; i += 1) v = i % 2 === 0 ? [v] : { k: v };
  return v;
};

describe("canonicalJson depth limit", () => {
  it("accepts nesting up to the limit and refuses deeper values without overflowing the stack", () => {
    expect(() => canonicalJson(nest(MAX_CANONICAL_DEPTH))).not.toThrow();
    expect(() => canonicalJson(nest(MAX_CANONICAL_DEPTH + 1))).toThrow(CanonicalDepthError);
    // A value that would overflow the stack in a plain recursion is refused at the limit, long before.
    expect(() => hashOf(nest(100_000))).toThrow(CanonicalDepthError);
    expect(new CanonicalDepthError().message).toMatch(/32/);
  });

  it("exceedsDepth measures iteratively: arrays, objects, scalars and a depth that would overflow a recursion", () => {
    expect(exceedsDepth(1)).toBe(false);
    expect(exceedsDepth(null)).toBe(false);
    expect(exceedsDepth([[1], { a: [2] }])).toBe(false);
    expect(exceedsDepth(nest(11), 10)).toBe(true);
    expect(exceedsDepth(nest(10), 10)).toBe(false);
    expect(exceedsDepth(nest(100_000))).toBe(true);
  });

  it("a team file with params nested beyond the limit is refused as a bundle error, a shallow one is read", () => {
    const deep = `${"[".repeat(40)}1${"]".repeat(40)}`;
    const file = (params: string) => `version: 1\nsecrets:\n  - { id: s1, name: S1, stage: dev, service: x, provider: random-hex, expiry: none, params: { a: ${params} }, places: [{ repo: acme-app, scope: repository }] }\n`;
    expect(() => parseTeamBundle(file(deep))).toThrow(TeamBundleError);
    expect(() => parseTeamBundle(file(deep))).toThrow(/verschachtelt/);
    // Even a file the YAML parser itself cannot walk ends as a bundle error.
    const huge = `${"[".repeat(200_000)}`;
    expect(() => parseTeamBundle(`version: 1\nx: ${huge}`)).toThrow(TeamBundleError);
    expect(parseTeamBundle(file("[1, [2]]")).secrets).toHaveLength(1);
  });
});

const secret = (id: string, name: string, stage: string, places: CollisionEntry["places"]): CollisionEntry => ({ id, name, stage, places });
const repoPlace = { scope: "repository", repo: "acme-app" } as const;
const ctx = (over: Partial<CollisionContext> = {}): CollisionContext => ({ name: "API_KEY", secrets: [], variables: [], ...over });

describe("entryStages: repository-level collision", () => {
  const defs = [...DEFAULT_STAGES];

  it("without a context nothing changes: a repository place carries no stage", () => {
    expect(entryStages(defs, "dev", [repoPlace])).toEqual(["dev"]);
  });

  it("a repository place that meets the same (repo, scope, name) of an entry of another stage counts as live", () => {
    const other = secret("prod-key", "API_KEY", "production", [repoPlace]);
    expect(entryStages(defs, "dev", [repoPlace], ctx({ secrets: [other] }))).toEqual(["dev", "production"]);
    // Also for an entry of a stage that is not live: it is another stage, the shadowing is the same.
    expect(entryStages(defs, "dev", [repoPlace], ctx({ secrets: [secret("stg", "API_KEY", "staging", [repoPlace])] }))).toEqual(["dev", "production"]);
  });

  it("the organization scope collides the same way; a different scope, repo or name does not", () => {
    const org = { scope: "organization", repo: "acme" } as const;
    expect(entryStages(defs, "dev", [org], ctx({ secrets: [secret("o", "API_KEY", "production", [org])] }))).toEqual(["dev", "production"]);
    expect(entryStages(defs, "dev", [repoPlace], ctx({ secrets: [secret("o", "API_KEY", "production", [org])] }))).toEqual(["dev"]);
    expect(entryStages(defs, "dev", [repoPlace], ctx({ secrets: [secret("o", "API_KEY", "production", [{ scope: "repository", repo: "other" }])] }))).toEqual(["dev"]);
    expect(entryStages(defs, "dev", [repoPlace], ctx({ secrets: [secret("o", "OTHER_KEY", "production", [repoPlace])] }))).toEqual(["dev"]);
    // An environment place of the other entry is not a repository-level place.
    expect(entryStages(defs, "dev", [repoPlace], ctx({ secrets: [secret("o", "API_KEY", "production", [{ scope: "repository", repo: "acme-app", environment: "production" }])] }))).toEqual(["dev"]);
  });

  it("a place name overrides the entry name on either side", () => {
    const named = { scope: "repository", repo: "acme-app", name: "API_KEY" } as const;
    expect(entryStages(defs, "dev", [named], ctx({ name: "DEV_ONLY", secrets: [secret("p", "PROD_NAME", "production", [named])] }))).toEqual(["dev", "production"]);
    expect(entryStages(defs, "dev", [repoPlace], ctx({ name: "API_KEY", secrets: [secret("p", "PROD_NAME", "production", [named])] }))).toEqual(["dev", "production"]);
  });

  it("the entry itself and entries of the same stage never collide", () => {
    const self = secret("me", "API_KEY", "production", [repoPlace]);
    expect(entryStages(defs, "dev", [repoPlace], ctx({ id: "me", secrets: [self] }))).toEqual(["dev"]);
    expect(entryStages(defs, "dev", [repoPlace], ctx({ secrets: [secret("twin", "API_KEY", "dev", [repoPlace])] }))).toEqual(["dev"]);
  });

  it("a place without a repository, an environment place and a live entry itself stay as they were", () => {
    const other = secret("p", "API_KEY", "production", [repoPlace]);
    expect(entryStages(defs, "dev", [{ scope: "repository" }], ctx({ secrets: [other] }))).toEqual(["dev"]);
    expect(entryStages(defs, "dev", [{ scope: "environment", repo: "acme-app" }], ctx({ secrets: [other] }))).toEqual(["dev"]);
    expect(entryStages(defs, "production", [repoPlace], ctx({ secrets: [secret("s", "API_KEY", "dev", [repoPlace])] }))).toEqual(["production"]);
  });

  it("the kind limits the comparison: a secret and a variable of one name do not shadow each other, an untyped entry meets both", () => {
    const variable = secret("v", "API_KEY", "production", [repoPlace]);
    expect(entryStages(defs, "dev", [repoPlace], ctx({ kind: "secret", variables: [variable] }))).toEqual(["dev"]);
    expect(entryStages(defs, "dev", [repoPlace], ctx({ kind: "variable", variables: [variable] }))).toEqual(["dev", "production"]);
    expect(entryStages(defs, "dev", [repoPlace], ctx({ kind: "variable", secrets: [variable] }))).toEqual(["dev"]);
    expect(entryStages(defs, "dev", [repoPlace], ctx({ variables: [variable] }))).toEqual(["dev", "production"]);
    expect(entryStages(defs, "dev", [repoPlace], ctx({ secrets: [variable] }))).toEqual(["dev", "production"]);
  });

  it("entryStagesIn reads the other entries from the inventory, with and without a kind", () => {
    const inv = { stages: defs, data: { secrets: [secret("prod-key", "API_KEY", "production", [repoPlace])], variables: [] } };
    expect(entryStagesIn(inv, "secret", { id: "new", name: "API_KEY", stage: "dev", places: [repoPlace] })).toEqual(["dev", "production"]);
    expect(entryStagesIn(inv, undefined, { id: undefined, name: "API_KEY", stage: "dev", places: [repoPlace] })).toEqual(["dev", "production"]);
    expect(entryStagesIn(inv, "variable", { id: "new", name: "API_KEY", stage: "dev", places: [repoPlace] })).toEqual(["dev"]);
  });
});
