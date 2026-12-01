import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import ApprovalsPage from "@/app/approvals/page";
import { translate as t } from "@/lib/i18n";
import { navigation } from "../helpers/navigation";
import { fakePortal } from "../helpers/portal";
import { renderApp } from "../helpers/render";

const approval = (over: Record<string, unknown> = {}) => ({
  id: "ap-1",
  action: "issue",
  targetId: "stripe-key",
  requestedBy: "agent-one",
  reason: null,
  createdAt: "2026-01-02T10:00:00.000Z",
  state: "pending",
  snapshotHash: "hash-1",
  snapshot: { secret: "stripe-key", name: "STRIPE_KEY", provider: "manual", stage: "production", ttlDays: null, places: ["acme/app", "acme/docs"], paramsHash: "abc" },
  ...over,
});

describe("Approvals page", () => {
  it("shows the empty state when nothing is waiting", async () => {
    fakePortal({ "GET approvals": [] });
    renderApp(<ApprovalsPage />);
    expect(await screen.findByText(t("approvals.emptyTitle"))).toBeInTheDocument();
  });

  it("shows the error with a retry that loads again", async () => {
    let fail = true;
    const portal = fakePortal({ "GET approvals": () => (fail ? { status: 500, body: { error: "list broke" } } : []) });
    const { user } = renderApp(<ApprovalsPage />);
    expect(await screen.findByText("list broke")).toBeInTheDocument();
    fail = false;
    await user.click(screen.getByRole("button", { name: t("common.retry") }));
    expect(await screen.findByText(t("approvals.emptyTitle"))).toBeInTheDocument();
    expect(portal.callsTo("GET", "approvals").length).toBeGreaterThanOrEqual(2);
  });

  it("renders a pending issue request with snapshot, target description and reason", async () => {
    fakePortal({
      "GET approvals": [approval({ reason: "rotate before launch" })],
      "GET secrets/stripe-key": { name: "STRIPE_KEY", description: "Payment key for the shop" },
    });
    renderApp(<ApprovalsPage />);
    expect(await screen.findByText(t("approvals.actionIssue"))).toBeInTheDocument();
    expect(screen.getAllByText("stripe-key")).toHaveLength(2);
    expect(screen.getByText(t("approvals.snapshotTitle"))).toBeInTheDocument();
    expect(screen.getByText("acme/app, acme/docs")).toBeInTheDocument();
    expect(screen.getByText("-")).toBeInTheDocument();
    expect(await screen.findByText(/Payment key for the shop/)).toBeInTheDocument();
    expect(screen.getByText(t("approvals.reason", { reason: "rotate before launch" }))).toBeInTheDocument();
    expect(screen.getByRole("button", { name: t("approvals.approve") })).toBeEnabled();
  });

  it("approves a request, confirms with a toast and reloads the list", async () => {
    let state = "pending";
    const portal = fakePortal({
      "GET approvals": () => [approval({ state })],
      "GET secrets/stripe-key": { name: "STRIPE_KEY" },
      "POST approvals/ap-1/approve": () => {
        state = "approved";
        return approval({ state });
      },
    });
    const { user } = renderApp(<ApprovalsPage />);
    await user.click(await screen.findByRole("button", { name: t("approvals.approve") }));
    expect(await screen.findByText(t("approvals.approved"))).toBeInTheDocument();
    expect(portal.callsTo("POST", "approvals/ap-1/approve")).toHaveLength(1);
    const link = await screen.findByRole("link", { name: t("approvals.toReview") });
    expect(link).toHaveAttribute("href", "/reviews");
    expect(screen.queryByRole("button", { name: t("approvals.approve") })).toBeNull();
  });

  it("denies a variable request with a toast and loads the variable as target", async () => {
    const portal = fakePortal({
      "GET approvals": [approval({ id: "ap-2", action: "apply-variable", targetId: "proj-id", snapshot: { variable: "proj-id", name: "PROJ_ID", value: "1", stage: "dev", places: [] } })],
      "GET variables/proj-id": { name: "PROJ_ID", description: "x".repeat(200) },
      "POST approvals/ap-2/deny": approval({ state: "denied" }),
    });
    const { user } = renderApp(<ApprovalsPage />);
    expect(await screen.findByText(t("approvals.actionApplyVariable"))).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: t("approvals.deny") }));
    expect(await screen.findByText(t("approvals.denied"))).toBeInTheDocument();
    expect(portal.callsTo("POST", "approvals/ap-2/deny")).toHaveLength(1);
    expect(portal.callsTo("GET", "variables/proj-id").length).toBeGreaterThan(0);
  });

  it("shows the failure of a decision and keeps the buttons", async () => {
    fakePortal({
      "GET approvals": [approval()],
      "GET secrets/stripe-key": { name: "STRIPE_KEY" },
      "POST approvals/ap-1/approve": { status: 409, body: { error: "already decided elsewhere" } },
    });
    const { user } = renderApp(<ApprovalsPage />);
    await user.click(await screen.findByRole("button", { name: t("approvals.approve") }));
    expect(await screen.findByText("already decided elsewhere")).toBeInTheDocument();
    expect(screen.queryByText(t("approvals.approved"))).toBeNull();
    expect(screen.getByRole("button", { name: t("approvals.deny") })).toBeEnabled();
  });

  it("explains stale, finished and unknown requests without decision buttons", async () => {
    fakePortal({
      "GET approvals": [
        approval({ id: "a-stale", targetId: "t-stale", state: "stale", result: "Eintrag geaendert" }),
        approval({ id: "a-other", targetId: "t-other", action: "rotate-all", snapshot: null, state: "failed" }),
      ],
      "GET secrets/t-stale": { name: "S" },
      "GET secrets/t-other": { status: 404, body: { error: "gone" } },
    });
    renderApp(<ApprovalsPage />);
    expect(await screen.findByText(t("approvals.stale"))).toBeInTheDocument();
    expect(screen.getByText(t("approvals.result", { result: "Eintrag geaendert" }))).toBeInTheDocument();
    expect(screen.getByText("rotate-all")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t("approvals.approve") })).toBeNull();
    expect(screen.getAllByText(t("approvals.snapshotTitle"))).toHaveLength(1);
  });

  it("filters by the search query from the address bar", async () => {
    navigation.set("/approvals?q=agent-two");
    fakePortal({
      "GET approvals": [approval({ id: "a1", targetId: "first-target" }), approval({ id: "a2", targetId: "second-target", requestedBy: "agent-two" })],
      "GET secrets/first-target": { name: "A" },
      "GET secrets/second-target": { name: "B" },
    });
    renderApp(<ApprovalsPage />);
    expect(await screen.findByText("second-target")).toBeInTheDocument();
    expect(screen.queryByText("first-target")).toBeNull();
  });

  it("matches the query against the translated action name", async () => {
    navigation.set("/approvals?q=variable in github");
    fakePortal({
      "GET approvals": [approval({ id: "a1", targetId: "first-target" }), approval({ id: "a2", targetId: "var-target", action: "apply-variable", snapshot: { variable: "v" } })],
      "GET secrets/first-target": { name: "A" },
      "GET variables/var-target": { name: "B" },
    });
    renderApp(<ApprovalsPage />);
    await waitFor(() => expect(screen.getByText("var-target")).toBeInTheDocument());
    expect(screen.queryByText("first-target")).toBeNull();
    expect(within(document.body).getAllByText(t("approvals.actionApplyVariable"))).toHaveLength(1);
  });
});

const v2 = (over: Record<string, unknown> = {}) =>
  approval({
    id: "ap-v2",
    action: "renew",
    targetId: "prod-key",
    snapshot: { secret: "prod-key", name: "PROD_KEY", provider: "random-hex", stage: "production", ttlDays: null, places: ["acme/app"], paramsHash: "abc" },
    summary: "Wert erneuern: Secret PROD_KEY [Stage: production; Ziele: acme/app]",
    stage: "production",
    targetIds: ["prod-key"],
    expiresAt: "2026-01-02T10:10:00.000Z",
    approvalMode: "code",
    tool: "renew",
    ...over,
  });

describe("Approvals page: agent actions v2", () => {
  it("shows what the agent wants to do and the translated action, and loads the secret of a renewal", async () => {
    const portal = fakePortal({ "GET approvals": [v2()], "GET secrets/prod-key": { name: "PROD_KEY", description: "Production key" } });
    renderApp(<ApprovalsPage />);
    expect(await screen.findByText(t("approvals.actionRenew"))).toBeInTheDocument();
    expect(screen.getByText(t("approvals.agentRequestTitle"))).toBeInTheDocument();
    expect(screen.getByText("Wert erneuern: Secret PROD_KEY [Stage: production; Ziele: acme/app]")).toBeInTheDocument();
    expect(screen.getAllByText(t("approvals.stage"), { selector: "dt" }).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("production", { selector: "dd" }).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(t("approvals.expires"))).toBeInTheDocument();
    expect(screen.getAllByText("prod-key", { selector: "dd" }).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole("button", { name: t("approvals.approve") })).toBeEnabled();
    expect(portal.callsTo("GET", "secrets/prod-key").length).toBeGreaterThan(0);
  });

  it("shows the one-time code only after the button, with a copy button and the note", async () => {
    const portal = fakePortal({
      "GET approvals": [v2()],
      "GET secrets/prod-key": { name: "PROD_KEY" },
      "POST approvals/ap-v2/reveal-code": { approvalId: "ap-v2", code: "K7M2QX9R", validUntil: "2026-01-02T10:05:00.000Z", summary: "x" },
    });
    const { user } = renderApp(<ApprovalsPage />);
    expect(screen.queryByTestId("approval-code")).toBeNull();
    await user.click(await screen.findByRole("button", { name: t("approvals.showCode") }));
    expect(await screen.findByTestId("approval-code")).toHaveTextContent("K7M2QX9R");
    expect(portal.callsTo("POST", "approvals/ap-v2/reveal-code")).toHaveLength(1);
    expect(screen.getByText("Diesen Code nur in den Chat geben, wenn die Zusammenfassung stimmt.")).toBeInTheDocument();
    // Timezone-independent: the hour depends on the machine's zone, the minutes do not.
    expect(screen.getByText(/^Der Code gilt bis 02\.01\.2026, \d{2}:05 und nur einmal\.$/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: t("approvals.copyCode") }));
    expect(await screen.findByText(t("approvals.codeCopied"))).toBeInTheDocument();
    expect(await navigator.clipboard.readText()).toBe("K7M2QX9R");
    // approve and deny stay
    expect(screen.getByRole("button", { name: t("approvals.deny") })).toBeEnabled();
  });

  it("copes with a refused clipboard", async () => {
    fakePortal({
      "GET approvals": [v2()],
      "GET secrets/prod-key": { name: "PROD_KEY" },
      "POST approvals/ap-v2/reveal-code": { approvalId: "ap-v2", code: "K7M2QX9R", validUntil: "2026-01-02T10:05:00.000Z", summary: "x" },
    });
    const { user } = renderApp(<ApprovalsPage />);
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
    await user.click(await screen.findByRole("button", { name: t("approvals.showCode") }));
    await user.click(await screen.findByRole("button", { name: t("approvals.copyCode") }));
    expect(await screen.findByText(t("approvals.codeCopyFailed"))).toBeInTheDocument();
  });

  it("shows the failure when the code cannot be shown and no code", async () => {
    fakePortal({
      "GET approvals": [v2()],
      "GET secrets/prod-key": { name: "PROD_KEY" },
      "POST approvals/ap-v2/reveal-code": { status: 403, body: { error: "Fuer diese Anfrage gibt es keinen Code." } },
    });
    const { user } = renderApp(<ApprovalsPage />);
    await user.click(await screen.findByRole("button", { name: t("approvals.showCode") }));
    expect(await screen.findByText("Fuer diese Anfrage gibt es keinen Code.")).toBeInTheDocument();
    expect(screen.queryByTestId("approval-code")).toBeNull();
  });

  it("offers no code button for the portal mode, for a request that is not pending, or for the original flow", async () => {
    fakePortal({
      "GET approvals": [
        v2({ id: "a-portal", approvalMode: "portal", targetId: "t-portal" }),
        v2({ id: "a-used", state: "approved", targetId: "t-used" }),
        approval({ id: "a-v1", targetId: "t-v1" }),
      ],
      "GET secrets/t-portal": { name: "A" },
      "GET secrets/t-used": { name: "B" },
      "GET secrets/t-v1": { name: "C" },
    });
    renderApp(<ApprovalsPage />);
    expect(await screen.findAllByText(t("approvals.agentRequestTitle"))).toHaveLength(2);
    expect(screen.queryByRole("button", { name: t("approvals.showCode") })).toBeNull();
  });

  it("labels the other actions and asks for no entry when the target is a review or the team file", async () => {
    const portal = fakePortal({
      "GET approvals": [
        v2({ id: "a-rv", action: "confirm-review", targetId: "rv-1", snapshot: { review: "rv-1", secret: "s", stage: "production" } }),
        v2({ id: "a-sync", action: "sync-to-github", targetId: "github-sync", stage: null, targetIds: undefined, snapshot: { lines: 2, stages: ["production", "dev"] } }),
        v2({ id: "a-pull", action: "team-pull", targetId: "team-sync", snapshot: { remote: "abc" } }),
      ],
    });
    renderApp(<ApprovalsPage />);
    expect(await screen.findByText(t("approvals.actionConfirmReview"))).toBeInTheDocument();
    expect(screen.getByText(t("approvals.actionSyncToGitHub"))).toBeInTheDocument();
    expect(screen.getByText(t("approvals.actionTeamPull"))).toBeInTheDocument();
    expect(screen.getByText("production, dev")).toBeInTheDocument();
    expect(screen.getAllByText("-", { selector: "dd" }).length).toBeGreaterThanOrEqual(2);
    expect(portal.calls.filter((c) => c.method === "GET" && c.path !== "approvals")).toEqual([]);
  });
});
