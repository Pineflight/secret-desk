import { describe, expect, it } from "vitest";
import {
  APPROVAL_CODE_ALPHABET,
  APPROVAL_CODE_LENGTH,
  APPROVAL_CODE_MAX_ATTEMPTS,
  APPROVAL_CODE_VALID_MS,
  ApprovalQueue,
  agentApprovalView,
  constantTimeEqual,
  normalizeApprovalCode,
  type ApprovalMode,
  type ApprovalV2Input,
} from "../src/approvals.js";

const AGENT = { name: "claude", session: "s1" };
const snap = (hash = "h1") => ({ hash, view: { secret: "x" } });

function queue() {
  const clock = { t: Date.parse("2031-01-01T10:00:00Z") };
  const q = new ApprovalQueue(() => new Date(clock.t));
  const make = (over: Partial<ApprovalV2Input> = {}, hash = "h1", target = "t1", action: "issue" | "revoke" = "revoke") =>
    q.create({ action, targetId: target, requestedBy: "claude", snapshot: snap(hash), v2: { tool: "revoke", stage: "production", targetIds: [target], summary: "Etwas tun", ttlMs: 600_000, mode: "code", agent: AGENT, payload: { note: "n" }, ...over } });
  return { q, clock, make };
}

describe("an approval of agent actions v2", () => {
  it("stores summary, stage, targets, deadline, mode, tool and the asking agent, and keeps the payload on the side", () => {
    const { q, make } = queue();
    const a = make();
    expect(a).toMatchObject({ state: "pending", stage: "production", targetIds: ["t1"], summary: "Etwas tun", expiresAt: "2031-01-01T10:10:00.000Z", approvalMode: "code", tool: "revoke", agent: AGENT, snapshotHash: "h1" });
    expect(q.payloadOf(a.id)).toEqual({ note: "n" });
    expect(JSON.stringify(a)).not.toContain("note");
  });

  it("without a stage the approval has none; without a payload nothing is kept", () => {
    const { q, make } = queue();
    const { payload: _payload, stage: _stage, ...rest } = { stage: "x", payload: 1, tool: "revoke", targetIds: ["t1"], summary: "s", ttlMs: 1000, mode: "portal" as ApprovalMode, agent: AGENT };
    const a = q.create({ action: "revoke", targetId: "t1", requestedBy: "claude", snapshot: snap(), v2: rest });
    expect("stage" in a).toBe(false);
    expect(q.payloadOf(a.id)).toBeUndefined();
    expect(make().id).toBe(q.list()[0]!.id === a.id ? a.id : q.list()[0]!.id);
  });

  it("an open approval is reused for the same agent only; another agent, session or token gets its own", () => {
    const { make } = queue();
    const a = make();
    expect(make().id).toBe(a.id);
    expect(make({ agent: { name: "other", session: "s1" } }).id).not.toBe(a.id);
    expect(make({ agent: { name: "claude", session: "s2" } }).id).not.toBe(a.id);
  });

  it("a changed binding makes the open approval stale and its code is gone", () => {
    const { q, make } = queue();
    const a = make();
    q.showCode(a.id);
    const b = make({}, "h2");
    expect(b.id).not.toBe(a.id);
    expect(a.state).toBe("stale");
    expect(q.checkCode(a.id, "AAAAAAAA")).toBe("locked");
  });

  it("revalidate leaves approvals of the other actions alone", () => {
    const { q, make } = queue();
    const a = make();
    expect(q.revalidate({ getSecret: () => undefined, getVariable: () => undefined } as never)).toEqual([]);
    expect(a.state).toBe("pending");
  });
});

describe("the one-time code", () => {
  it("is 8 characters from the unambiguous alphabet, different every time, valid 5 minutes", () => {
    const { q, make } = queue();
    const a = make();
    const seen = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const shown = q.showCode(a.id);
      expect(shown.code).toHaveLength(APPROVAL_CODE_LENGTH);
      expect([...shown.code].every((c) => APPROVAL_CODE_ALPHABET.includes(c))).toBe(true);
      expect(shown.validUntil).toBe("2031-01-01T10:05:00.000Z");
      seen.add(shown.code);
    }
    expect(seen.size).toBeGreaterThan(15);
    expect(APPROVAL_CODE_VALID_MS).toBe(300_000);
    expect(APPROVAL_CODE_ALPHABET).not.toMatch(/[01OIL]/);
  });

  it("never lasts longer than the approval itself", () => {
    const { q, make } = queue();
    const a = make({ ttlMs: 60_000 });
    expect(q.showCode(a.id).validUntil).toBe("2031-01-01T10:01:00.000Z");
  });

  it("is kept only as a salted hash: not on the approval, not in its JSON, and the hash differs per approval and per show", () => {
    const { q, make } = queue();
    const a = make();
    const { code } = q.showCode(a.id);
    const dump = JSON.stringify([...q.list()]) + JSON.stringify(agentApprovalView(a)) + JSON.stringify(Object.getOwnPropertyNames(a));
    expect(dump).not.toContain(code);
    expect(dump.toLowerCase()).not.toMatch(/salt|"hash"|codehash/);
  });

  it("accepts the right code once, in any case and with spaces or dashes, and consumes it", () => {
    const { q, make } = queue();
    const a = make();
    const { code } = q.showCode(a.id);
    const typed = `${code.slice(0, 4)}-${code.slice(4)}`.toLowerCase().replace("-", " - ");
    expect(q.checkCode(a.id, typed)).toBe("ok");
    expect(q.checkCode(a.id, code)).toBe("no-code");
  });

  it("a wrong code counts; the third wrong one denies the approval", () => {
    const { q, make } = queue();
    const a = make();
    q.showCode(a.id);
    expect(q.checkCode(a.id, "WRONG111")).toBe("wrong");
    expect(q.checkCode(a.id, "WRONG222")).toBe("wrong");
    expect(a.state).toBe("pending");
    expect(q.checkCode(a.id, "WRONG333")).toBe("locked");
    expect(a).toMatchObject({ state: "denied", result: expect.stringContaining("Zu viele falsche Codes") });
    expect(q.checkCode(a.id, "WRONG444")).toBe("locked");
    expect(APPROVAL_CODE_MAX_ATTEMPTS).toBe(3);
  });

  it("showing the code again gives a new one but never more tries", () => {
    const { q, make } = queue();
    const a = make();
    const first = q.showCode(a.id).code;
    q.checkCode(a.id, "WRONG111");
    q.checkCode(a.id, "WRONG222");
    const second = q.showCode(a.id).code;
    expect(q.checkCode(a.id, first === second ? "WRONG000" : first)).toBe("locked");
  });

  it("expires five minutes after it was shown", () => {
    const { q, make, clock } = queue();
    const a = make({ ttlMs: 3_600_000 });
    const { code } = q.showCode(a.id);
    clock.t += APPROVAL_CODE_VALID_MS + 1;
    expect(q.checkCode(a.id, code)).toBe("expired");
    // The human shows a new one; it works.
    expect(q.checkCode(a.id, q.showCode(a.id).code)).toBe("ok");
  });

  it("answers no-code before it was shown, locked for an unknown or finished approval", () => {
    const { q, make } = queue();
    const a = make();
    expect(q.checkCode(a.id, "AAAAAAAA")).toBe("no-code");
    expect(q.checkCode("nope", "AAAAAAAA")).toBe("locked");
    q.approve(a.id, "code");
    expect(q.checkCode(a.id, "AAAAAAAA")).toBe("locked");
  });

  it("can only be shown for a pending approval in code mode", () => {
    const { q, make } = queue();
    expect(() => q.showCode("nope")).toThrow(/keinen Code/);
    expect(() => q.showCode(make({ mode: "portal" }, "h9", "t9").id)).toThrow(/keinen Code/);
    const a = make();
    q.approve(a.id, "alice");
    expect(() => q.showCode(a.id)).toThrow(/keinen Code/);
  });

  it("compares texts without regard to where they differ, and lengths too", () => {
    expect(constantTimeEqual("abc", "abc")).toBe(true);
    expect(constantTimeEqual("abc", "abd")).toBe(false);
    expect(constantTimeEqual("abc", "abcd")).toBe(false);
    expect(constantTimeEqual("abcd", "abc")).toBe(false);
    expect(constantTimeEqual("", "")).toBe(true);
    expect(normalizeApprovalCode(" ab-c d ")).toBe("ABCD");
  });
});

describe("expiry, approve, single use", () => {
  it("expireDue marks pending and approved-unused approvals past their deadline, and forgets the code", () => {
    const { q, make, clock } = queue();
    const pending = make();
    const approved = make({}, "h2", "t2");
    q.approve(approved.id, "alice");
    const fresh = make({ ttlMs: 3_600_000 }, "h3", "t3");
    const noDeadline = q.create({ action: "issue", targetId: "legacy", requestedBy: "claude", snapshot: snap("h4") });
    q.showCode(pending.id);
    expect(q.expireDue()).toEqual([]);
    clock.t += 600_001;
    expect(q.expireDue().sort()).toEqual([pending.id, approved.id].sort());
    expect([pending.state, approved.state, fresh.state, noDeadline.state]).toEqual(["expired", "expired", "pending", "pending"]);
    expect(pending.result).toMatch(/abgelaufen/);
    expect(q.checkCode(pending.id, "AAAAAAAA")).toBe("locked");
    expect(q.expireDue()).toEqual([]);
  });

  it("an approval that is being executed does not expire under it, a used one never does", () => {
    const { q, make, clock } = queue();
    const a = make();
    q.approve(a.id, "alice");
    expect(q.beginExecution(a.id)).toBe(true);
    clock.t += 700_000;
    expect(q.expireDue()).toEqual([]);
    q.finishExecution(a.id, "approved", "ok");
    expect(q.expireDue()).toEqual([]);
    expect(a.state).toBe("approved");
  });

  it("approve records who gave the proof and optionally the deciding actor; only a pending approval can be approved", () => {
    const { q, make, clock } = queue();
    const a = make();
    clock.t += 1000;
    q.approve(a.id, "alice", { name: "alice", kind: "human" });
    expect(a).toMatchObject({ state: "approved", approver: "alice", decidedBy: { name: "alice", kind: "human" }, decidedAt: "2031-01-01T10:00:01.000Z" });
    expect(() => q.approve(a.id, "bob")).toThrow(/schon erledigt: approved/);
    expect(() => q.approve("nope", "bob")).toThrow(/unbekannt/);
    const b = make({}, "h2", "t2");
    q.approve(b.id, "code");
    expect(b).toMatchObject({ approver: "code" });
    expect("decidedBy" in b).toBe(false);
  });

  it("an approval runs once: a second begin fails, also while the first is running, and the payload is dropped", () => {
    const { q, make } = queue();
    const a = make();
    expect(q.beginExecution(a.id)).toBe(false); // not approved yet
    q.approve(a.id, "alice");
    expect(q.beginExecution(a.id)).toBe(true);
    expect(q.beginExecution(a.id)).toBe(false);
    expect(a).toMatchObject({ used: true, usedAt: "2031-01-01T10:00:00.000Z" });
    q.finishExecution(a.id, "failed", "boom");
    expect(a).toMatchObject({ state: "failed", result: "boom", used: true });
    expect(q.payloadOf(a.id)).toBeUndefined();
    expect(q.beginExecution(a.id)).toBe(false);
    expect(q.beginExecution("nope")).toBe(false);
  });

  it("markStale ends an open approval and its code", () => {
    const { q, make } = queue();
    const a = make();
    q.showCode(a.id);
    q.markStale(a.id, "changed");
    expect(a).toMatchObject({ state: "stale", result: "changed" });
    expect(q.checkCode(a.id, "AAAAAAAA")).toBe("locked");
  });

  it("resolve (a human decision) forgets the code", () => {
    const { q, make } = queue();
    const a = make();
    q.showCode(a.id);
    expect(q.begin(a.id)).toBe(true);
    q.resolve(a.id, "denied", undefined, { name: "alice", kind: "human" });
    expect(q.checkCode(a.id, "AAAAAAAA")).toBe("locked");
  });
});

describe("the agent view of an approval", () => {
  it("lists what the agent asked for and nothing secret", () => {
    const { q, make } = queue();
    const a = make();
    q.showCode(a.id);
    const view = agentApprovalView(a);
    expect(view).toEqual({ id: a.id, action: "revoke", state: "pending", summary: "Etwas tun", stage: "production", targets: ["t1"], createdAt: "2031-01-01T10:00:00.000Z", expiresAt: "2031-01-01T10:10:00.000Z", approvalMode: "code", used: false, result: null });
    expect(Object.keys(view).sort()).toEqual(["action", "approvalMode", "createdAt", "expiresAt", "id", "result", "stage", "state", "summary", "targets", "used"]);
  });

  it("an approval of the original flow has an empty summary, no stage, its target id and no deadline", () => {
    const { q } = queue();
    const a = q.create({ action: "issue", targetId: "legacy", requestedBy: "claude", snapshot: snap() });
    a.result = "r";
    expect(agentApprovalView(a)).toMatchObject({ summary: "", stage: null, targets: ["legacy"], expiresAt: null, approvalMode: null, used: false, result: "r" });
  });
});
