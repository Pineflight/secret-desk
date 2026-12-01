import { describe, expect, it } from "vitest";
import { findForbiddenField, isCheckedRoute, isForbiddenFieldName } from "../src/response-filter.js";

describe("isForbiddenFieldName", () => {
  it.each(["value", "Value", "secret", "token", "code", "hash", "newValue", "secret_value", "api-token", "bindingHash", "approvalCode", "passwords"])("flags %s", (key) => {
    expect(isForbiddenFieldName(key)).toBe(true);
  });

  it.each(["approveWith", "secretId", "approvalId", "reviewId", "tokenName", "codeowners", "status", "summary", "valueCount", "", "___"])("lets %j pass", (key) => {
    expect(isForbiddenFieldName(key)).toBe(false);
  });
});

describe("findForbiddenField", () => {
  it("returns the path of the first forbidden field in nested objects and arrays", () => {
    expect(findForbiddenField({ a: { list: [{ ok: 1 }, { deep: { token: "x" } }] } })).toBe("a.list[1].deep.token");
    expect(findForbiddenField([{ value: "x" }])).toBe("[0].value");
  });

  it("returns null for clean data, primitives and null", () => {
    expect(findForbiddenField({ a: [1, "two", null, { b: true }], approveWith: "code please" })).toBeNull();
    expect(findForbiddenField("text")).toBeNull();
    expect(findForbiddenField(null)).toBeNull();
    expect(findForbiddenField([[1], []])).toBeNull();
  });
});

describe("isCheckedRoute", () => {
  it.each(["/policy", "/audit?item=SD-1&limit=5", "/approvals", "/approvals/a1/execute", "/runs/plan", "/runs/web-key", "/sync", "/team/pull", "/reviews/r1/confirm", "/reviews/r1/write-targets", "/secrets/s/renew", "/secrets/s/revoke", "/variables/v/apply", "/evidence/s/rep1"])("checks %s", (path) => {
    expect(isCheckedRoute(path)).toBe(true);
  });

  it.each(["/overview", "/variables", "/variables/v/status", "/reviews", "/evidence/s", "/secrets/s", "/policyx"])("skips %s", (path) => {
    expect(isCheckedRoute(path)).toBe(false);
  });
});
