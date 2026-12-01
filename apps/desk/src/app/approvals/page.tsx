"use client";
import Link from "next/link";
import { useState } from "react";
import { useSearchParams } from "next/navigation";
import type { Approval, SecretView, VariableView } from "@secret-desk/runtime";
import { Icon } from "@/components/Icons";
import { Badge, Button, Card, EmptyState, ErrorState, ListSkeleton, Notice, PageHeader } from "@/components/ui";
import { api, enc } from "@/lib/api";
import { formatDateTime, matchesQuery } from "@/lib/format";
import { useMutation, useQuery } from "@/lib/hooks";
import { approvalStateInfo } from "@/lib/status";
import { truncate } from "@/lib/tags";
import { useToast } from "@/lib/toast";
import { useT } from "@/lib/i18n";

const ACTION_KEYS: Record<string, string> = {
  issue: "approvals.actionIssue",
  "apply-variable": "approvals.actionApplyVariable",
  renew: "approvals.actionRenew",
  "confirm-review": "approvals.actionConfirmReview",
  "write-targets": "approvals.actionWriteTargets",
  revoke: "approvals.actionRevoke",
  "sync-to-github": "approvals.actionSyncToGitHub",
  "team-pull": "approvals.actionTeamPull",
  "team-push": "approvals.actionTeamPush",
};
/** The portal route that loads the entry an approval is about (secrets and variables only; the other actions name a review or the team file). */
const TARGET_ROUTE: Record<string, string> = { issue: "secrets", renew: "secrets", "apply-variable": "variables" };

/** What the human sees after "show code": the one-time code of an approval of agent actions v2. */
interface RevealedCode {
  approvalId: string;
  code: string;
  validUntil: string;
  summary: string;
}

export default function ApprovalsPage() {
  const t = useT();
  const q = (useSearchParams().get("q") ?? "").trim();
  const list = useQuery<Approval[]>("approvals", () => api<Approval[]>("GET", "approvals"), { refreshMs: 10000 });
  const rows = (list.data ?? []).filter((a) => matchesQuery(q, a.targetId, a.requestedBy, a.reason, ACTION_KEYS[a.action] ? t(ACTION_KEYS[a.action]!) : undefined));
  return (
    <>
      <PageHeader title={t("approvals.title")} subtitle={t("approvals.subtitle")} />
      {list.error ? <ErrorState error={list.error} onRetry={list.reload} /> : null}
      {list.loading && !list.data ? <ListSkeleton /> : null}
      {list.data && rows.length === 0 ? <EmptyState title={t("approvals.emptyTitle")} icon="inbox">{t("approvals.emptyText")}</EmptyState> : null}
      <div className="space-y-3">{rows.map((a) => <ApprovalCard key={a.id} a={a} onChanged={list.reload} />)}</div>
    </>
  );
}

/**
 * An approval of agent actions v2: what the agent wants to do (summary, stage, targets, deadline) and, in code mode, the button that shows
 * the one-time code. The code is fetched on demand (a new one each time), kept only in this component and never put in the address or the list.
 */
function AgentRequest({ a }: { a: Approval }) {
  const t = useT();
  const toast = useToast();
  const [shown, setShown] = useState<RevealedCode | null>(null);
  const reveal = useMutation(async () => api<RevealedCode>("POST", `approvals/${enc(a.id)}/reveal-code`, {}));
  const show = async () => {
    const r = await reveal.run();
    if (r) setShown(r);
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(shown!.code);
      toast.success(t("approvals.codeCopied"));
    } catch {
      toast.error(t("approvals.codeCopyFailed"));
    }
  };
  return (
    <div className="mt-3 rounded-xl border border-line p-3 text-sm">
      <p className="font-medium">{t("approvals.agentRequestTitle")}</p>
      <p className="mt-1">{a.summary}</p>
      <dl className="mt-2 grid gap-x-4 gap-y-1 sm:grid-cols-[max-content_1fr]">
        <dt className="text-muted-text">{t("approvals.stage")}</dt>
        <dd className="font-mono">{a.stage ?? "-"}</dd>
        <dt className="text-muted-text">{t("approvals.targets")}</dt>
        <dd className="break-words font-mono">{(a.targetIds ?? []).join(", ") || "-"}</dd>
        <dt className="text-muted-text">{t("approvals.expires")}</dt>
        <dd>{formatDateTime(a.expiresAt)}</dd>
      </dl>
      {a.state === "pending" && a.approvalMode === "code" ? (
        <div className="mt-3">
          <Button loading={reveal.pending} onClick={() => void show()}><Icon name="eye" />{t("approvals.showCode")}</Button>
          {reveal.error ? <div className="mt-2"><Notice tone="danger">{reveal.error.message}</Notice></div> : null}
          {shown ? (
            <div className="mt-3 space-y-2">
              <div className="flex flex-wrap items-center gap-3">
                <code className="rounded-lg bg-muted px-3 py-2 font-mono text-lg tracking-widest" data-testid="approval-code">{shown.code}</code>
                <Button onClick={() => void copy()}><Icon name="link" />{t("approvals.copyCode")}</Button>
              </div>
              <p className="text-muted-text">{t("approvals.codeValidUntil", { date: formatDateTime(shown.validUntil) })}</p>
              <Notice tone="warn">{t("approvals.codeNote")}</Notice>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ApprovalCard({ a, onChanged }: { a: Approval; onChanged: () => void }) {
  const t = useT();
  const toast = useToast();
  const decide = useMutation(async (d: "approve" | "deny") => api<Approval>("POST", `approvals/${enc(a.id)}/${d}`));
  const act = async (d: "approve" | "deny") => {
    const r = await decide.run(d);
    if (!r) return;
    toast.success(d === "approve" ? t("approvals.approved") : t("approvals.denied"));
    onChanged();
  };
  const route = TARGET_ROUTE[a.action];
  const target = useQuery<SecretView | VariableView>(route ? `approval-target:${a.action}:${a.targetId}` : null, () => api<SecretView | VariableView>("GET", `${route}/${enc(a.targetId)}`));
  const state = approvalStateInfo(a.state);
  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="font-medium">{ACTION_KEYS[a.action] ? t(ACTION_KEYS[a.action]!) : a.action}</p>
          <p className="text-sm text-muted-text">{t("approvals.target")} <span className="font-mono text-ink">{a.targetId}</span> · {t("approvals.requestedByUnverified", { user: a.requestedBy, date: formatDateTime(a.createdAt) })}</p>
        </div>
        <Badge info={state} />
      </div>
      {target.data?.description ? <p className="mt-2 text-sm text-muted-text" title={target.data.description}>{target.data.name}: {truncate(target.data.description, 160)}</p> : null}
      {a.summary ? <AgentRequest a={a} /> : null}
      {a.snapshot ? (
        <div className="mt-3 rounded-xl border border-line bg-muted p-3 text-sm">
          <p className="font-medium">{t("approvals.snapshotTitle")}</p>
          <dl className="mt-2 grid gap-x-4 gap-y-1 sm:grid-cols-[max-content_1fr]">
            {Object.entries(a.snapshot).map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="text-muted-text">{t(`approvals.snapshot.${k}`)}</dt>
                <dd className="break-words font-mono">{Array.isArray(v) ? v.join(", ") : v === null ? "-" : String(v)}</dd>
              </div>
            ))}
          </dl>
        </div>
      ) : null}
      {a.state === "stale" ? <div className="mt-3"><Notice tone="warn">{t("approvals.stale")}</Notice></div> : null}
      {a.reason ? <p className="mt-2 text-sm">{t("approvals.reason", { reason: a.reason })}</p> : null}
      {a.result ? <p className="mt-2 text-sm text-muted-text">{t("approvals.result", { result: a.result })}</p> : null}
      {decide.error ? <div className="mt-3"><Notice tone="danger">{decide.error.message}</Notice></div> : null}
      {a.state === "pending" ? (
        <div className="mt-4 flex gap-2">
          <Button variant="primary" loading={decide.pending} onClick={() => void act("approve")}><Icon name="check" />{t("approvals.approve")}</Button>
          <Button onClick={() => void act("deny")} disabled={decide.pending}>{t("approvals.deny")}</Button>
        </div>
      ) : null}
      {a.state === "approved" && a.action === "issue" ? <p className="mt-3 text-sm"><Link href="/reviews" className="font-medium text-primary underline">{t("approvals.toReview")}</Link></p> : null}
    </Card>
  );
}
