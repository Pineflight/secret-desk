import { describe, expect, it } from "vitest";
import { TOOLS } from "../src/tools.js";

describe("provider facade (guided sign-in)", () => {
  it("has no MCP tool: agents never sign in, enter codes or create integration keys", () => {
    const names = TOOLS.map((t) => t.name);
    expect(names.filter((n) => /facade|sign_?in|login|password|mfa|code/i.test(n))).toEqual([]);
    // The one-time approval code is given by the user in chat and only runs an action the user approved (never a provider sign-in).
    for (const t of TOOLS.filter((x) => x.name !== "desk_execute_approval")) {
      expect(Object.keys(t.inputSchema).filter((k) => /password|username|email|code|credential/i.test(k)), t.name).toEqual([]);
    }
    expect(Object.keys(TOOLS.find((t) => t.name === "desk_execute_approval")!.inputSchema).sort()).toEqual(["approvalId", "code", "itemKey", "reason"]);
  });
});
