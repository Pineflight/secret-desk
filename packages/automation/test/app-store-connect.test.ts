import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SecretSchema, type IssueContext } from "@secret-desk/core";
import { recipeParamVars, FakeDriver, LoginError, RecipeRunError, RecipeSchema, checkSession, createBrowserProvider, describeSelector, dryRunRecipe, loadRecipeFile, revokeRecipe, runRecipe, type Recipe } from "../src/index.js";
import { withAliasVars } from "../src/run.js";
import { RecipeParamSchema } from "../src/recipe.js";
import { VARS, sampleRecipe } from "./helpers.js";

const FILE = resolve(import.meta.dirname, "../../../recipes/app-store-connect-team-key.yaml");
const NAME = "my-app-ci";
/** The run stamp (`{{stamp}}`): the name typed into Apple is the key name plus the stamp of the run. */
const STAMP = "20261201 1257";
const FULL = `${NAME} ${STAMP}`;
const KEY_ID = "ABCDE12345";
const ISSUER = "11111111-2222-3333-4444-555555555555";
const LIST = "https://appstoreconnect.apple.com/access/integrations/api";

// A made-up PEM block, assembled at run time so that no file holds a key header literal (scripts/scan-values.sh).
const DASHES = "-".repeat(5);
const BODY_LINES = ["MIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQgmadeUpFakeBodyLine", "AQID"];
const PEM = `${DASHES}BEGIN PRIVATE KEY${DASHES}\n${BODY_LINES.join("\n")}\n${DASHES}END PRIVATE KEY${DASHES}\n`;

/** The side-navigation link that shows the App Store Connect shell is signed in (every page of Users and Access shows it). */
const SHELL = 'link "/^(Integrations|Integrationen)$/i"';
/** The Access dropdown (a token field, not a native select) and its menu items. */
const ROLES_INPUT = 'css input[name="roles"]';
const ROLE_NAMES = ["Admin", "App Manager", "Developer", "Finance", "Sales and Reports", "Customer Support", "Marketing"];
const ROW = `css table tr:has-text("${FULL}")`;
/** The row's own button: it opens the confirmation dialog (the click step). */
const ROW_BUTTON = `${ROW} button:text-matches("^(Download|Laden|Herunterladen)$", "i")`;
/** The download step: the last matching button of the page is the dialog's button that starts the file. */
const DIALOG_DOWNLOAD_CSS = 'button:text-matches("^(Download|Laden|Herunterladen)$", "i") >> nth=-1';
/** How describeSelector names the download step (the key of the fake driver's downloads). */
const DIALOG_DOWNLOAD = `css ${DIALOG_DOWNLOAD_CSS}`;
const KEY_ID_CELL = `${ROW} :text-matches("^[A-Z0-9]{10}$")`;
const ISSUER_CELL = 'css :text-matches("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "i")';

/** The recipe as shipped, with the waits for elements that are not there (the tab, the request-access button) cut short for the fake page. */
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

const SUBMIT = 'click button "/^(Generate|Generieren)$/i"';
/** Opens the generate dialog from either page state (SD-127): the empty-state text button, or the '+' next to the heading. */
const OPEN_DIALOG_CSS = 'button:text-matches("^(Generate API Key|API-Schlüssel generieren|API-Schlüssel erstellen)$", "i"), h3:text-matches("^(Active|Aktiv)") + button';
const OPEN_DIALOG = `css ${OPEN_DIALOG_CSS}`;
/** Only the '+' next to the heading 'Active (n)': the page shows it once an active key exists (no text button then). */
const PLUS_CSS = 'h3:text-matches("^(Active|Aktiv)") + button';
const PLUS = `css ${PLUS_CSS}`;
/** The Access menu item of a role, as the recipe's menu click names it (the English role with its German spellings). */
/** The call the fake driver records for the menu click (`exact` is part of the step's description). */
const roleItem = (pattern: string) => `click menuitem "${pattern}" (exact)`;
const ADMIN_PATTERN = "/^(Admin|Administrator(:in)?)$/i";
const APP_MANAGER_PATTERN = "/^(App Manager|App-Manager(:in)?)$/i";

const vars = (over: Record<string, string> = {}) => ({
  ...VARS,
  keyName: NAME,
  stamp: STAMP,
  access: "App Manager",
  keyIdEntry: "my-app-key-id",
  issuerIdEntry: "my-app-issuer-id",
  ...over,
});

interface Words {
  generate: string;
  field: string;
  roles: string[];
  submit: string;
  download: string;
}
const EN: Words = { generate: "Generate API Key", field: "Name", roles: ROLE_NAMES, submit: "Generate", download: "Download" };
const DE: Words = { generate: "API-Schlüssel generieren", field: "Name", roles: ROLE_NAMES.map((r) => r.replace("App Manager", "App-Manager")), submit: "Generieren", download: "Herunterladen" };

/** A fake Integrations page: the key list, the generate dialog, the new row, and the download dialog. */
/** The page state: `empty` shows the text button Generate API Key (no key yet), `active` only the '+' (an active key exists). */
type PageState = "empty" | "active";

function page(words: Words = EN, extra: Partial<ConstructorParameters<typeof FakeDriver>[0]> = {}, files: Record<string, string> = { [DIALOG_DOWNLOAD]: PEM }, state: PageState = "empty"): FakeDriver {
  const opener = state === "empty" ? `button "${words.generate}"` : PLUS;
  return new FakeDriver({
    url: "about:blank",
    // The one opening selector matches the element of either state; the state decides which wait element is there.
    visible: [opener, OPEN_DIALOG, SHELL],
    downloads: files,
    texts: { [KEY_ID_CELL]: KEY_ID, [ISSUER_CELL]: ISSUER },
    on: (e, d) => {
      if (e.action === "goto") d.url = e.key;
      if (e.action === "click" && e.key === OPEN_DIALOG) for (const v of [`Feld "${words.field}"`, ROLES_INPUT, `button "${words.submit}"`]) d.visible.add(v);
      if (e.action === "click" && e.key === ROLES_INPUT) for (const r of words.roles) d.visible.add(`menuitem "${r}"`);
      if (e.action === "click" && e.key === `button "${words.submit}"`) for (const v of [ROW, ROW_BUTTON, KEY_ID_CELL, ISSUER_CELL]) d.visible.add(v);
      if (e.action === "click" && e.key === ROW_BUTTON) d.visible.add(DIALOG_DOWNLOAD);
    },
    ...extra,
  });
}

describe("recipe app-store-connect-team-key", () => {
  it("creates the key, downloads the private key into memory and reads key id and issuer id", async () => {
    const recipe = await load();
    const d = page();
    const labels: string[] = [];
    const r = await runRecipe(recipe, vars(), d, { onProgress: (i) => void labels.push(i.label) });
    expect(r.value.reveal()).toBe(PEM.trim());
    // The key id is read before the download.
    expect(labels.findIndex((l) => l.startsWith("readId"))).toBeGreaterThan(0);
    expect(labels.findIndex((l) => l.startsWith("readId"))).toBeLessThan(labels.findIndex((l) => l.startsWith("download")));
    expect(r.externalId).toBe(KEY_ID);
    expect(r.companions?.map((c) => [c.name, c.entryParam, c.value.reveal()])).toEqual([
      ["keyId", "keyIdEntry", KEY_ID],
      ["issuerId", "issuerIdEntry", ISSUER],
    ]);
    expect(d.calls).toContain(`goto ${LIST}`);
    expect(d.filled.get('Feld "Name"')).toBe(FULL);
    expect(d.calls).toContain(`click ${ROLES_INPUT}`);
    expect(d.calls).toContain(roleItem(APP_MANAGER_PATTERN));
    expect(d.calls.indexOf(SUBMIT)).toBeGreaterThan(0);
    expect(d.calls.indexOf(SUBMIT)).toBeLessThan(d.calls.indexOf(`click ${ROW_BUTTON}`));
    expect(r.screenshots.map((s) => s.name)).toEqual(["form-before", "nach-erzeugen"]);
    expect(r.createdName).toBe(FULL);
    expect(r.externalId).toBe(KEY_ID);
  });

  it("the click targets a button inside the key row, the download the last matching button of the page", async () => {
    const recipe = await load();
    const click = recipe.steps.find((s) => "click" in s && s.click.css?.includes(":has-text")) as { click: { css: string } };
    expect(click.click.css).toBe(`table tr:has-text("{{keyName}} {{stamp}}") button:text-matches("^(Download|Laden|Herunterladen)$", "i")`);
    const download = recipe.steps.find((s) => "download" in s) as { download: { css?: string; role?: string } };
    expect(download.download.css).toBe(DIALOG_DOWNLOAD_CSS);
    expect(download.download.role).toBeUndefined();
    // Playwright reads ` >> nth=-1` as the last element of the chain; describeSelector keeps it in the log text.
    expect(describeSelector({ css: DIALOG_DOWNLOAD_CSS })).toBe(DIALOG_DOWNLOAD);
    const d = page();
    await runRecipe(recipe, vars(), d);
    expect(d.calls).toContain(`click ${ROW_BUTTON}`);
    expect(d.calls).toContain(`click ${DIALOG_DOWNLOAD}`);
  });

  it("follows the German interface wording", async () => {
    const recipe = await load();
    const d = page(DE);
    const r = await runRecipe(recipe, vars(), d);
    expect(r.value.reveal()).toBe(PEM.trim());
    expect(d.calls).toContain(`click ${ROLES_INPUT}`);
    expect(d.calls).toContain(roleItem(APP_MANAGER_PATTERN));
    expect(d.calls).toContain(SUBMIT);
  });

  it("clicks the Team Keys link when the page shows it (it is a link, not a tab)", async () => {
    const recipe = await load();
    const d = page(EN);
    d.visible.add('link "/^(Team Keys|Teamschlüssel)$/i"');
    await runRecipe(recipe, vars(), d);
    expect(d.calls.some((c) => c.startsWith('click link "/^(Team Keys|Teamschlüssel)$/i"'))).toBe(true);
  });

  it("the access step opens the roles dropdown and clicks the menu item named like the access parameter", async () => {
    const recipe = await load();
    expect(recipeParamVars(recipe, { keyName: NAME }).access).toBe("App Manager");
    const d = page(EN);
    await runRecipe(recipe, vars({ access: "Developer" }), d);
    const open = d.calls.indexOf(`click ${ROLES_INPUT}`);
    expect(open).toBeGreaterThan(0);
    expect(d.calls.indexOf(roleItem("/^(Developer|Entwickler(:in)?)$/i"))).toBeGreaterThan(open);
    expect(d.calls.some((c) => c === roleItem(APP_MANAGER_PATTERN))).toBe(false);
  });

  it("the dry run stops before the generate dialog submit and downloads nothing", async () => {
    const recipe = await load();
    const d = page();
    const r = await dryRunRecipe(recipe, vars(), d);
    expect(r.screenshots.map((s) => s.name)).toEqual(["form-before"]);
    expect(d.calls).not.toContain(SUBMIT);
    expect(d.calls.some((c) => c.includes("Download"))).toBe(false);
  });

  it("empty state: the text button Generate API Key opens the dialog and the key is created", async () => {
    const recipe = await load();
    const d = page(EN, {}, undefined, "empty");
    expect(d.visible.has(`button "${EN.generate}"`)).toBe(true);
    const r = await runRecipe(recipe, vars(), d);
    expect(d.calls).toContain(`click ${OPEN_DIALOG}`);
    expect(r.externalId).toBe(KEY_ID);
    expect(r.value.reveal()).toBe(PEM.trim());
  });

  it("active state: with only the '+' next to Active (1) the dialog opens from it and the key is created", async () => {
    const recipe = await load();
    const d = page(EN, {}, undefined, "active");
    expect(d.visible.has(`button "${EN.generate}"`)).toBe(false);
    expect(d.visible.has(PLUS)).toBe(true);
    const r = await runRecipe(recipe, vars(), d);
    expect(d.calls).toContain(`click ${OPEN_DIALOG}`);
    expect(r.externalId).toBe(KEY_ID);
    expect(r.value.reveal()).toBe(PEM.trim());
  });

  it("active state with German wording: the '+' next to Aktiv (1) opens the dialog", async () => {
    const recipe = await load();
    const d = page(DE, {}, undefined, "active");
    const r = await runRecipe(recipe, vars(), d);
    expect(d.calls).toContain(`click ${OPEN_DIALOG}`);
    expect(d.calls).toContain(roleItem(APP_MANAGER_PATTERN));
    expect(r.externalId).toBe(KEY_ID);
  });

  it("the open step is one css list that names both forms and takes the first visible match", async () => {
    const recipe = await load();
    const open = recipe.steps.find((s) => "click" in s && s.click.css === OPEN_DIALOG_CSS) as { click: { first?: boolean } } | undefined;
    expect(open?.click.first).toBe(true);
    const wait = recipe.steps.find((s) => "waitFor" in s && "any" in s.waitFor!) as { waitFor: { any: { visible: { css?: string } }[] } };
    expect(wait.waitFor.any.map((c) => c.visible.css)).toContain(PLUS_CSS);
  });

  it("Admin matches the English menu item Admin and the German Administrator:in", async () => {
    const recipe = await load();
    for (const item of ["Admin", "Administrator:in"]) {
      // The menu shows only this one spelling; the menu click finds it through the alias pattern.
      const menu = new FakeDriver({
        url: "about:blank",
        visible: [`button "${EN.generate}"`, OPEN_DIALOG, SHELL],
        on: (e, dd) => {
          if (e.action === "goto") dd.url = e.key;
          if (e.action === "click" && e.key === OPEN_DIALOG) for (const v of ['Feld "Name"', ROLES_INPUT, `button "Generate"`]) dd.visible.add(v);
          if (e.action === "click" && e.key === ROLES_INPUT) dd.visible.add(`menuitem "${item}"`);
          if (e.action === "click" && e.key === `button "Generate"`) for (const v of [ROW, ROW_BUTTON, KEY_ID_CELL, ISSUER_CELL]) dd.visible.add(v);
          if (e.action === "click" && e.key === ROW_BUTTON) dd.visible.add(DIALOG_DOWNLOAD);
        },
        texts: { [KEY_ID_CELL]: KEY_ID, [ISSUER_CELL]: ISSUER },
        downloads: { [DIALOG_DOWNLOAD]: PEM },
      });
      const r = await runRecipe(recipe, vars({ access: "Admin" }), menu);
      expect(menu.calls).toContain(roleItem(ADMIN_PATTERN));
      expect(r.externalId).toBe(KEY_ID);
    }
  });

  it("a role without aliases is matched exactly as typed; the derived pattern is the text itself", () => {
    const recipe = { params: [{ key: "access", label: "x", required: true, aliases: { Admin: "^(Admin|Administrator(:in)?)$" } }] } as unknown as Recipe;
    expect(withAliasVars(recipe, { access: "Legal Team" }).accessPattern).toBe("Legal Team");
    expect(withAliasVars(recipe, { access: " Admin " }).accessPattern).toBe(ADMIN_PATTERN);
    // The caller's object is not changed.
    const given = { access: "Admin" };
    withAliasVars(recipe, given);
    expect(given).toEqual({ access: "Admin" });
    // A missing value gives an empty pattern, and an alias that does not compile is rejected by the schema.
    expect(withAliasVars(recipe, {}).accessPattern).toBe("");
    expect(RecipeParamSchema.safeParse({ key: "access", label: "x", aliases: { Admin: "(" } }).success).toBe(false);
  });

  it("an existing key with the name creates nothing and says the file cannot be fetched again", async () => {
    const recipe = await load();
    const d = page(EN);
    d.visible.add(ROW);
    const err = (await runRecipe(recipe, vars(), d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err).toBeInstanceOf(RecipeRunError);
    expect(err.kind).toBe("step");
    expect(err.message).toMatch(/already exists/);
    expect(err.message).toMatch(/cannot be fetched again/);
    expect(err.message).toMatch(/rotate explicitly/);
    expect(err.createdName).toBeUndefined();
    expect(d.calls.some((c) => c.startsWith("click button"))).toBe(false);
  });

  it("an existing key is found even when the page shows only the list (no generate button)", async () => {
    const recipe = await load();
    const d = new FakeDriver({ url: "about:blank", visible: [ROW, SHELL], on: (e, dd) => void (e.action === "goto" && (dd.url = e.key)) });
    const err = (await runRecipe(recipe, vars(), d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err.message).toMatch(/already exists/);
  });

  it("a team without API access stops with the one-time human step", async () => {
    const recipe = await load();
    for (const label of ["Request Access", "Zugriff anfordern"]) {
      const d = new FakeDriver({ url: "about:blank", visible: [`button "${label}"`, SHELL], on: (e, dd) => void (e.action === "goto" && (dd.url = e.key)) });
      const err = (await runRecipe(recipe, vars(), d).catch((e: unknown) => e)) as RecipeRunError;
      expect(err.kind).toBe("unsupported");
      expect(err.message).toMatch(/account holder requests it once/);
      expect(d.calls.some((c) => c.startsWith("click button"))).toBe(false);
    }
  });

  it("a failed download names the key to revoke and leaks no file content", async () => {
    const recipe = await load();
    const d = page(EN, {}, {});
    const err = (await runRecipe(recipe, vars(), d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err.kind).toBe("capture");
    // The key id was read before the download, so the failure names the key and its identifier: it can be revoked.
    expect(err.createdName).toBe(FULL);
    expect(err.externalId).toBe(KEY_ID);
    expect(err.message).toContain(`Seine Kennung: "${KEY_ID}"`);
    expect(err.message).toMatch(/revoke it at the provider/);
    expect(err.message).not.toContain("MIGTAgEAMBMG");
  });

  it("a file of the wrong shape ends the run and the message does not repeat it", async () => {
    const recipe = await load();
    const d = page(EN, {}, { [DIALOG_DOWNLOAD]: "<html>Please sign in again</html>" });
    const err = (await runRecipe(recipe, vars(), d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err.kind).toBe("capture");
    expect(err.message).toMatch(/expected shape/);
    expect(err.message).not.toContain("Please sign in");
  });

  it("an abort while the download runs ends the run as aborted", async () => {
    const recipe = await load();
    const d = page();
    d.download = () => Promise.reject(Object.assign(new Error("x"), { name: "WaitAbortedError" }));
    const err = (await runRecipe(recipe, vars(), d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err.kind).toBe("abort");
  });

  it("a key name that could be read as a key id is not accepted, and the key id never equals the name", async () => {
    const recipe = await load();
    expect(() => recipeParamVars(recipe, { keyName: "ABCDEFGHIJ" })).toThrow(/keyName.*Format/);
    expect(() => recipeParamVars(recipe, { keyName: "ABCDE12345" })).toThrow(/keyName/);
    expect(recipeParamVars(recipe, { keyName: "my-app-ci" }).keyName).toBe("my-app-ci");
    expect(recipeParamVars(recipe, { keyName: "Release Key" }).keyName).toBe("Release Key");
    const bad = (await runRecipe(recipe, vars({ keyName: "ABCDEFGHIJ" }), page()).catch((e: unknown) => e)) as RecipeRunError;
    expect(bad.kind).toBe("params");
    const same = page();
    same.texts.set(KEY_ID_CELL, NAME);
    const err = (await runRecipe(recipe, vars(), same).catch((e: unknown) => e)) as RecipeRunError;
    expect(err.kind).toBe("capture");
  });

  it("an issuer id that is not a UUID (for example the key id) ends the run", async () => {
    const recipe = await load();
    const d = page();
    d.texts.set(ISSUER_CELL, KEY_ID);
    const err = (await runRecipe(recipe, vars(), d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err.kind).toBe("capture");
  });

  it("a key id that is not on the page ends the run before the download, as does an abort", async () => {
    const recipe = await load();
    const quick: Recipe = { ...recipe, steps: recipe.steps.map((s) => ("readId" in s ? { readId: { ...s.readId, timeoutSeconds: 0.05 } } : s)) };
    const d = page(EN, {
      on: (e, dd) => {
        if (e.action === "goto") dd.url = e.key;
        if (e.action === "click" && e.key === OPEN_DIALOG) for (const v of ['Feld "Name"', ROLES_INPUT, 'button "Generate"']) dd.visible.add(v);
        if (e.action === "click" && e.key === ROLES_INPUT) for (const r of ROLE_NAMES) dd.visible.add(`menuitem "${r}"`);
        if (e.action === "click" && e.key === 'button "Generate"') dd.visible.add(ROW);
      },
    });
    const missing = (await runRecipe(quick, vars(), d).catch((e: unknown) => e)) as RecipeRunError;
    expect(missing.kind).toBe("capture");
    expect(missing.message).toMatch(/Identifier not found/);
    expect(d.calls.some((c) => c.includes("Download"))).toBe(false);
    const e2 = page();
    const original = e2.waitFor.bind(e2);
    e2.waitFor = (cond, ms, signal) => (cond.visible && describeSelector(cond.visible) === KEY_ID_CELL ? Promise.reject(Object.assign(new Error("x"), { name: "WaitAbortedError" })) : original(cond, ms, signal));
    const aborted = (await runRecipe(recipe, vars(), e2).catch((e: unknown) => e)) as RecipeRunError;
    expect(aborted.kind).toBe("abort");
  });

  it("revokes the key by its id and waits until the row is gone", async () => {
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
    expect(d.calls.filter((c) => c.startsWith("click"))).toEqual([`click ${revokeLink}`, `click ${confirm}`]);
  });

  it("detects the signed-in App Store Connect shell, not the sign-in page, and allows the Apple ID host", async () => {
    const recipe = await load();
    const all = recipe.login!.expect.all!;
    const url = new RegExp(all[0]!.url!);
    expect(url.test("https://appstoreconnect.apple.com/apps")).toBe(true);
    expect(url.test("https://appstoreconnect.apple.com/login")).toBe(false);
    expect(describeSelector(all[1]!.visible!)).toBe('link "/^(Integrations|Integrationen)$/i"');
    expect(recipe.allowHosts).toContain("idmsa.apple.com");
  });

  it("the provider routes key id and issuer id to the entries its parameters name", async () => {
    const d = page();
    const p = createBrowserProvider({ recipe: await load(), driverFactory: () => d });
    expect(p.companionParams).toEqual(["keyIdEntry", "issuerIdEntry"]);
    const secret = SecretSchema.parse({ id: "my-app-private-key", name: "MY_APP_PRIVATE_KEY", service: "app-store-connect-team-key", stage: "dev", params: { keyName: NAME, keyIdEntry: "other-key-id" }, places: [] });
    const issued = await p.issue?.({ secret, params: secret.params, stage: "dev", now: new Date("2026-12-01T12:57:30Z"), label: "x" } as unknown as IssueContext);
    // The injected clock sets the stamp: the name typed into Apple is the key name plus "20261201 1257".
    expect(d.filled.get('Feld "Name"')).toBe(FULL);
    expect(issued?.value.reveal()).toBe(PEM.trim());
    expect(issued?.externalId).toBe(KEY_ID);
    expect(issued?.companions?.map((c) => [c.entryId, c.value.reveal()])).toEqual([
      ["other-key-id", KEY_ID],
      ["app-store-connect-api-issuer-id", ISSUER],
    ]);
    expect(JSON.stringify({ ...issued, value: undefined, companions: undefined })).not.toContain("MIGTAgEAMBMG");
  });

  it("a companion parameter left empty drops that companion", async () => {
    const recipe = RecipeSchema.parse({
      id: "dl",
      label: "Download",
      host: "example.test",
      params: [{ key: "idEntry", label: "Eintrag", required: false }],
      steps: [{ click: { role: "button", name: "Create", createsToken: true } }, { download: { role: "button", name: "Get", pattern: "^(.+)$" } }],
      capture: { token: { fromDownload: true }, companions: { id: { find: { css: "#id" }, pattern: "^(.+)$", entryParam: "idEntry" } } },
    });
    const d = new FakeDriver({ url: "https://example.test/", visible: ['button "Create"', 'button "Get"', "css #id"], texts: { "css #id": "id-value-1" }, downloads: { 'button "Get"': "file-body-1" } });
    const p = createBrowserProvider({ recipe, driverFactory: () => d });
    const secret = SecretSchema.parse({ id: "dl-key", name: "DL_KEY", service: "dl", stage: "dev", params: {}, places: [] });
    const issued = await p.issue?.({ secret, params: secret.params, stage: "dev", now: new Date("2026-11-02T10:00:00Z"), label: "x" } as unknown as IssueContext);
    expect(issued?.value.reveal()).toBe("file-body-1");
    expect(issued).not.toHaveProperty("companions");
  });
});

describe("sign-in check of app-store-connect-team-key", () => {
  it("loads the key page and reports signed in when the shell shows", async () => {
    const recipe = await load();
    const d = new FakeDriver({ url: "about:blank", visible: [SHELL], pollMs: 2, on: (e, dd) => void (e.action === "goto" && (dd.url = e.key)) });
    const r = await checkSession(recipe, d, { timeoutSeconds: 0.2, pollMs: 2 });
    expect(r.signedIn).toBe(true);
    expect(d.calls).toContain(`goto ${LIST}`);
    expect(d.calls.some((c) => c.startsWith("fill") || c.startsWith("click"))).toBe(false);
  });
  it("the signed-in check passes on the Integrations link alone (no Users and Access link exists on the live page)", async () => {
    const recipe = await load();
    const d = new FakeDriver({ url: "about:blank", visible: ['link "/^(Integrations|Integrationen)$/i"'], pollMs: 2, on: (e, dd) => void (e.action === "goto" && (dd.url = e.key)) });
    expect((await checkSession(recipe, d, { timeoutSeconds: 0.2, pollMs: 2 })).signedIn).toBe(true);
  });
  it("reports signed out on the sign-in page", async () => {
    const recipe = await load();
    const d = new FakeDriver({ url: "about:blank", pollMs: 2, on: (e, dd) => void (e.action === "goto" && (dd.url = "https://appstoreconnect.apple.com/login")) });
    expect((await checkSession(recipe, d, { timeoutSeconds: 0.1, pollMs: 2 })).signedIn).toBe(false);
  });
  it("a recipe with neither a guided sign-in nor a checkUrl cannot be checked", async () => {
    const recipe = await load();
    const { checkUrl: _unused, form: _unusedForm, ...login } = recipe.login!;
    await expect(checkSession({ ...recipe, login }, new FakeDriver(), { timeoutSeconds: 0.1 })).rejects.toBeInstanceOf(LoginError);
  });
  it("checkUrl must stay on the recipe's hosts", () => {
    const r = RecipeSchema.safeParse({
      id: "chk",
      label: "Check",
      host: "example.test",
      login: { expect: { url: "^https://example\\.test/" }, checkUrl: "https://other.test/home" },
      steps: [{ click: { role: "button", name: "Create", createsToken: true } }],
      capture: { token: { find: { css: "#t" } } },
    });
    expect(r.success).toBe(false);
  });
});

describe("download step and companions in the recipe format", () => {
  const base = (over: Record<string, unknown>) => ({
    id: "dl",
    label: "Download",
    host: "example.test",
    params: [{ key: "idEntry", label: "Eintrag", required: false }],
    steps: [{ click: { role: "button", name: "Create", createsToken: true } }, { download: { role: "button", name: "Get", pattern: "^(.+)$" } }],
    capture: { token: { fromDownload: true } },
    ...over,
  });
  const issues = (over: Record<string, unknown>) => {
    const r = RecipeSchema.safeParse(base(over));
    return r.success ? [] : r.error.issues.map((i) => i.message);
  };

  it("accepts a downloaded token with a companion", () => {
    expect(issues({ capture: { token: { fromDownload: true }, companions: { id: { find: { css: "#id" }, pattern: "^(.+)$", entryParam: "idEntry" } } } })).toEqual([]);
  });
  it("needs exactly one of find and fromDownload, and no attribute, pattern or alternatives with a download", () => {
    expect(issues({ capture: { token: {} } }).join()).toMatch(/exactly one of find and fromDownload/);
    expect(issues({ capture: { token: { find: { css: "#t" }, fromDownload: true } } }).join()).toMatch(/exactly one of find and fromDownload/);
    expect(issues({ capture: { token: { fromDownload: true, pattern: "x" } } }).join()).toMatch(/fromDownload takes no/);
  });
  it("needs a download step for fromDownload", () => {
    expect(issues({ steps: [{ click: { role: "button", name: "Create", createsToken: true } }] }).join()).toMatch(/fromDownload needs a download step/);
  });
  it("companions name a declared parameter and at most three values", () => {
    const c = (entryParam: string) => ({ find: { css: "#id" }, pattern: "^(.+)$", entryParam });
    expect(issues({ capture: { token: { fromDownload: true }, companions: { a: c("missing") } } }).join()).toMatch(/not declared under params/);
    expect(issues({ capture: { token: { fromDownload: true }, companions: { a: c("idEntry"), b: c("idEntry"), c: c("idEntry"), d: c("idEntry") } } }).join()).toMatch(/at most three/);
  });
  it("a read recipe takes neither companions nor a download step", () => {
    const read = {
      kind: "read",
      steps: [{ goto: "https://example.test/" }, { download: { role: "button", name: "Get", pattern: "^(.+)$" } }],
      capture: { values: { a: { find: { css: "#a" }, pattern: "^(.+)$" } }, companions: { a: { find: { css: "#id" }, pattern: "^(.+)$", entryParam: "idEntry" } } },
    };
    const messages = issues(read).join();
    expect(messages).toMatch(/capture.companions belongs to kind create/);
    expect(messages).toMatch(/no download or readId step/);
  });

  it("a download or readId step must come after the createsToken click and never sits in a revoke", () => {
    const create = { click: { role: "button", name: "Create", createsToken: true } };
    const dl = { download: { role: "button", name: "Get", pattern: "^(.+)$" } };
    const rid = { readId: { css: "#id", pattern: "^(.+)$" } };
    expect(issues({ steps: [dl, create] }).join()).toMatch(/must come after the createsToken click/);
    expect(issues({ steps: [create, rid, dl] })).toEqual([]);
    expect(issues({ steps: [rid, create, dl] }).join()).toMatch(/must come after the createsToken click/);
    expect(issues({ revoke: { steps: [dl] } }).join()).toMatch(/revoke must not contain/);
    expect(issues({ revoke: { steps: [rid] } }).join()).toMatch(/revoke must not contain/);
  });
  it("a read recipe takes no download or readId step, also not in its fallback", () => {
    const values = { a: { find: { css: "#a" }, pattern: "^(.+)$" } };
    const read = (fallbackStep: unknown) => ({ kind: "read", steps: [{ goto: "https://example.test/" }], capture: { values, fallback: { steps: [fallbackStep], values } } });
    expect(issues(read({ download: { role: "button", name: "Get", pattern: "^(.+)$" } })).join()).toMatch(/no download or readId step/);
    expect(issues(read({ readId: { css: "#id", pattern: "^(.+)$" } })).join()).toMatch(/no download or readId step/);
  });
  it("createdName belongs to the createsToken click", () => {
    expect(issues({ steps: [{ click: { role: "button", name: "Create", createsToken: true, createdName: "{{name}}" } }, { download: { role: "button", name: "Get", pattern: "^(.+)$" } }] })).toEqual([]);
    expect(issues({ steps: [{ click: { role: "button", name: "Create", createdName: "x" } }, { click: { role: "button", name: "Go", createsToken: true } }, { download: { role: "button", name: "Get", pattern: "^(.+)$" } }] }).join()).toMatch(/createdName belongs to createsToken/);
  });

  it("a key id that equals a recipe parameter ends the run before the download", async () => {
    const recipe = RecipeSchema.parse(base({ params: [{ key: "keyName", label: "Name", default: "same-value-1" }], steps: [{ click: { role: "button", name: "Create", createsToken: true } }, { readId: { css: "#id", pattern: "^(.+)$" } }, { download: { role: "button", name: "Get", pattern: "^(.+)$" } }] }));
    const d = new FakeDriver({ url: "https://example.test/", visible: ['button "Create"', "css #id", 'button "Get"'], texts: { "css #id": "same-value-1" }, downloads: { 'button "Get"': "file-body-1" } });
    const err = (await runRecipe(recipe, { ...VARS, keyName: "same-value-1" }, d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err.message).toMatch(/equals a recipe parameter/);
    expect(d.calls.some((c) => c.includes("Get"))).toBe(false);
  });

  it("two companions that read equal values end the run", async () => {
    const c = (entryParam: string) => ({ find: { css: "#id" }, pattern: "^(.+)$", entryParam, timeoutSeconds: 0.05 });
    const recipe = RecipeSchema.parse(base({ params: [{ key: "idEntry", label: "Eintrag", required: false }, { key: "otherEntry", label: "Eintrag", required: false }], capture: { token: { fromDownload: true }, companions: { a: c("idEntry"), b: c("otherEntry") } } }));
    const d = new FakeDriver({ url: "https://example.test/", visible: ['button "Create"', 'button "Get"', "css #id"], texts: { "css #id": "same-id-value" }, downloads: { 'button "Get"': "file-body-1" } });
    const err = (await runRecipe(recipe, VARS, d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err.kind).toBe("capture");
    expect(err.message).toMatch(/another value/);
  });

  it("a download step that did not run (its condition was false) leaves no token", async () => {
    const recipe = RecipeSchema.parse(base({ steps: [{ click: { role: "button", name: "Create", createsToken: true } }, { download: { role: "button", name: "Get", pattern: "^(.+)$" }, when: { var: "stage", equals: "never" } }] }));
    const d = new FakeDriver({ url: "https://example.test/", visible: ['button "Create"'] });
    const err = (await runRecipe(recipe, VARS, d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err.kind).toBe("capture");
    expect(err.message).toMatch(/No key file was downloaded/);
  });

  it("a companion equal to the token, one that is not on the page, or an abort ends the run", async () => {
    const mk = (find: string): Recipe => RecipeSchema.parse(base({ capture: { token: { fromDownload: true }, companions: { id: { find: { css: find }, pattern: "^(.+)$", entryParam: "idEntry", timeoutSeconds: 0.05 } } } }));
    const driver = () => new FakeDriver({ url: "https://example.test/", visible: ['button "Create"', 'button "Get"', "css #id"], texts: { "css #id": "same-value-1" }, downloads: { 'button "Get"': "same-value-1" } });
    const equal = (await runRecipe(mk("#id"), VARS, driver()).catch((e: unknown) => e)) as RecipeRunError;
    expect(equal.message).toMatch(/equals the token/);
    const absent = (await runRecipe(mk("#nope"), VARS, driver()).catch((e: unknown) => e)) as RecipeRunError;
    expect(absent.message).toMatch(/not found/);
    const ac = new AbortController();
    const d = driver();
    d.download = async () => {
      ac.abort();
      return "other-value-2";
    };
    const aborted = (await runRecipe(mk("#id"), VARS, d, {}, { signal: ac.signal }).catch((e: unknown) => e)) as RecipeRunError;
    expect(aborted.kind).toBe("abort");
  });

  it("keeps the whole match when the download pattern has no group, and reports the step by its selector", async () => {
    const recipe = RecipeSchema.parse(base({ steps: [{ click: { role: "button", name: "Create", createsToken: true } }, { download: { role: "button", name: "Get", pattern: "^[a-z0-9-]+$" } }] }));
    const d = new FakeDriver({ url: "https://example.test/", visible: ['button "Create"', 'button "Get"'], downloads: { 'button "Get"': "file-body-1\n" } });
    const labels: string[] = [];
    const r = await runRecipe(recipe, VARS, d, { onProgress: (i) => void labels.push(i.label) });
    expect(r.value.reveal()).toBe("file-body-1");
    expect(labels).toContain('download button "Get"');
  });

  it("the sample recipe without companions still returns none", async () => {
    const d = new FakeDriver({ url: "https://example.test/tokens", visible: ['Feld "Name"', 'Platzhalter "Repo suchen"', 'button "Create"'], on: (e, dd) => void (e.action === "click" && (dd.visible.add("css #tok"), dd.texts.set("css #tok", "tok_abc123"))) });
    const r = await runRecipe(sampleRecipe(), VARS, d);
    expect(r).not.toHaveProperty("companions");
  });
});

describe("key name stamp (SD-127)", () => {
  it("a revoked key of an earlier run keeps its own stamp and does not trigger the name-exists failure", async () => {
    const recipe = await load();
    // The revoked row of an earlier run (another stamp) is listed; the active page shows no key of this run yet.
    const d = page(EN, { visible: [`button "${EN.generate}"`, OPEN_DIALOG, SHELL, `css table tr:has-text("${NAME} 20261130 0900")`] });
    const r = await runRecipe(recipe, vars(), d);
    expect(r.createdName).toBe(FULL);
    expect(r.externalId).toBe(KEY_ID);
    expect(r.value.reveal()).toBe(PEM.trim());
  });

  it("a name of sixteen characters is rejected by the pattern, fifteen is accepted", async () => {
    const recipe = await load();
    expect(recipeParamVars(recipe, { keyName: "SecretDesk APNs" }).keyName).toHaveLength(15);
    expect(() => recipeParamVars(recipe, { keyName: "SecretDesk APNs1" })).toThrow(/keyName/);
    expect(() => recipeParamVars(recipe, { keyName: "Acme APNs Staging" })).toThrow(/keyName/);
  });
});
