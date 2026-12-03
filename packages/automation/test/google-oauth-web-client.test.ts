import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SecretSchema, type IssueContext } from "@secret-desk/core";
import { loginMethodsOf, FakeDriver, RecipeRunError, createBrowserProvider, dryRunRecipe, loadRecipeFile, recipeParamVars, runRecipe, type Recipe } from "../src/index.js";
import { VARS } from "./helpers.js";

const FILE = resolve(import.meta.dirname, "../../../recipes/google-oauth-web-client.yaml");
// Made-up values: the secret is assembled at run time so that no file holds a realistic secret literal (scripts/scan-values.sh).
const SECRET = `${"GOCSPX"}-${"fakefakefakefakefake1234"}`;
const CLIENT_ID = "123456789012-abcdefghijklmnop.apps.googleusercontent.com";
const NAME = "Example Web Client";

const ROW = `css a[href*="/auth/clients/"]:has-text("${NAME}")`;
const LIST_ANY = 'css a[href*="/auth/clients/"]';
const CLIENT_READY = 'css :text-matches("^(Client secrets?|Client ID)$")';
const ADD_SECRET = 'button "/^Add secret$/i"';
const APP_TYPE = 'css :text-matches("^Application type$")';
const CREATE = 'button "/^Create$/"';
const SECRET_TEXT = 'css [role=dialog] :text-matches("^GOCSPX-[A-Za-z0-9_-]{20,}$")';
const CLIENT_ID_CELL = 'css :text-matches("^[0-9]+-[a-z0-9]+\\\\.apps\\\\.googleusercontent\\\\.com$")';
const ADD_URI = 'css section:has(:text-matches("Authorized redirect URIs")) button:has-text("Add URI")';

const vars = (over: Record<string, string> = {}) => ({
  ...VARS,
  projectId: "example-project",
  clientName: NAME,
  redirectUriStaging: "https://staging-ref.supabase.co/auth/v1/callback",
  redirectUriProduction: "https://live-ref.supabase.co/auth/v1/callback",
  redirectUriLocal: "http://127.0.0.1:54321/auth/v1/callback",
  clientIdVariable: "var-google-oauth-client-id-example",
  ...over,
});

/** The recipe as shipped, with waits for elements that are not there cut short for the fake page. */
async function load(): Promise<Recipe> {
  const recipe = await loadRecipeFile(FILE);
  return {
    ...recipe,
    steps: recipe.steps.map((step) => ("when" in step && step.when && ("visible" in step.when || "absent" in step.when || "all" in step.when) ? ({ ...step, when: shorten(step.when) } as typeof step) : step)),
  };
}
function shorten(when: object): object {
  if ("all" in when) return { all: (when.all as object[]).map(shorten) };
  return "visible" in when || "absent" in when ? { ...when, timeoutSeconds: 0.05 } : when;
}

type State = { client: boolean; twoSecrets?: boolean };

/** A fake console: the client list shows the client when it exists; the clicks of the recipe open the dialog with the secret. */
function console_(s: State): FakeDriver {
  const d: FakeDriver = new FakeDriver({
    url: "about:blank",
    texts: { [SECRET_TEXT]: SECRET, [CLIENT_ID_CELL]: CLIENT_ID },
    attributes: { [`${ROW}@href`]: "https://console.cloud.google.com/auth/clients/123456789012-abcdefghijklmnop.apps.googleusercontent.com?project=example-project" },
    on: (e) => {
      if (e.action === "goto") {
        d.url = e.key;
        if (e.key.includes("/auth/clients?")) {
          d.visible.add(s.client ? LIST_ANY : 'css :text-matches("(Create client|No OAuth clients|No rows to display)")');
          if (s.client) d.visible.add(ROW);
        }
        if (e.key.includes("/auth/clients/1234")) {
          d.visible.add(CLIENT_READY);
          if (!s.twoSecrets) d.visible.add(ADD_SECRET);
          d.visible.add(CLIENT_ID_CELL);
        }
        if (e.key.includes("/auth/clients/create")) for (const v of [APP_TYPE, 'combobox "/Application type/i"', 'option "Web application"', 'Feld "/^Name/i"', ADD_URI, 'Feld "/^URIs 1$/"', 'Feld "/^URIs 2$/"', 'Feld "/^URIs 3$/"', CREATE]) d.visible.add(v);
      }
      if (e.action === "click" && (e.key === ADD_SECRET || e.key === CREATE)) {
        d.visible.add(SECRET_TEXT);
        d.visible.add(CLIENT_ID_CELL);
      }
    },
  });
  return d;
}

describe("recipe google-oauth-web-client", () => {
  it("adds a secret to an existing client and keeps the secret in memory", async () => {
    const d = console_({ client: true });
    const r = await runRecipe(await load(), vars(), d);
    expect(r.value.reveal()).toBe(SECRET);
    expect(r.createdName).toBe(`${NAME} secret`);
    expect(r.companions?.map((c) => [c.name, c.entryParam, c.value.reveal(), c.kind])).toEqual([["clientId", "clientIdVariable", CLIENT_ID, "variable"]]);
    const clicks = d.calls.filter((c) => c.startsWith("click"));
    expect(clicks).toEqual([`click ${ADD_SECRET}`]);
    expect(d.calls.some((c) => c.includes("/auth/clients/create"))).toBe(false);
    expect(d.filled.size).toBe(0);
  });

  it("creates the client with its name and three redirect URIs when it is absent", async () => {
    const d = console_({ client: false });
    const r = await runRecipe(await load(), vars(), d);
    expect(r.value.reveal()).toBe(SECRET);
    expect(r.createdName).toBe(NAME);
    expect(d.filled.get('Feld "/^Name/i"')).toBe(NAME);
    expect([d.filled.get('Feld "/^URIs 1$/"'), d.filled.get('Feld "/^URIs 2$/"'), d.filled.get('Feld "/^URIs 3$/"')]).toEqual([
      "https://staging-ref.supabase.co/auth/v1/callback",
      "https://live-ref.supabase.co/auth/v1/callback",
      "http://127.0.0.1:54321/auth/v1/callback",
    ]);
    expect(d.calls).not.toContain(`click ${ADD_SECRET}`);
    expect(d.calls.filter((c) => c === `click ${CREATE}`)).toHaveLength(1);
  });

  it("a client with two secrets ends as unsupported and creates nothing", async () => {
    const d = console_({ client: true, twoSecrets: true });
    const err = (await runRecipe(await load(), vars(), d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err).toBeInstanceOf(RecipeRunError);
    expect(err.message).toMatch(/already has two secrets/);
    expect(d.calls.filter((c) => c.startsWith("click"))).toEqual([]);
    expect(err.createdName).toBeUndefined();
  });

  it("never lets the secret reach a report, an error or the evidence: the shot before the dialog is unmasked, the one after masks it", async () => {
    const d = console_({ client: true });
    const r = await runRecipe(await load(), vars(), d);
    expect(JSON.stringify({ ...r, value: undefined, companions: undefined })).not.toContain(SECRET);
    expect(d.calls.join("\n")).not.toContain(SECRET);
    // First screenshot: before the click that opens the secret dialog.
    const firstShot = d.calls.findIndex((c) => c.startsWith("screenshot"));
    expect(firstShot).toBeGreaterThan(-1);
    expect(firstShot).toBeLessThan(d.calls.indexOf(`click ${ADD_SECRET}`));
    // Last screenshot: after the dialog, with the secret element masked.
    const last = d.shots.at(-1)!;
    expect(last.masks).toContain(SECRET_TEXT);
    // A failing capture does not echo the value either.
    const bad = console_({ client: true });
    bad.texts.set(SECRET_TEXT, `${SECRET}!`);
    const err = (await runRecipe(await load(), vars(), bad).catch((e: unknown) => e)) as RecipeRunError;
    expect(err.kind).toBe("capture");
    expect(err.message).not.toContain(SECRET);
  });

  it("the dry run for an existing client stops before Add secret", async () => {
    const d = console_({ client: true });
    await dryRunRecipe(await load(), vars(), d);
    expect(d.calls).not.toContain(`click ${ADD_SECRET}`);
    expect(d.calls.some((c) => c.startsWith("click"))).toBe(false);
  });

  it("the provider routes the client ID to the variable entry its parameter names", async () => {
    const d = console_({ client: true });
    const p = createBrowserProvider({ recipe: await load(), driverFactory: () => d });
    expect(p.companionParams).toEqual(["clientIdVariable"]);
    const params = { projectId: "example-project", clientName: NAME, clientIdVariable: "var-client-id" };
    const secret = SecretSchema.parse({ id: "g-secret", name: "GOOGLE_OAUTH_CLIENT_SECRET", service: "google", stage: "dev", params });
    const issued = await p.issue?.({ secret, params: secret.params, stage: "dev", now: new Date("2026-12-03T10:00:00Z"), label: "x" } as unknown as IssueContext);
    expect(issued?.companions?.map((c) => [c.entryId, c.value.reveal(), c.kind])).toEqual([["var-client-id", CLIENT_ID, "variable"]]);
  });

  it("checks the parameters before a browser opens and uses the Supabase callback defaults", async () => {
    const recipe = await loadRecipeFile(FILE);
    const base = { projectId: "example-project", clientIdVariable: "var-client-id" };
    for (const missing of ["projectId", "clientIdVariable"]) expect(() => recipeParamVars(recipe, { ...base, [missing]: undefined })).toThrow(new RegExp(missing));
    expect(() => recipeParamVars(recipe, { ...base, redirectUriLocal: "https://evil.test/x" })).toThrow(/redirectUriLocal/);
    expect(() => recipeParamVars(recipe, { ...base, clientName: 'a"b' })).toThrow(/clientName/);
    const ok = recipeParamVars(recipe, base);
    expect(ok["clientName"]).toBe("WakeMiles Web (Supabase Auth)");
    expect([ok["redirectUriStaging"], ok["redirectUriProduction"], ok["redirectUriLocal"]]).toEqual([
      "https://cxkmeduuyehpuwxqeakh.supabase.co/auth/v1/callback",
      "https://ikkoqfbrdeayewnbkbcv.supabase.co/auth/v1/callback",
      "http://127.0.0.1:54321/auth/v1/callback",
    ]);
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
