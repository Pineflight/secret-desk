import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SecretSchema, type IssueContext } from "@secret-desk/core";
import { FakeDriver, RecipeRunError, createBrowserProvider, dryRunRecipe, loadRecipeFile, recipeParamVars, runRecipe, type Recipe } from "../src/index.js";
import { VARS } from "./helpers.js";

const FILE = resolve(import.meta.dirname, "../../../recipes/google-play-service-account.yaml");
const EMAIL = "play-publisher@example-project.iam.gserviceaccount.com";
const KEY_ID = "0123456789abcdef0123456789abcdef01234567";
// A made-up key file, assembled at run time so that no file holds a key header literal (scripts/scan-values.sh).
const DASHES = "-".repeat(5);
const KEY_FILE = JSON.stringify({ type: "service_account", project_id: "example-project", client_email: EMAIL, private_key: `${DASHES}BEGIN PRIVATE KEY${DASHES}\nZmFrZQ==\n${DASHES}END PRIVATE KEY${DASHES}\n` });

const ENABLE = 'css button[aria-label="enable this API"]';
const ENABLED = 'css a[href*="/apis/api/androidpublisher.googleapis.com"], :text-matches("^(Manage|API Enabled|API enabled)$")';
const ENABLED_ANY = 'css a[href*="/apis/api/androidpublisher.googleapis.com"], button[aria-label*="Manage"], :text-matches("^(Manage|API Enabled|API enabled)$")';
const ROW = `css a[href*="serviceaccounts/details/"]:has-text("play-publisher@")`;
const LIST_READY = 'css :text-matches("(No rows to display|Create service account)")';
const FORM = 'css input[formcontrolname="displayName"]';
const DONE = 'button "Done"';
const EMAIL_FIELD = 'Feld "Email address"';
const INVITE = 'button "Invite user"';
const USER = `Text "${EMAIL}"`;
const PERMS = 'Text "Permissions for Example App"';
const KEY_ROW = 'css td:text-matches("^[0-9a-f]{40}$")';
const CREATE = 'button "Create"';
const EMAIL_CELL = 'css :text-matches("^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\\\\.iam\\\\.gserviceaccount\\\\.com$")';

const vars = (over: Record<string, string> = {}) => ({
  ...VARS,
  projectId: "example-project",
  accountId: "play-publisher",
  displayName: "Play Publisher",
  developerId: "8011117265982703841",
  appName: "Example App",
  productionRelease: "no",
  serviceAccountEmailVariable: "var-google-play-service-account-email",
  ...over,
});

/** The recipe as shipped, with waits for elements that are not there cut short for the fake page. */
async function load(): Promise<Recipe> {
  const recipe = await loadRecipeFile(FILE);
  return {
    ...recipe,
    steps: recipe.steps.map((step) => ("when" in step && step.when && ("visible" in step.when || "absent" in step.when) ? ({ ...step, when: { ...step.when, timeoutSeconds: 0.05 } } as typeof step) : step)),
  };
}

type State = { apiEnabled: boolean; account: boolean; user: boolean; key: boolean };

/** A fake console: pages show what the state says; the clicks of the recipe change it. */
function console_(s: State): FakeDriver {
  const d: FakeDriver = new FakeDriver({
    url: "about:blank",
    downloads: { [CREATE]: KEY_FILE },
    texts: { [KEY_ROW]: KEY_ID, [EMAIL_CELL]: EMAIL },
    attributes: { [`${ROW}@href`]: "https://console.cloud.google.com/iam-admin/serviceaccounts/details/1?project=example-project" },
    on: (e) => {
      if (e.action === "goto") {
        d.url = e.key;
        if (e.key.includes("/apis/library")) for (const v of s.apiEnabled ? [ENABLED, ENABLED_ANY] : [ENABLE]) d.visible.add(v);
        if (e.key.includes("/iam-admin/serviceaccounts?")) {
          d.visible.add(EMAIL_CELL);
          d.visible.add(LIST_READY);
          if (s.account) d.visible.add(ROW);
        }
        if (e.key.endsWith("/serviceaccounts/create?project=example-project")) for (const v of [FORM, 'css input[formcontrolname="accountId"]', 'button "Create and continue"']) d.visible.add(v);
        if (e.key.endsWith("/users-and-permissions")) {
          d.visible.add('css :text-matches("(Invite new users|Users and permissions)")');
          if (s.user) d.pageText.add(EMAIL);
          if (s.user) d.visible.add(USER);
        }
        if (e.key.endsWith("/invite")) for (const v of [EMAIL_FIELD, 'button "/Add app/"', 'css [role=checkbox]:near(:text("Example App"))', INVITE]) d.visible.add(v);
        if (e.key.includes("/serviceaccounts/details/")) for (const v of ['tab "Keys"', 'button "Add key"', 'menuitem "Create new key"', 'css input[type=radio][value="TYPE_GOOGLE_CREDENTIALS_FILE"]']) d.visible.add(v);
        if (s.key && e.key.includes("/serviceaccounts/details/")) d.visible.add(KEY_ROW);
      }
      if (e.action === "click" && e.key === ENABLE) for (const v of [ENABLED, ENABLED_ANY]) d.visible.add(v);
      if (e.action === "click" && e.key === 'button "Create and continue"') {
        s.account = true;
        d.visible.add(DONE);
      }
      if (e.action === "click" && e.key.includes("Add app")) d.visible.add('button "Apply"');
      if (e.action === "click" && e.key === 'button "Apply"') {
        d.visible.add(PERMS);
        for (const n of ["Release apps to testing tracks", "Manage testing tracks and edit tester lists", "Manage store presence", "View app information \\(read-only\\)", "Release to production, exclude devices, and use Play App Signing"]) d.visible.add(`checkbox "/${n}/"`);
      }
      if (e.action === "click" && e.key === INVITE) d.visible.add(USER);
      if (e.action === "click" && e.key === 'menuitem "Create new key"') d.visible.add(CREATE);
      if (e.action === "click" && e.key === CREATE) d.visible.add(KEY_ROW);
    },
  });
  // Elements that exist on every page of the fake console.
  for (const v of [ENABLE, ENABLED, ENABLED_ANY, ROW, FORM, USER, KEY_ROW, DONE, EMAIL_FIELD, PERMS, CREATE, INVITE]) d.visible.delete(v);
  return d;
}

describe("recipe google-play-service-account", () => {
  it("creates everything on a fresh project and keeps the key file in memory", async () => {
    const d = console_({ apiEnabled: false, account: false, user: false, key: false });
    const r = await runRecipe(await load(), vars(), d);
    expect(r.value.reveal()).toBe(KEY_FILE.trim());
    expect(r.externalId).toBe(KEY_ID);
    expect(r.createdName).toBe("play-publisher key");
    expect(r.companions?.map((c) => [c.name, c.entryParam, c.value.reveal(), c.kind])).toEqual([["serviceAccountEmail", "serviceAccountEmailVariable", EMAIL, "variable"]]);
    const clicks = d.calls.filter((c) => c.startsWith("click") || c.startsWith("check"));
    expect(clicks).toContain(`click ${ENABLE}`);
    expect(clicks).toContain('click button "Create and continue"');
    expect(clicks).toContain(`click ${INVITE}`);
    expect(d.filled.get(EMAIL_FIELD)).toBe(EMAIL);
    expect(d.filled.get(FORM)).toBe("Play Publisher");
    // The grant is limited to testing, test lists, store presence and read access.
    expect(clicks.filter((c) => c.startsWith("check checkbox"))).toHaveLength(4);
    expect(clicks.some((c) => c.includes("Release to production"))).toBe(false);
    // The key is created by the download step, after the invitation.
    expect(d.calls.findIndex((c) => c === `click ${INVITE}`)).toBeLessThan(d.calls.findIndex((c) => c === `click ${CREATE}`));
    expect(JSON.stringify({ ...r, value: undefined })).not.toContain("BEGIN");
  });

  it("reuses the API, the account and the Play user and still creates the key", async () => {
    const d = console_({ apiEnabled: true, account: true, user: true, key: false });
    const r = await runRecipe(await load(), vars(), d);
    expect(r.value.reveal()).toBe(KEY_FILE.trim());
    const clicks = d.calls.filter((c) => c.startsWith("click"));
    expect(clicks).not.toContain(`click ${ENABLE}`);
    expect(clicks).not.toContain('click button "Create and continue"');
    expect(clicks).not.toContain(`click ${INVITE}`);
    expect(clicks).toContain(`click ${CREATE}`);
  });

  it("productionRelease yes also ticks the production permission", async () => {
    const d = console_({ apiEnabled: true, account: true, user: false, key: false });
    await runRecipe(await load(), vars({ productionRelease: "yes" }), d);
    expect(d.calls.some((c) => c.startsWith("check") && c.includes("Release to production"))).toBe(true);
  });

  it("an account that already has a key creates nothing", async () => {
    const d = console_({ apiEnabled: true, account: true, user: true, key: true });
    const err = (await runRecipe(await load(), vars(), d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err).toBeInstanceOf(RecipeRunError);
    expect(err.message).toMatch(/already has a key/);
    expect(err.message).toMatch(/rotate explicitly/);
    expect(d.calls).not.toContain(`click ${CREATE}`);
    expect(err.createdName).toBeUndefined();
  });

  it("a file that is not a service account key ends the run and names the created key", async () => {
    const d = console_({ apiEnabled: true, account: true, user: true, key: false });
    d.downloads.set(CREATE, '{"hello":"world"}');
    const err = (await runRecipe(await load(), vars(), d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err.kind).toBe("capture");
    expect(err.createdName).toBe("play-publisher key");
  });

  it("the dry run stops before the first change (enabling the API), or before the account when the API is on", async () => {
    const off = console_({ apiEnabled: false, account: false, user: false, key: false });
    await dryRunRecipe(await load(), vars(), off);
    expect(off.calls).not.toContain(`click ${ENABLE}`);
    const on = console_({ apiEnabled: true, account: false, user: false, key: false });
    await dryRunRecipe(await load(), vars(), on);
    expect(on.calls).not.toContain('click button "Create and continue"');
  });

  it("the provider routes the e-mail to the variable entry its parameter names", async () => {
    const d = console_({ apiEnabled: true, account: true, user: true, key: false });
    const p = createBrowserProvider({ recipe: await load(), driverFactory: () => d });
    expect(p.companionParams).toEqual(["serviceAccountEmailVariable"]);
    const secret = SecretSchema.parse({ id: "play-sa", name: "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON", service: "google", stage: "dev", params: { projectId: "example-project", appName: "Example App", developerId: "8011117265982703841", serviceAccountEmailVariable: "var-sa-email" }, places: [] });
    const issued = await p.issue?.({ secret, params: secret.params, stage: "dev", now: new Date("2026-12-01T10:00:00Z"), label: "x" } as unknown as IssueContext);
    expect(issued?.companions?.map((c) => [c.entryId, c.value.reveal(), c.kind])).toEqual([["var-sa-email", EMAIL, "variable"]]);
    expect(issued?.externalId).toBe(KEY_ID);
  });

  it("checks the parameters before a browser opens", async () => {
    const recipe = await loadRecipeFile(FILE);
    const base = { projectId: "example-project", developerId: "8011117265982703841", appName: "Example App" };
    for (const missing of ["projectId", "developerId", "appName"]) expect(() => recipeParamVars(recipe, { ...base, [missing]: undefined })).toThrow(new RegExp(missing));
    expect(() => recipeParamVars(recipe, { ...base, developerId: "abc" })).toThrow(/developerId/);
    expect(() => recipeParamVars(recipe, { ...base, accountId: "Bad_Id" })).toThrow(/accountId/);
    const ok = recipeParamVars(recipe, base);
    expect([ok["accountId"], ok["displayName"], ok["productionRelease"]]).toEqual(["play-publisher", "Play Publisher", "no"]);
  });
});
