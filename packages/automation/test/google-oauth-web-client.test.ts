import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SecretSchema, type IssueContext } from "@secret-desk/core";
import { FakeDriver, RecipeRunError, createBrowserProvider, describeSelector, dryRunRecipe, loadRecipeFile, loginMethodsOf, paramValueProblem, recipeParamVars, runRecipe, withAliasVars, type Recipe, type Selector } from "../src/index.js";
import { VARS } from "./helpers.js";

const FILE = resolve(import.meta.dirname, "../../../recipes/google-oauth-web-client.yaml");
// Made-up values: the secret is assembled at run time so that no file holds a realistic secret literal (scripts/scan-values.sh).
const SECRET = `${"GOCSPX"}-${"fakefakefakefakefake1234"}`;
const CLIENT_ID = "123456789012-abcdefghijklmnop.apps.googleusercontent.com";
const NAME = "Example Web Client";
const URIS = ["https://staging-ref.supabase.co/auth/v1/callback", "https://live-ref.supabase.co/auth/v1/callback", "http://127.0.0.1:54321/auth/v1/callback"];

const d_ = (sel: Selector): string => describeSelector(sel);
const ROW = d_({ css: `a[href*="/auth/clients/"]:text-is("${NAME}")`, first: true });
// A second row with exactly the same name: the recipe must stop on it.
const DUP = d_({ css: `a[href*="/auth/clients/"]:text-is("${NAME}") >> nth=1` });
const LIST_ANY = d_({ css: 'a[href*="/auth/clients/"]', first: true });
const INFO = d_({ css: 'button[aria-label="Information and summary"]', first: true });
const ADD_URI = d_({ css: 'button[aria-label="Add URI"]', first: true });
const ADD_URI_SECOND = d_({ css: 'button[aria-label="Add URI"] >> nth=1' });
const FOCUSED = d_({ css: "input:focus", first: true });
const SAVE = d_({ css: 'button:not([disabled]):text-is("Save")', first: true });
const PANEL = d_({ css: '[role=dialog]:has-text("Client secrets")', first: true });
const ADD_SECRET = d_({ css: 'button[aria-label="Add client secret"]', first: true });
const ADD_SECRET_OFF = d_({ css: 'button[aria-label="Add client secret"]:is([disabled], [aria-disabled="true"])', first: true });
const CLOSE = d_({ css: 'button[aria-label="Close"]', first: true });
const COPY = d_({ css: 'button[aria-label^="Copy to clipboard: GOCSPX-"]', first: true });
const DIALOG_SECRET = d_({ css: '[role=dialog] :text-matches("^GOCSPX-[A-Za-z0-9_-]{20,}$")', first: true });
const DIALOG_ID = d_({ css: '[role=dialog] :text-matches("^[0-9]+-[a-z0-9]+\\\\.apps\\\\.googleusercontent\\\\.com$")', first: true });
const COMBO = d_({ role: "combobox", first: true });
const OPTION = d_({ role: "option", name: "Web application", first: true });
const NAME_FIELD = d_({ label: "/^Name/", first: true });
const CREATE = d_({ role: "button", name: "Create", exact: true, first: true });
const EXTRA_ROW = d_({ css: `input[aria-label="URIs 4"]:below(:text-is("Authorized redirect URIs"))`, first: true });
const uriInput = (u: string): string => d_({ css: `input[value="${u}"]` });

const vars = (over: Record<string, string> = {}) => ({
  ...VARS,
  projectId: "example-project",
  clientName: NAME,
  redirectUris: URIS.join(","),
  ensureRedirectUris: "yes",
  pruneRedirectUris: "no",
  clientIdVariable: "var-google-oauth-client-id-example",
  ...over,
});

/** The recipe as shipped, with waits for elements that are not there cut short for the fake page. */
async function load(): Promise<Recipe> {
  const recipe = await loadRecipeFile(FILE);
  const shorten = (when: object): object => {
    if ("all" in when) return { all: (when.all as object[]).map(shorten) };
    return "visible" in when || "absent" in when ? { ...when, timeoutSeconds: 0.05 } : when;
  };
  const quick = (step: Recipe["steps"][number]): Recipe["steps"][number] => {
    if ("waitFor" in step) return { ...step, waitFor: { ...step.waitFor, timeoutSeconds: 0.05 } } as Recipe["steps"][number];
    const withWhen = "when" in step && step.when ? ({ ...step, when: shorten(step.when) } as typeof step) : step;
    return "click" in withWhen && withWhen.click.optional ? { ...withWhen, click: { ...withWhen.click, timeoutSeconds: 0.05 } } : withWhen;
  };
  return { ...recipe, steps: recipe.steps.map(quick) };
}

interface State {
  client: boolean;
  /** Redirect URIs the client has already. */
  have?: string[];
  twoSecrets?: boolean;
  /** One more redirect row than the list has. */
  extra?: boolean;
  /** A second client row with exactly the same name. */
  twin?: boolean;
  /** The panel opens, but no secret copy button or dialog shows up (the step that reads the secret times out). */
  panelWithoutSecret?: boolean;
}

/** A fake console. Adding a row and filling it makes the form dirty (the Save button turns enabled); the panel shows the secret after Add client secret. */
function console_(s: State): { d: FakeDriver; fills: string[] } {
  const fills: string[] = [];
  const d: FakeDriver = new FakeDriver({
    url: "about:blank",
    texts: { [DIALOG_SECRET]: SECRET, [DIALOG_ID]: CLIENT_ID },
    attributes: { [`${ROW}@href`]: `https://console.cloud.google.com/auth/clients/${CLIENT_ID}?project=example-project`, [`${COPY}@aria-label`]: `Copy to clipboard: ${SECRET}` },
    on: (e) => {
      if (e.action === "goto") {
        d.url = e.key;
        if (e.key.includes("/auth/clients?")) {
          d.visible.add(s.client ? LIST_ANY : d_({ css: ':text-matches("(Create client|No OAuth clients|No rows to display)")', first: true }));
          if (s.client) d.visible.add(ROW);
          if (s.client && s.twin) d.visible.add(DUP);
        }
        if (e.key.includes(`/auth/clients/${CLIENT_ID}`)) {
          for (const v of [INFO, ADD_URI]) d.visible.add(v);
          for (const u of s.have ?? []) d.visible.add(uriInput(u));
          if (s.extra) d.visible.add(EXTRA_ROW);
        }
        if (e.key.includes("/auth/clients/create")) for (const v of [COMBO, OPTION, NAME_FIELD, ADD_URI_SECOND, FOCUSED, CREATE]) d.visible.add(v);
      }
      if (e.action === "click" && e.key === ADD_URI_SECOND) d.visible.add(SAVE);
      if (e.action === "click" && e.key === SAVE) d.visible.delete(SAVE);
      if (e.action === "click" && e.key === CLOSE) {
        d.visible.delete(PANEL);
        d.visible.delete(ADD_SECRET);
        d.visible.delete(ADD_SECRET_OFF);
      }
      if (e.action === "click" && e.key === INFO) {
        d.visible.add(PANEL);
        d.visible.add(CLOSE);
        d.visible.add(ADD_SECRET);
        if (s.twoSecrets) d.visible.add(ADD_SECRET_OFF);
      }
      if (e.action === "click" && (e.key === ADD_SECRET || e.key === CREATE) && !s.panelWithoutSecret) for (const v of [COPY, DIALOG_SECRET, DIALOG_ID]) d.visible.add(v);
    },
  });
  // Only the create page and the client page have these elements: the fake adds them on goto.
  d.visible.delete(ADD_URI_SECOND);
  const fill = d.fill.bind(d);
  d.fill = async (sel, value) => {
    await fill(sel, value);
    fills.push(`${d_(sel)}=${value}`);
    if (d_(sel) === FOCUSED) d.visible.add(uriInput(value));
  };
  return { d, fills };
}

/** The Add URI click of the foreach is nth=1; make that element exist on the client page too. */
function withRows(d: FakeDriver): FakeDriver {
  d.visible.add(ADD_URI_SECOND);
  d.visible.add(FOCUSED);
  return d;
}

describe("recipe google-oauth-web-client", () => {
  it("ensures the redirect URIs of an existing client, saves, adds a secret and keeps it in memory", async () => {
    const { d, fills } = console_({ client: true, have: [URIS[0]!] });
    withRows(d);
    const r = await runRecipe(await load(), vars(), d);
    expect(r.value.reveal()).toBe(SECRET);
    expect(r.createdName).toBe(`${NAME} secret`);
    expect(r.companions?.map((c) => [c.name, c.entryParam, c.value.reveal(), c.kind])).toEqual([["clientId", "clientIdVariable", CLIENT_ID, "variable"]]);
    // only the two missing URIs are added, in order, and the form is saved once before the secret is added
    expect(fills).toEqual([`${FOCUSED}=${URIS[1]}`, `${FOCUSED}=${URIS[2]}`]);
    const clicks = d.calls.filter((c) => c.startsWith("click"));
    expect(clicks).toEqual([`click ${INFO}`, `click ${CLOSE}`, `click ${ADD_URI_SECOND}`, `click ${ADD_URI_SECOND}`, `click ${SAVE}`, `click ${INFO}`, `click ${ADD_SECRET}`]);
  });

  it("is idempotent: a client that already has every URI is not touched and not saved", async () => {
    const { d, fills } = console_({ client: true, have: URIS });
    withRows(d);
    await runRecipe(await load(), vars(), d);
    expect(fills).toEqual([]);
    expect(d.calls.filter((c) => c.startsWith("click"))).toEqual([`click ${INFO}`, `click ${CLOSE}`, `click ${INFO}`, `click ${ADD_SECRET}`]);
  });

  it("ensureRedirectUris no leaves the URIs alone", async () => {
    const { d, fills } = console_({ client: true, have: [] });
    withRows(d);
    await runRecipe(await load(), vars({ ensureRedirectUris: "no" }), d);
    expect(fills).toEqual([]);
    expect(d.calls.some((c) => c.includes(SAVE) || c.includes(ADD_URI_SECOND))).toBe(false);
  });

  it("pruneRedirectUris yes ends as unsupported when the client has an extra URI, and changes nothing", async () => {
    const { d } = console_({ client: true, have: URIS, extra: true });
    withRows(d);
    const err = (await runRecipe(await load(), vars({ pruneRedirectUris: "yes" }), d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err).toBeInstanceOf(RecipeRunError);
    expect(err.message).toMatch(/not in the list/);
    expect(d.calls.filter((c) => c.startsWith("click"))).toEqual([`click ${INFO}`, `click ${CLOSE}`]);
    // without prune the extra URI is left in place and the run goes on
    const ok = console_({ client: true, have: URIS, extra: true });
    withRows(ok.d);
    await runRecipe(await load(), vars(), ok.d);
  });

  it("creates the client with its name and the URIs when it is absent", async () => {
    const { d, fills } = console_({ client: false });
    const r = await runRecipe(await load(), vars(), d);
    expect(r.value.reveal()).toBe(SECRET);
    expect(r.createdName).toBe(NAME);
    expect(d.filled.get(NAME_FIELD)).toBe(NAME);
    expect(fills.filter((f) => f.startsWith(FOCUSED))).toEqual(URIS.map((u) => `${FOCUSED}=${u}`));
    expect(d.calls.filter((c) => c === `click ${CREATE}`)).toHaveLength(1);
    expect(d.calls).not.toContain(`click ${ADD_SECRET}`);
    expect(d.calls).not.toContain(`click ${SAVE}`);
  });

  it("a client with two enabled secrets ends as unsupported and creates nothing", async () => {
    const { d } = console_({ client: true, have: URIS, twoSecrets: true });
    withRows(d);
    const err = (await runRecipe(await load(), vars(), d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err.message).toMatch(/already has two enabled secrets/);
    expect(d.calls).not.toContain(`click ${ADD_SECRET}`);
    expect(d.calls).not.toContain(`click ${SAVE}`);
    expect(err.createdName).toBeUndefined();
  });

  it("never lets the secret reach a report, an error or the evidence", async () => {
    const { d } = console_({ client: true, have: URIS });
    withRows(d);
    const r = await runRecipe(await load(), vars(), d);
    expect(JSON.stringify({ ...r, value: undefined })).not.toContain(SECRET);
    expect(d.calls.join("\n")).not.toContain(SECRET);
    // the shot before the panel opens is unmasked; nothing is shot while the secret is visible except the final one, which masks the whole dialog
    const first = d.calls.findIndex((c) => c.startsWith("screenshot"));
    expect(first).toBeGreaterThan(-1);
    expect(first).toBeLessThan(d.calls.lastIndexOf(`click ${INFO}`));
    expect(d.shots.at(-1)!.masks).toContain(d_({ css: "[role=dialog]" }));
    expect(d.shots.at(-1)!.masks).toContain(d_({ css: 'button[aria-label^="Copy to clipboard:"]' }));
    const bad = console_({ client: true, have: URIS });
    withRows(bad.d);
    bad.d.attributes.set(`${COPY}@aria-label`, `Copy to clipboard: ${SECRET}!`);
    bad.d.texts.set(DIALOG_SECRET, "nothing");
    const err = (await runRecipe(await load(), vars(), bad.d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err.kind).toBe("capture");
    expect(err.message).not.toContain(SECRET);
  });

  it("the dry run adds the missing URIs to the unsaved form and stops before Save", async () => {
    const { d, fills } = console_({ client: true, have: [] });
    withRows(d);
    await dryRunRecipe(await load(), vars(), d);
    expect(fills).toEqual(URIS.map((u) => `${FOCUSED}=${u}`));
    expect(d.calls.filter((c) => c === `click ${ADD_URI_SECOND}`)).toHaveLength(URIS.length);
    expect(d.calls).not.toContain(`click ${SAVE}`);
    expect(d.calls).not.toContain(`click ${ADD_SECRET}`);
  });

  it("the dry run with ensureRedirectUris no touches no URI and stops at the marked Save step, before any secret step", async () => {
    const { d, fills } = console_({ client: true, have: [] });
    withRows(d);
    await dryRunRecipe(await load(), vars({ ensureRedirectUris: "no" }), d);
    expect(fills).toEqual([]);
    // the panel is looked at and closed; the dry run stops at the first marked step (Save) before its condition is read
    expect(d.calls.filter((c) => c.startsWith("click"))).toEqual([`click ${INFO}`, `click ${CLOSE}`]);
    expect(d.calls).not.toContain(`click ${ADD_SECRET}`);
    expect(d.calls).not.toContain(`click ${SAVE}`);
  });

  it("asks for a desktop-sized window", async () => {
    const { d } = console_({ client: true, have: URIS });
    withRows(d);
    await runRecipe(await load(), vars(), d);
    expect(d.viewport).toEqual({ width: 1280, height: 900 });
  });

  it("two clients with exactly the same name end as unsupported and nothing is opened or changed", async () => {
    const { d, fills } = console_({ client: true, have: URIS, twin: true });
    withRows(d);
    const err = (await runRecipe(await load(), vars(), d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err).toBeInstanceOf(RecipeRunError);
    expect(err.message).toMatch(/More than one client has this name/);
    expect(d.calls).not.toContain(`click ${ROW}`);
    expect(fills).toEqual([]);
    expect(d.calls).not.toContain(`click ${SAVE}`);
  });

  it("finds the client by its whole name: App does not pick App staging", async () => {
    const recipe = await loadRecipeFile(FILE);
    const json = JSON.stringify(recipe.steps);
    expect(json).not.toContain(':has-text(\\"{{clientName}}');
    expect(json).toContain(':text-is(\\"{{clientName}}\\")');
    // the same rule the selector applies: a row matches when its whole text equals the name
    const rows = ["App staging", "App"];
    expect(rows.filter((r) => r === "App")).toEqual(["App"]);
    expect(rows.filter((r) => r.includes("App"))).toHaveLength(2);
  });

  it("a failed step never shows the secret: the outline holds no copy label and the error no value", async () => {
    const { d } = console_({ client: true, have: URIS, panelWithoutSecret: true });
    withRows(d);
    // the panel is open and a copy button with the new value is on the page, but the step that reads the secret does not see it
    d.frames.push({
      url: "console.cloud.google.com/auth/clients/" + CLIENT_ID,
      headings: [],
      buttons: [],
      inputs: [],
      outline: [{ tag: "button", label: `Copy to clipboard: ${SECRET}`, classes: ["copy"] }],
    });
    const err = (await runRecipe(await load(), vars(), d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err).toBeInstanceOf(RecipeRunError);
    expect(err.kind).toBe("step");
    expect(err.pageOutline).toContain("button");
    expect(err.pageOutline).not.toContain("Copy to clipboard");
    expect(JSON.stringify({ message: err.message, pageOutline: err.pageOutline })).not.toContain("GOCSPX");
    expect(err.message).not.toContain(SECRET);
    expect(err.pageOutline ?? "").not.toContain(SECRET);
  });

  it("the provider routes the client ID to the variable entry its parameter names", async () => {
    const { d } = console_({ client: true, have: URIS });
    withRows(d);
    const p = createBrowserProvider({ recipe: await load(), driverFactory: () => d });
    expect(p.companionParams).toEqual(["clientIdVariable"]);
    const params = { projectId: "example-project", clientName: NAME, redirectUris: URIS.join(","), clientIdVariable: "var-client-id" };
    const secret = SecretSchema.parse({ id: "g-secret", name: "GOOGLE_OAUTH_CLIENT_SECRET", service: "google", stage: "dev", params });
    const issued = await p.issue?.({ secret, params: secret.params, stage: "dev", now: new Date("2026-12-03T10:00:00Z"), label: "x" } as unknown as IssueContext);
    expect(issued?.companions?.map((c) => [c.entryId, c.value.reveal(), c.kind])).toEqual([["var-client-id", CLIENT_ID, "variable"]]);
  });

  it("checks the parameters before a browser opens: the URI list is the single source and every element is checked", async () => {
    const recipe = await loadRecipeFile(FILE);
    const base = { projectId: "example-project", clientName: NAME, redirectUris: URIS.join(","), clientIdVariable: "var-client-id" };
    for (const missing of ["projectId", "clientName", "redirectUris", "clientIdVariable"]) expect(() => recipeParamVars(recipe, { ...base, [missing]: undefined })).toThrow(new RegExp(missing));
    expect(() => recipeParamVars(recipe, { ...base, redirectUris: `${URIS[0]},https://evil.test/x` })).toThrow(/redirectUris/);
    expect(() => recipeParamVars(recipe, { ...base, redirectUris: `${URIS[0]},,${URIS[1]}` })).toThrow(/redirectUris/);
    expect(() => recipeParamVars(recipe, { ...base, clientName: 'a"b' })).toThrow(/clientName/);
    expect(() => recipeParamVars(recipe, { ...base, pruneRedirectUris: "maybe" })).toThrow(/pruneRedirectUris/);
    // a list holds at most ten elements: eleven are refused, ten pass
    const urisOf = (n: number): string => Array.from({ length: n }, (_, i) => `https://h${i}.example.test/auth/v1/callback`).join(",");
    expect(() => recipeParamVars(recipe, { ...base, redirectUris: urisOf(11) })).toThrow(/redirectUris.*10/);
    expect(recipeParamVars(recipe, { ...base, redirectUris: urisOf(10) })["redirectUris"]!.split(",")).toHaveLength(10);
    expect(paramValueProblem({ list: true, pattern: "^a$" }, Array(11).fill("a").join(","))).toBe("hat mehr als 10 Eintraege");
    const ok = recipeParamVars(recipe, base);
    expect(ok["redirectUris"]!.split(",")).toEqual(URIS);
    expect([ok["ensureRedirectUris"], ok["pruneRedirectUris"]]).toEqual(["yes", "no"]);
    const withCount = withAliasVars(recipe, ok);
    expect([withCount["redirectUrisCount"], withCount["redirectUrisNext"]]).toEqual(["3", "4"]);
  });
});

describe("guided sign-in of the Google recipes (SD-148)", () => {
  const FILES = ["google-oauth-web-client.yaml", "google-play-service-account.yaml"];
  for (const file of FILES) {
    it(`${file} signs in inside the portal: identifier first, password, 2-step code, phone prompt, and names the likely cause of a block`, async () => {
      const r = await loadRecipeFile(resolve(import.meta.dirname, "../../../recipes", file));
      const form = r.login?.form;
      expect(form?.start).toBe("https://console.cloud.google.com/");
      expect(loginMethodsOf(r).map((m) => m.id)).toEqual(["email"]);
      // email step, then password step; both typed from the portal's fields only
      const fills = (form?.steps ?? []).flatMap((s) => ("fill" in s ? [s.fill.value] : []));
      expect(fills).toEqual(["{{login.username}}", "{{login.password}}"]);
      expect(form?.mfa?.detect).toBeDefined();
      expect(form?.approval?.message).toMatch(/Telefon/);
      expect(form?.approval?.messageEn).toMatch(/phone/);
      expect(form?.resultSeconds).toBe(300);
      expect(form?.prompts.length).toBeGreaterThan(0);
      const blocked = form?.failure.find((f) => "text" in f.detect && f.detect.text === "This browser or app may not be secure");
      expect(blocked?.messageEn).toMatch(/Likely cause/);
      expect(blocked?.message).toMatch(/Wahrscheinliche Ursache/);
      expect(blocked?.message).toMatch(/OAuth/);
      // the credentials may be typed at Google's own host only
      expect(r.allowHosts).toContain("accounts.google.com");
      // signed in = a console page; the sign-in page is not one
      const expectUrl = new RegExp((r.login?.expect as { url: string }).url);
      expect(expectUrl.test("https://console.cloud.google.com/home/dashboard")).toBe(true);
      expect(expectUrl.test("https://accounts.google.com/v3/signin/identifier")).toBe(false);
      expect(r.login?.message).toMatch(/2-Faktor/);
    });
  }
});
