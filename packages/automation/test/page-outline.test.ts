import { describe, expect, it } from "vitest";
import { FakeDriver, OUTLINE_MAX_CHARS, RecipeRunError, formatPageOutline, outlineLine, runRecipe, type OutlineElement, type PageDescription } from "../src/index.js";
import { VARS, sampleRecipe } from "./helpers.js";

const page = (outline: OutlineElement[], over: Partial<PageDescription> = {}): PageDescription => ({
  title: "Keys - Example",
  frames: [{ url: "developer.example.test/account/keys", headings: [], buttons: [], inputs: [], outline }],
  ...over,
});

describe("outlineLine", () => {
  it("omits the label of a copy or clipboard control, which can carry the value it copies", () => {
    const line = outlineLine({ tag: "button", label: "Copy to clipboard: GOCSPX-fakefakefakefakefake1234", classes: ["copy"] });
    expect(line).toBe("button .copy");
    expect(line).not.toMatch(/GOCSPX|Copy to clipboard|label=/);
    expect(outlineLine({ tag: "button", name: "copy-value", label: "Save" })).toBe("button name=copy-value");
    expect(outlineLine({ tag: "button", name: "save", label: "Save" })).toBe('button name=save label="Save"');
  });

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
    const many = Array.from({ length: 2000 }, (_, i) => ({ tag: "li", text: `row ${i} knownword` }));
    const text = formatPageOutline(page(many), ["knownword"]);
    expect(text).not.toContain("knownword");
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

// Obviously fake values only: they are shaped like secrets, but none of them is a real credential.
const AWS_LIKE = "AKIAEXAMPLE1234ABCDE"; // 20 characters
const HEX_24 = "0f3a9c1e7b2d4a6e8f0c1b2a"; // 24 characters
const RECOVERY = "KQMW-TRPX-HNBD-WZLG";
const JWT = "eyJhbGciOiJIUzI1.eyJzdWIiOiJleGFtcGxlIn0.c2VjcmV0ZXhhbXBsZQ";
const BASE64_24 = "Ab3+Xy9/Qw7Lm2Nz5Rt8Vb1+"; // 24 characters

describe("redaction below the 32-character run (SD-155)", () => {
  it("lengths of the fixtures are the ones the cases claim", () => {
    expect(AWS_LIKE).toHaveLength(20);
    expect(HEX_24).toHaveLength(24);
    expect(BASE64_24).toHaveLength(24);
  });

  it("replaces a short token of 12 or more characters that mixes letters and digits", () => {
    for (const value of [AWS_LIKE, BASE64_24]) {
      const line = outlineLine({ tag: "span", text: `value ${value} end` });
      expect(line).not.toContain(value);
      expect(line).toContain("[redacted]");
    }
  });

  it("replaces a hex string of 16 or more characters, also when it has no letters", () => {
    expect(outlineLine({ tag: "span", text: HEX_24 })).toBe('span "[redacted]"');
    expect(outlineLine({ tag: "span", text: "1234567890123456" })).toBe('span "[redacted]"');
  });

  it("replaces a grouped recovery code", () => {
    const line = outlineLine({ tag: "span", text: `code ${RECOVERY}` });
    expect(line).not.toContain(RECOVERY);
    expect(line).toBe('span "code [redacted]"');
  });

  it("replaces a JWT-like value of three base64url segments", () => {
    const line = outlineLine({ tag: "span", text: JWT });
    expect(line).not.toMatch(/eyJ|c2VjcmV0/);
    expect(line).toBe('span "[redacted]"');
  });

  it("keeps ordinary words, version-like text and domains", () => {
    expect(outlineLine({ tag: "a", text: "developer.apple.com" })).toBe('a "developer.apple.com"');
    expect(outlineLine({ tag: "span", text: "Version 1.2.3" })).toBe('span "Version 1.2.3"');
    expect(outlineLine({ tag: "span", text: "abcdefghijklmnop 123456789012" })).toBe('span "abcdefghijklmnop 123456789012"');
  });

  it("drops text that is only whitespace", () => {
    expect(outlineLine({ tag: "span", id: "   " })).toBe("span");
  });
});

describe("href (SD-155)", () => {
  it("keeps only the path of an http or https address", () => {
    expect(outlineLine({ tag: "a", text: "Keys", href: "http://developer.example.test/account/keys?session=abc#frag" })).toBe('a href=/account/keys "Keys"');
    expect(outlineLine({ tag: "a", text: "Keys", href: "/account/keys?x=1#frag" })).toBe('a href=/account/keys "Keys"');
  });

  it("omits the address of every other scheme", () => {
    for (const href of [
      "data:text/html;base64,PGgxPnNlY3JldDwvaDE+",
      "blob:https://developer.example.test/0f3a9c1e-7b2d",
      "javascript:alert(1)",
      "file:///Users/someone/Downloads/key.p8",
    ]) {
      const line = outlineLine({ tag: "a", text: "Open", href });
      expect(line).toBe('a "Open"');
      expect(line).not.toMatch(/data:|blob:|javascript:|file:|PGgx/);
    }
  });

  it("omits an address that does not parse", () => {
    expect(outlineLine({ tag: "a", text: "Open", href: "http://[" })).toBe('a "Open"');
  });
});

describe("attribute values (SD-155)", () => {
  it("drops a single value longer than 40 characters", () => {
    const longId = `idvalue-${"a".repeat(40)}`;
    const line = outlineLine({ tag: "div", id: longId, classes: ["c".repeat(41), "short"], data: ["data-".concat("d".repeat(40))] });
    expect(line).toBe("div .short");
    expect(line).not.toContain("idvalue");
  });

  it("keeps a value of exactly 40 characters", () => {
    const id = "k.".repeat(20); // 40 characters; a run of 32 or more key-like characters would be replaced instead
    expect(outlineLine({ tag: "div", id })).toBe(`div #${id}`);
  });

  it("redacts a secret-looking id and class through the same text rules", () => {
    expect(outlineLine({ tag: "div", id: AWS_LIKE, classes: [HEX_24] })).toBe("div #[redacted] .[redacted]");
  });

  it("shows title, aria-label and placeholder through the same rules, and drops them when long", () => {
    const line = outlineLine({ tag: "input", type: "text", title: "Key name", label: "Name", placeholder: "x".repeat(41) });
    expect(line).toBe('input type=text title="Key name" label="Name"');
  });

  it("omits title of a secret-like element", () => {
    const line = outlineLine({ tag: "input", id: "api-token", title: "Visible title" });
    expect(line).toBe("input #api-token (secret-like: text omitted)");
  });
});

describe("the outline of a page with secret-shaped values (SD-155)", () => {
  it("contains none of the fixtures", () => {
    const text = formatPageOutline(
      page([
        { tag: "span", text: AWS_LIKE },
        { tag: "span", text: HEX_24 },
        { tag: "span", text: RECOVERY },
        { tag: "span", text: JWT },
        { tag: "span", text: BASE64_24 },
        { tag: "a", text: "Data", href: "data:text/plain;base64,c2VjcmV0" },
      ]),
    );
    for (const value of [AWS_LIKE, HEX_24, RECOVERY, JWT, BASE64_24, "c2VjcmV0"]) expect(text).not.toContain(value);
  });
});
