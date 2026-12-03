import { describe, expect, it } from "vitest";
import { FakeDriver, OUTLINE_MAX_CHARS, RecipeRunError, formatPageOutline, outlineLine, runRecipe, type OutlineElement, type PageDescription } from "../src/index.js";
import { VARS, sampleRecipe } from "./helpers.js";

const page = (outline: OutlineElement[], over: Partial<PageDescription> = {}): PageDescription => ({
  title: "Keys - Example",
  frames: [{ url: "developer.example.test/account/keys", headings: [], buttons: [], inputs: [], outline }],
  ...over,
});

describe("outlineLine", () => {
  it("shows tag, role, id, class and data attribute names, and the text of a button, never a data value", () => {
    const line = outlineLine({ tag: "button", role: "button", id: "save", classes: ["btn", "primary"], data: ["data-testid", "data-state"], text: "Save" });
    expect(line).toBe('button role=button #save .btn.primary [data-testid data-state] "Save"');
  });

  it("shows the name, type, autocomplete, aria label and placeholder of a plain field, never a value", () => {
    const line = outlineLine({ tag: "input", type: "text", name: "keyName", autocomplete: "off", label: "Key Name", placeholder: "Enter a name", id: "key-name" });
    expect(line).toBe('input type=text name=keyName #key-name autocomplete=off label="Key Name" placeholder="Enter a name"');
  });

  it("keeps only the path of a link (no query, fragment or host)", () => {
    const line = outlineLine({ tag: "a", text: "Add", href: "https://developer.example.test/account/keys/add?session=abc123#frag" });
    expect(line).toBe('a href=/account/keys/add "Add"');
    expect(line).not.toMatch(/abc123|frag|session/);
  });

  it("omits text, placeholder, label and address of a secret-like field", () => {
    for (const el of [
      { tag: "input", type: "password", id: "pw", text: "hunter2-visible", placeholder: "Your password" },
      { tag: "input", id: "api-token", text: "tok_abcdef", label: "Token" },
      { tag: "div", classes: ["secret-box"], text: "shown secret" },
      { tag: "input", autocomplete: "one-time-code", text: "123456" },
      { tag: "span", data: ["data-private-key"], text: "private value" },
    ] satisfies OutlineElement[]) {
      const line = outlineLine(el);
      expect(line).toContain("secret-like: text omitted");
      expect(line).not.toMatch(/hunter2|Your password|tok_abcdef|shown secret|123456|private value|Token"/);
    }
  });

  it("truncates a table row and replaces key-like runs and key blocks", () => {
    const row = outlineLine({ tag: "tr", text: `Name ${"x ".repeat(100)}` });
    expect(row.length).toBeLessThan(120);
    expect(row).toMatch(/\.\.\."$/);
    const long = outlineLine({ tag: "div", text: `Key MIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQgfakeBodyLine ${"-".repeat(5)}BEGIN PRIVATE KEY${"-".repeat(5)}` });
    expect(long).toContain("[long-text]");
    expect(long).toContain("[key-block]");
    expect(long).not.toMatch(/MIGTAgEAMBMG|BEGIN PRIVATE/);
  });
});

describe("formatPageOutline", () => {
  it("lists the title, the frame address and one line per element", () => {
    const text = formatPageOutline(page([{ tag: "button", text: "Configure" }, { tag: "tr", text: "My key ABCDE12345" }]));
    expect(text).toBe(['page title "Keys - Example"', "frame 1 developer.example.test/account/keys", '  button "Configure"', '  tr "My key ABCDE12345"'].join("\n"));
  });

  it("redacts every value the run knows and is capped at 8 KB", () => {
    const many = Array.from({ length: 2000 }, (_, i) => ({ tag: "li", text: `row ${i} knownvalue-123` }));
    const text = formatPageOutline(page(many), ["knownvalue-123"]);
    expect(text).not.toContain("knownvalue-123");
    expect(text).toContain("***");
    expect(text.length).toBeLessThanOrEqual(OUTLINE_MAX_CHARS);
    expect(text.endsWith("[outline truncated]")).toBe(true);
  });

  it("notes a frame that could not be read and lists frames without an outline", () => {
    const text = formatPageOutline({ title: "", frames: [{ url: "a.example.test/x", headings: [], buttons: [], inputs: [], error: "unreadable (Error: detached)" }, { url: "b.example.test/y", headings: ["H"], buttons: [], inputs: [] }] });
    expect(text).toContain("frame 1 a.example.test/x (note: unreadable (Error: detached))");
    expect(text).toContain("frame 2 b.example.test/y");
  });
});

describe("a failed step records the outline of the page (SD-155)", () => {
  const recipe = () => sampleRecipe({ steps: [{ goto: "https://example.test/tokens/new" }, { waitFor: { visible: { css: "#missing" }, timeoutSeconds: 0.05 } }, { click: { role: "button", name: "Create", createsToken: true } }] });
  const frames = [{ url: "example.test/tokens/new", headings: ["New"], buttons: ["Create"], inputs: [], outline: [{ tag: "button", role: "button", text: "Create" }, { tag: "input", type: "password", id: "pw", text: "hunter2" }] }];

  it("attaches the outline to the error of a step that timed out, with no secret-like text", async () => {
    const d = new FakeDriver({ url: "about:blank", title: "Tokens", frames });
    const err = (await runRecipe(recipe(), VARS, d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err).toBeInstanceOf(RecipeRunError);
    expect(err.kind).toBe("step");
    expect(err.pageOutline).toContain('page title "Tokens"');
    expect(err.pageOutline).toContain('button role=button "Create"');
    expect(err.pageOutline).toContain("secret-like: text omitted");
    expect(err.pageOutline).not.toContain("hunter2");
    // The message stays short and never carries the outline.
    expect(err.message).not.toContain("Create");
  });

  it("gives no outline when the driver cannot describe the page or the read fails", async () => {
    const plain = new FakeDriver({ url: "about:blank" });
    (plain as { describePage?: unknown }).describePage = undefined;
    expect(((await runRecipe(recipe(), VARS, plain).catch((e: unknown) => e)) as RecipeRunError).pageOutline).toBeUndefined();
    const broken = new FakeDriver({ url: "about:blank" });
    broken.describePage = () => Promise.reject(new Error("page closed"));
    const err = (await runRecipe(recipe(), VARS, broken).catch((e: unknown) => e)) as RecipeRunError;
    expect(err.kind).toBe("step");
    expect(err.pageOutline).toBeUndefined();
  });

  it("a fail step (a stated reason) carries no outline", async () => {
    const d = new FakeDriver({ url: "about:blank", frames });
    const err = (await runRecipe(sampleRecipe({ steps: [{ goto: "https://example.test/tokens/new" }, { fail: "A key with this name already exists." }, { click: { role: "button", name: "Create", createsToken: true } }] }), VARS, d).catch((e: unknown) => e)) as RecipeRunError;
    expect(err.message).toMatch(/already exists/);
    expect(err.pageOutline).toBeUndefined();
  });
});
