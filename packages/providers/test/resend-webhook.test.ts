import { describe, expect, it } from "vitest";
import { IssuedButFailedError, NotConnectedError, validateEntryParams } from "@secret-desk/core";
import type { Check } from "@secret-desk/core";
import { createDefaultRegistry } from "../src/index.js";
import { resendWebhookProvider as p } from "../src/resend.js";
import { ProviderError } from "../src/http.js";
import { CONN_TOKEN, ISSUED, LEAK, byId, connections, expectNoLeak, issueCtx, mockFetch, revokeCtx, routeFetch, secretEntry, verifyCtx, type Call, type Route } from "./helpers.js";

const URL_WANTED = "https://hooks.example.com/resend";
const OTHER_URL = "https://other.example.com/hook";
const EVENTS = ["email.sent", "email.bounced"];
const WEBHOOKS = "https://api.resend.com/webhooks";

/** One listed webhook as the list endpoint returns it (no signing secret in the list). */
const hook = (id: string, extra: Record<string, unknown> = {}) => ({ id, created_at: "2026-11-01T10:00:00.000Z", status: "enabled", endpoint: URL_WANTED, events: EVENTS, ...extra });
const page = (data: unknown[], hasMore = false) => ({ body: { object: "list", has_more: hasMore, data } });

const get = (checks: Check[], id: string) => checks.find((c) => c.id === id) as { status: string; actual?: string; expected?: string; detail?: string; label: string };

const vctx = (routes: Route[], params: Record<string, unknown> = { url: URL_WANTED, events: EVENTS }, externalId: string | undefined = "w1") =>
  verifyCtx(routeFetch(...routes).fetch, params, { conns: ["resend"], ...(externalId !== undefined ? { externalId } : {}) });

/** Preflight context; `ownId` is the external id of the entry itself (a renewal). */
const pctx = (f: typeof fetch, params: Record<string, unknown> = { url: URL_WANTED, events: EVENTS }, conns: string[] = ["resend"], ownId?: string) => ({
  secret: secretEntry(ownId ? { externalId: ownId } : {}),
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

  it("an answer without a usable signing secret or id may have created the endpoint: IssuedButFailedError, id kept when present", async () => {
    const issue = (f: typeof fetch) => p.issue!(issueCtx(f, { url: URL_WANTED, events: EVENTS }, { conns: ["resend"] }));
    const noSecret = await issue(mockFetch({ body: { object: "webhook", id: "w1" } }).fetch).catch((e: unknown) => e);
    expect(noSecret).toBeInstanceOf(IssuedButFailedError);
    expect(noSecret).toMatchObject({ externalId: "w1", replacedOld: false });
    const emptySecret = await issue(mockFetch({ body: { object: "webhook", id: "w2", signing_secret: "" } }).fetch).catch((e: unknown) => e);
    expect(emptySecret).toBeInstanceOf(IssuedButFailedError);
    expect(emptySecret).toMatchObject({ externalId: "w2", replacedOld: false });
    const noId = await issue(mockFetch({ body: { object: "webhook", signing_secret: ISSUED } }).fetch).catch((e: unknown) => e);
    expect(noId).toBeInstanceOf(IssuedButFailedError);
    expect(noId).toMatchObject({ externalId: undefined, replacedOld: false });
    expectNoLeak({ message: (noId as Error).message, other: (emptySecret as Error).message });
  });

  it("an empty or unreadable 2xx answer is IssuedButFailedError too", async () => {
    const issue = (f: typeof fetch) => p.issue!(issueCtx(f, { url: URL_WANTED, events: EVENTS }, { conns: ["resend"] }));
    expect(await issue(mockFetch({ status: 204 }).fetch).catch((e: unknown) => e)).toBeInstanceOf(IssuedButFailedError);
    const broken = await issue(mockFetch({ status: 200, body: "not json" }).fetch).catch((e: unknown) => e);
    expect(broken).toBeInstanceOf(IssuedButFailedError);
    expect(broken).toMatchObject({ externalId: undefined, replacedOld: false });
  });

  it("a request that failed without an answer is not IssuedButFailedError", async () => {
    const boom = (async () => {
      throw new TypeError("socket closed");
    }) as unknown as typeof fetch;
    const err = await p.issue!(issueCtx(boom, { url: URL_WANTED, events: EVENTS }, { conns: ["resend"] })).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(IssuedButFailedError);
    expect(err).toBeInstanceOf(ProviderError);
  });

  it("rejects missing url or events before any call", async () => {
    const m = mockFetch();
    await expect(p.issue!(issueCtx(m.fetch, { events: EVENTS }, { conns: ["resend"] }))).rejects.toThrow('Parameter "url"');
    await expect(p.issue!(issueCtx(m.fetch, { url: URL_WANTED, events: [] }, { conns: ["resend"] }))).rejects.toThrow('Parameter "events"');
    expect(m.calls).toHaveLength(0);
  });

  it("error 403 carries no values, even when the body holds a signing secret", async () => {
    const body = JSON.stringify({ message: `denied ${CONN_TOKEN}`, signing_secret: ISSUED });
    const m = mockFetch({ status: 403, body });
    const err = await p.issue!(issueCtx(m.fetch, { url: URL_WANTED, events: EVENTS }, { conns: ["resend"] })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err).toMatchObject({ status: 403 });
    expectNoLeak({ message: (err as Error).message });
  });
});

describe("resend-webhook-secret preflight", () => {
  it("passes when the account has no endpoint yet", async () => {
    const m = mockFetch({ body: { object: "list", has_more: false, data: [] } });
    const r = await p.preflight!(pctx(m.fetch));
    expect(r.resource).toBe(URL_WANTED);
    expect(r.findings).toEqual([{ id: "endpoint", level: "ok", label: expect.any(String) }]);
    expect(m.calls[0]!.url).toBe(`${WEBHOOKS}?limit=100`);
    expectNoLeak(r);
  });

  it("fails when a foreign endpoint with the same address exists; the text says to delete it in the dashboard", async () => {
    const m = mockFetch({ body: { object: "list", has_more: false, data: [hook("w9")] } });
    const r = await p.preflight!(pctx(m.fetch));
    const f = r.findings.find((x) => x.id === "endpoint")!;
    expect(f.level).toBe("fail");
    expect(`${f.label} ${f.detail ?? ""}`).toContain("w9");
    expect(f.detail).toContain("Resend-Dashboard");
    expect(`${f.label} ${f.detail ?? ""}`).not.toMatch(/widerrufen|revoke/i);
    expectNoLeak(r);
  });

  it("warns, not fails, when the endpoint found is the entry's own (renewal); a plan with one endpoint then needs the old one deleted first", async () => {
    const m = mockFetch({ body: { object: "list", has_more: false, data: [hook("w1")] } });
    const r = await p.preflight!(pctx(m.fetch, undefined, undefined, "w1"));
    const f = r.findings.find((x) => x.id === "endpoint")!;
    expect(f.level).toBe("warn");
    expect(r.findings.some((x) => x.level === "fail")).toBe(false);
    expect(`${f.label} ${f.detail ?? ""}`).toContain("w1");
    expect(f.detail).toContain("Resend-Dashboard");
    expectNoLeak(r);
  });

  it("a foreign endpoint with the same address still fails when the own one is listed next to it", async () => {
    const m = mockFetch({ body: { object: "list", has_more: false, data: [hook("w1"), hook("w9")] } });
    const r = await p.preflight!(pctx(m.fetch, undefined, undefined, "w1"));
    const f = r.findings.find((x) => x.id === "endpoint")!;
    expect(f.level).toBe("fail");
    expect(`${f.label} ${f.detail ?? ""}`).toContain("w9");
  });

  it("warns when only other endpoints exist, listed by id and origin only (never path or query), at most five", async () => {
    const others = Array.from({ length: 7 }, (_, i) => hook(`w${i + 1}`, { endpoint: `https://h${i + 1}.example.com/path-${i + 1}/SECRET-PATH?q=${i + 1}` }));
    const m = mockFetch({ body: { object: "list", has_more: false, data: others } });
    const r = await p.preflight!(pctx(m.fetch));
    const f = r.findings.find((x) => x.id === "endpoint")!;
    expect(f.level).toBe("warn");
    expect(f.label).toContain("7");
    expect(f.detail).toContain("w1 https://h1.example.com");
    expect(f.detail).toContain("w5 https://h5.example.com");
    expect(f.detail).not.toContain("w6");
    expect(f.detail).toContain("und 2 weitere");
    expect(f.detail).not.toContain("path-");
    expect(f.detail).not.toContain("SECRET-PATH");
    expect(f.detail).not.toContain("?q=");
    expectNoLeak(r);
  });

  it("an endpoint whose address does not parse is listed without its address", async () => {
    const m = mockFetch({ body: { object: "list", has_more: false, data: [hook("w3", { endpoint: "not a url" })] } });
    const r = await p.preflight!(pctx(m.fetch));
    expect(r.findings.find((x) => x.id === "endpoint")!.detail).toContain("w3 (Adresse nicht lesbar)");
  });

  it("compares addresses in the URL parser's form (trimmed, lower-case host)", async () => {
    const m = mockFetch({ body: { object: "list", has_more: false, data: [hook("w9", { endpoint: "https://HOOKS.example.com/resend" })] } });
    const r = await p.preflight!(pctx(m.fetch, { url: `  ${URL_WANTED}  `, events: EVENTS }));
    expect(r.findings.find((x) => x.id === "endpoint")!.level).toBe("fail");
  });

  it("reads the second page before it decides", async () => {
    const m = mockFetch(page([hook("w1", { endpoint: OTHER_URL })], true), page([hook("w2")]));
    const r = await p.preflight!(pctx(m.fetch));
    expect(m.calls[1]!.url).toBe(`${WEBHOOKS}?limit=100&after=w1`);
    expect(r.findings.find((x) => x.id === "endpoint")!.level).toBe("fail");
  });

  it("reads at most 20 pages", async () => {
    const pageAfter = (call: Call) => {
      const n = Number(/after=p(\d+)/.exec(call.url)?.[1] ?? -1) + 1;
      return { body: { object: "list", has_more: true, data: [hook(`p${n}`, { endpoint: OTHER_URL })] } };
    };
    const f = routeFetch({ url: WEBHOOKS, reply: pageAfter });
    const r = await p.preflight!(pctx(f.fetch));
    expect(f.calls).toHaveLength(20);
    expect(r.findings.find((x) => x.id === "endpoint")!.label).toContain("20");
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

  it("an http address is refused where the parameters are validated, before any call", () => {
    const problems = validateEntryParams(createDefaultRegistry().get("resend-webhook-secret")!, { params: { url: "http://hooks.example.com/resend", events: EVENTS } }).map((x) => x.key);
    expect(problems).toEqual(["url"]);
  });
});

describe("resend-webhook-secret verify", () => {
  it("passes for an enabled endpoint with the same url and events", async () => {
    const checks = await p.verify!(vctx([{ url: WEBHOOKS, reply: { body: { object: "list", has_more: false, data: [hook("w1")] } } }]));
    expect(byId(checks)).toEqual({ status: "pass", url: "pass", events: "pass" });
    expectNoLeak(checks);
  });

  it("compares the url in the URL parser's form on both sides", async () => {
    const checks = await p.verify!(vctx([{ url: WEBHOOKS, reply: { body: { object: "list", has_more: false, data: [hook("w1", { endpoint: "https://HOOKS.example.com/resend" })] } } }], { url: `${URL_WANTED} `, events: EVENTS }));
    expect(get(checks, "url").status).toBe("pass");
  });

  it("lists with the connection token and only the list route", async () => {
    const f = routeFetch({ url: WEBHOOKS, reply: { body: { object: "list", has_more: false, data: [hook("w1")] } } });
    await p.verify!(verifyCtx(f.fetch, { url: URL_WANTED, events: EVENTS }, { conns: ["resend"], externalId: "w1" }));
    expect(f.calls.map((c) => c.url)).toEqual([`${WEBHOOKS}?limit=100`]);
    expect(f.calls[0]!.headers).toMatchObject({ Authorization: `Bearer ${CONN_TOKEN}` });
  });

  it("stops reading pages as soon as the wanted endpoint is on one", async () => {
    const f = routeFetch({ url: WEBHOOKS, reply: page([hook("w1")], true) });
    const checks = await p.verify!(verifyCtx(f.fetch, { url: URL_WANTED, events: EVENTS }, { conns: ["resend"], externalId: "w1" }));
    expect(f.calls).toHaveLength(1);
    expect(get(checks, "status").status).toBe("pass");
  });

  it("a disabled endpoint fails the status check", async () => {
    const checks = await p.verify!(vctx([{ url: WEBHOOKS, reply: { body: { object: "list", has_more: false, data: [hook("w1", { status: "disabled" })] } } }]));
    expect(get(checks, "status")).toMatchObject({ status: "fail", expected: "enabled", actual: "disabled" });
  });

  it("reports a missing status and a non-text address as unknown", async () => {
    const checks = await p.verify!(vctx([{ url: WEBHOOKS, reply: { body: { object: "list", has_more: false, data: [hook("w1", { status: undefined, endpoint: 7 })] } } }]));
    expect(get(checks, "status")).toMatchObject({ status: "fail", actual: "unbekannt" });
    expect(get(checks, "url")).toMatchObject({ status: "fail", actual: "unbekannt" });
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

  it("a missing endpoint fails, also when no id is known, and carries no values", async () => {
    const miss = await p.verify!(vctx([{ url: WEBHOOKS, reply: { body: { object: "list", has_more: false, data: [hook("w0")] } } }]));
    expect(get(miss, "status")).toMatchObject({ status: "fail", actual: "nicht in der Liste" });
    expectNoLeak(miss);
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

  it("reads at most 20 pages before it reports a missing endpoint", async () => {
    const f = routeFetch({ url: WEBHOOKS, reply: page([hook("w0", { endpoint: OTHER_URL })], true) });
    const checks = await p.verify!(verifyCtx(f.fetch, { url: URL_WANTED, events: EVENTS }, { conns: ["resend"], externalId: "w1" }));
    expect(f.calls).toHaveLength(20);
    expect(get(checks, "status").status).toBe("fail");
  });

  it("an unreadable list is a warning without values", async () => {
    const checks = await p.verify!(vctx([{ url: WEBHOOKS, reply: { status: 401, body: LEAK } }]));
    expect(get(checks, "status")).toMatchObject({ status: "warn", actual: "HTTP 401", label: "Endpunkt beim Anbieter" });
    expectNoLeak(checks);
    const broken = await p.verify!(vctx([{ url: WEBHOOKS, reply: { status: 500, body: LEAK } }]));
    expect(get(broken, "status").status).toBe("warn");
    expectNoLeak(broken);
  });

  it("a rejected fetch becomes a warning and leaks neither value nor token", async () => {
    const boom = (async () => {
      throw new TypeError(`socket closed with ${CONN_TOKEN} and ${ISSUED}`);
    }) as unknown as typeof fetch;
    const checks = await p.verify!(verifyCtx(boom, { url: URL_WANTED, events: EVENTS }, { conns: ["resend"], externalId: "w1" }));
    expect(get(checks, "status").status).toBe("warn");
    expectNoLeak(checks);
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
