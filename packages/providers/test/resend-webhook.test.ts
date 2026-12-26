import { describe, expect, it } from "vitest";
import { NotConnectedError } from "@secret-desk/core";
import type { Check } from "@secret-desk/core";
import { resendWebhookProvider as p } from "../src/resend.js";
import { ProviderError } from "../src/http.js";
import { CONN_TOKEN, ISSUED, LEAK, byId, connections, expectNoLeak, issueCtx, mockFetch, revokeCtx, routeFetch, secretEntry, verifyCtx, type Route } from "./helpers.js";

const URL_WANTED = "https://hooks.example.com/resend";
const OTHER_URL = "https://other.example.com/hook";
const EVENTS = ["email.sent", "email.bounced"];
const WEBHOOKS = "https://api.resend.com/webhooks";

/** One listed webhook as the list endpoint returns it (no signing secret in the list). */
const hook = (id: string, extra: Record<string, unknown> = {}) => ({ id, created_at: "2026-11-01T10:00:00.000Z", status: "enabled", endpoint: URL_WANTED, events: EVENTS, ...extra });

const get = (checks: Check[], id: string) => checks.find((c) => c.id === id) as { status: string; actual?: string; expected?: string; detail?: string; label: string };

const vctx = (routes: Route[], params: Record<string, unknown> = { url: URL_WANTED, events: EVENTS }, externalId: string | undefined = "w1") =>
  verifyCtx(routeFetch(...routes).fetch, params, { conns: ["resend"], ...(externalId !== undefined ? { externalId } : {}) });

const pctx = (f: typeof fetch, params: Record<string, unknown> = { url: URL_WANTED, events: EVENTS }, conns: string[] = ["resend"]) => ({
  secret: secretEntry(),
  params,
  stage: "dev" as const,
  connections: connections(...conns),
  fetch: f,
});

describe("resend-webhook-secret issue", () => {
  it("creates the endpoint with a JSON body and returns the signing secret", async () => {
    const m = mockFetch({ body: { object: "webhook", id: "w1", signing_secret: ISSUED } });
    const r = await p.issue!(issueCtx(m.fetch, { url: URL_WANTED, events: EVENTS }, { conns: ["resend"] }));
    expect(m.calls[0]).toMatchObject({ url: WEBHOOKS, method: "POST" });
    expect(m.calls[0]!.headers).toMatchObject({ Authorization: `Bearer ${CONN_TOKEN}`, "Content-Type": "application/json" });
    expect(JSON.parse(m.calls[0]!.body!)).toEqual({ endpoint: URL_WANTED, events: EVENTS });
    expect(r.value.reveal()).toBe(ISSUED);
    expect(r.externalId).toBe("w1");
    expect(r.expiresAt).toBeNull();
    expect(m.calls[0]!.signal).toBeInstanceOf(AbortSignal);
  });

  it("rejects an answer without signing secret or id", async () => {
    const noSecret = await p.issue!(issueCtx(mockFetch({ body: { object: "webhook", id: "w1" } }).fetch, { url: URL_WANTED, events: EVENTS }, { conns: ["resend"] })).catch((e: unknown) => e as Error);
    expect(noSecret).toBeInstanceOf(ProviderError);
    expect(noSecret.message).toContain("Unerwartete Antwort");
    const noId = await p.issue!(issueCtx(mockFetch({ body: { object: "webhook", signing_secret: ISSUED } }).fetch, { url: URL_WANTED, events: EVENTS }, { conns: ["resend"] })).catch((e: unknown) => e as Error);
    expect(noId.message).toContain("Unerwartete Antwort");
    expect(noId.message).not.toContain(ISSUED);
  });

  it("rejects missing url or events before any call", async () => {
    const m = mockFetch();
    await expect(p.issue!(issueCtx(m.fetch, { events: EVENTS }, { conns: ["resend"] }))).rejects.toThrow('Parameter "url"');
    await expect(p.issue!(issueCtx(m.fetch, { url: URL_WANTED, events: [] }, { conns: ["resend"] }))).rejects.toThrow('Parameter "events"');
    expect(m.calls).toHaveLength(0);
  });

  it("error 403 without values", async () => {
    const m = mockFetch({ status: 403, body: LEAK });
    const err = await p.issue!(issueCtx(m.fetch, { url: URL_WANTED, events: EVENTS }, { conns: ["resend"] })).catch((e: unknown) => e as Error);
    expectNoLeak({ message: err.message });
  });
});

describe("resend-webhook-secret preflight", () => {
  it("passes when the account has no endpoint yet", async () => {
    const m = mockFetch({ body: { object: "list", has_more: false, data: [] } });
    const r = await p.preflight!(pctx(m.fetch));
    expect(r.resource).toBe(URL_WANTED);
    expect(r.findings).toEqual([{ id: "endpoint", level: "ok", label: expect.any(String) }]);
    expect(m.calls[0]!.url).toBe(`${WEBHOOKS}?limit=100`);
  });

  it("fails when an endpoint with the same address exists and names its id", async () => {
    const m = mockFetch({ body: { object: "list", has_more: false, data: [hook("w9")] } });
    const r = await p.preflight!(pctx(m.fetch));
    const f = r.findings.find((x) => x.id === "endpoint")!;
    expect(f.level).toBe("fail");
    expect(`${f.label} ${f.detail ?? ""}`).toContain("w9");
  });

  it("warns when only other endpoints exist, since a plan may allow one endpoint", async () => {
    const m = mockFetch({ body: { object: "list", has_more: false, data: [hook("w9", { endpoint: OTHER_URL })] } });
    const r = await p.preflight!(pctx(m.fetch));
    expect(r.findings.find((x) => x.id === "endpoint")!.level).toBe("warn");
    expect(r.findings.some((x) => x.level === "fail")).toBe(false);
  });

  it("reads the second page before it decides", async () => {
    const m = mockFetch(
      { body: { object: "list", has_more: true, data: [hook("w1", { endpoint: OTHER_URL })] } },
      { body: { object: "list", has_more: false, data: [hook("w2")] } },
    );
    const r = await p.preflight!(pctx(m.fetch));
    expect(m.calls[1]!.url).toBe(`${WEBHOOKS}?limit=100&after=w1`);
    expect(r.findings.find((x) => x.id === "endpoint")!.level).toBe("fail");
  });

  it("an unreadable list is a warning with the read reason, a missing token permission names it", async () => {
    const denied = await p.preflight!(pctx(mockFetch({ status: 403, body: LEAK }).fetch));
    const f = denied.findings.find((x) => x.id === "read")!;
    expect(f.level).toBe("warn");
    expect(f.label).toContain("Webhooks");
    expect(f.label).toContain("Leserecht");
    expectNoLeak(denied, [ISSUED]);
    const broken = await p.preflight!(pctx(mockFetch({ status: 500, body: LEAK }).fetch));
    expect(broken.findings.find((x) => x.id === "read")!.level).toBe("warn");
    expectNoLeak(broken);
  });

  it("an empty answer is unreadable, not an empty list", async () => {
    const r = await p.preflight!(pctx(mockFetch({ status: 204 }).fetch));
    expect(r.findings.find((x) => x.id === "read")!.level).toBe("warn");
  });

  it("an answer without a data list is unreadable", async () => {
    const r = await p.preflight!(pctx(mockFetch({ body: { object: "list" } }).fetch));
    expect(r.findings.find((x) => x.id === "read")!.level).toBe("warn");
  });

  it("rethrows a missing connection instead of reporting a finding", async () => {
    await expect(p.preflight!(pctx(mockFetch().fetch, { url: URL_WANTED, events: EVENTS }, []))).rejects.toThrow(NotConnectedError);
  });
});

describe("resend-webhook-secret verify", () => {
  it("passes for an enabled endpoint with the same url and events", async () => {
    const checks = await p.verify!(vctx([{ url: WEBHOOKS, reply: { body: { object: "list", has_more: false, data: [hook("w1")] } } }]));
    expect(byId(checks)).toEqual({ status: "pass", url: "pass", events: "pass" });
    expectNoLeak(checks);
  });

  it("lists with the same paging and the connection token, never the single-endpoint route", async () => {
    const f = routeFetch({ url: WEBHOOKS, reply: { body: { object: "list", has_more: false, data: [hook("w1")] } } });
    await p.verify!(verifyCtx(f.fetch, { url: URL_WANTED, events: EVENTS }, { conns: ["resend"], externalId: "w1" }));
    expect(f.calls.map((c) => c.url)).toEqual([`${WEBHOOKS}?limit=100`]);
    expect(f.calls[0]!.headers).toMatchObject({ Authorization: `Bearer ${CONN_TOKEN}` });
  });

  it("reports a missing status and a non-text address as unknown", async () => {
    const checks = await p.verify!(vctx([{ url: WEBHOOKS, reply: { body: { object: "list", has_more: false, data: [hook("w1", { status: undefined, endpoint: 7 })] } } }]));
    expect(get(checks, "status")).toMatchObject({ status: "fail", actual: "unbekannt" });
    expect(get(checks, "url")).toMatchObject({ status: "fail", actual: "unbekannt" });
  });

  it("without a url parameter only the status and events are checked", async () => {
    const checks = await p.verify!(vctx([{ url: WEBHOOKS, reply: { body: { object: "list", has_more: false, data: [hook("w1")] } } }], { events: EVENTS }));
    expect(checks.map((c) => c.id)).toEqual(["status", "events"]);
  });

  it("a disabled endpoint fails the status check", async () => {
    const checks = await p.verify!(vctx([{ url: WEBHOOKS, reply: { body: { object: "list", has_more: false, data: [hook("w1", { status: "disabled" })] } } }]));
    expect(get(checks, "status")).toMatchObject({ status: "fail", expected: "enabled", actual: "disabled" });
  });

  it("a different url fails and names both", async () => {
    const checks = await p.verify!(vctx([{ url: WEBHOOKS, reply: { body: { object: "list", has_more: false, data: [hook("w1", { endpoint: OTHER_URL })] } } }]));
    expect(get(checks, "url")).toMatchObject({ status: "fail", expected: URL_WANTED, actual: OTHER_URL });
  });

  it("missing and extra events are both reported", async () => {
    const checks = await p.verify!(vctx([{ url: WEBHOOKS, reply: { body: { object: "list", has_more: false, data: [hook("w1", { events: ["email.sent", "email.opened"] })] } } }]));
    const ev = get(checks, "events");
    expect(ev.status).toBe("fail");
    expect(ev.detail).toContain("Zusaetzlich: email.opened");
    expect(ev.detail).toContain("Fehlt: email.bounced");
  });

  it("warns when the events list is missing in the answer", async () => {
    const checks = await p.verify!(vctx([{ url: WEBHOOKS, reply: { body: { object: "list", has_more: false, data: [hook("w1", { events: undefined })] } } }]));
    expect(get(checks, "events").status).toBe("warn");
  });

  it("a missing endpoint fails, also when no id is known", async () => {
    const miss = await p.verify!(vctx([{ url: WEBHOOKS, reply: { body: { object: "list", has_more: false, data: [hook("w0")] } } }]));
    expect(get(miss, "status")).toMatchObject({ status: "fail", actual: "nicht in der Liste" });
    const none = await p.verify!(verifyCtx(routeFetch({ url: WEBHOOKS, reply: { body: { object: "list", has_more: false, data: [hook("w1")] } } }).fetch, { url: URL_WANTED, events: EVENTS }, { conns: ["resend"] }));
    expect(get(none, "status").status).toBe("fail");
  });

  it("finds an endpoint on the second page", async () => {
    const checks = await p.verify!(
      vctx([
        { url: `${WEBHOOKS}?limit=100&after=w0`, reply: { body: { object: "list", has_more: false, data: [hook("w1")] } } },
        { url: `${WEBHOOKS}?limit=100`, reply: { body: { object: "list", has_more: true, data: [hook("w0", { endpoint: OTHER_URL })] } } },
      ]),
    );
    expect(get(checks, "status").status).toBe("pass");
  });

  it("an unreadable list is a warning without values", async () => {
    const checks = await p.verify!(vctx([{ url: WEBHOOKS, reply: { status: 401, body: LEAK } }]));
    expect(get(checks, "status")).toMatchObject({ status: "warn", actual: "HTTP 401" });
    expectNoLeak(checks);
    const broken = await p.verify!(vctx([{ url: WEBHOOKS, reply: { status: 500, body: LEAK } }]));
    expect(get(broken, "status").status).toBe("warn");
    expectNoLeak(broken);
  });

  it("a fetch error becomes a warning without values", async () => {
    const checks = await p.verify!(vctx([{ url: WEBHOOKS, reply: { status: 599 } }]));
    expect(get(checks, "status").status).toBe("warn");
  });

  it("the checklist names address, events and status", () => {
    const list = p.reviewChecklist!(secretEntry({ params: { url: URL_WANTED, events: EVENTS } }) as never);
    expect(list.join("\n")).toContain(URL_WANTED);
    expect(list.join("\n")).toMatch(/Ereignisse/);
    expect(list.join("\n")).toMatch(/aktiv/);
  });
});

describe("resend-webhook-secret revoke", () => {
  it("deletes the endpoint via DELETE", async () => {
    const m = mockFetch({ status: 200, body: {} });
    await p.revoke!(revokeCtx(m.fetch, {}, "w1", ["resend"]));
    expect(m.calls[0]).toMatchObject({ url: `${WEBHOOKS}/w1`, method: "DELETE" });
  });

  it("a 404 counts as already gone", async () => {
    const m = mockFetch({ status: 404, body: LEAK });
    await expect(p.revoke!(revokeCtx(m.fetch, {}, "w1", ["resend"]))).resolves.toBeUndefined();
  });

  it("other errors go on and carry no values", async () => {
    const m = mockFetch({ status: 500, body: LEAK });
    const err = await p.revoke!(revokeCtx(m.fetch, {}, "w1", ["resend"])).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(ProviderError);
    expectNoLeak({ message: err.message });
    expect(err.message).not.toContain(CONN_TOKEN);
  });
});
