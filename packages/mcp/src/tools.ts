import { z } from "zod";
import type { DeskClient, RequestMeta } from "./client.js";
import { envExportTool } from "./env-export.js";

/** Id einer konfigurierten Stage (siehe desk_list_stages). Gueltigkeit prueft das Inventar. */
const StageEnum = z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/);
const PlaceInput = z.object({
  repo: z.string(),
  scope: z.enum(["repository", "environment", "organization"]),
  environment: z.string().optional(),
  name: z.string().optional(),
});

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: z.ZodRawShape;
  run: (client: DeskClient, input: Record<string, unknown>) => Promise<unknown>;
}

const qs = (o: Record<string, unknown>): string => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null) p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
};

const PENDING_RULE =
  'If the answer is status "pending-approval", nothing has happened yet: show the summary to the user in chat, ask, and only after the user agrees call desk_execute_approval with the one-time code the user gives you (never invent, guess or reuse a code).';
const HUMAN_RULE = 'If a run or answer is "waiting-human" (sign-in, 2FA, paste-in), report it to the user and wait; do not retry or loop.';
const NO_VALUE_RULE = "Never ask for, accept or pass a secret value; no tool returns one.";

/**
 * Werkzeuge fuer KI-Agenten. Keines liefert oder verlangt je einen geheimen Wert:
 * Agenten pflegen Metadaten, fragen Status ab und stellen Anfragen, die ein Mensch freigibt.
 */
const BASE_TOOLS: ToolDef[] = [
  {
    name: "desk_overview",
    description: "Uebersicht aller Secrets nach Stage und Status, dazu die dringendsten Eintraege (abgelaufen, bald faellig, fehlend).",
    inputSchema: {},
    run: (c) => c.request("GET", "/overview"),
  },
  {
    name: "desk_list_stages",
    description: "Die konfigurierten Stages: id, Anzeigename, Art (dev lokal, test Sandbox, live Produktionsgrad, shared passt zu allen), GitHub-Environment und Nutzung. Nur lesen: Stages aendert ein Mensch im Portal unter Einstellungen.",
    inputSchema: {},
    run: (c) => c.request("GET", "/stages"),
  },
  {
    name: "desk_compare_stages",
    description:
      "Vergleicht Secrets und Variablen ueber alle Stages (dev, staging, production, eigene): welche Namen sind je Repository und Stage erwartet (Inventar) und, mit live=true, tatsaechlich in GitHub vorhanden. Zellzustaende: ok, missing (erwartet, fehlt), unexpected (nur in GitHub), different (Variable: Wert weicht ab), unknown (nicht live geprueft), error (Ziel nicht lesbar), needed (Workflow braucht den Namen), not-expected, not-applicable. Jede Zeile hat parity consistent oder gap (fehlt in welcher der verglichenen Stages, Standard: Art test und live). Nur lesen, nie Werte; live liest GitHub (Rate-Limit beachten). Optionen: compare = Stage-Ids fuer die Paritaet, kinds = secret und/oder variable, repo, normalize = Stage-Woerter im Namen weglassen (SUPABASE_STAGING_URL und SUPABASE_PRODUCTION_URL zusammenfuehren). all_repos (mit live) nimmt alle Repositories der Organisation auf, auch ohne Inventar-Eintrag (nur in GitHub = unexpected); workflows wertet .github/workflows aus (lokal verknuepfter Ordner, sonst Contents-API mit Token-Recht Contents: Read): Zellzustand needed = ein Workflow braucht den Namen, er fehlt im Inventar und in GitHub. Die Antwort nennt auch repos (inklusive Hinweise und umbenannte Repositories).",
    inputSchema: { live: z.boolean().optional(), compare: z.array(StageEnum).optional(), kinds: z.array(z.enum(["secret", "variable"])).optional(), repo: z.string().optional(), normalize: z.boolean().optional(), all_repos: z.boolean().optional(), workflows: z.boolean().optional() },
    run: (c, i) => {
      const { live, compare, kinds, repo, normalize, all_repos, workflows } = i as { live?: boolean; compare?: string[]; kinds?: string[]; repo?: string; normalize?: boolean; all_repos?: boolean; workflows?: boolean };
      return c.request("GET", `/compare${qs({ live: live ? 1 : undefined, compare: compare?.length ? compare.join(",") : undefined, kinds: kinds?.length ? kinds.join(",") : undefined, repo, normalize: normalize ? 1 : undefined, all: all_repos ? 1 : undefined, workflows: workflows ? 1 : undefined })}`);
    },
  },
  {
    name: "desk_list_secrets",
    description: "Listet Secrets (nur Metadaten, nie Werte). Filter: stage (Id einer konfigurierten Stage, siehe desk_list_stages), repo, product, status (ok, soon, due, expired, no-date, unknown), provider, q (Freitext in Name, Beschreibung, Schlagworten, Verantwortlichem), tag.",
    inputSchema: { stage: StageEnum.optional(), repo: z.string().optional(), product: z.string().optional(), status: z.string().optional(), provider: z.string().optional(), q: z.string().optional(), tag: z.string().optional() },
    run: (c, i) => c.request("GET", `/secrets${qs(i)}`),
  },
  {
    name: "desk_get_secret",
    description: "Ein Secret mit Ziel-Orten, Ablauf, Anbieter und Anleitung (falls manuell).",
    inputSchema: { id: z.string() },
    run: (c, i) => c.request("GET", `/secrets/${encodeURIComponent(String(i.id))}`),
  },
  {
    name: "desk_add_secret",
    description:
      "Legt einen neuen Eintrag im Inventar an (nur Metadaten). id in kleinbuchstaben-mit-bindestrich, name als GROSSBUCHSTABEN_MIT_UNTERSTRICH, stage (Id aus desk_list_stages). Ausser Stages der Art dev braucht jeder Eintrag mindestens ein Ziel in places (repo, scope repository|environment; bei environment kann der Name fehlen, dann gilt die Environment der Stage). provider ist die Id eines Anbieters (siehe desk_list_providers), sonst manual. Der Wert selbst wird nie angegeben.",
    inputSchema: {
      id: z.string(),
      name: z.string(),
      service: z.string(),
      stage: StageEnum,
      provider: z.string().optional(),
      params: z.record(z.string(), z.unknown()).optional(),
      expiry: z.enum(["none", "possible", "required", "unknown"]).optional(),
      ttlDays: z.number().int().positive().optional(),
      product: z.string().optional(),
      notes: z.string().optional(),
      description: z.string().max(500).optional(),
      owner: z.string().optional(),
      link: z.string().url().optional(),
      tags: z.array(z.string()).optional(),
      places: z.array(PlaceInput).optional(),
    },
    run: (c, i) => c.request("POST", "/secrets", i),
  },
  {
    name: "desk_update_secret",
    description: "Aendert beschreibende Metadaten eines Eintrags (title, description = wofuer und wo genutzt, owner, link, tags, notes, product). Stage, Ziele, Anbieter, Parameter, Ablauf und Pruefstempel aendert nur ein Mensch im Portal; der Server lehnt andere Felder ab. Keine Werte.",
    inputSchema: { id: z.string(), notes: z.string().optional(), title: z.string().optional(), description: z.string().max(500).optional(), owner: z.string().optional(), link: z.string().url().optional(), tags: z.array(z.string()).optional(), product: z.string().optional() },
    run: (c, i) => {
      const { id, ...patch } = i;
      return c.request("PATCH", `/secrets/${encodeURIComponent(String(id))}`, patch);
    },
  },
  {
    name: "desk_list_providers",
    description: "Anbieter-Module: id, ob automatisch oder manuell, welche Verbindung sie brauchen, Anleitung fuer manuelle.",
    inputSchema: {},
    run: (c) => c.request("GET", "/providers"),
  },
  {
    name: "desk_list_connections",
    description: "Welche Anbieter-Verbindungen hergestellt sind (nur ja/nein und Quelle, keine Tokens).",
    inputSchema: {},
    run: (c) => c.request("GET", "/connections"),
  },
  {
    name: "desk_add_provider",
    description: "Fuegt einen Anbieter ohne API hinzu: nur Anzeigename, Adresse der Seite, wo der Mensch den Token anlegt, und Schritte als Anleitung.",
    inputSchema: { id: z.string(), label: z.string(), url: z.string().url(), steps: z.array(z.string()).optional() },
    run: (c, i) => c.request("POST", "/providers", i),
  },
  {
    name: "desk_add_env_template",
    description:
      "Legt eine .env-Vorlage fuer ein Repo und eine Stage an. Je Eintrag: key und from = { type: default, value } | { type: generate, kind: hex|base64|base64url|uuid|vapid-public|vapid-private, bytes, prefix, pair } | { type: issue, secret: <id> } | { type: prompt, hint, optional } | { type: ref, template: <id>, key } | { type: command, command: supabase-status, key, optional }. Defaults nur fuer Nicht-Geheimes wie URLs.",
    inputSchema: {
      id: z.string(),
      repo: z.string(),
      stage: StageEnum.optional(),
      file: z.string().optional(),
      entries: z.array(z.object({ key: z.string(), description: z.string().optional(), from: z.record(z.string(), z.unknown()) })).min(1),
    },
    run: (c, i) => c.request("POST", "/env-templates", i),
  },
  {
    name: "desk_add_env_entry",
    description: "Haengt einen Eintrag an eine bestehende .env-Vorlage.",
    inputSchema: { template: z.string(), key: z.string(), description: z.string().optional(), from: z.record(z.string(), z.unknown()) },
    run: (c, i) => {
      const { template, ...entry } = i;
      return c.request("POST", `/env-templates/${encodeURIComponent(String(template))}/entries`, entry);
    },
  },
  {
    name: "desk_request_renewal",
    description:
      "Bittet darum, einen neuen Wert fuer ein Secret beim Anbieter zu erzeugen. dryRun zeigt nur den Plan. Es wird NIE sofort in GitHub geschrieben: Der neue Wert wird erzeugt und geprueft (Pruefbericht), ein Mensch bestaetigt ihn im Portal (Reiter Pruefen), erst dann wird geschrieben und der alte widerrufen. In staging und production erzeugt die Anfrage zuerst eine Freigabe, die ein Mensch erteilt. Danach mit desk_get_approval und desk_list_reviews nachsehen.",
    inputSchema: { secretId: z.string(), reason: z.string().optional(), dryRun: z.boolean().optional() },
    run: (c, i) => c.request("POST", "/renewal-requests", i),
  },
  {
    name: "desk_list_reviews",
    description: "Offene Pruefungen: neu erzeugte Werte, die auf die Bestaetigung eines Menschen warten, mit Pruefbericht (Befunde, Pruefpunkte, Fingerabdruck). Keine Werte.",
    inputSchema: {},
    run: (c) => c.request("GET", "/reviews"),
  },
  {
    name: "desk_list_evidence",
    description: "Frueher erstellte Pruefberichte eines Secrets (Befunde, Bestaetigung, Anlagen). Keine Werte.",
    inputSchema: { secretId: z.string() },
    run: (c, i) => c.request("GET", `/evidence/${encodeURIComponent(String(i.secretId))}`),
  },
  {
    name: "desk_list_variables",
    description: "Listet GitHub-Actions-Variablen (vars.*) mit Sollwert aus dem Inventar. Variablen sind Konfiguration, kein Geheimnis. Filter: stage, repo, product.",
    inputSchema: { stage: StageEnum.optional(), repo: z.string().optional(), product: z.string().optional(), q: z.string().optional(), tag: z.string().optional() },
    run: (c, i) => c.request("GET", `/variables${qs(i)}`),
  },
  {
    name: "desk_variable_status",
    description: "Soll gegen Ist einer Variable live in GitHub: in-sync, different, missing, unknown-expected, unreachable je Ziel.",
    inputSchema: { id: z.string() },
    run: (c, i) => c.request("GET", `/variables/${encodeURIComponent(String(i.id))}/status`),
  },
  {
    name: "desk_add_variable",
    description:
      "Legt eine Variable im Inventar an (id kleinbuchstaben-mit-bindestrich, name GROSSBUCHSTABEN, stage, mindestens ein Ziel in places). value ist der Sollwert, oder weglassen, wenn er noch unbekannt ist. NIE ein Geheimnis als Variable: Werte, die wie Schluessel aussehen, werden abgelehnt. Setzt noch nichts in GitHub.",
    inputSchema: { id: z.string(), name: z.string(), stage: StageEnum, value: z.string().optional(), description: z.string().max(500).optional(), owner: z.string().optional(), link: z.string().url().optional(), tags: z.array(z.string()).optional(), product: z.string().optional(), places: z.array(PlaceInput).min(1) },
    run: (c, i) => c.request("POST", "/variables", i),
  },
  {
    name: "desk_set_variable_value",
    description: "Aendert den Sollwert einer Variable im Inventar. Setzt noch nichts in GitHub (dafuer desk_apply_variable).",
    inputSchema: { id: z.string(), value: z.string() },
    run: (c, i) => c.request("PATCH", `/variables/${encodeURIComponent(String(i.id))}`, { value: i.value }),
  },
  {
    name: "desk_update_variable_meta",
    description: "Aendert Beschreibung, Verantwortlichen, Link und Schlagworte einer Variable im Inventar. Der Sollwert bleibt (dafuer desk_set_variable_value).",
    inputSchema: { id: z.string(), description: z.string().max(500).optional(), owner: z.string().optional(), link: z.string().url().optional(), tags: z.array(z.string()).optional() },
    run: (c, i) => {
      const { id, ...patch } = i;
      return c.request("PATCH", `/variables/${encodeURIComponent(String(id))}`, patch);
    },
  },
  {
    name: "desk_apply_variable",
    description: `Sets the target value of a variable in GitHub. The portal policy decides: in a direct stage (dev, test, shared) it happens at once; in staging or production the answer is status "pending-approval". ${PENDING_RULE} Variables are configuration, never secrets.`,
    inputSchema: { id: z.string(), reason: z.string().optional() },
    run: (c, i) => c.request("POST", `/variables/${encodeURIComponent(String(i.id))}/apply`, { reason: i.reason }),
  },
  {
    name: "desk_get_approval",
    description: "Status einer Freigabe-Anfrage (pending, approved, denied, failed).",
    inputSchema: { id: z.string() },
    run: (c, i) => c.request("GET", `/approvals/${encodeURIComponent(String(i.id))}`),
  },
  {
    name: "desk_export_dev_env",
    description:
      "Erzeugt die .env fuer die lokale Entwicklung eines Repos (nur Stages der Art dev). Schreibt die Datei in den angegebenen Pfad (muss in einem freigegebenen Ordner liegen und .env oder .env.* heissen; bestehende Dateien werden nie ueberschrieben), Modus 600. Antwort enthaelt nur Pfad, Schluessel und Herkunft, nie Werte. Lies die Datei danach nicht aus. Fehlen Eingaben (prompt-Eintraege), meldet das Werkzeug needs-input: Die muss ein Mensch im Portal oder in der CLI eintragen.",
    inputSchema: { repo: z.string(), template: z.string().optional(), path: z.string() },
    run: (c, i) => c.request("POST", "/env-export", i),
  },
  {
    name: "desk_env_export",
    description:
      "Exportiert die Umgebungsdatei (.env oder JSON) eines Repos fuer eine Stage: Variablen mit Wert, mit include=all auch Dev-Secrets, fuer die secret-desk einen Dev-Wert kennt (Standardwert, erzeugter oder aus einer Variable). Fehlende Werte stehen als Kommentarzeile `# NAME= (missing: Grund)`. Nur Stages aus policy.agentStages (heute dev); Secret-Werte anderer Stages gibt es nie. Werte kommen nie zurueck: ohne `out` nur Namen und fehlende Eintraege (Vorschau), mit `out` (relativer Pfad im Arbeitsordner, Name .env oder .env.*) wird die Datei dort mit Modus 600 geschrieben und nur Pfad, Namen und fehlende Eintraege kommen zurueck; nie ueberschreiben, nie in eine von Git verfolgte Datei. Lies die Datei danach nicht aus.",
    inputSchema: {
      repo: z.string(),
      stage: StageEnum.optional(),
      format: z.enum(["dotenv", "json"]).optional(),
      include: z.enum(["variables", "all"]).optional(),
      out: z.string().optional(),
    },
    run: (c, i) => envExportTool(c, i),
  },
  {
    name: "desk_team_export",
    description: "Team-Konfiguration (Inventar-Struktur und Dev-Vorlagen, ohne Werte) als YAML, zum Weitergeben an neue Teammitglieder.",
    inputSchema: {},
    run: (c) => c.request("GET", "/team-export"),
  },
];

const reasonField = z.string().max(500).optional().describe("Short reason for the audit trail.");

const NEW_TOOLS: ToolDef[] = [
  {
    name: "desk_agent_policy",
    description: "Describes what this agent may do right now: the stages it works on directly, which actions need a user approval, the approval mode, the token scope and whether agent actions are switched off. Read-only. Call it before planning a flow.",
    inputSchema: {},
    run: (c) => c.request("GET", "/policy"),
  },
  {
    name: "desk_audit_log",
    description: "Reads the portal's audit log of agent actions (time, tool, agent, item key, stage, targets, outcome; never values). Optional filter by item key.",
    inputSchema: { itemKey: z.string().max(100).optional().describe("Only entries of this item key."), limit: z.number().int().min(1).max(500).optional() },
    run: (c, i) => c.request("GET", `/audit${qs({ item: i.itemKey, limit: i.limit })}`),
  },
  {
    name: "desk_list_approvals",
    description: "Lists the pending approvals that this agent asked for (summary, stage, targets, expiry; no code). Use it to find an approvalId again.",
    inputSchema: {},
    run: (c) => c.request("GET", "/approvals"),
  },
  {
    name: "desk_execute_approval",
    description: `Runs an action that a user approved. Pass the approvalId from a pending-approval answer and the one-time code the USER gave you in chat (portal mode: no code needed once the user decided in the portal). ${NO_VALUE_RULE} Never invent, guess or reuse a code; a code works once, three wrong tries deny the approval. If the portal says the approval is stale, start the action again.`,
    inputSchema: { approvalId: z.string(), code: z.string().max(32).optional() },
    run: (c, i) => c.request("POST", `/approvals/${encodeURIComponent(String(i.approvalId))}/execute`, i.code === undefined ? {} : { code: i.code }),
  },
  {
    name: "desk_plan_run",
    description: `Plans a renewal run for a secret without starting it: which provider and recipe, which steps, whether a human will be needed (sign-in, 2FA, paste-in) and where the new value would be written. Read-only effect. ${NO_VALUE_RULE}`,
    inputSchema: { secretId: z.string() },
    run: (c, i) => c.request("POST", "/runs/plan", { secretId: i.secretId }),
  },
  {
    name: "desk_start_run",
    description: `Starts the renewal run of a secret (a browser recipe runs in the background). The new value is created and checked, then waits for review: desk_confirm_review writes it. ${PENDING_RULE} ${HUMAN_RULE} Poll desk_run_status. Only one run at a time (HTTP 409 run-in-progress). ${NO_VALUE_RULE}`,
    inputSchema: { secretId: z.string(), reason: reasonField },
    run: (c, i) => c.request("POST", "/runs", { secretId: i.secretId, reason: i.reason }),
  },
  {
    name: "desk_run_status",
    description: `State of the run of a secret: running, waiting-human (with reason sign-in, 2fa or paste-in), awaiting-review, failed, done. A run that failed at a recipe step also returns pageOutline: a value-free outline of the page (no input values) to see why a selector did not match. ${HUMAN_RULE} Poll with pauses, not in a tight loop.`,
    inputSchema: { secretId: z.string() },
    run: (c, i) => c.request("GET", `/runs/${encodeURIComponent(String(i.secretId))}`),
  },
  {
    name: "desk_cancel_run",
    description: "Cancels the run of a secret. Only the agent that started the run may cancel it.",
    inputSchema: { secretId: z.string() },
    run: (c, i) => c.request("POST", `/runs/${encodeURIComponent(String(i.secretId))}/cancel`, {}),
  },
  {
    name: "desk_confirm_review",
    description: `Confirms a review of a new value and writes it to the targets: tick every checklist item that the report really shows (ticks = the item ids from desk_list_reviews), never tick what is not in the report. In production this needs a user approval. ${PENDING_RULE} A separate confirmer may be required: then another agent than the one that started the run must confirm. ${NO_VALUE_RULE}`,
    inputSchema: { reviewId: z.string(), ticks: z.array(z.string()).min(1), note: z.string().max(500).optional() },
    run: (c, i) => c.request("POST", `/reviews/${encodeURIComponent(String(i.reviewId))}/confirm`, { ticks: i.ticks, ...(i.note === undefined ? {} : { note: i.note }) }),
  },
  {
    name: "desk_reject_review",
    description: "Rejects a review: the new value is discarded and nothing is written. Give a note that says why. In production this needs a user approval; show the summary to the user, ask, then call desk_execute_approval with the code the user gives you.",
    inputSchema: { reviewId: z.string(), note: z.string().max(500).optional() },
    run: (c, i) => c.request("POST", `/reviews/${encodeURIComponent(String(i.reviewId))}/reject`, i.note === undefined ? {} : { note: i.note }),
  },
  {
    name: "desk_write_targets",
    description: `Writes the confirmed new value of a review to its targets (GitHub, vault). Confirming a review already does this; use this tool to repeat a failed write. In production this needs a user approval. ${PENDING_RULE}`,
    inputSchema: { reviewId: z.string(), ticks: z.array(z.string()).optional(), note: z.string().max(500).optional() },
    run: (c, i) => {
      const body = { ...(i.ticks === undefined ? {} : { ticks: i.ticks }), ...(i.note === undefined ? {} : { note: i.note }) };
      return c.request("POST", `/reviews/${encodeURIComponent(String(i.reviewId))}/write-targets`, Object.keys(body).length ? body : undefined);
    },
  },
  {
    name: "desk_renew",
    description: `Renews a secret in one call: plan, run and (per policy) review for providers that need no human. Prefer desk_plan_run and desk_start_run when you want to see the steps. ${PENDING_RULE} ${HUMAN_RULE} ${NO_VALUE_RULE}`,
    inputSchema: { secretId: z.string(), reason: reasonField },
    run: (c, i) => c.request("POST", `/secrets/${encodeURIComponent(String(i.secretId))}/renew`, { reason: i.reason }),
  },
  {
    name: "desk_revoke",
    description: `Revokes the old value of a secret after the review of its replacement was confirmed. Needs a user approval in EVERY stage. ${PENDING_RULE} Revoking cannot be undone.`,
    inputSchema: { secretId: z.string(), reviewId: z.string() },
    run: (c, i) => c.request("POST", `/secrets/${encodeURIComponent(String(i.secretId))}/revoke`, { reviewId: i.reviewId }),
  },
  {
    name: "desk_sync_to_github",
    description: `Synchronizes inventory targets to GitHub (secrets that already have a value in the portal, and variables). dryRun defaults to true: first call it to see the plan (lines per repo and key), show it to the user, then call again with dryRun=false. Non-dry runs in production need a user approval. ${PENDING_RULE} ${NO_VALUE_RULE}`,
    inputSchema: { dryRun: z.boolean().optional(), repo: z.string().optional(), keys: z.array(z.string()).optional() },
    run: (c, i) => c.request("POST", "/sync", { dryRun: i.dryRun ?? true, ...(i.repo === undefined ? {} : { repo: i.repo }), ...(i.keys === undefined ? {} : { keys: i.keys }) }),
  },
  {
    name: "desk_team_pull",
    description: `Pulls the team configuration (inventory structure, no values) into the portal. resolution: "merge" (the default) adds what the team file has and keeps local entries. Needs a user approval when a production stage holds entries. ${PENDING_RULE}`,
    inputSchema: { resolution: z.enum(["merge"]).optional() },
    run: (c, i) => c.request("POST", "/team/pull", i.resolution === undefined ? {} : { resolution: i.resolution }),
  },
  {
    name: "desk_team_push",
    description: `Pushes the team configuration (inventory structure, no values) to the team file. Needs a user approval when a production stage holds entries. ${PENDING_RULE}`,
    inputSchema: {},
    run: (c) => c.request("POST", "/team/push", {}),
  },
  {
    name: "desk_get_evidence",
    description: "One earlier review report of a secret (findings, checklist, confirmation, attachments). Metadata only, never a value. List the reports with desk_list_evidence.",
    inputSchema: { secretId: z.string(), reportId: z.string() },
    run: (c, i) => c.request("GET", `/evidence/${encodeURIComponent(String(i.secretId))}/${encodeURIComponent(String(i.reportId))}`),
  },
];

const itemKeyField = z.string().max(100).optional().describe("Item key of your task tracker this work belongs to (audit trail), for example SD-129.");
/** Read-only new tools: no audit context to send. */
const READ_ONLY = new Set(["desk_agent_policy", "desk_audit_log", "desk_list_approvals", "desk_run_status", "desk_get_evidence"]);

/** Tools whose input legitimately carries a non-secret `value` (variables are configuration, the server guards them). */
const VALUE_ALLOWED = new Set(["desk_set_variable_value", "desk_add_variable"]);
/** Existing tools that change state and therefore take itemKey/reason too. */
const LEGACY_MUTATING = new Set([
  "desk_add_secret", "desk_update_secret", "desk_add_provider", "desk_add_env_template", "desk_add_env_entry", "desk_request_renewal",
  "desk_add_variable", "desk_set_variable_value", "desk_update_variable_meta", "desk_apply_variable", "desk_export_dev_env",
]);

const FORBIDDEN_INPUT_FIELDS = ["value", "secret", "token", "password"];

/**
 * Input schema the server registers: the declared fields plus a check that rejects (not drops) a field named value, secret,
 * token or password. Only the two non-secret variable tools may carry `value`. Other unknown fields pass through as before.
 */
export function inputSchemaFor(tool: ToolDef): z.ZodType {
  const forbidden = VALUE_ALLOWED.has(tool.name) ? FORBIDDEN_INPUT_FIELDS.filter((f) => f !== "value") : FORBIDDEN_INPUT_FIELDS;
  return z.looseObject(tool.inputSchema).superRefine((input, ctx) => {
    for (const field of forbidden) {
      if (field in input) ctx.addIssue({ code: "custom", path: [field], message: `Secret values and tokens are never passed to secret-desk tools: remove "${field}".` });
    }
  });
}

/** Moves itemKey and reason out of the body into request headers (x-item-key, x-agent-reason) unless the tool owns the field. */
function withAuditContext(tool: ToolDef): ToolDef {
  const ownsReason = "reason" in tool.inputSchema;
  return {
    ...tool,
    inputSchema: { itemKey: itemKeyField, ...(ownsReason ? {} : { reason: reasonField }), ...tool.inputSchema },
    run: (client, input) => {
      const { itemKey, ...rest } = input;
      const reason = typeof input.reason === "string" ? input.reason : undefined;
      const body = ownsReason ? rest : (({ reason: _reason, ...others }) => others)(rest);
      const proxied = { request: (method: string, path: string, payload?: unknown, meta: RequestMeta = {}) => client.request(method, path, payload, { itemKey: itemKey as string | undefined, reason, ...meta }) } as DeskClient;
      return tool.run(proxied, body);
    },
  };
}

export const TOOLS: ToolDef[] = [...BASE_TOOLS.map((t) => (LEGACY_MUTATING.has(t.name) ? withAuditContext(t) : t)), ...NEW_TOOLS.map((t) => (READ_ONLY.has(t.name) ? t : withAuditContext(t)))];
