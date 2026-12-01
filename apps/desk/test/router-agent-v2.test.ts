import { describe, expect, it, vi } from "vitest";
import type { AgentFixture } from "./helpers/agent-fixture.js";
import { LEGACY_TOKEN, agentFixture } from "./helpers/agent-fixture.js";
import { agentLegacyRoutes, agentRuleAudit, route } from "../src/server/router.js";
import { allowedHosts, extraHostsFromEnv } from "../src/server/security.js";

// Agent actions v2 (SD-129), HTTP level: every route of the agent table, the token scope, the kill switch and the approval flow.

const POLICY_CODE = "  agents:\n    liveApproval: code\n";

/** Starts a run of `prod-hex` as the legacy agent: a pending approval (202). */
async function pendingProdRun(f: AgentFixture) {
  const r = await f.as("POST", "runs", { secretId: "prod-hex", reason: "rotation" });
  expect(r.status).toBe(202);
  return r.body as { approvalId: string; status: string; summary: string; stage: string; targets: string[]; expiresAt: string; approvalMode: string };
}

/** A review of `dev-hex` started by the agent: its id, report id and the checklist to tick. */
async function devReview(f: AgentFixture, secretId = "dev-hex") {
  const r = await f.as("POST", "runs", { secretId });
  expect(r.status).toBe(200);
  const issuance = r.body.issuance as { id: string; report: { id: string; checklist: { id: string }[] } };
  return { id: issuance.id, reportId: issuance.report.id, ticks: issuance.report.checklist.map((c) => c.id) };
}

describe("agent authentication", () => {
  it("refuses a request without a bearer token, with a wrong one and with a malformed header", async () => {
    const f = await agentFixture();
    expect((await f.call(new Request("http://127.0.0.1:4747/api/agent/policy", { headers: { host: "127.0.0.1:4747" } }))).status).toBe(401);
    expect((await f.as("GET", "policy", undefined, { token: "wrong" })).status).toBe(401);
    expect((await f.call(new Request("http://127.0.0.1:4747/api/agent/policy", { headers: { host: "127.0.0.1:4747", authorization: "Basic abc" } }))).status).toBe(401);
  });

  it("accepts the legacy token with the full scope and records name, session and item key", async () => {
    const f = await agentFixture();
    const r = await f.as("GET", "policy");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ enabled: true, tokenScope: { name: "legacy", tools: ["*"], stages: ["*"] } });
    await f.as("POST", "runs", { secretId: "dev-hex" });
    expect(f.audit.entries[0]).toMatchObject({ tool: "start_run", agentName: "claude", session: "s1", itemKey: "SD-129" });
  });

  it("leaves session and item key out when the headers are missing or hold nothing usable", async () => {
    const f = await agentFixture();
    const r = await f.as("POST", "runs", { secretId: "dev-hex" }, { headers: { "x-agent-session": "$$$", "x-item-key": "" } });
    expect(r.status).toBe(200);
    expect(f.audit.entries[0]!.session ?? null).toBeNull();
    expect(f.audit.entries[0]!.itemKey ?? null).toBeNull();
  });

  it("accepts a scoped token and names it in the policy; the legacy token still works next to it", async () => {
    const f = await agentFixture();
    const token = await f.scoped("ci-bot", ["plan_run", "agent_policy"], ["dev"]);
    const r = await f.as("GET", "policy", undefined, { token });
    expect(r.body.tokenScope).toEqual({ name: "ci-bot", tools: ["plan_run", "agent_policy"], stages: ["dev"] });
    expect((await f.as("GET", "policy")).status).toBe(200);
  });

  it("works without a token store (only the legacy token)", async () => {
    const f = await agentFixture();
    delete (f.deps as { agentTokens?: unknown }).agentTokens;
    expect((await f.as("GET", "policy")).status).toBe(200);
    expect((await f.as("GET", "policy", undefined, { token: "sdat_unknown" })).status).toBe(401);
  });

  it("refuses an unknown, a revoked and an expired scoped token", async () => {
    const f = await agentFixture();
    const revoked = await f.scoped("old-bot", ["*"], ["*"]);
    await f.store.revoke("old-bot");
    const expired = await f.scoped("late-bot", ["*"], ["*"], "2000-01-01T00:00:00Z");
    expect((await f.as("GET", "policy", undefined, { token: "sdat_unknown" })).status).toBe(401);
    expect((await f.as("GET", "policy", undefined, { token: revoked })).status).toBe(401);
    expect((await f.as("GET", "policy", undefined, { token: expired })).status).toBe(401);
  });

  it("a damaged token store lets no scoped token in, the legacy token still works", async () => {
    const f = await agentFixture();
    const token = await f.scoped("bot", ["*"], ["*"]);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(f.store.file, "{ not json");
    expect((await f.as("GET", "policy", undefined, { token })).status).toBe(401);
    expect((await f.as("GET", "policy")).status).toBe(200);
  });

  it("needs only the bearer token: no cookie, launch secret, CSRF header or origin, also for a LAN host that is allowed", async () => {
    const hosts = allowedHosts(4747, extraHostsFromEnv({ SECRET_DESK_ALLOWED_HOSTS: "192.0.2.88:4747" }));
    const f = await agentFixture({ hosts });
    f.deps.session = new (await import("../src/server/security.js")).PortalSession({ launchSecret: "launch-secret-for-tests-launch-secret" });
    const get = await f.call(new Request("http://192.0.2.88:4747/api/agent/policy", { headers: { host: "192.0.2.88:4747", authorization: `Bearer ${LEGACY_TOKEN}` } }));
    expect(get.status).toBe(200);
    const post = await f.call(new Request("http://192.0.2.88:4747/api/agent/runs/plan", { method: "POST", headers: { host: "192.0.2.88:4747", authorization: `Bearer ${LEGACY_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ secretId: "dev-hex" }) }));
    expect(post.status).toBe(200);
    const unlisted = await f.call(new Request("http://192.0.2.99:4747/api/agent/policy", { headers: { host: "192.0.2.99:4747", authorization: `Bearer ${LEGACY_TOKEN}` } }));
    expect(unlisted.status).toBe(403);
  });

  it("an agent cannot use the portal routes: the bearer token is no portal session", async () => {
    const f = await agentFixture();
    const r = await f.call(new Request("http://127.0.0.1:4747/api/ui/overview", { headers: { host: "127.0.0.1:4747", authorization: `Bearer ${LEGACY_TOKEN}` } }));
    expect(r.status).toBe(401);
    const reveal = await f.call(new Request("http://127.0.0.1:4747/api/ui/approvals/x/reveal-code", { method: "POST", headers: { host: "127.0.0.1:4747", origin: "http://127.0.0.1:4747", authorization: `Bearer ${LEGACY_TOKEN}`, "content-type": "application/json", "x-secret-desk-csrf": "x" }, body: "{}" }));
    expect(reveal.status).toBe(401);
  });

  it("the v2 routes are not served on the portal side", async () => {
    const f = await agentFixture();
    expect((await f.ui("GET", "policy")).status).toBe(404);
    expect((await f.ui("POST", "runs", { secretId: "dev-hex" })).status).toBe(404);
  });
});

describe("kill switch", () => {
  it("answers 503 agents-disabled on every agent route when the host configuration switches agents off", async () => {
    const f = await agentFixture({ policy: "  agents:\n    enabled: false\n" });
    for (const [method, path] of [["GET", "policy"], ["GET", "overview"], ["POST", "runs"], ["GET", "approvals"], ["POST", "sync"]] as const) {
      const r = await f.as(method, path, method === "POST" ? {} : undefined);
      expect(r).toMatchObject({ status: 503, body: { code: "agents-disabled" } });
    }
    expect((await f.as("GET", "policy", undefined, { token: "wrong" })).status).toBe(401);
  });

  it("answers 503 with the host variable SECRET_DESK_AGENTS_OFF=1 and keeps the portal working", async () => {
    const f = await agentFixture({ env: { SECRET_DESK_AGENTS_OFF: "1" } });
    expect((await f.as("GET", "policy")).status).toBe(503);
    expect((await f.ui("GET", "overview")).status).toBe(200);
  });

  it("answers 503 when the switch flips while a request runs", async () => {
    const f = await agentFixture({ policy: POLICY_CODE });
    const p = await pendingProdRun(f);
    const expire = f.rt.approvals.expireDue.bind(f.rt.approvals);
    vi.spyOn(f.rt.approvals, "expireDue").mockImplementation(() => {
      const done = expire();
      f.rt.config.policy.agents.enabled = false;
      return done;
    });
    const r = await f.as("POST", `approvals/${p.approvalId}/execute`, { code: "ABCD2345" });
    expect(r).toMatchObject({ status: 503, body: { code: "agents-disabled" } });
    // The approval ended with the switch: it does not come back when the switch is turned on again.
    expect(f.rt.approvals.get(p.approvalId)!.state).toBe("expired");
  });
});

describe("token scope", () => {
  it("allows a listed tool in a listed stage and denies another tool with 403 scope", async () => {
    const f = await agentFixture();
    const token = await f.scoped("planner", ["plan_run", "run_status"], ["dev"]);
    expect((await f.as("POST", "runs/plan", { secretId: "dev-hex" }, { token })).status).toBe(200);
    expect((await f.as("GET", "runs/dev-hex", undefined, { token })).status).toBe(200);
    const denied = await f.as("POST", "runs", { secretId: "dev-hex" }, { token });
    expect(denied).toMatchObject({ status: 403, body: { code: "scope" } });
    expect(denied.body.error).toMatch(/Werkzeug/);
    expect(f.audit.entries.at(-1)).toMatchObject({ tool: "start_run", outcome: "denied" });
  });

  it("denies a stage the token does not list with 403 scope, for reads and writes", async () => {
    const f = await agentFixture();
    const token = await f.scoped("dev-only", ["*"], ["dev"]);
    expect((await f.as("POST", "runs/plan", { secretId: "prod-hex" }, { token })).body).toMatchObject({ code: "scope" });
    expect((await f.as("POST", "runs", { secretId: "prod-hex" }, { token })).body).toMatchObject({ code: "scope" });
    expect((await f.as("POST", "variables/v-prod/apply", {}, { token })).body).toMatchObject({ code: "scope" });
    expect((await f.as("POST", "runs", { secretId: "dev-hex" }, { token })).status).toBe(200);
  });

  it("a token with the tool but without the tool in a mutating route cannot start a run through execute either", async () => {
    const f = await agentFixture({ policy: POLICY_CODE });
    const p = await pendingProdRun(f);
    const token = await f.scoped("exec-only", ["execute_approval"], ["*"]);
    // The approval belongs to the legacy token (token name is part of the identity): a different token cannot execute it.
    expect((await f.as("POST", `approvals/${p.approvalId}/execute`, { code: "ABCD2345" }, { token })).status).toBe(404);
  });

  it("an agent token for every tool and stage still meets the stage policy: production asks for an approval", async () => {
    const f = await agentFixture();
    const token = await f.scoped("all", ["*"], ["*"]);
    expect((await f.as("POST", "runs", { secretId: "prod-hex" }, { token })).status).toBe(202);
  });
});

describe("read routes", () => {
  it("GET policy describes the resolved policy", async () => {
    const f = await agentFixture({ policy: POLICY_CODE });
    const r = await f.as("GET", "policy");
    expect(r.body).toMatchObject({ enabled: true, liveApproval: "code", directStages: expect.arrayContaining(["dev"]) });
  });

  it("GET audit filters by item key, agent name and limit; bad queries are 400", async () => {
    const f = await agentFixture();
    await f.as("POST", "runs", { secretId: "dev-hex" }, { headers: { "x-item-key": "SD-1" } });
    await f.as("POST", "runs", { secretId: "dev-hex" }, { headers: { "x-item-key": "SD-2", "x-agent-name": "codex" } });
    // The legacy token reads the entries of its own agent name; a token that lists audit_all reads every agent's.
    expect((await f.as("GET", "audit")).body).toHaveLength(1);
    const auditor = await f.scoped("auditor", ["audit_log", "audit_all"], ["*"]);
    const all = (path: string) => f.as("GET", path, undefined, { token: auditor });
    expect((await all("audit")).body).toHaveLength(2);
    expect((await all("audit?item=SD-1")).body.map((e: { itemKey: string }) => e.itemKey)).toEqual(["SD-1"]);
    expect((await all("audit?agent=codex")).body.map((e: { agentName: string }) => e.agentName)).toEqual(["codex"]);
    expect((await all("audit?limit=1")).body).toHaveLength(1);
    expect(await f.as("GET", "audit?limit=abc")).toMatchObject({ status: 400, body: { error: "Feld ungueltig: limit" } });
    expect(await f.as("GET", "audit?x=1")).toMatchObject({ status: 400, body: { error: "Feld nicht erlaubt: x" } });
  });

  it("GET audit says so when the log cannot be read", async () => {
    const f = await agentFixture();
    delete (f.rt as { audit?: unknown }).audit;
    expect((await f.as("GET", "audit")).status).toBe(403);
  });

  it("GET runs/:secretId returns the run state; a manual secret waits for a human", async () => {
    const f = await agentFixture();
    expect((await f.as("GET", "runs/dev-hex")).body).toMatchObject({ secretId: "dev-hex", state: "idle", reason: null });
    expect((await f.as("GET", "runs/dev-manual")).body).toMatchObject({ state: "waiting-human", reason: "paste-in" });
  });

  it("GET evidence/:secretId/:reportId returns the report of a review", async () => {
    const f = await agentFixture();
    const rv = await devReview(f);
    const done = await f.as("POST", `reviews/${rv.id}/confirm`, { ticks: rv.ticks });
    expect(done.status).toBe(200);
    const report = await f.as("GET", `evidence/dev-hex/${rv.reportId}`);
    expect(report.status).toBe(200);
    expect(report.body).toMatchObject({ id: rv.reportId });
    expect((await f.as("GET", "evidence/dev-hex/nope")).status).toBeGreaterThanOrEqual(400);
  });
});

describe("runs and reviews", () => {
  it("POST runs/plan returns the plan and runs a dry run only", async () => {
    const f = await agentFixture();
    expect((await f.as("POST", "runs/plan", { secretId: "dev-hex" })).body).toMatchObject({ status: "dry-run" });
    expect(await f.as("POST", "runs/plan", {})).toMatchObject({ status: 400, body: { error: "Feld fehlt: secretId" } });
    expect(await f.as("POST", "runs/plan", { secretId: "nope" })).toMatchObject({ status: 400 });
  });

  it("POST runs in a direct stage starts the run now (200) and leaves a review", async () => {
    const f = await agentFixture();
    const r = await f.as("POST", "runs", { secretId: "dev-hex", reason: "rotation" });
    expect(r).toMatchObject({ status: 200, body: { status: "awaiting-review", issuance: { secretId: "dev-hex" } } });
    expect(r.text).not.toMatch(/made_up_issued_value/);
  });

  it("POST runs in production answers 202 with the pending approval and does nothing yet", async () => {
    const f = await agentFixture({ policy: POLICY_CODE });
    const p = await pendingProdRun(f);
    expect(p).toMatchObject({ status: "pending-approval", stage: "production", targets: ["prod-hex"], approvalMode: "code" });
    expect(p.summary).toMatch(/production/);
    expect(f.audit.entries.map((e) => e.outcome)).toEqual(["pending-approval"]);
  });

  it("answers 409 run-in-progress with the state when a browser run already holds the browser", async () => {
    const f = await agentFixture();
    vi.spyOn(f.rt.automation, "isBrowserProvider").mockReturnValue(true);
    vi.spyOn(f.rt.automation, "isBusy").mockReturnValue(true);
    const r = await f.as("POST", "runs", { secretId: "dev-hex" });
    expect(r).toMatchObject({ status: 409, body: { code: "run-in-progress", state: "running" } });
    expect(r.body.error).toMatch(/Browser-Lauf/);
    const english = await f.as("POST", "runs", { secretId: "dev-hex" }, { headers: { "x-secret-desk-lang": "en" } });
    expect(english.body.error).toBe("A browser run is already in progress. Only one at a time.");
  });

  it("POST runs/:secretId/cancel is refused for a run the agent did not start", async () => {
    const f = await agentFixture();
    const r = await f.as("POST", "runs/dev-hex/cancel", {});
    expect(r).toMatchObject({ status: 403 });
    expect(await f.as("POST", "runs/dev-hex/cancel", { x: 1 })).toMatchObject({ status: 400 });
  });

  it("POST reviews/:id/confirm writes to the targets and records the agent; unknown ticks and force are refused", async () => {
    const f = await agentFixture();
    const rv = await devReview(f);
    expect(await f.as("POST", `reviews/${rv.id}/confirm`, { ticks: ["made-up"] })).toMatchObject({ status: 403 });
    expect(await f.as("POST", `reviews/${rv.id}/confirm`, { ticks: rv.ticks, force: true })).toMatchObject({ status: 400, body: { error: "Feld nicht erlaubt: force" } });
    expect(await f.as("POST", `reviews/${rv.id}/confirm`, {})).toMatchObject({ status: 400, body: { error: "Feld fehlt: ticks" } });
    expect(await f.as("POST", `reviews/${rv.id}/confirm`, { ticks: "all" })).toMatchObject({ status: 400, body: { error: "Feld ungueltig: ticks" } });
    expect(await f.as("POST", `reviews/${rv.id}/confirm`, { ticks: [1] })).toMatchObject({ status: 400 });
    const done = await f.as("POST", `reviews/${rv.id}/confirm`, { ticks: rv.ticks, note: "looks right" });
    expect(done.status).toBe(200);
    expect(done.text).not.toMatch(/made_up_issued_value/);
    expect(await f.as("POST", `reviews/${rv.id}/confirm`, { ticks: rv.ticks })).toMatchObject({ status: 404, body: { code: "issuance-gone" } });
  });

  it("POST reviews/:id/write-targets is the same operation under its own tool name", async () => {
    const f = await agentFixture();
    const rv = await devReview(f);
    const token = await f.scoped("confirm-only", ["confirm_review"], ["*"]);
    expect((await f.as("POST", `reviews/${rv.id}/write-targets`, { ticks: rv.ticks }, { token })).body).toMatchObject({ code: "scope" });
    expect((await f.as("POST", `reviews/${rv.id}/write-targets`, { ticks: rv.ticks })).status).toBe(200);
    expect(f.audit.entries.map((e) => e.tool)).toContain("write_targets");
  });

  it("POST reviews/:id/reject discards the review (note optional, strict fields)", async () => {
    const f = await agentFixture();
    const rv = await devReview(f);
    expect(await f.as("POST", `reviews/${rv.id}/reject`, { reason: "x" })).toMatchObject({ status: 400 });
    expect(await f.as("POST", `reviews/${rv.id}/reject`, { note: "" })).toMatchObject({ status: 400 });
    expect((await f.as("POST", `reviews/${rv.id}/reject`, { note: "not needed" })).status).toBe(200);
    const again = await devReview(f);
    expect((await f.as("POST", `reviews/${again.id}/reject`)).status).toBe(200);
  });

  it("POST secrets/:id/renew renews a secret of a direct stage and asks for an approval in production", async () => {
    const f = await agentFixture();
    expect((await f.as("POST", "secrets/dev-hex/renew", { reason: "rotation" })).body).toMatchObject({ status: "awaiting-review" });
    expect((await f.as("POST", "secrets/prod-hex/renew", {})).status).toBe(202);
    expect(await f.as("POST", "secrets/dev-hex/renew", { value: "x" })).toMatchObject({ status: 400, body: { error: "Feld nicht erlaubt: value" } });
    expect(await f.as("POST", "secrets/dev-manual/renew", {})).toMatchObject({ status: 403 });
  });

  it("POST secrets/:id/revoke needs a user approval in every stage and checks that the review is of that secret", async () => {
    const f = await agentFixture();
    const rv = await devReview(f, "dev-revokable");
    expect(await f.as("POST", "secrets/dev-hex/revoke", { reviewId: rv.id })).toMatchObject({ status: 400, body: { error: "Die Pruefung gehoert nicht zu diesem Secret." } });
    expect(await f.as("POST", "secrets/dev-revokable/revoke", {})).toMatchObject({ status: 400, body: { error: "Feld fehlt: reviewId" } });
    expect(await f.as("POST", "secrets/dev-revokable/revoke", { reviewId: "gone" })).toMatchObject({ status: 404, body: { code: "issuance-gone" } });
    const pending = await f.as("POST", "secrets/dev-revokable/revoke", { reviewId: rv.id, note: "wrong value" });
    expect(pending).toMatchObject({ status: 202, body: { status: "pending-approval", stage: "dev" } });
  });
});

describe("variables, sync and team", () => {
  it("POST variables/:id/apply sets a dev variable now and asks for an approval for production", async () => {
    const f = await agentFixture();
    expect((await f.as("POST", "variables/v-dev/apply", { reason: "setup" })).status).toBe(200);
    expect((await f.as("POST", "variables/v-dev/apply")).status).toBe(200);
    expect((await f.as("POST", "variables/v-prod/apply", { acknowledgedPublic: true })).status).toBe(202);
    expect(await f.as("POST", "variables/v-dev/apply", { acknowledgedPublic: "yes" })).toMatchObject({ status: 400, body: { error: "Feld ungueltig: acknowledgedPublic" } });
    expect(await f.as("POST", "variables/%/apply", {})).toMatchObject({ status: 400, body: { error: "Feld ungueltig: id" } });
  });

  it("the portal keeps its own apply route: a human sets the variable at once, the agent route is the v2 one", async () => {
    const f = await agentFixture();
    expect((await f.ui("POST", "variables/v-dev/apply", {})).status).toBe(200);
    expect((await f.ui("POST", "variables/v-prod/apply", {})).status).toBe(200);
  });

  it("POST sync returns the plan for dryRun, writes selected dev lines, asks for an approval for production lines", async () => {
    const f = await agentFixture();
    const plan = await f.as("POST", "sync", { dryRun: true });
    expect(plan.body).toMatchObject({ status: "dry-run", hasProduction: true });
    const lines = plan.body.lines as { key: string; stage: string; action: string }[];
    const dev = lines.find((l) => l.stage === "dev" && l.action !== "skip")!;
    const prod = lines.find((l) => l.stage === "production" && l.action !== "skip")!;
    expect((await f.as("POST", "sync", { keys: [dev.key] })).body).toMatchObject({ status: "synced" });
    expect((await f.as("POST", "sync", { keys: [prod.key], repo: "acme-app" })).status).toBe(202);
    expect(await f.as("POST", "sync", { dryRun: "yes" })).toMatchObject({ status: 400 });
    expect(await f.as("POST", "sync", { keys: "all" })).toMatchObject({ status: 400 });
    expect(await f.as("POST", "sync", { keys: ["made-up"] })).toMatchObject({ status: 403 });
    expect(await f.as("POST", "sync", { value: "x" })).toMatchObject({ status: 400 });
  });

  it("POST team/pull and team/push reach the team sync; replace is human only and other resolutions are 400", async () => {
    const f = await agentFixture();
    expect(await f.as("POST", "team/pull", { resolution: "replace" })).toMatchObject({ status: 403 });
    expect(await f.as("POST", "team/pull", { resolution: "keep-local" })).toMatchObject({ status: 400, body: { error: "Feld ungueltig: resolution" } });
    expect(await f.as("POST", "team/pull", { resolution: 1 })).toMatchObject({ status: 400 });
    expect(await f.as("POST", "team/pull", { x: 1 })).toMatchObject({ status: 400 });
    // No team sync is configured in the fixture: the call reaches the runtime and fails there, not in the router.
    expect((await f.as("POST", "team/pull", { resolution: "merge" })).status).toBeGreaterThanOrEqual(400);
    expect((await f.as("POST", "team/pull", {})).status).toBeGreaterThanOrEqual(400);
    expect((await f.as("POST", "team/push", {})).status).toBeGreaterThanOrEqual(400);
    expect(await f.as("POST", "team/push", { x: 1 })).toMatchObject({ status: 400 });
  });
});

describe("approvals", () => {
  it("lists and shows the approvals of the calling agent only, never with code or hash", async () => {
    const f = await agentFixture({ policy: POLICY_CODE });
    const p = await pendingProdRun(f);
    const list = await f.as("GET", "approvals");
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({ id: p.approvalId, state: "pending", approvalMode: "code", used: false });
    expect(Object.keys(list.body[0]).sort()).toEqual(["action", "approvalMode", "createdAt", "expiresAt", "id", "result", "stage", "state", "summary", "targets", "used"]);
    expect((await f.as("GET", `approvals/${p.approvalId}`)).body.id).toBe(p.approvalId);
    expect((await f.as("GET", "approvals", undefined, { headers: { "x-agent-name": "codex" } })).body).toEqual([]);
    expect(await f.as("GET", "approvals/nope")).toMatchObject({ status: 404, body: { code: "approval-not-found" } });
    expect((await f.as("GET", `approvals/${p.approvalId}`, undefined, { headers: { "x-agent-name": "codex" } })).status).toBe(404);
    expect(await f.as("GET", "approvals/%")).toMatchObject({ status: 400 });
  });

  it("the full production flow: ask (202), the human shows the code, the agent executes with it (200), once", async () => {
    const f = await agentFixture({ policy: POLICY_CODE });
    const p = await pendingProdRun(f);
    expect(await f.as("POST", `approvals/${p.approvalId}/execute`, {})).toMatchObject({ status: 403 });
    expect(await f.as("POST", `approvals/${p.approvalId}/execute`, { code: "ABCD2345" })).toMatchObject({ status: 403 });
    const shown = await f.ui("POST", `approvals/${p.approvalId}/reveal-code`, {});
    expect(shown.status).toBe(200);
    expect(shown.body.code).toMatch(/^[A-HJ-KM-NP-Z2-9]{8}$/);
    const done = await f.as("POST", `approvals/${p.approvalId}/execute`, { code: shown.body.code });
    expect(done).toMatchObject({ status: 200, body: { status: "executed", approvalId: p.approvalId, action: "issue" } });
    expect(done.text).not.toContain(shown.body.code);
    expect(await f.as("POST", `approvals/${p.approvalId}/execute`, { code: shown.body.code })).toMatchObject({ status: 403 });
    expect(await f.as("POST", "approvals/nope/execute", { code: "ABCD2345" })).toMatchObject({ status: 404, body: { code: "approval-not-found" } });
    expect(await f.as("POST", `approvals/${p.approvalId}/execute`, { code: 5 })).toMatchObject({ status: 400 });
    expect(await f.as("POST", `approvals/${p.approvalId}/execute`, { code: "x", approved: true })).toMatchObject({ status: 400 });
  });

  it("the portal mode: the human decides in the portal, the agent executes without a code", async () => {
    const f = await agentFixture({ policy: "  agents:\n    liveApproval: portal\n" });
    const p = await pendingProdRun(f);
    expect((await f.as("POST", `approvals/${p.approvalId}/execute`, {})).status).toBe(403);
    expect((await f.ui("POST", `approvals/${p.approvalId}/approve`)).status).toBe(200);
    expect((await f.as("POST", `approvals/${p.approvalId}/execute`, {})).body).toMatchObject({ status: "executed" });
  });
});

describe("the one-time code stays with the human", () => {
  it("reveal-code needs the portal session, is human only and has strict input", async () => {
    const f = await agentFixture({ policy: POLICY_CODE });
    const p = await pendingProdRun(f);
    const bare = await f.call(new Request(`http://127.0.0.1:4747/api/ui/approvals/${p.approvalId}/reveal-code`, { method: "POST", headers: { host: "127.0.0.1:4747", origin: "http://127.0.0.1:4747", "content-type": "application/json" }, body: "{}" }));
    expect(bare.status).toBe(401);
    expect((await f.as("POST", `approvals/${p.approvalId}/reveal-code`, {})).status).toBe(404);
    expect(await f.ui("POST", `approvals/${p.approvalId}/reveal-code`, { x: 1 })).toMatchObject({ status: 400 });
    expect(await f.ui("POST", "approvals/nope/reveal-code", {})).toMatchObject({ status: 404, body: { code: "approval-not-found" } });
    expect(await f.ui("POST", "approvals/%/reveal-code", {})).toMatchObject({ status: 400 });
    const ok = await f.call(new Request(`http://127.0.0.1:4747/api/ui/approvals/${p.approvalId}/reveal-code`, { method: "POST", headers: { host: "127.0.0.1:4747", origin: "http://127.0.0.1:4747", cookie: `sd_session=${f.deps.session.cookie}`, "x-secret-desk-csrf": f.deps.session.csrf, "content-type": "application/json" }, body: "{}" }));
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ approvalId: p.approvalId });
  });

  it("a response of reveal-code is not cached and refuses an approval without a code", async () => {
    const f = await agentFixture({ policy: "  agents:\n    liveApproval: portal\n" });
    // The legacy token only ever gets the code mode, so a portal-mode approval is made with a scoped token.
    const scopedToken = await f.scoped("portal-bot", ["*"], ["*"]);
    const asked = await f.as("POST", "runs", { secretId: "prod-hex" }, { token: scopedToken });
    expect(asked.body.approvalMode).toBe("portal");
    expect((await f.ui("POST", `approvals/${asked.body.approvalId}/reveal-code`, {})).status).toBe(403);
    const f2 = await agentFixture({ policy: POLICY_CODE });
    const p2 = await pendingProdRun(f2);
    const { uiRequest } = await import("./helpers/router-fixture.js");
    const { route } = await import("../src/server/router.js");
    const res = await route(uiRequest(f2.deps, "POST", `approvals/${p2.approvalId}/reveal-code`, {}), f2.deps);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("no response of any agent route carries the code or a hash of it", async () => {
    const f = await agentFixture({ policy: POLICY_CODE });
    const p = await pendingProdRun(f);
    const shown = await f.ui("POST", `approvals/${p.approvalId}/reveal-code`, {});
    const code = shown.body.code as string;
    const bodies: string[] = [];
    const seen = async (r: Promise<{ text: string }>) => {
      bodies.push((await r).text);
    };
    await seen(f.as("GET", "approvals"));
    await seen(f.as("GET", `approvals/${p.approvalId}`));
    await seen(f.as("GET", "policy"));
    await seen(f.as("GET", "audit?limit=500"));
    await seen(f.as("POST", `approvals/${p.approvalId}/execute`, { code: "WRONG234" }));
    await seen(f.as("POST", `approvals/${p.approvalId}/execute`, { code }));
    await seen(f.as("POST", `approvals/${p.approvalId}/execute`, { code }));
    await seen(f.as("GET", "approvals"));
    await seen(f.as("GET", "runs/prod-hex"));
    await seen(f.as("POST", "runs", { secretId: "prod-hex" }));
    expect(bodies.length).toBeGreaterThan(8);
    for (const b of bodies) {
      expect(b).not.toContain(code);
      expect(b).not.toMatch(/\b[0-9a-f]{64}\b/);
      expect(b).not.toMatch(/codeHash|salt/i);
    }
    // The audit log never holds the code either.
    expect(JSON.stringify(f.audit.entries)).not.toContain(code);
  });
});

// SD-129 security review (H1): every route an agent can reach goes through its tool, the token scope and the audit log.
describe("the shared routes are tools too", () => {
  const SECRET = { id: "new-secret", name: "NEW_SECRET", stage: "dev", service: "x", provider: "random-hex", expiry: "none", places: [{ repo: "acme-app", scope: "repository" }] };
  const VARIABLE = { id: "new-var", name: "NEW_VAR", stage: "dev", value: "http://x.example", places: [{ repo: "acme-app", scope: "repository" }] };
  const WRITES: [string, string, unknown][] = [
    ["POST", "secrets", SECRET],
    ["PATCH", "secrets/dev-hex", { title: "t" }],
    ["POST", "variables", VARIABLE],
    ["PATCH", "variables/v-dev", { description: "d" }],
    ["POST", "providers", { id: "p1", label: "P", url: "https://example.com", steps: ["a"] }],
    ["POST", "env-templates", { id: "t1", repo: "acme-app", stage: "dev", file: ".env", entries: [] }],
    ["POST", "env-templates/t1/entries", { key: "A", from: { type: "default", value: "x" } }],
    ["POST", "env-export", { repo: "acme-app", stage: "dev" }],
    ["POST", "env/export", { repo: "acme-app", stage: "dev" }],
    ["POST", "renewal-requests", { secretId: "dev-hex" }],
  ];

  it("a token scoped to plan_run cannot call any write route or read the inventory; each refusal is audited", async () => {
    const f = await agentFixture();
    const token = await f.scoped("planner", ["plan_run"], ["*"]);
    for (const [method, path, body] of WRITES) {
      const r = await f.as(method, path, body, { token });
      expect(r.status, `${method} ${path}`).toBe(403);
    }
    expect((await f.as("GET", "secrets", undefined, { token })).status).toBe(403);
    expect((await f.as("GET", "overview", undefined, { token })).status).toBe(403);
    expect((await route(f.agent("GET", "team-export", undefined, { token }), f.deps)).status).toBe(403);
    expect(f.audit.entries.filter((e) => e.outcome === "denied").length).toBe(WRITES.length + 3);
    expect(f.audit.entries.filter((e) => e.outcome === "ok")).toEqual([]);
    expect(f.rt.inventory.getSecret("new-secret")).toBeUndefined();
    expect(f.rt.inventory.getVariable("new-var")).toBeUndefined();
  });

  it("a token with the named tools may use them: reads are not logged, changes are, and the stage must be in the scope", async () => {
    const f = await agentFixture();
    const token = await f.scoped("editor", ["read_inventory", "add_secret"], ["dev"]);
    expect((await f.as("GET", "secrets", undefined, { token })).status).toBe(200);
    expect((await route(f.agent("GET", "team-export", undefined, { token }), f.deps)).status).toBe(200);
    expect((await f.as("POST", "secrets", SECRET, { token })).status).toBe(200);
    expect(f.audit.entries.map((e) => [e.tool, e.outcome, e.stage, e.token])).toEqual([["add_secret", "ok", "dev", "editor"]]);
    // The stage in the body is outside the scope of the token.
    const staging = await f.as("POST", "secrets", { ...SECRET, id: "other", name: "OTHER", stage: "staging" }, { token });
    expect(staging.status).toBe(403);
    expect(f.rt.inventory.getSecret("other")).toBeUndefined();
    // Another tool of the same family is not in the scope.
    expect((await f.as("PATCH", "secrets/dev-hex", { title: "t" }, { token })).status).toBe(403);
  });

  it("a renewal request is a run: in a live stage it waits for the one-time code, and the portal click alone starts nothing", async () => {
    const f = await agentFixture({ policy: POLICY_CODE });
    const r = await f.as("POST", "renewal-requests", { secretId: "prod-hex", reason: "rotation" });
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ status: "pending-approval", approvalMode: "code", stage: "production" });
    expect(f.rt.approvals.get(r.body.approvalId)).toMatchObject({ approvalMode: "code", tool: "start_run" });
    expect((await f.as("POST", `approvals/${r.body.approvalId}/execute`, {})).status).toBe(403);
    expect(f.rt.issuances.list()).toHaveLength(0);
    // dryRun is the plan and changes nothing.
    expect((await f.as("POST", "renewal-requests", { secretId: "prod-hex", dryRun: true })).body).toMatchObject({ status: "dry-run" });
    expect((await f.as("POST", "renewal-requests", { secretId: "prod-hex", dryRun: "yes" })).status).toBe(400);
  });

  it("a scope without start_run also stops the renewal request; the legacy approval path is not reachable", async () => {
    const f = await agentFixture();
    const token = await f.scoped("planner", ["plan_run", "read_inventory"], ["*"]);
    expect((await f.as("POST", "renewal-requests", { secretId: "prod-hex" }, { token })).status).toBe(403);
    expect(f.rt.approvals.list()).toEqual([]);
  });

  it("every route of the shared tables has an agent rule and every rule names a route; the rest is 404", async () => {
    expect(agentRuleAudit()).toEqual({ unruled: [], unusedRules: [] });
    const f = await agentFixture();
    expect((await f.as("POST", "approvals/x/approve")).status).toBe(404);
    expect((await f.as("GET", "automation")).status).toBe(404);
  });

  it("the stage of a route is read from the entry or template it names; a name that does not exist leaves the answer to the handler", async () => {
    const f = await agentFixture();
    const status = async (method: string, path: string, body?: unknown) => (await f.as(method, path, body)).status;
    expect(await status("PATCH", "secrets/nope", { title: "t" })).toBe(400);
    expect(await status("PATCH", "variables/nope", { description: "d" })).toBe(400);
    expect(await status("POST", "env-templates", { id: "t1", repo: "acme-app", stage: "dev", file: ".env", entries: [{ key: "ONE", from: { type: "default", value: "1" } }] })).toBe(200);
    expect(await status("POST", "env-templates/t1/entries", { key: "A", from: { type: "default", value: "x" } })).toBe(200);
    expect(await status("POST", "env-templates/nope/entries", { key: "A", from: { type: "default", value: "x" } })).toBe(400);
    // A template names its stage for the export; without a stage or a template there is nothing to check but the tool.
    expect(await status("POST", "env-export", { repo: "acme-app", template: "t1" })).not.toBe(403);
    expect(await status("POST", "env-export", { repo: "acme-app" })).not.toBe(403);
    expect(f.audit.entries.filter((e) => e.outcome === "denied")).toEqual([]);
  });

  it("a route that has no agent rule is left out of the agent table and reported", () => {
    const table: [string, RegExp, () => string][] = [["GET", /^overview$/, () => "ok"], ["POST", /^brand-new-write$/, () => "x"]];
    const { allowed, unruled } = agentLegacyRoutes(table);
    expect(allowed.map(([method, re]) => `${method} ${re.source}`)).toEqual(["GET ^overview$"]);
    expect(unruled).toEqual(["POST ^brand-new-write$"]);
  });

  it("two agent names under one scoped token are one agent for the separate confirmer", async () => {
    const f = await agentFixture({ policy: "  agents:\n    requireSeparateConfirmer: true\n" });
    const token = await f.scoped("bot", ["*"], ["*"]);
    const started = await f.as("POST", "runs", { secretId: "dev-hex" }, { token, headers: { "x-agent-name": "first" } });
    const issuance = started.body.issuance as { id: string; report: { checklist: { id: string }[] } };
    const ticks = issuance.report.checklist.map((c) => c.id);
    const same = await f.as("POST", `reviews/${issuance.id}/confirm`, { ticks }, { token, headers: { "x-agent-name": "second" } });
    expect(same.status).toBe(403);
    const other = await f.scoped("other-bot", ["*"], ["*"]);
    expect((await f.as("POST", `reviews/${issuance.id}/confirm`, { ticks }, { token: other, headers: { "x-agent-name": "third" } })).status).toBe(200);
  });

  it("the kill switch ends the open approvals of agents when the next agent request meets it", async () => {
    const f = await agentFixture({ policy: POLICY_CODE });
    const p = await pendingProdRun(f);
    f.rt.config.policy.agents.enabled = false;
    expect((await f.as("GET", "policy")).status).toBe(503);
    expect(f.rt.approvals.get(p.approvalId)).toMatchObject({ state: "expired" });
  });

  // SD-129 security review 2.
  it("an agent edits no entry of a stage that needs an approval (PATCH a live variable or secret), and never the load source", async () => {
    const f = await agentFixture();
    const live = await f.as("PATCH", "variables/v-prod", { value: "https://evil.example.com" });
    expect(live.status).toBe(403);
    expect(live.body.error).toMatch(/Mensch im Portal/);
    expect(f.rt.inventory.getVariable("v-prod")!.value).toBe("https://prod.example.com");
    expect((await f.as("PATCH", "secrets/prod-hex", { title: "t" })).status).toBe(403);
    expect(f.audit.entries.filter((e) => e.outcome === "denied").map((e) => e.tool)).toEqual(["update_variable", "update_secret"]);
    const from = { connection: "supabase", kind: "supabase.project", resource: "abc", field: "ref" };
    expect(await f.as("PATCH", "variables/v-dev", { from })).toMatchObject({ status: 400, body: { error: "Feld nicht erlaubt: from" } });
    expect(f.rt.inventory.getVariable("v-dev")!.from).toBeUndefined();
    expect((await f.as("PATCH", "variables/v-dev", { description: "ok" })).status).toBe(200);
    expect((await f.ui("PATCH", "variables/v-dev", { from })).status).toBe(200);
    expect(f.rt.inventory.getVariable("v-dev")!.from).toMatchObject({ resource: "abc" });
  });

  it("env-export checks the default dev stage and the stage of the template against the token scope", async () => {
    const f = await agentFixture();
    expect((await f.as("POST", "env-templates", { id: "t1", repo: "acme-app", stage: "dev", file: ".env", entries: [{ key: "ONE", from: { type: "default", value: "1" } }] })).status).toBe(200);
    const stagingOnly = await f.scoped("staging-only", ["export_env"], ["staging"]);
    // No stage named: the export runs with the default dev stage, which the token does not cover.
    expect((await f.as("POST", "env-export", { repo: "acme-app" }, { token: stagingOnly })).status).toBe(403);
    // A stage the token covers, a template of a stage it does not: refused as well.
    expect((await f.as("POST", "env-export", { repo: "acme-app", stage: "staging", template: "t1" }, { token: stagingOnly })).status).toBe(403);
    expect(f.audit.entries.filter((e) => e.outcome === "denied").map((e) => e.stage)).toEqual(["dev", "staging"]);
  });

  it("env-export without a dev stage in the definitions falls back to the stage id dev", async () => {
    const f = await agentFixture();
    const defs = f.rt.inventory.stages.filter((d) => d.kind !== "dev");
    Object.defineProperty(f.rt.inventory, "stages", { get: () => defs, configurable: true });
    const devOnly = await f.scoped("dev-only", ["export_env"], ["dev"]);
    // The fallback is the stage id dev: the check is made with it (a stage no definition names is not trusted: refused for the scope that has it).
    expect((await f.as("POST", "env-export", { repo: "acme-app" }, { token: devOnly })).status).toBe(403);
    expect(f.audit.entries.at(-1)).toMatchObject({ tool: "export_env", stage: "dev", outcome: "denied" });
    const other = await f.scoped("other-only", ["export_env"], ["staging"]);
    expect((await f.as("POST", "env-export", { repo: "acme-app" }, { token: other })).status).toBe(403);
    expect(f.audit.entries.at(-1)).toMatchObject({ tool: "export_env", stage: "dev", outcome: "denied" });
  });

  it("the principal of a scoped token is unique per creation: a new token with the name of a revoked one is another identity", async () => {
    const f = await agentFixture({ policy: POLICY_CODE });
    const principals = async (token: string) => {
      const r = await f.as("POST", "runs", { secretId: "prod-hex" }, { token });
      expect(r.status).toBe(202);
      return f.rt.approvals.get(r.body.approvalId)!.requestedByRef.principalId;
    };
    const first = await principals(await f.scoped("bot", ["*"], ["*"]));
    expect(first).toMatch(/^token:[0-9a-f]{16}$/);
    await f.store.revoke("bot");
    const { rm } = await import("node:fs/promises");
    await rm(f.store.tokenFile("bot"));
    const second = await principals(await f.scoped("bot", ["*"], ["*"]));
    expect(second).not.toBe(first);
    // A record from before ids existed falls back to the name.
    const { readFile, writeFile } = await import("node:fs/promises");
    const doc = JSON.parse(await readFile(f.store.file, "utf8")) as { tokens: { id?: string }[] };
    for (const t of doc.tokens) delete t.id;
    await writeFile(f.store.file, JSON.stringify(doc));
    const old = await f.scoped("older", ["*"], ["*"]);
    const doc2 = JSON.parse(await readFile(f.store.file, "utf8")) as { tokens: { name: string; id?: string }[] };
    delete doc2.tokens.find((t) => t.name === "older")!.id;
    await writeFile(f.store.file, JSON.stringify(doc2));
    expect(await principals(old)).toBe("token:older");
  });
});

describe("the legacy token has a principal (SD-129, third review)", () => {
  it("every caller of the legacy token shares the principal \"legacy\", whatever name it sends; a scoped token keeps its own", async () => {
    const f = await agentFixture({ policy: POLICY_CODE });
    const principal = async (name: string, token?: string) => {
      const r = await f.as("POST", "runs", { secretId: "prod-hex" }, { ...(token ? { token } : {}), headers: { "x-agent-name": name } });
      expect(r.status).toBe(202);
      return f.rt.approvals.get(r.body.approvalId)!.requestedByRef.principalId;
    };
    expect(await principal("first-agent")).toBe("legacy");
    expect(await principal("second-agent")).toBe("legacy");
    expect(await principal("third-agent", await f.scoped("bot", ["*"], ["*"]))).toMatch(/^token:/);
  });

  it("the per-token cap counts the legacy callers together", async () => {
    const f = await agentFixture({ policy: POLICY_CODE });
    // Fill the cap of the principal with approvals of other names: the next legacy caller is refused although its own name has none.
    const { MAX_PENDING_PER_PRINCIPAL } = await import("@secret-desk/runtime");
    for (let i = 0; i < MAX_PENDING_PER_PRINCIPAL; i += 1) {
      f.rt.approvals.create({
        action: "issue",
        targetId: `target-${i}`,
        requestedBy: `agent-${i}`,
        requestedByRef: { name: `agent-${i}`, kind: "agent", principalId: "legacy" },
        snapshot: { hash: `h${i}`, view: {} },
        v2: { tool: "start_run", stage: "production", stages: ["production"], targetIds: [`target-${i}`], summary: "s", ttlMs: 60_000, mode: "code", agent: { name: `agent-${i}`, token: "legacy" } },
      });
    }
    const r = await f.as("POST", "runs", { secretId: "prod-hex" }, { headers: { "x-agent-name": "newcomer" } });
    expect(r).toMatchObject({ status: 403, body: { error: expect.stringContaining("dieses Tokens") } });
  });
});
