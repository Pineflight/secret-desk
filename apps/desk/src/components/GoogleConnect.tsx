"use client";
import { useId, useState, type ReactNode } from "react";
import { Icon } from "@/components/Icons";
import { ConnectionCheckPanel } from "@/components/ConnectionCheck";
import { ConnectionResourcesPanel } from "@/components/ConnectionResources";
import { Button, Checkbox, FormFooter, Notice, SelectField, TextAreaField, TextField, inputClass } from "@/components/ui";
import { api } from "@/lib/api";
import { formatDate } from "@/lib/format";
import { useMutation } from "@/lib/hooks";
import { useT } from "@/lib/i18n";
import { useToast } from "@/lib/toast";
import { labelOf, type Connection } from "@/lib/connections-shared";

interface Link {
  authUrl: string;
  redirectUri: string;
}

/** Day (YYYY-MM-DD) `days` after `today`. */
function addDays(today: string, days: number): string {
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Connecting Google (SD-142): the owner enters the OAuth client, opens the consent link in their own browser, and pastes the address
 * of the page that did not load. The client secret goes to the server once (it is held there in memory) and is wiped from the form
 * at once; the pasted address is wiped after it is sent. Nothing is shown back.
 */
export function GoogleConnect({ c, footerHost, onChanged, onDone }: { c: Connection; footerHost?: HTMLElement | null; onChanged: () => void; onDone: () => void }) {
  const t = useT();
  const toast = useToast();
  const formId = useId();
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [preset, setPreset] = useState("7");
  const [remember, setRemember] = useState(Boolean(c.canRemember));
  const [link, setLink] = useState<Link | null>(null);
  const [pasted, setPasted] = useState("");
  const [connectedNow, setConnectedNow] = useState(false);
  const start = useMutation(async (body: unknown) => api<Link>("POST", "connections/google/oauth/start", body));
  const finish = useMutation(async (body: unknown) => api<Connection>("POST", "connections/google/oauth/finish", body));
  const name = labelOf(c);
  const today = new Date().toISOString().slice(0, 10);
  const never = preset === "never";
  const expires = never ? "" : addDays(today, Number(preset));
  const place = (node: ReactNode) => <FormFooter host={footerHost}>{node}</FormFooter>;

  const createLink = async () => {
    const secret = clientSecret;
    setClientSecret("");
    const out = await start.run({ clientId: clientId.trim(), clientSecret: secret });
    if (out) setLink(out);
  };
  const connect = async () => {
    const text = pasted;
    setPasted("");
    if (await finish.run({ pasted: text, ...(remember ? { remember: true } : {}), ...(never ? { neverExpires: true } : { expires }) })) {
      toast.success(t(remember ? "connections.connectedVault" : "connections.connectedSession", { name }));
      onChanged();
      setConnectedNow(true);
    }
  };
  const restart = async () => {
    await api("POST", "connections/google/oauth/cancel", {}).catch(() => undefined);
    setLink(null);
    setPasted("");
  };

  if (connectedNow) {
    return (
      <div className="space-y-4 text-sm">
        <Notice tone="success">{t("params.conn.afterConnect")}</Notice>
        <ConnectionCheckPanel id={c.id} name={name} {...(c.vendor ? { cardId: c.vendor } : {})} onResult={() => undefined} />
        <ConnectionResourcesPanel id={c.id} />
        {place(<div className="flex justify-end"><Button variant="primary" onClick={onDone}>{t("params.conn.done")}</Button></div>)}
      </div>
    );
  }
  return (
    <div className="space-y-5 text-sm">
      <p className="text-muted">{t("google.intro")}</p>
      {c.steps.length > 0 ? <ol className="list-decimal space-y-1 pl-5 text-muted">{c.steps.map((s, i) => <li key={i}>{s}</li>)}</ol> : null}
      {c.permissions.length > 0 ? <ul className="flex flex-wrap gap-1.5">{c.permissions.map((p) => <li key={p} className="rounded-full bg-page px-2.5 py-0.5 text-xs text-muted">{p}</li>)}</ul> : null}
      {link === null ? (
        <form id={formId} onSubmit={(e) => { e.preventDefault(); void createLink(); }} className="space-y-3 border-t border-line pt-5">
          <h4 className="font-medium">{t("google.step1")}</h4>
          <TextField label={t("google.clientId")} hint={t("google.clientIdHint")} value={clientId} onChange={(e) => setClientId(e.target.value)} autoComplete="off" spellCheck={false} className="font-mono" />
          <TextField label={t("google.clientSecret")} hint={t("google.clientSecretHint")} type="password" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} autoComplete="off" spellCheck={false} className="font-mono" />
          <SelectField label={t("google.expiry")} hint={t("google.expiryHint")} value={preset} onChange={(e) => setPreset(e.target.value)}>
            {[7, 30, 90, 180].map((d) => <option key={d} value={d}>{t("connections.days", { count: d })}</option>)}
            <option value="never">{t("connections.neverExpires")}</option>
          </SelectField>
          <p className="text-xs text-muted">{never ? t("connections.noExpiryNotRecommended") : t("connections.validUntilShort", { date: formatDate(expires) })}</p>
          {c.canRemember ? (
            <div>
              <Checkbox checked={remember} onChange={setRemember}>{t("connections.remember")}</Checkbox>
              <p className="ml-8 mt-1 text-xs text-muted">{t("connections.rememberHint")}</p>
            </div>
          ) : null}
          {start.error ? <Notice tone="danger">{start.error.message}</Notice> : null}
          {place(<Button type="submit" form={formId} variant="primary" loading={start.pending} disabled={!clientId.trim() || !clientSecret}>{t("google.createLink")}</Button>)}
        </form>
      ) : (
        <form id={formId} onSubmit={(e) => { e.preventDefault(); void connect(); }} className="space-y-3 border-t border-line pt-5">
          <h4 className="font-medium">{t("google.step2")}</h4>
          <a href={link.authUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium text-primary underline">{t("google.openLink")}<Icon name="external" className="h-3.5 w-3.5" /></a>
          <label className="block text-xs text-muted" htmlFor={`${formId}-link`}>{t("google.linkLabel")}</label>
          <input id={`${formId}-link`} readOnly value={link.authUrl} onFocus={(e) => e.currentTarget.select()} className={`${inputClass} font-mono text-xs`} />
          <p className="text-xs text-muted">{t("google.linkValid")}</p>
          <h4 className="pt-2 font-medium">{t("google.step3")}</h4>
          <p className="text-muted">{t("google.afterSignIn", { redirect: link.redirectUri })}</p>
          <TextAreaField label={t("google.pasteLabel")} rows={3} value={pasted} onChange={(e) => setPasted(e.target.value)} autoComplete="off" spellCheck={false} />
          {finish.error ? <Notice tone="danger">{finish.error.message}</Notice> : null}
          {place(
            <div className="flex flex-wrap justify-end gap-2">
              <Button onClick={() => void restart()}>{t("google.restart")}</Button>
              <Button type="submit" form={formId} variant="primary" loading={finish.pending} disabled={!pasted.trim()}>{t("google.connect")}</Button>
            </div>,
          )}
        </form>
      )}
    </div>
  );
}
