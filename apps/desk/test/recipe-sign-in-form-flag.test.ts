import { describe, expect, it } from "vitest";
import { recipeSignInSubject, signInErrorText } from "../src/lib/facade";

describe("recipeSignInSubject: guided sign-in flag", () => {
  it("treats a row without the flag as a guided sign-in, as before", () => {
    const subject = recipeSignInSubject({ id: "peecho-api-keys" }, true);
    expect(subject.form).toBe(true);
    expect(subject.message).toBeNull();
  });

  it("keeps a recipe without login.form as a browser-window sign-in, with its message", () => {
    const subject = recipeSignInSubject({ id: "apple-push-key", signInForm: false, signInMessage: "Bei Apple anmelden." }, false);
    expect(subject.form).toBe(false);
    expect(subject.message).toBe("Bei Apple anmelden.");
    expect(subject.available).toBe(false);
  });

  it("takes the form flag as given", () => {
    expect(recipeSignInSubject({ id: "x", signInForm: true, signInMessage: null }, true).form).toBe(true);
  });
});

describe("signInErrorText", () => {
  const t = (key: string): string => `[${key}]`;

  it("maps the no-form refusal to its message key", () => {
    expect(signInErrorText({ message: "The recipe x has no guided sign-in.", code: "no-sign-in-form" }, t)).toBe("[recipeSignIn.noForm]");
  });

  it("keeps the text of every other error", () => {
    expect(signInErrorText({ message: "a run is already going" }, t)).toBe("a run is already going");
    expect(signInErrorText({ message: "conflict", code: "inventory-conflict" }, t)).toBe("conflict");
  });
});
