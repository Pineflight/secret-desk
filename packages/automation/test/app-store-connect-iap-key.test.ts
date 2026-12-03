import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { FakeDriver, RecipeRunError, describeSelector, dryRunRecipe, loadRecipeFile, recipeParamVars, revokeRecipe, runRecipe, type Recipe, type Selector } from "../src/index.js";
import { VARS } from "./helpers.js";

const FILE = resolve(import.meta.dirname, "../../../recipes/app-store-connect-in-app-purchase-key.yaml");
const NAME = "my-app-iap";
const STAMP = "20261202 1257";
const FULL = `${NAME} ${STAMP}`;
const KEY_ID = "ABCDE12345";
const ISSUER = "11111111-2222-3333-4444-555555555555";
const TAB = "https://appstoreconnect.apple.com/access/integrations/api/subs";

// A made-up PEM block, assembled at run time so that no file holds a key header literal (scripts/scan-values.sh).
const DASHES = "-".repeat(5);
const PEM = `${DASHES}BEGIN PRIVATE KEY${DASHES}\nMIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQgfakeBodyLine\nAQID\n${DASHES}END PRIVATE KEY${DASHES}\n`;

const SHELL = 'link "/^(Integrations|Integrationen)$/i"';
const ROW = `css table tr:has-text("${FULL}")`;
// SD-155: the row's own control (text Download/Laden/Herunterladen, or an aria-label that starts with one), and the dialog's download control.
const ROW_BUTTON = `css table tr:has-text("${FULL}") :is(a, button, [role="button"]):text-matches("(Download|Laden|Herunterladen)", "i"), table tr:has-text("${FULL}") :is(a, button, [role="button"]):is([aria-label^="Download" i], [aria-label^="Laden" i], [aria-label^="Herunterladen" i])`;
const DIALOG_DOWNLOAD = 'css [role="dialog"] :is(a, button):text-matches("(Download|Laden|Herunterladen)", "i") >> nth=-1';
const KEY_ID_CELL = `${ROW} :text-matches("^[A-Z0-9]{10}$")`;
const ISSUER_CELL = 'css :text-matches("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "i")';
const OPEN_CSS = 'button:text-matches("^(Generate In-App Purchase Key|In-App-Kauf-Schlüssel generieren|In-App-Kaufschlüssel generieren|Generate API Key|API-Schlüssel generieren)$", "i"), h3:text-matches("^(Active|Aktiv)") + button';
const OPEN = `css ${OPEN_CSS}`;
const SUBMIT = 'click button "/^(Generate|Generieren)$/i"';

/** The recipe as shipped, with the waits for elements that are not there cut short for the fake page. */
async function load(): Promise<Recipe> {
  const recipe = await loadRecipeFile(FILE);
  const quick = (steps: Recipe["steps"]): Recipe["steps"] =>
    steps.map((step) => {
      if ("click" in step && step.click.optional) return { ...step, click: { ...step.click, timeoutSeconds: 0.05 } };
      if ("when" in step && step.when && "visible" in step.when) return { ...step, when: { ...step.when, timeoutSeconds: 0.05 } } as typeof step;
      return step;
    });
  return { ...recipe, steps: quick(recipe.steps), revoke: { steps: quick(recipe.revoke!.steps) } };
}

const vars = (over: Record<string, string> = {}) => ({ ...VARS, keyName: NAME, stamp: STAMP, keyIdEntry: "var-iap-key-id", issuerIdEntry: "var-iap-issuer-id", ...over });

/** A fake In-App Purchase tab: the list with its generate button, the dialog, the new row, and the download dialog. */
function page(opener = 'button "Generate In-App Purchase Key"', files: Record<string, string> = { [DIALOG_DOWNLOAD]: PEM }): FakeDriver {
  return new FakeDriver({
    url: "about:blank",
    visible: [opener, OPEN, SHELL],
    downloads: files,
    texts: { [KEY_ID_CELL]: KEY_ID, [ISSUER_CELL]: ISSUER },
    on: (e, d) => {
      if (e.action === "goto") d.url = e.key;
      if (e.action === "click" && e.key === OPEN) for (const v of ['Feld "Name"', 'button "Generate"']) d.visible.add(v);
      if (e.action === "click" && e.key === 'button "Generate"') for (const v of [ROW, ROW_BUTTON, KEY_ID_CELL, ISSUER_CELL]) d.visible.add(v);
      if (e.action === "click" && e.key === ROW_BUTTON) d.visible.add(DIALOG_DOWNLOAD);
    },
  });
}

describe("recipe app-store-connect-in-app-purchase-key", () => {
  it("is a create recipe on the In-App Purchase tab with variable companions for key id and issuer id", async () => {
    const recipe = await load();
    expect(recipe.id).toBe("app-store-connect-in-app-purchase-key");
    expect(recipe.host).toBe("appstoreconnect.apple.com");
    expect(recipe.login?.checkUrl).toBe(TAB);
    expect(recipe.capture.token?.fromDownload).toBe(true);
    expect(Object.values(recipe.capture.companions ?? {}).map((c) => [c.entryParam, c.kind])).toEqual([
      ["keyIdEntry", "variable"],
      ["issuerIdEntry", "variable"],
    ]);
    expect(recipeParamVars(recipe, { keyName: NAME })).toMatchObject({ keyName: NAME, keyIdEntry: "app-store-connect-iap-key-id", issuerIdEntry: "app-store-connect-iap-issuer-id" });
  });

  it("creates the key, downloads the private key into memory and reads key id and issuer id", async () => {
    const recipe = await load();
    const d = page();
    const labels: string[] = [];
    const r = await runRecipe(recipe, vars(), d, { onProgress: (i) => void labels.push(i.label) });
    expect(r.value.reveal()).toBe(PEM.trim());
    expect(labels.findIndex((l) => l.startsWith("readId"))).toBeLessThan(labels.findIndex((l) => l.startsWith("download")));
    expect(r.externalId).toBe(KEY_ID);
    expect(r.companions?.map((c) => [c.name, c.entryParam, c.kind, c.value.reveal()])).toEqual([
      ["keyId", "keyIdEntry", "variable", KEY_ID],
      ["issuerId", "issuerIdEntry", "variable", ISSUER],
    ]);
    expect(d.calls).toContain(`goto ${TAB}`);
    expect(d.filled.get('Feld "Name"')).toBe(FULL);
    expect(r.createdName).toBe(FULL);
    // Nothing the run reports carries the file: only the value object does.
    expect(JSON.stringify({ ...r, value: undefined, companions: undefined })).not.toContain("MIGTAgEAMBMG");
  });

  it("opens the dialog from the '+' next to Active (n) when an active key exists", async () => {
    const recipe = await load();
    const plus = 'css h3:text-matches("^(Active|Aktiv)") + button';
    const d = page(plus);
    const r = await runRecipe(recipe, vars(), d);
    expect(d.calls).toContain(`click ${OPEN}`);
    expect(r.externalId).toBe(KEY_ID);
  });

  it("follows the German interface wording", async () => {
    const recipe = await load();
    const d = new FakeDriver({
      url: "about:blank",
      visible: ['button "In-App-Kauf-Schlüssel generieren"', OPEN, SHELL],
      downloads: { [DIALOG_DOWNLOAD]: PEM },
      texts: { [KEY_ID_CELL]: KEY_ID, [ISSUER_CELL]: ISSUER },
      on: (e, dd) => {
        if (e.action === "goto") dd.url = e.key;
        if (e.action === "click" && e.key === OPEN) for (const v of ['Feld "Name"', 'button "Generieren"']) dd.visible.add(v);
        if (e.action === "click" && e.key === 'button "Generieren"') for (const v of [ROW, ROW_BUTTON, KEY_ID_CELL, ISSUER_CELL]) dd.visible.add(v);
        if (e.action === "click" && e.key === ROW_BUTTON) dd.visible.add(DIALOG_DOWNLOAD);
      },
    });
    const r = await runRecipe(recipe, vars(), d);
    expect(r.value.reveal()).toBe(PEM.trim());
    expect(d.calls).toContain('click button "/^(Generate|Generieren)$/i"');
  });

  it("the dry run stops before the Generate click and downloads nothing", async () => {
    const recipe = await load();
    const d = page();
    const r = await dryRunRecipe(recipe, vars(), d);
    expect(r.screenshots.map((s) => s.name)).toEqual(["form-before"]);
    expect(d.calls).not.toContain(SUBMIT);
    expect(d.calls.some((c) => c.includes("Download"))).toBe(false);
  });

  it("an existing key with the name creates nothing and says the file cannot be fetched again", async () => {
    const recipe = await load();
    const d = page();
    d.visible.add(ROW);
    const err = (await runRecipe(recipe, vars(), d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err).toBeInstanceOf(RecipeRunError);
    expect(err.message).toMatch(/already exists/);
    expect(err.message).toMatch(/cannot be fetched again/);
    expect(err.createdName).toBeUndefined();
    expect(d.calls.some((c) => c.startsWith("click button"))).toBe(false);
  });

  it("a failed download names the key to revoke and leaks no file content", async () => {
    const recipe = await load();
    const d = page(undefined, {});
    const err = (await runRecipe(recipe, vars(), d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err.kind).toBe("capture");
    expect(err.createdName).toBe(FULL);
    expect(err.externalId).toBe(KEY_ID);
    expect(err.message).not.toContain("MIGTAgEAMBMG");
  });

  it("a file of the wrong shape ends the run and the message does not repeat it", async () => {
    const recipe = await load();
    const d = page(undefined, { [DIALOG_DOWNLOAD]: "<html>Please sign in again</html>" });
    const err = (await runRecipe(recipe, vars(), d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err.kind).toBe("capture");
    expect(err.message).not.toContain("Please sign in");
  });

  it("a key name that could be read as a key id is not accepted", async () => {
    const recipe = await load();
    expect(() => recipeParamVars(recipe, { keyName: "ABCDEFGHIJ" })).toThrow(/keyName/);
    expect(recipeParamVars(recipe, { keyName: "my-app-iap" }).keyName).toBe("my-app-iap");
  });

  it("revokes the key by its id on the In-App Purchase tab and waits until the row is gone", async () => {
    const recipe = await load();
    const rowOf = `css table tr:has-text("${KEY_ID}")`;
    const revokeLink = `${rowOf} :is(a, button):text-matches("^(Revoke|Widerrufen)$", "i")`;
    const confirm = 'css [role=dialog] button:text-matches("^(Revoke|Widerrufen)$", "i")';
    const d = new FakeDriver({
      visible: [rowOf, revokeLink, confirm, SHELL],
      on: (e, dd) => {
        if (e.action === "goto") dd.url = e.key;
        if (e.action === "click" && e.key === confirm) dd.visible.delete(rowOf);
      },
    });
    await revokeRecipe(recipe, vars({ externalId: KEY_ID }), d);
    expect(d.calls).toContain(`goto ${TAB}`);
    expect(d.calls.filter((c) => c.startsWith("click"))).toEqual([`click ${revokeLink}`, `click ${confirm}`]);
  });

  it("the row download is the row's own control, the dialog download is scoped to the dialog (SD-155)", async () => {
    const recipe = await load();
    const clicks = recipe.steps.filter((st) => "click" in st).map((st) => describeSelector((st as { click: Selector }).click));
    const rowClick = clicks.find((c) => c.includes("tr:has-text"))!;
    const dl = recipe.steps.find((st) => "download" in st) as { download: Selector };
    // The recipe keeps the placeholders; the runner fills them in before the driver sees the selector.
    expect(rowClick).toBe(ROW_BUTTON.replaceAll(FULL, "{{keyName}} {{stamp}}"));
    expect(describeSelector(dl.download)).toBe(DIALOG_DOWNLOAD);
    // Not the wrapping row, not a title (it also matches 'Einladen'), not the words as a substring of any attribute.
    for (const css of [rowClick, describeSelector(dl.download)]) {
      expect(css).not.toMatch(/\[title/);
      expect(css).not.toMatch(/\^\(Download/);
    }
    expect(describeSelector(dl.download)).not.toContain(":has-text(");
    expect(DIALOG_DOWNLOAD).toContain('[role="dialog"]');
    expect(DIALOG_DOWNLOAD).toContain(">> nth=-1");
  });
});
