import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SecretSchema, type IssueContext } from "@secret-desk/core";
import { FakeDriver, RecipeRunError, checkSession, createBrowserProvider, describeSelector, dryRunRecipe, loadRecipeFile, recipeParamVars, revokeRecipe, runRecipe, textPattern, type Recipe } from "../src/index.js";
import { VARS } from "./helpers.js";

const DIR = resolve(import.meta.dirname, "../../../recipes");
const NAME = "My App Key";
/** The name typed into Apple: the key name plus the run stamp (`{{keyName}} {{stamp}}`). */
const FULL = `${NAME} ${VARS.stamp}`;
const KEY_ID = "ABCDE12345";
const TEAM_ID = "ZYXWV98765";
const LIST = "https://developer.apple.com/account/resources/authkeys/list";

// A made-up PEM block, assembled at run time so that no file holds a key header literal (scripts/scan-values.sh).
const DASHES = "-".repeat(5);
const PEM = `${DASHES}BEGIN PRIVATE KEY${DASHES}\nMIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQgmadeUpFakeBodyLine\nAQID\n${DASHES}END PRIVATE KEY${DASHES}\n`;

// The signed-in marker of both recipes: the header with the account name and the team id (live-verified 2026-12-01).
const SHELL = 'css header :text-matches("- [A-Z0-9]{10}$")';
const ROW = `css table tr:has-text("${FULL}")`;
const ADD = 'css a[href*="authkeys/add"], :is(a, button):text-matches("^(Add|Hinzufügen|Create a key|Schlüssel erstellen)$", "i")';
const LIMIT = 'css :text-matches("(maximum number of|maximale Anzahl|Höchstanzahl)", "i")';
const KEY_ID_CELL = 'css main :text-matches("^[A-Z0-9]{10}$")';
const TEAM_ID_CELL = 'css header :text-matches("- [A-Z0-9]{10}$")';
const NAME_FIELD = 'Feld "/^(Key Name|Schlüsselname)$/i"';

// SD-155: the Primary App ID is a react-select: a label text, the input, and the options (ids react-select-N-option-M).
const APP_ID = "Example App";
const PRIMARY_LABEL = 'Text "/(Primary App ID|Primäre App-ID)/i"';
const SELECT_INPUT = 'css input[id^="react-select"][id$="-input"]';
const SELECT_OPTION = `css [id^="react-select"][id*="-option-"]:has-text("${APP_ID}")`;

const SERVICES = {
  "apple-push-key": { recipeParams: {}, checkbox: 'checkbox "Apple Push Notifications service (APNs)"', defaultName: "SecretDesk APNs", keyEntry: "apple-apns-key-id" },
  "apple-sign-in-key": { recipeParams: { appId: APP_ID }, checkbox: 'checkbox "Sign in with Apple"', defaultName: "SecretDesk SIWA", keyEntry: "apple-sign-in-key-id" },
} as const;
type Service = keyof typeof SERVICES;

/** The recipe as shipped, with the waits for elements that are not there cut short for the fake page. */
async function load(id: Service): Promise<Recipe> {
  const recipe = await loadRecipeFile(resolve(DIR, `${id}.yaml`));
  const quick = (steps: Recipe["steps"]): Recipe["steps"] =>
    steps.map((step) => {
      if ("click" in step && step.click.optional) return { ...step, click: { ...step.click, timeoutSeconds: 0.05 } };
      if ("when" in step && step.when && "visible" in step.when) return { ...step, when: { ...step.when, timeoutSeconds: 0.05 } } as typeof step;
      return step;
    });
  return { ...recipe, steps: quick(recipe.steps), revoke: { steps: quick(recipe.revoke!.steps) } };
}

const vars = (id: Service, over: Record<string, string> = {}) => ({ ...VARS, keyName: NAME, keyIdEntry: "my-app-key-id", teamIdEntry: "my-team-id", ...SERVICES[id].recipeParams, ...over });

const DOWNLOAD = 'button "/^(Download|Laden|Herunterladen)( .*)?$/i"';
const CONTINUE = 'button "/^(Continue|Weiter)$/i"';
const REGISTER = 'button "/^(Register|Registrieren)$/i"';
// The row of the APNs service after Save (the push recipe waits for it; the sign-in recipe has no such wait).
const APNS_EDIT = 'css li:has-text("Apple Push Notifications service") button:text-matches("^(Edit|Bearbeiten)$", "i")';

/** The elements of the registration form, as the recipe addresses them (the fake page keys elements by their description). */
function formElements(recipe: Recipe): string[] {
  const out: string[] = [];
  for (const step of recipe.steps) {
    const sel = "fill" in step ? step.fill : "check" in step ? step.check : "select" in step ? step.select : "click" in step ? step.click : undefined;
    if (sel) out.push(describeSelector(sel).replace("{{appId}}", APP_ID));
  }
  return out.filter((k) => k !== ADD && k !== REGISTER && !k.includes("Download"));
}

/** A fake key list with the "+" link, the registration form, the review page and the confirmation page. */
function page(recipe: Recipe, files: Record<string, string> = { [DOWNLOAD]: PEM }, extra: Partial<ConstructorParameters<typeof FakeDriver>[0]> = {}): FakeDriver {
  const form = formElements(recipe);
  return new FakeDriver({
    url: "about:blank",
    visible: [ADD, SHELL],
    downloads: files,
    texts: { [KEY_ID_CELL]: KEY_ID, [TEAM_ID_CELL]: `Jane Doe - ${TEAM_ID}` },
    on: (e, d) => {
      if (e.action === "goto") d.url = e.key;
      if (e.action === "click" && e.key === ADD) for (const v of [NAME_FIELD, ...form]) d.visible.add(v);
      // The Configure click of the sign-in recipe shows the label of the Primary App ID; the options show once the input is filled.
      if (e.action === "click" && e.key.includes("Configure|Konfigurieren")) d.visible.add(PRIMARY_LABEL);
      if (e.action === "click" && e.key === CONTINUE) d.visible.add(REGISTER);
      if (e.action === "click" && /Save\|Sichern/.test(e.key)) d.visible.add(APNS_EDIT);
      if (e.action === "click" && e.key === REGISTER) for (const v of [DOWNLOAD, KEY_ID_CELL, TEAM_ID_CELL]) d.visible.add(v);
    },
    ...extra,
  });
}

describe.each(Object.keys(SERVICES) as Service[])("recipe %s", (id) => {
  it("registers the key, downloads the private key into memory and reads key id and team id", async () => {
    const recipe = await load(id);
    const d = page(recipe);
    const labels: string[] = [];
    const r = await runRecipe(recipe, vars(id), d, { onProgress: (i) => void labels.push(i.label) });
    expect(r.value.reveal()).toBe(PEM.trim());
    expect(labels.findIndex((l) => l.startsWith("readId"))).toBeGreaterThan(0);
    expect(labels.findIndex((l) => l.startsWith("readId"))).toBeLessThan(labels.findIndex((l) => l.startsWith("download")));
    expect(r.externalId).toBe(KEY_ID);
    expect(r.createdName).toBe(FULL);
    expect(r.companions?.map((c) => [c.name, c.entryParam, c.value.reveal()])).toEqual([
      ["keyId", "keyIdEntry", KEY_ID],
      ["teamId", "teamIdEntry", TEAM_ID],
    ]);
    expect(d.calls).toContain(`goto ${LIST}`);
    expect(d.filled.get(NAME_FIELD)).toBe(FULL);
    expect(d.calls.filter((c) => c.startsWith("check checkbox")).map((c) => /Apple Push|Sign in with Apple/.test(c))).toEqual([true]);
    // Register comes before the download.
    expect(d.calls.indexOf('click button "/^(Register|Registrieren)$/i"')).toBeLessThan(d.calls.findIndex((c) => c.includes("Download")));
    expect(r.screenshots.map((s) => s.name)).toEqual(["form-before", "nach-erzeugen"]);
  });

  it("configures the service before Continue: push picks environment all, Sign in with Apple picks the primary App ID; both save", async () => {
    const d = page(await load(id));
    await runRecipe(await load(id), vars(id), d);
    const siwa = id === "apple-sign-in-key";
    // A react-select has no native <select>: the App ID is typed into its input and the matching option is clicked (no `select` step).
    expect([...d.selected.keys()].some((k) => k.includes("Primary App ID"))).toBe(false);
    expect(d.filled.get(SELECT_INPUT)).toBe(siwa ? APP_ID : undefined);
    expect(d.calls.includes(`click ${SELECT_OPTION}`)).toBe(siwa);
    expect(d.calls.some((c) => c.startsWith("press ArrowDown"))).toBe(siwa);
    expect(d.selected.get('Feld "/^(Environment|Umgebung)$/i"')).toBe(siwa ? undefined : "all");
    expect(d.calls.some((c) => c.includes("Configure|Konfigurieren"))).toBe(true);
    expect(d.calls.some((c) => c.includes("Save|Sichern"))).toBe(true);
  });

  it("an existing key with the name creates nothing and says the file cannot be fetched again", async () => {
    const d = page(await load(id));
    d.visible.add(ROW);
    const err = (await runRecipe(await load(id), vars(id), d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err).toBeInstanceOf(RecipeRunError);
    expect(err.message).toMatch(/already exists/);
    expect(err.message).toMatch(/cannot be fetched again/);
    expect(err.message).toMatch(/rotate explicitly/);
    expect(err.createdName).toBeUndefined();
    expect(d.calls.some((c) => c.startsWith("click"))).toBe(false);
  });

  it("a reached key limit ends with a human step as unsupported and creates nothing", async () => {
    const d = page(await load(id), {}, {
      on: (e, dd) => {
        if (e.action === "goto") dd.url = e.key;
        if (e.action === "click" && e.key === ADD) dd.visible.add(LIMIT);
      },
    });
    const err = (await runRecipe(await load(id), vars(id), d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err.kind).toBe("unsupported");
    expect(err.message).toMatch(/limit of keys/);
    expect(err.message).toMatch(/Revoke a key that is no longer used/);
    expect(d.filled.size).toBe(0);
    expect(d.calls.some((c) => c.includes("Register"))).toBe(false);
  });

  it("a failed download names the key to revoke and leaks no file content", async () => {
    const d = page(await load(id), {});
    const err = (await runRecipe(await load(id), vars(id), d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err.kind).toBe("capture");
    expect(err.createdName).toBe(FULL);
    expect(err.externalId).toBe(KEY_ID);
    expect(err.message).toContain(`Seine Kennung: "${KEY_ID}"`);
    expect(err.message).toMatch(/revoke it at the provider/);
    expect(err.message).not.toContain("MIGTAgEAMBMG");
  });

  it("a file of the wrong shape ends the run and the message does not repeat it", async () => {
    const d = page(await load(id), { [DOWNLOAD]: "<html>Please sign in again</html>" });
    const err = (await runRecipe(await load(id), vars(id), d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err.kind).toBe("capture");
    expect(err.message).not.toContain("Please sign in");
  });

  it("a team id equal to the key id ends the run (the header read the wrong text)", async () => {
    const d = page(await load(id));
    d.texts.set(TEAM_ID_CELL, `Jane Doe - ${KEY_ID}`);
    const err = (await runRecipe(await load(id), vars(id), d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err.kind).toBe("capture");
  });

  it("a key name that could be read as a key id is not accepted", async () => {
    const recipe = await load(id);
    expect(() => recipeParamVars(recipe, { keyName: "ABCDEFGHIJ" })).toThrow(/keyName/);
    expect(recipeParamVars(recipe, { keyName: "Release Key", ...SERVICES[id].recipeParams }).keyName).toBe("Release Key");
    expect(recipe.params.find((p) => p.key === "keyName")!.default).toBe(SERVICES[id].defaultName);
    expect(recipe.params.find((p) => p.key === "keyIdEntry")!.default).toBe(SERVICES[id].keyEntry);
  });

  it("the dry run stops before Register and downloads nothing", async () => {
    const d = page(await load(id));
    const r = await dryRunRecipe(await load(id), vars(id), d);
    expect(r.screenshots.map((s) => s.name)).toEqual(["form-before"]);
    expect(d.calls.some((c) => c.includes("Register"))).toBe(false);
    expect(d.calls.some((c) => c.includes("Download"))).toBe(false);
  });

  it("revokes the key by its id, confirms in the dialog and waits until the row is gone", async () => {
    const rowOf = `css table tr:has-text("${KEY_ID}")`;
    const rowLink = `css table tr:has-text("${KEY_ID}") a`;
    const confirm = 'css [role=dialog] button:text-matches("^(Revoke|Widerrufen)$", "i")';
    const d = new FakeDriver({
      visible: [rowOf, rowLink, 'button "/^(Revoke|Widerrufen)$/i"', confirm, SHELL],
      on: (e, dd) => {
        if (e.action === "goto") dd.url = e.key;
        if (e.action === "click" && e.key === confirm) dd.visible.delete(rowOf);
      },
    });
    await revokeRecipe(await load(id), vars(id, { externalId: KEY_ID }), d);
    expect(d.calls.filter((c) => c.startsWith("click"))).toEqual([`click ${rowLink}`, 'click button "/^(Revoke|Widerrufen)$/i"', `click ${confirm}`]);
  });

  it("detects the signed-in developer account, not the sign-in page, and allows the Apple ID host", async () => {
    const recipe = await load(id);
    const all = recipe.login!.expect.all!;
    const url = new RegExp(all[0]!.url!);
    expect(url.test("https://developer.apple.com/account/resources/authkeys/list")).toBe(true);
    expect(url.test("https://developer.apple.com/account/login")).toBe(false);
    expect(describeSelector(all[1]!.visible!)).toMatch(/header/);
    expect(recipe.allowHosts).toContain("idmsa.apple.com");
    const signedIn = new FakeDriver({ url: "about:blank", visible: [SHELL], pollMs: 2, on: (e, dd) => void (e.action === "goto" && (dd.url = e.key)) });
    expect((await checkSession(recipe, signedIn, { timeoutSeconds: 0.2, pollMs: 2 })).signedIn).toBe(true);
    expect(signedIn.calls).toContain(`goto ${LIST}`);
    const signedOut = new FakeDriver({ url: "about:blank", pollMs: 2, on: (e, dd) => void (e.action === "goto" && (dd.url = "https://developer.apple.com/account/login")) });
    expect((await checkSession(recipe, signedOut, { timeoutSeconds: 0.1, pollMs: 2 })).signedIn).toBe(false);
  });

  it("counts the header with the account name and team id as signed in, and a page without it as signed out", async () => {
    const recipe = await load(id);
    // Only the header text is on the page: no navigation link, no "Sign Out" (both are not reliable on the live page).
    const headerOnly = new FakeDriver({ url: "about:blank", visible: [SHELL], pollMs: 2, on: (e, dd) => void (e.action === "goto" && (dd.url = e.key)) });
    expect((await checkSession(recipe, headerOnly, { timeoutSeconds: 0.2, pollMs: 2 })).signedIn).toBe(true);
    const keysOnly = new FakeDriver({ url: "about:blank", visible: ['link "Keys"', 'link "Certificates, IDs & Profiles"'], pollMs: 2, on: (e, dd) => void (e.action === "goto" && (dd.url = e.key)) });
    expect((await checkSession(recipe, keysOnly, { timeoutSeconds: 0.1, pollMs: 2 })).signedIn).toBe(false);
  });

  it("a key name is letters, digits and spaces only, with a lowercase letter (live-verified Apple rule)", async () => {
    const recipe = await load(id);
    const accept = (keyName: string) => recipeParamVars(recipe, { keyName, ...SERVICES[id].recipeParams }).keyName;
    expect(accept("Acme APNs")).toBe("Acme APNs");
    expect(accept("SecretDesk APNs")).toBe("SecretDesk APNs");
    // Fifteen characters at most: the run appends " {{stamp}}" (14 characters), Apple allows 30.
    expect(() => accept("SecretDesk APNs1")).toThrow(/keyName/);
    expect(() => accept("Acme APNs Staging")).toThrow(/keyName/);
    expect(() => accept("acme-apns")).toThrow(/keyName/);
    expect(() => accept("a_b")).toThrow(/keyName/);
    expect(() => accept("Key @ Home")).toThrow(/keyName/);
    expect(() => accept("A".repeat(31))).toThrow(/keyName/);
  });

  it("the provider routes key id and team id to the entries its parameters name", async () => {
    const d = page(await load(id));
    const p = createBrowserProvider({ recipe: await load(id), driverFactory: () => d });
    expect(p.companionParams).toEqual(["keyIdEntry", "teamIdEntry"]);
    const secret = SecretSchema.parse({ id: "my-app-private-key", name: "MY_APP_PRIVATE_KEY", service: `${id}-browser`, stage: "dev", params: { keyName: NAME, keyIdEntry: "other-key-id", ...SERVICES[id].recipeParams }, places: [] });
    const issued = await p.issue?.({ secret, params: secret.params, stage: "dev", now: new Date("2026-11-02T10:00:00Z"), label: "x" } as unknown as IssueContext);
    expect(issued?.value.reveal()).toBe(PEM.trim());
    expect(issued?.externalId).toBe(KEY_ID);
    expect(issued?.companions?.map((c) => [c.entryId, c.value.reveal()])).toEqual([
      ["other-key-id", KEY_ID],
      ["apple-developer-team-id", TEAM_ID],
    ]);
    expect(JSON.stringify({ ...issued, value: undefined, companions: undefined })).not.toContain("MIGTAgEAMBMG");
  });
});

describe("Sign in with Apple key parameters", () => {
  it("needs the primary App ID, and it must look like an App ID name or identifier", async () => {
    const recipe = await load("apple-sign-in-key");
    expect(() => recipeParamVars(recipe, { keyName: NAME })).toThrow(/appId/);
    expect(() => recipeParamVars(recipe, { keyName: NAME, appId: "bad;value" })).toThrow(/appId/);
    expect(recipeParamVars(recipe, { keyName: NAME, appId: "com.example.app" }).appId).toBe("com.example.app");
  });

  it("step 10 of the run is the wait for the Primary App ID control (a label or the react-select input), not a label field (SD-155)", async () => {
    const recipe = await load("apple-sign-in-key");
    // The runner counts the steps of `steps` from 1 (the sign-in form is separate): step 10 is the one that timed out live.
    const step10 = recipe.steps[9]!;
    expect(step10).toHaveProperty("waitFor");
    const text = JSON.stringify(step10);
    expect(text).toContain("Primary App ID");
    expect(text).toContain("react-select");
    expect(JSON.stringify(recipe.steps)).not.toContain('"label":"/^(Primary App ID');
    expect(recipe.steps.some((st) => "select" in st)).toBe(false);
    expect(recipe.steps).toHaveLength(21);
  });

  it("every text selector of the recipe matches the German wording as well", async () => {
    const recipe = await load("apple-sign-in-key");
    const de = ["Schlüsselname", "Mit Apple anmelden", "Primäre App-ID", "Sichern", "Weiter", "Registrieren", "Laden", "Herunterladen"];
    const patterns = formElements(recipe).concat(DOWNLOAD, REGISTER, PRIMARY_LABEL).flatMap((k) => (/"(\/.+\/[a-z]*)"/.exec(k)?.[1] ? [textPattern(/"(\/.+\/[a-z]*)"/.exec(k)![1]!)!] : []));
    for (const word of de) expect(patterns.some((re) => re.test(word)), word).toBe(true);
    // The links found by a css selector carry their words inside it.
    const text = await readFile(resolve(DIR, "apple-sign-in-key.yaml"), "utf8");
    for (const word of ["Konfigurieren", "Hinzufügen"]) expect(text).toContain(word);
  });
});
