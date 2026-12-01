import { describe, expect, it } from "vitest";
import { FakeDriver, dryRunRecipe, isCreating, runRecipe } from "../src/index.js";
import { VARS, sampleRecipe } from "./helpers.js";

const FILE = '{"type":"service_account","client_email":"a@b.test","private_key":"x"}';
const PATTERN = '^\\s*(\\{[\\s\\S]*\\})\\s*$';

const recipe = (download: Record<string, unknown>, extra: unknown[] = []) =>
  sampleRecipe({
    steps: [{ goto: "https://example.test/tokens/keys" }, ...extra, { download: { role: "button", name: "Create", pattern: PATTERN, ...download } }],
    capture: { token: { fromDownload: true } },
    mask: [],
  });

describe("a download whose click creates the key", () => {
  it("counts as the createsToken point (no createsToken click needed)", () => {
    expect(() => recipe({ createsToken: true })).not.toThrow();
    expect(isCreating({ download: { createsToken: true } })).toBe(true);
    expect(isCreating({ download: {} })).toBe(false);
    expect(isCreating({ click: { createsToken: true } })).toBe(true);
    expect(isCreating({ goto: "x" })).toBe(false);
  });

  it("without it the recipe still needs a createsToken click, and a plain download before one is refused", () => {
    expect(() => recipe({})).toThrow(/createsToken/);
    expect(() =>
      sampleRecipe({
        steps: [{ goto: "https://example.test/tokens/keys" }, { download: { role: "button", name: "Get", pattern: PATTERN } }, { click: { role: "button", name: "Create", createsToken: true } }],
        capture: { token: { fromDownload: true } },
        mask: [],
      }),
    ).toThrow(/after the createsToken click/);
  });

  it("createdName belongs to createsToken only", () => {
    expect(() => recipe({ createdName: "x" })).toThrow(/createdName belongs to createsToken/);
    expect(() => recipe({ createsToken: true, createdName: "x" })).not.toThrow();
  });

  it("is the dry run stop, names the created thing and hands over the file", async () => {
    const d = () => new FakeDriver({ url: "about:blank", visible: ['button "Create"'], downloads: { 'button "Create"': FILE }, on: (e, dd) => void (e.action === "goto" && (dd.url = e.key)) });
    const dry = d();
    await dryRunRecipe(recipe({ createsToken: true }), VARS, dry);
    expect(dry.calls).not.toContain('click button "Create"');
    const named = await runRecipe(recipe({ createsToken: true, createdName: "key of {{secretId}}" }), VARS, d());
    expect(named.value.reveal()).toBe(FILE);
    expect(named.createdName).toBe("key of demo");
    const dflt = await runRecipe(recipe({ createsToken: true }), VARS, d());
    expect(dflt.createdName).toBe(VARS.name);
  });

  it("a wrong file names the created key", async () => {
    const d = new FakeDriver({ url: "about:blank", visible: ['button "Create"'], downloads: { 'button "Create"': "not json" }, on: (e, dd) => void (e.action === "goto" && (dd.url = e.key)) });
    const err = await runRecipe(recipe({ createsToken: true }), VARS, d).catch((e: unknown) => e);
    expect((err as { createdName?: string }).createdName).toBe(VARS.name);
  });
});
