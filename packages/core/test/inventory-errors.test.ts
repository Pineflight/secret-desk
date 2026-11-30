import { describe, expect, it } from "vitest";
import { InventoryError, SignInFormMissingError } from "../src/inventory-errors.js";

describe("SignInFormMissingError", () => {
  it("is an InventoryError with a stable code and names the recipe", () => {
    const error = new SignInFormMissingError("example-recipe");
    expect(error).toBeInstanceOf(InventoryError);
    expect(error.name).toBe("SignInFormMissingError");
    expect(error.code).toBe("no-sign-in-form");
    expect(error.message).toContain("example-recipe");
    expect(error.message).toContain("login.form");
  });
});
