import { readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  InventoryStore,
  StageSchema,
  type NormalizationChange,
  findings,
  mergeTeamBundle,
  parseTeamBundle,
  type Stage,
} from "@secret-desk/core";
import { envExportContent } from "./env-file.js";
import { generateVapidKeys } from "@secret-desk/providers";
import {
  adoptVariableFromGitHub,
  addVariable,
  applyNormalizationChanges,
  confirmIssuance,
  createLocalRuntime,
  exportEnv,
  translateEn,
  getNormalizationPlan,
  inspectVariableLive,
  listSecrets,
  listVariables,
  rejectIssuance,
  requestApplyVariable,
  requestIssuance,
  teamExport,
  readAbout,
  applyTeamSync,
  checkTeamSync,
  planTeamPush,
  pushTeamSync,
  teamSyncStatus,
  updateVariable,
  type IssuanceView,
} from "@secret-desk/runtime";

import { agentTokenCmd } from "./agent-token.js";
import { browserCmd } from "./browser.js";
import { doctorExitCode, runDoctor } from "./doctor.js";
import { liveCheckCmd } from "./live-check.js";
import { syncCmd } from "./sync.js";

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

const defaultIo: Io = { out: (l) => console.log(l), err: (l) => console.error(l) };

const HELP = `secret-desk - Tokens im Blick, Werte nie gespeichert

Aufruf: secret-desk <befehl> [optionen]

  doctor         Vorpruefung vor dem ersten Einsatz (liest nur): Konfiguration, Verbindungen, GitHub-Ziele, Anbieter-Zugang
                   --config <datei>
  check          Ablaufdaten pruefen (offline), Exit 1 bei abgelaufen oder in <= 7 Tagen
                   --inventory <datei> | --config <datei>   --json   --today JJJJ-MM-TT
  status         Alle Eintraege mit Status, optional live gegen GitHub
                   --config <datei>   --stage <s>   --repo <r>   --live
  renew <id>     Neuen Wert beim Anbieter erzeugen, pruefen, bestaetigen, dann in GitHub schreiben
                   --config <datei>   --dry-run   --yes (alle Pruefpunkte bestaetigen, nur wenn du sie geprueft hast)
  vars list      Variablen anzeigen                          --config <datei> [--stage <s>] [--repo <r>]
  vars status    Variable: Soll gegen Ist in GitHub          <id> --config <datei>
  vars set       Sollwert im Inventar aendern                <id> --value <wert> --config <datei> [--ack-public]
  vars apply     Sollwert in GitHub setzen                   <id> --config <datei> [--ack-public]
  vars adopt     Istwert aus GitHub als Sollwert uebernehmen <id> --config <datei>
  vars add       Variable anlegen                            --id <id> --name <NAME> --stage <s> --place repo[:env]... [--value <wert>] --config <datei>
  sync           Alles aus dem Inventar nach GitHub bringen (Plan, dann schreiben; loescht nie)
                   --to-github --config <datei> [--dry-run] [--yes] [--repo <name>]
  env export     Variablen (und Dev-Werte) als Datei (Modus 600, Standard .env.local), jede Stage, Werte nie auf dem Terminal
                   --config <datei> --repo <r> [--stage <s>] [--out <pfad>] [--format dotenv|json] [--include variables|all] [--force]
  env export     With --from-template, --template, --overwrite, --prompt or --no-commands: dev .env from the repository template
                   (values are made now and stored nowhere; default target <linked folder>/<template file>)
                   --config <file> --repo <r> [--repo <r>]... [--stage dev] [--template <id>] [--out <path>] [--overwrite]
                   [--prompt KEY=VALUE]... [--no-commands]
  team export    Team-Konfiguration ohne Werte ausgeben     --config <datei> [--out <datei>]
  team import    Team-Konfiguration zusammenfuehren         <datei> --inventory <datei> [--replace]
  team status    Stand des Team-Syncs (ohne Netzwerk)      --config <datei>
  team pull      Team-Repository abfragen, Vorschau         --config <datei> [--apply merge|replace|keep-local] [--confirm-replace]
  team push      Team-Datei ins Repository schieben         --config <datei> [--yes]
  browser doctor Browser-Automatisierung pruefen: Chrome, Profil, Rezepte   [--recipes <ordner>]... [--chrome-path <pfad>] [--cdp <url>]
  browser run    Rezept im Browser ausfuehren, mit --dry nur bis vor "Erzeugen"   <rezept-id> --dry [--name <n>] [--owner <o>] [--days <t>] [--repos a,b] [--out <ordner>]
  inventory normalize  Namen vereinheitlichen und Werte automatisch beziehen: Plan anzeigen (nur Namen, keine Werte)
                   --config <datei>   [--apply all|<id>,<id>...]   [--yes]   (aendert nur das Inventar, nie GitHub)
  live-check     Letzten Live-Check ausgeben (alle Integrationen und Browser-Rezepte gegen die echten Konten, legt nichts an), Exit 1 bei Fehler, ohne Bericht oder aelter als das Doppelte von automation.liveCheckDays
                   --config <datei>   [--json]   [--run] [--strict] (Rezepte, die eine Anmeldung brauchen, gelten dann als Fehler) (vorher einen Lauf in diesem Prozess starten)
  agent-token    Begrenzte Agenten-Token (Werkzeuge, Stages, Ablauf); der Token steht nur in einer Datei (Modus 600), nie auf dem Terminal
                   create --name <n> --tools a,b|* --stages s1,s2|* [--expires JJJJ-MM-TT] [--dir <pfad>]   (gibt Dateipfad und Umfang aus)
                   list [--dir <pfad>]   (Namen, Umfang, Ablauf, widerrufen)      revoke --name <n> [--dir <pfad>]
                   Ordner: --dir, sonst SECRET_DESK_AGENT_TOKENS_DIR, sonst ~/.secret-desk
  vapid          Neues VAPID-Schluesselpaar ausgeben
  about          Version, Lizenz und Herkunft ausgeben (auch --version)
`;

/** Angaben zu dieser Installation (Repository liegt zwei Ordner ueber dist/ von packages/cli). */
function aboutInfo() {
  const root = fileURLToPath(new URL("../../..", import.meta.url));
  return readAbout({ rootDir: root, thirdPartyFile: join(root, "apps", "desk", "third-party.json"), env: process.env });
}

export async function main(argv: string[], io: Io = defaultIo): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case "--version":
      case "-v":
      case "version": {
        io.out(aboutInfo().version);
        return 0;
      }
      case "about": {
        const a = aboutInfo();
        io.out(`${a.name} ${a.version}${a.buildTag ? ` (${a.buildTag}${a.commit ? `, ${a.commit}` : ""})` : ""}`);
        io.out(`Erstellt von ${a.createdBy}. Lizenz: ${a.license}.`);
        io.out(`Quellcode: ${a.links.source}`);
        io.out(`Drittlizenzen: ${a.thirdParty.length} Komponenten (THIRD-PARTY-NOTICES.md)`);
        io.out("Keine Telemetrie, keine Verbindung zu Pineflight-Servern.");
        return 0;
      }
      case "doctor": {
        const { values } = parseArgs({ args: rest, options: { config: { type: "string" } } });
        if (!values.config) throw new Error("doctor --config <datei>");
        const findings = await runDoctor(await createLocalRuntime(values.config));
        for (const f of findings) io.out(`[${f.status.padEnd(4)}] ${f.label}${f.detail ? `  (${f.detail})` : ""}`);
        const bad = findings.filter((f) => f.status === "fail").length;
        io.out(bad === 0 ? "Bereit fuer den Probelauf." : `${bad} Problem(e) beheben, dann erneut ausfuehren.`);
        return doctorExitCode(findings);
      }
      case "check":
        return await check(rest, io);
      case "status":
        return await status(rest, io);
      case "renew":
        return await renew(rest, io);
      case "vars":
        return await varsCmd(rest, io);
      case "sync":
        return await syncCmd(rest, io);
      case "env":
        if (rest[0] !== "export") return usage(io);
        // Content export (variables, dev secrets with a value, any stage) is the default; the template mode only runs when one of its options is given.
        return rest.some((a) => /^--(template|from-template|overwrite|prompt|no-commands)(=|$)/.test(a)) ? await envExport(rest.slice(1), io) : await envExportContent(rest.slice(1), io);
      case "team":
        return rest[0] === "export" ? await teamExportCmd(rest.slice(1), io) : rest[0] === "import" ? await teamImportCmd(rest.slice(1), io) : rest[0] === "status" ? await teamStatusCmd(rest.slice(1), io) : rest[0] === "pull" ? await teamPullCmd(rest.slice(1), io) : rest[0] === "push" ? await teamPushCmd(rest.slice(1), io) : usage(io);
      case "inventory":
        return rest[0] === "normalize" ? await normalizeCmd(rest.slice(1), io) : usage(io);
      case "browser":
        return await browserCmd(rest, io);
      case "live-check":
        return await liveCheckCmd(rest, io);
      case "agent-token":
        return await agentTokenCmd(rest, io);
      case "vapid": {
        const keys = generateVapidKeys();
        io.out(`VAPID_PUBLIC_KEY=${keys.publicKey}`);
        io.out(`VAPID_PRIVATE_KEY=${keys.privateKey}`);
        return 0;
      }
      case undefined:
      case "help":
      case "--help":
        io.out(HELP);
        return 0;
      default:
        return usage(io);
    }
  } catch (err) {
    io.err(`Fehler: ${(err as Error).message}`);
    return 2;
  }
}

const NORMALIZE_GROUPS: { kind: NormalizationChange["kind"]; title: string }[] = [
  { kind: "rename", title: "Umbenennen" },
  { kind: "provider", title: "Automatisch erzeugen (Anbieter)" },
  { kind: "source", title: "Automatisch beziehen (Variablen)" },
  { kind: "stage", title: "Stage" },
  { kind: "merge", title: "Zusammenfuehren (von Hand)" },
  { kind: "manual-only", title: "Bleibt von Hand" },
];

/** Eine Zeile je Aenderung, nur Namen, Stages, Anbieter und Quellen, nie Werte. */
function describeChange(c: NormalizationChange): string {
  const b = c.before[0]!;
  const a = c.after[0];
  let what = b.name;
  if (c.kind === "rename" && a) what = `${b.name} -> ${a.name}`;
  else if (c.kind === "stage" && a) what = `${b.name}: ${b.stage} -> ${a.stage}`;
  else if (c.kind === "provider" && a) what = `${b.name}: ${b.provider} -> ${a.provider}`;
  else if (c.kind === "source" && a?.source) what = `${b.name}: ${a.source.kind}.${a.source.field}${a.source.resource ? "" : " (Ressource waehlen)"}`;
  else if (c.kind === "merge") what = c.before.map((x) => `${x.name} (${x.id})`).join(" + ");
  const flags = [c.autoApplicable ? "" : "nicht automatisch", c.needsWorkflowChange ? "Workflow anpassen" : "", c.missingParams.length > 0 ? `Parameter: ${c.missingParams.join(", ")}` : ""].filter(Boolean);
  return `  ${c.id}\n      ${what}\n      ${c.reasons.map((r) => r.text).join("; ")}${flags.length > 0 ? `  [${flags.join("; ")}]` : ""}`;
}

async function normalizeCmd(args: string[], io: Io): Promise<number> {
  const { values } = parseArgs({ args, options: { config: { type: "string" }, apply: { type: "string" }, yes: { type: "boolean" } } });
  if (!values.config) throw new Error("inventory normalize --config <datei> [--apply all|<id>,<id>...] [--yes]");
  const rt = await createLocalRuntime(values.config);
  const plan = getNormalizationPlan(rt);
  if (plan.changes.length === 0) {
    io.out("Nichts zu vereinheitlichen.");
    return 0;
  }
  if (!values.apply) {
    for (const g of NORMALIZE_GROUPS) {
      const list = plan.changes.filter((c) => c.kind === g.kind);
      if (list.length === 0) continue;
      io.out(`${g.title} (${list.length})`);
      for (const c of list) io.out(describeChange(c));
    }
    const open = plan.changes.filter((c) => c.autoApplicable).length;
    io.out(`${open} Aenderung(en) sind eindeutig. Anwenden mit --apply all oder --apply <id>,<id>. Umbenannte Namen erscheinen in GitHub erst nach angepassten Workflows; danach Parameter vervollstaendigen (Portal: Secrets und Variablen).`);
    return 0;
  }
  const ids = values.apply === "all" ? plan.changes.filter((c) => c.autoApplicable).map((c) => c.id) : values.apply.split(",").map((x) => x.trim()).filter(Boolean);
  if (ids.length === 0) {
    io.out("Nichts Eindeutiges anzuwenden.");
    return 0;
  }
  if (!values.yes) {
    io.out(`${ids.length} Aenderung(en) am Inventar:`);
    for (const id of ids) {
      const c = plan.changes.find((x) => x.id === id);
      if (c) io.out(describeChange(c));
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      if ((await rl.question("Anwenden? Nur das Inventar aendert sich, GitHub bleibt unberuehrt. [j/N] ")).trim().toLowerCase() !== "j") {
        io.out("Abgebrochen. Nichts geaendert.");
        return 1;
      }
    } finally {
      rl.close();
    }
  }
  const result = await applyNormalizationChanges(rt, { kind: "human", name: "cli" }, { changeIds: ids });
  io.out(`${result.applied.length} Aenderung(en) angewendet. GitHub wurde nicht angefasst.`);
  for (const n of result.needsParams) io.out(`Parameter fehlen noch: ${n.secretId} (${n.missing.join(", ")}). Im Portal: Parameter vervollstaendigen.`);
  return 0;
}

function usage(io: Io): number {
  io.err(HELP);
  return 2;
}

async function loadStore(values: { inventory?: string | undefined; config?: string | undefined }): Promise<InventoryStore> {
  if (values.inventory) return InventoryStore.open(values.inventory);
  if (values.config) return (await createLocalRuntime(values.config)).inventory;
  throw new Error("--inventory <datei> oder --config <datei> angeben");
}

async function check(args: string[], io: Io): Promise<number> {
  const { values } = parseArgs({ args, options: { inventory: { type: "string" }, config: { type: "string" }, json: { type: "boolean" }, today: { type: "string" } } });
  const store = await loadStore(values);
  const today = values.today ? new Date(`${values.today}T12:00:00Z`) : new Date();
  const list = findings(store.data, today);
  if (values.json) io.out(JSON.stringify(list, null, 1));
  else {
    for (const f of list) io.out(`[${f.level}] ${f.text}`);
    io.out(`${store.data.secrets.length} Eintraege, ${list.length} Hinweise`);
  }
  return list.some((f) => f.level === "expired" || f.level === "due") ? 1 : 0;
}

async function status(args: string[], io: Io): Promise<number> {
  const { values } = parseArgs({ args, options: { config: { type: "string" }, stage: { type: "string" }, repo: { type: "string" }, live: { type: "boolean" } } });
  if (!values.config) throw new Error("--config <datei> angeben");
  const rt = await createLocalRuntime(values.config);
  const stage = values.stage ? StageSchema.parse(values.stage) : undefined;
  const rows = await listSecrets(rt, { ...(stage ? { stage } : {}), ...(values.repo ? { repo: values.repo } : {}), ...(values.live ? { live: true } : {}) });
  for (const r of rows) {
    io.out(`${r.status.padEnd(8)} ${String(r.daysLeft ?? "-").padStart(5)}  ${r.stage.padEnd(10)} ${r.id}  (${r.provider}${r.automatic ? ", automatisch" : ""})`);
  }
  io.out(`${rows.length} Eintraege`);
  return 0;
}

function printIssuance(i: IssuanceView, io: Io): void {
  io.out(`Pruefung ${i.id} fuer ${i.secretName} (${i.stage}, ${i.provider})`);
  io.out(`Ergebnis: ${i.overall}, Fingerabdruck ${i.report.fingerprint}, gueltig bis ${i.expiresAt.slice(11, 16)} UTC`);
  for (const c of i.report.checks) io.out(`  [${c.status.padEnd(4)}] ${c.label}${c.actual ? ` (${c.actual})` : ""}${c.detail ? ` - ${c.detail}` : ""}`);
}

async function renew(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { config: { type: "string" }, "dry-run": { type: "boolean" }, yes: { type: "boolean" } } });
  const id = positionals[0];
  if (!id || !values.config) throw new Error("renew <id> --config <datei>");
  const rt = await createLocalRuntime(values.config);
  const actor = { kind: "human", name: "cli" } as const;
  const r = await requestIssuance(rt, actor, id, { dryRun: Boolean(values["dry-run"]) });
  if (r.status === "dry-run") {
    io.out(`Plan: ${r.plan.provider} -> ${r.plan.places.join(", ")}${r.plan.revokesOld ? " (alter Wert wird nach Bestaetigung widerrufen)" : ""}`);
    return 0;
  }
  if (r.status === "pending-approval") {
    io.out(r.message);
    return 0;
  }
  printIssuance(r.issuance, io);
  const ticks: string[] = [];
  if (values.yes) ticks.push(...r.issuance.report.checklist.map((c) => c.id));
  else {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      io.out("Pruefpunkte, jeweils mit j bestaetigen:");
      for (const c of r.issuance.report.checklist) if ((await rl.question(`  ${c.text} [j/N] `)).trim().toLowerCase() === "j") ticks.push(c.id);
    } finally {
      rl.close();
    }
  }
  if (ticks.length < r.issuance.report.checklist.length) {
    const rej = await rejectIssuance(rt, actor, r.issuance.id, "Pruefpunkte nicht bestaetigt");
    io.out(`Verworfen${rej.revokedNew ? " (neuer Wert beim Anbieter geloescht)" : ""}. In GitHub wurde nichts geschrieben.`);
    return 1;
  }
  // A failed automatic check can only be discarded: the new value would stay valid at the provider otherwise.
  if (r.issuance.report.checks.some((c) => c.status === "fail")) {
    const rej = await rejectIssuance(rt, actor, r.issuance.id, "Automatische Pruefung fehlgeschlagen");
    io.out(`Automatische Pruefung fehlgeschlagen, verworfen${rej.revokedNew ? " (neuer Wert beim Anbieter geloescht)" : ""}. In GitHub wurde nichts geschrieben.`);
    return 2;
  }
  const done = await confirmIssuance(rt, actor, r.issuance.id, { ticks });
  for (const p of done.places) io.out(`${p.outcome.padEnd(8)} ${p.place}`);
  io.out(done.ok ? `ok, laeuft ab: ${done.expires ?? "nie"}${done.revokedOld ? ", alter Wert widerrufen" : ""}` : "nicht vollstaendig, alter Wert bleibt gueltig");
  return done.ok ? 0 : 1;
}

async function varsCmd(args: string[], io: Io): Promise<number> {
  const [sub, ...rest] = args;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { config: { type: "string" }, stage: { type: "string" }, repo: { type: "string" }, value: { type: "string" }, "ack-public": { type: "boolean" }, id: { type: "string" }, name: { type: "string" }, place: { type: "string", multiple: true } },
  });
  if (!values.config) throw new Error("--config <datei> angeben");
  const rt = await createLocalRuntime(values.config);
  const actor = { kind: "human", name: "cli" } as const;
  const ack = { acknowledgedPublic: Boolean(values["ack-public"]) };
  const id = positionals[0];
  switch (sub) {
    case "list": {
      const stage = values.stage ? StageSchema.parse(values.stage) : undefined;
      const rows = listVariables(rt, { ...(stage ? { stage } : {}), ...(values.repo ? { repo: values.repo } : {}) });
      for (const v of rows) io.out(`${v.stage.padEnd(10)} ${v.id}  ${v.name} = ${v.value ?? "(unbekannt)"}`);
      io.out(`${rows.length} Variablen`);
      return 0;
    }
    case "status": {
      if (!id) throw new Error("vars status <id>");
      const { drift } = await inspectVariableLive(rt, id);
      for (const d of drift) io.out(`${d.state.padEnd(16)} ${d.placeLabel}  soll=${d.expected ?? "-"}  ist=${d.actual ?? "-"}`);
      return drift.every((d) => d.state === "in-sync") ? 0 : 1;
    }
    case "set": {
      if (!id || values.value === undefined) throw new Error("vars set <id> --value <wert>");
      await updateVariable(rt, actor, id, { value: values.value }, ack);
      io.out("Sollwert gespeichert (Inventar). Mit `vars apply` nach GitHub setzen.");
      return 0;
    }
    case "apply": {
      if (!id) throw new Error("vars apply <id>");
      const r = await requestApplyVariable(rt, actor, id, ack);
      if (r.status === "applied") for (const o of r.outcomes) io.out(`${o.outcome.padEnd(10)} ${o.place}${o.error ? `  ${o.error}` : ""}`);
      return r.status === "applied" && r.outcomes.some((o) => o.outcome === "failed") ? 1 : 0;
    }
    case "adopt": {
      if (!id) throw new Error("vars adopt <id>");
      const v = await adoptVariableFromGitHub(rt, actor, id);
      io.out(`Sollwert uebernommen: ${v.value}`);
      return 0;
    }
    case "add": {
      if (!values.id || !values.name || !values.stage || !(values.place?.length ?? 0)) throw new Error("vars add --id --name --stage --place repo[:env]...");
      const places = values.place!.map((p) => {
        const [repo, environment] = p.split(":");
        return environment ? { repo: repo!, scope: "environment" as const, environment } : { repo: repo!, scope: "repository" as const };
      });
      await addVariable(rt, actor, { id: values.id, name: values.name, stage: StageSchema.parse(values.stage), value: values.value ?? null, places }, ack);
      io.out("Variable angelegt.");
      return 0;
    }
    default:
      return usage(io);
  }
}

/** Template order for one run: a template whose `ref` entries point to another template of the run comes after it. */
export function orderTemplatesByRefs<T extends { id: string; entries: { from: { type: string; template?: string } }[] }>(templates: T[]): T[] {
  const ids = new Set(templates.map((t) => t.id));
  const done = new Set<string>();
  const out: T[] = [];
  const visit = (t: T, path: Set<string>): void => {
    if (done.has(t.id) || path.has(t.id)) return;
    path.add(t.id);
    for (const e of t.entries) {
      if (e.from.type !== "ref" || !e.from.template || !ids.has(e.from.template)) continue;
      // `ids` holds every template id of the run, so the lookup always finds the template.
      visit(templates.find((x) => x.id === e.from.template)!, path);
    }
    path.delete(t.id);
    done.add(t.id);
    out.push(t);
  };
  for (const t of templates) visit(t, new Set());
  return out;
}

/**
 * `secret-desk env export` template mode: one dev .env per repository from its template. Developer-facing output is English.
 * Default target is `<linked folder>/<template.file>` (else `./<template.file>`); `--out` only with a single repository.
 * Values are never printed: only paths, key names and sources.
 */
async function envExport(args: string[], io: Io): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      config: { type: "string" },
      repo: { type: "string", multiple: true },
      stage: { type: "string" },
      template: { type: "string" },
      "from-template": { type: "boolean" },
      out: { type: "string" },
      overwrite: { type: "boolean" },
      prompt: { type: "string", multiple: true },
      "no-commands": { type: "boolean" },
    },
  });
  const repos = values.repo ?? [];
  if (!values.config || (repos.length === 0 && !values.template)) throw new Error("env export --config <file> --repo <repo> [--repo <repo>]... [--template <id>] [--out <path>] [--overwrite] [--prompt KEY=VALUE]... [--no-commands]");
  if (values.out && repos.length > 1) throw new Error("--out works with a single --repo only.");
  try {
    const rt = await createLocalRuntime(values.config);
    const prompts: Record<string, string> = {};
    for (const p of values.prompt ?? []) {
      const i = p.indexOf("=");
      if (i > 0) prompts[p.slice(0, i)] = p.slice(i + 1);
    }
  for (const [k, v] of Object.entries(process.env)) if (k.startsWith("SECRET_DESK_PROMPT_") && v) prompts[k.slice("SECRET_DESK_PROMPT_".length)] = v;
    const stage: Stage = values.stage ? StageSchema.parse(values.stage) : (rt.inventory.stages.find((d) => d.kind === "dev")?.id ?? "dev");
    const all = rt.inventory.data.envTemplates;
    const picked = values.template ? all.filter((t) => t.id === values.template) : repos.map((r) => all.find((t) => t.repo === r && t.stage === stage));
    const missingAt = picked.findIndex((t) => !t);
    if (picked.length === 0 || missingAt !== -1) {
      io.err(`Error: no ${stage} template for ${values.template ?? repos[missingAt]}.`);
      return 1;
    }
    const runValues = new Map<string, string>();
    let failed = 0;
    for (const template of orderTemplatesByRefs(picked.filter((t) => t !== undefined))) {
      const r = await exportEnv(rt, { kind: "human", name: "cli" }, {
        repo: template.repo,
        stage: template.stage,
        template: template.id,
        ...(values.out ? { path: values.out } : {}),
        fallbackDir: process.cwd(),
        overwrite: Boolean(values.overwrite),
        prompts,
        runCommands: !values["no-commands"],
        runValues,
      });
      if (r.status === "needs-input") {
        io.err(`${template.repo}: input required for ${r.keys.join(", ")}. Pass --prompt KEY=VALUE or SECRET_DESK_PROMPT_<KEY>, or mark the entry optional.`);
        failed++;
        continue;
      }
      io.out(`written: ${r.path} (${r.keys.length - r.skipped.length} of ${r.keys.length} keys set, mode 600)`);
      if (r.skipped.length > 0) io.out(`  left empty: ${r.skipped.join(", ")}`);
      for (const w of r.warnings) io.err(`  warning: ${translateEn(w)}`);
    }
    return failed > 0 ? 1 : 0;
  } catch (err) {
    io.err(`Error: ${translateEn((err as Error).message)}`);
    return 2;
  }
}

async function teamExportCmd(args: string[], io: Io): Promise<number> {
  const { values } = parseArgs({ args, options: { config: { type: "string" }, out: { type: "string" } } });
  if (!values.config) throw new Error("team export --config <datei>");
  const text = teamExport(await createLocalRuntime(values.config));
  if (values.out) {
    await writeFile(values.out, text, "utf8");
    io.out(`geschrieben: ${values.out}`);
  } else io.out(text);
  return 0;
}

async function teamImportCmd(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { inventory: { type: "string" }, replace: { type: "boolean" } } });
  const file = positionals[0];
  if (!file || !values.inventory) throw new Error("team import <datei> --inventory <datei>");
  let store: InventoryStore;
  try {
    store = await InventoryStore.open(values.inventory);
  } catch {
    store = InventoryStore.fromText("version: 1\nsecrets: []\n", values.inventory);
  }
  const bundle = parseTeamBundle(await readFile(file, "utf8"));
  const r = mergeTeamBundle(store, bundle, values.replace ? "replace" : "merge");
  await store.save();
  io.out(`${r.added.length} hinzugefuegt, ${r.skipped.length} uebersprungen`);
  return 0;
}

const diffLines = (diff: { sections: Record<string, { added: string[]; changed: string[]; removed: string[] }> }): string[] =>
  Object.entries(diff.sections).flatMap(([name, d]) => [...d.added.map((id) => `  + ${name}: ${id}`), ...d.changed.map((id) => `  ~ ${name}: ${id}`), ...d.removed.map((id) => `  - ${name}: ${id}`)]);

async function teamStatusCmd(args: string[], io: Io): Promise<number> {
  const { values } = parseArgs({ args, options: { config: { type: "string" } } });
  if (!values.config) throw new Error("team status --config <datei>");
  const s = await teamSyncStatus(await createLocalRuntime(values.config));
  io.out(s.configured ? `Repository: ${s.repo} (${s.path}, Zweig ${s.branch}), Modus ${s.mode}, verbunden: ${s.connected ? "ja" : "nein"}, letzter Abgleich: ${s.lastSyncAt ?? "nie"}` : "Team-Sync ist nicht eingerichtet.");
  return 0;
}

async function teamPullCmd(args: string[], io: Io): Promise<number> {
  const { values } = parseArgs({ args, options: { config: { type: "string" }, apply: { type: "string" }, "confirm-replace": { type: "boolean" } } });
  if (!values.config) throw new Error("team pull --config <datei> [--apply merge|replace|keep-local]");
  const rt = await createLocalRuntime(values.config);
  const check = await checkTeamSync(rt);
  io.out(`Stand: ${check.state}`);
  if (check.diff) for (const l of diffLines(check.diff)) io.out(l);
  if (!values.apply) return 0;
  if (values.apply !== "merge" && values.apply !== "replace" && values.apply !== "keep-local") throw new Error("--apply: merge, replace oder keep-local");
  if (!check.remoteSha) throw new Error("Im Repository gibt es keine Team-Datei.");
  const r = await applyTeamSync(rt, { expectSha: check.remoteSha, resolution: values.apply, confirmReplace: values["confirm-replace"] === true });
  io.out(`uebernommen (${r.resolution}): ${r.added.length} hinzugefuegt, ${r.skipped.length} uebersprungen`);
  return 0;
}

async function teamPushCmd(args: string[], io: Io): Promise<number> {
  const { values } = parseArgs({ args, options: { config: { type: "string" }, yes: { type: "boolean" } } });
  if (!values.config) throw new Error("team push --config <datei> [--yes]");
  const rt = await createLocalRuntime(values.config);
  const plan = await planTeamPush(rt);
  io.out(`Ziel: ${plan.targetBranch} (${plan.strategy})`);
  for (const l of diffLines(plan.diff)) io.out(l);
  if (plan.diff.empty) {
    io.out("Nichts zu schieben.");
    return 0;
  }
  if (!values.yes) {
    io.out("Mit --yes bestaetigen, um zu schieben.");
    return 0;
  }
  const r = await pushTeamSync(rt, { confirm: true, expectLocalHash: plan.localHash, expectRemoteSha: plan.remoteSha });
  io.out(r.pushed ? `geschoben${"pullRequest" in r && r.pullRequest ? `: ${r.pullRequest.url}` : ""}` : "Nichts zu schieben.");
  return 0;
}

export * from "./doctor.js";
