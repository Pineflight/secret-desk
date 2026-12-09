import { describe, expect, it } from "vitest";
import { FakeDriver, RecipeSchema, paramValueProblem, runRecipe, withAliasVars } from "../src/index.js";
import { VARS } from "./helpers.js";

const base = (over: Record<string, unknown> = {}) => ({
  id: "list-recipe",
  label: "List",
  host: "example.test",
  params: [{ key: "uris", label: "URIs", list: true, pattern: "^https://[a-z.]+/cb$", default: "https://a.test/cb,https://b.test/cb" }],
  steps: [
    { foreach: { list: "uris", steps: [{ click: { css: "#add" } }, { fill: { css: "input:focus", value: "{{item}}" } }] } },
    { click: { css: "#create", createsToken: true } },
  ],
  capture: { token: { find: { css: "#t" } } },
  ...over,
});
const issues = (over: Record<string, unknown>): string => {
  const r = RecipeSchema.safeParse(base(over));
  return r.success ? "" : r.error.issues.map((i) => i.message).join("\n");
};

describe("list parameters and foreach steps", () => {
  it("a valid recipe parses, and the list parameter gives Count and Next", () => {
    const recipe = RecipeSchema.parse(base());
    const vars = withAliasVars(recipe, { uris: "https://a.test/cb,https://b.test/cb" });
    expect([vars["urisCount"], vars["urisNext"]]).toEqual(["2", "3"]);
    expect(withAliasVars(recipe, {})["urisCount"]).toBe("0");
  });

  it("checks every element of a list value", () => {
    const p = { pattern: "^https://[a-z.]+/cb$", list: true };
    expect(paramValueProblem(p, "https://a.test/cb,https://b.test/cb")).toBeUndefined();
    expect(paramValueProblem(p, "https://a.test/cb,http://b.test/cb")).toMatch(/Format/);
    expect(paramValueProblem(p, "https://a.test/cb,,https://b.test/cb")).toMatch(/Format/);
    expect(paramValueProblem({ list: true, options: ["x", "y"] }, "x,z")).toMatch(/nicht erlaubt/);
    expect(paramValueProblem({ list: true }, "anything,goes")).toBeUndefined();
  });

  it("refuses a foreach that names a parameter that is not a list", () => {
    expect(issues({ params: [{ key: "uris", label: "URIs" }] })).toMatch(/not a parameter declared with list: true/);
    expect(issues({ steps: [{ foreach: { list: "nope", steps: [{ click: { css: "#a" } }] } }, { click: { css: "#c", createsToken: true } }] })).toMatch(/foreach names nope/);
  });

  it("refuses nested steps that create, stop a dry run, repeat or use an unknown variable", () => {
    const wrap = (nested: unknown[]) => [{ foreach: { list: "uris", steps: nested } }, { click: { css: "#c", createsToken: true } }];
    expect(issues({ steps: wrap([{ click: { css: "#a", createsToken: true } }]) })).toMatch(/must not create anything or stop a dry run/);
    expect(issues({ steps: wrap([{ click: { css: "#a", stopsDryRun: true } }]) })).toMatch(/must not create anything or stop a dry run/);
    expect(issues({ steps: wrap([{ click: { css: "#a" }, each: "repos" }]) })).toMatch(/holds no each/);
    expect(issues({ steps: wrap([{ goto: "https://example.test/x" }]) })).not.toBe("");
    expect(issues({ steps: wrap([{ click: { css: "#a" }, when: { var: "nothing", equals: "x" } }]) })).toMatch(/Unbekannte Variable nothing/);
    expect(issues({ steps: wrap([{ click: { css: "#a" }, when: { var: "uris", notEquals: "" } }]) })).toBe("");
    expect(issues({ steps: wrap([{ click: { css: "#a" }, when: { absent: { css: 'input[value="{{item}}"]' } } }]) })).toBe("");
  });

  it("runs the nested steps once per element, in order, with the nested when seen per element", async () => {
    const recipe = RecipeSchema.parse(base({ steps: [{ foreach: { list: "uris", steps: [{ click: { css: "#add" }, when: { absent: { css: 'input[value="{{item}}"]' } } }, { fill: { css: "input:focus", value: "{{item}}" } }] } }, { click: { css: "#create", createsToken: true } }], capture: { token: { find: { css: "#t" } }, } }));
    const d: FakeDriver = new FakeDriver({
      url: "https://example.test/",
      visible: ["css #add", "css input:focus", "css #create", "css #t", 'css input[value="https://a.test/cb"]'],
      texts: { "css #t": "tok" },
    });
    const labels: string[] = [];
    await runRecipe(recipe, { ...VARS, uris: "https://a.test/cb, https://b.test/cb" }, d, { onProgress: (p) => labels.push(p.label) }).catch(() => undefined);
    expect(labels).toContain("foreach uris");
    // the first URI is present already: no add click for it; the second gets one; both are filled
    expect(d.calls.filter((c) => c === "click css #add")).toHaveLength(1);
    expect(d.calls.filter((c) => c.startsWith("fill"))).toHaveLength(2);
    // a list that is not in the run's variables does nothing
    const optional = RecipeSchema.parse(base({ params: [{ key: "uris", label: "URIs", list: true, required: false }] }));
    const e = new FakeDriver({ url: "https://example.test/", visible: ["css #add", "css input:focus", "css #create", "css #t"], texts: { "css #t": "tok" } });
    await runRecipe(optional, { ...VARS }, e);
    expect(e.calls.some((c) => c.startsWith("fill"))).toBe(false);
  });
});
