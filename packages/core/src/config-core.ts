import { parse } from "yaml";
import { z } from "zod";
import { SecretName, StageSchema } from "./types.js";
import { isSafeContentPath, isSafeRepoSlug, isValidBranchName } from "./git-names.js";
import { StageKindSchema, type StageDef } from "./stages.js";

// The configuration schema and the pure parser: no file access, no Node built-ins. `config.ts` re-exports everything here
// and adds `loadConfig`, which reads the file.

/**
 * Parses the address of a remote browser (Chrome DevTools Protocol endpoint). Only http(s) and ws(s) are accepted.
 * Throws a message without the input, because the address may carry credentials.
 */
export function parseCdpEndpoint(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("Invalid browser endpoint: expected a URL such as http://browser:9222");
  }
  if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) throw new Error("Invalid browser endpoint: only http, https, ws and wss are allowed");
  return url;
}

/** The endpoint for logs and the portal: no credentials, query or fragment. */
export function redactCdpEndpoint(raw: string | URL): string {
  const url = typeof raw === "string" ? parseCdpEndpoint(raw) : raw;
  const path = url.pathname === "/" ? "" : url.pathname;
  return `${url.protocol}//${url.host}${path}`;
}

export const SourceSpecSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("env"), name: z.string().min(1) }),
  z.object({ type: z.literal("op"), ref: z.string().startsWith("op://") }),
  z.object({ type: z.literal("session") }),
]);

/** Team-Sync: Team-Datei (ohne Werte) mit einem privaten GitHub-Repository abgleichen. Der Zugangs-Token ist die Verbindung "team-sync". */
export const TeamSyncSchema = z.object({
  /** Ziel-Repository, "owner/name". */
  repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'Format "owner/name"').refine(isSafeRepoSlug, 'Format "owner/name" (owner and name must not be "." or "..")'),
  /** Pfad der Team-Datei im Repository. */
  path: z.string().min(1).refine(isSafeContentPath, "Relative file path without \"..\", \".\", empty segments, backslashes or control characters").default("secret-desk.team.yaml"),
  /** Zweig, aus dem gelesen wird und (bei strategy pull-request) in den der Pull Request geht. */
  branch: z.string().min(1).refine(isValidBranchName, "Invalid branch name").default("main"),
  /** pull: nur lesen. pull-push: Aenderungen aus dem Portal zusaetzlich ins Repository schieben (nach Bestaetigung). */
  mode: z.enum(["pull", "pull-push"]).default("pull"),
  push: z
    .object({
      /** pull-request: Aenderung auf einem eigenen Zweig und Pull Request. direct: Commit direkt auf den Zweig. */
      strategy: z.enum(["pull-request", "direct"]).default("pull-request"),
      /** Zweig fuer Pull Requests. */
      branch: z.string().min(1).refine(isValidBranchName, "Invalid branch name").default("secret-desk/team-sync"),
    })
    .default({ strategy: "pull-request", branch: "secret-desk/team-sync" }),
  /** Beim Start des Portals den Stand im Repository abfragen (nur lesend, nichts wird ohne Vorschau uebernommen). */
  pullOnStart: z.boolean().default(true),
});
export type TeamSyncConfig = z.infer<typeof TeamSyncSchema>;
export const TEAM_SYNC_CONNECTION = "team-sync";

export const ConfigSchema = z.object({
  /** Pfad zur Inventar-Datei, relativ zur Konfiguration. */
  inventory: z.string().min(1),
  /** Ordner fuer Pruefberichte und Anlagen, relativ zur Konfiguration. Nicht ins Git. */
  evidenceDir: z.string().default(".secret-desk-evidence"),
  /** Lokale Datei mit den Ordner-Verknuepfungen der Repositories (rechnerspezifisch, nie im Inventar). Standard: ~/.secret-desk/repo-links.json. */
  linksFile: z.string().min(1).optional(),
  /** Tresor fuer Zugangs-Tokens der Integrationen (verschluesselt, Schluessel im Schluesselbund). */
  vault: z
    .object({
      enabled: z.boolean().default(true),
      /** Datei des Tresors. Standard: ~/.secret-desk/vault.json. */
      file: z.string().min(1).optional(),
      /**
       * Nur wenn ausdruecklich gesetzt. Windows: Ort des DPAPI-geschuetzten Schluessel-Blobs (Standard: <Tresordatei>.key).
       * Linux/macOS: Datei mit dem Schluessel (Base64, 32 Byte, Modus 600), statt Schluesselbund. Schluessel und Daten liegen dann
       * auf demselben Datentraeger: nur nutzen, wenn kein Schluesselbund verfuegbar ist.
       */
      keyFile: z.string().min(1).optional(),
    })
    .default({ enabled: true }),
  github: z.object({
    owner: z.string().min(1),
    auth: z.discriminatedUnion("type", [
      z.object({ type: z.literal("pat"), source: SourceSpecSchema.default({ type: "session" }) }),
      z.object({
        type: z.literal("app"),
        appId: z.string().min(1),
        privateKey: SourceSpecSchema,
        repositories: z.array(z.string()).optional(),
      }),
    ]),
  }),
  /** Quellen fuer Zugangs-Tokens der Anbieter, je Verbindungs-Id (cloudflare, supabase, stripe, ...). */
  connections: z.record(z.string(), SourceSpecSchema).default({}),
  policy: z
    .object({
      /** Stage-Ids, die Agenten (MCP) ohne Freigabe anfassen duerfen. Fehlt die Angabe: alle Stages der Art dev. */
      agentStages: z.array(StageSchema).optional(),
      /** Ordner, in die Env-Dateien geschrieben werden duerfen. Leer = nur ausdruecklich angegebene Pfade. */
      envRoots: z.array(z.string()).default([]),
      /**
       * Agent actions v2 (SD-129). Lives in this file on purpose: the agent can edit the inventory (settings, entries) but never the host
       * configuration, so it cannot widen its own rights.
       */
      agents: z
        .object({
          /** Kill switch: false makes every agent action refuse (the host variable SECRET_DESK_AGENTS_OFF=1 does the same). */
          enabled: z.boolean().default(true),
          /** Stage kinds an agent works on directly. Live is never direct, whatever is listed. `agentStages` (explicit ids) overrides this list. */
          directKinds: z.array(StageKindSchema).default(["dev", "test", "shared"]),
          /** How a user approves an agent action in a live stage: one-time code (default), decision in the portal, or the chat alone (lowest assurance). */
          liveApproval: z.enum(["code", "portal", "chat"]).default("code"),
          /** How long a pending approval stays valid. */
          approvalTtlMinutes: z.number().int().min(1).max(1440).default(10),
          /** The agent that confirms a review must differ from the one that started it. Absent: off for non-live stages, on for live. */
          requireSeparateConfirmer: z.boolean().optional(),
          /** The append-only audit log of agent actions. Absent: `audit.jsonl` next to the inventory file. */
          auditFile: z.string().min(1).optional(),
        })
        .prefault({}),
    })
    .prefault({}),
  /**
   * Einstellungen einzelner Anbieter. Netzwerkziele, die ein Eintrag im Inventar frei waehlen kann, werden hier freigegeben:
   * Das Inventar kann aus fremden Quellen kommen (Git, Pull Requests), die Konfiguration nicht.
   */
  providers: z
    .object({
      grafana: z
        .object({
          /** Zusaetzlich zu *.grafana.net erlaubte Hosts (exakter Hostname, ohne Port, nur https). */
          allowedHosts: z.array(z.string().min(1)).default([]),
        })
        .default({ allowedHosts: [] }),
    })
    .default({ grafana: { allowedHosts: [] } }),
  /** Browser-Automatisierung (Rezepte, siehe docs/BROWSER-AUTOMATION.md). Relative Pfade gelten ab der Konfigurationsdatei, `~` ist das Home-Verzeichnis. */
  automation: z
    .object({
      enabled: z.boolean().default(true),
      /** Chrome/Chromium/Edge; sonst wird an den ueblichen Orten gesucht. */
      chromePath: z.string().min(1).optional(),
      /**
       * Remote browser (Chrome DevTools Protocol), e.g. "http://browser:9222" (the sidecar from docs/DOCKER.md). When set (or via the
       * environment variable SECRET_DESK_BROWSER_CDP), the driver connects to it and uses its default context; chromePath and
       * profileDir are ignored. The endpoint gives full control over a signed-in browser: never expose it.
       */
      cdpEndpoint: z
        .string()
        .min(1)
        .refine(
          (v) => {
            try {
              parseCdpEndpoint(v);
              return true;
            } catch {
              return false;
            }
          },
          "Expected an http, https, ws or wss URL",
        )
        .optional(),
      /**
       * Address where a human sees the remote browser (the sidecar's noVNC page), e.g.
       * "http://desk.local/browser/vnc.html?path=browser/websockify&autoconnect=1&resize=scale". Also via SECRET_DESK_BROWSER_VIEWER_URL.
       * Only shown as a link in the portal; it never carries credentials.
       */
      viewerUrl: z
        .string()
        .refine(
          (v) => (v.startsWith("/") && !v.startsWith("//") && !/[\s\\]/.test(v)) || (/^https?:\/\/[^\s]+$/.test(v) && !/^https?:\/\/[^/]*@/.test(v)),
          "Expected a path on the portal host (/browser/...) or an http(s) URL without credentials",
        )
        .optional(),
      /** Dauerhaftes Browserprofil. Standard: ~/.secret-desk/browser-profile. */
      profileDir: z.string().min(1).optional(),
      /** Wie lange auf Anmeldung, 2FA oder CAPTCHA im Fenster gewartet wird. */
      loginTimeoutMinutes: z.number().min(1).max(120).default(10),
      /** How many hours a browser sign-in check (or a successful recipe run) counts as current. Provider sessions are short-lived. */
      signInFreshHours: z.number().min(1).max(168).default(12),
      /**
       * Every this many hours the portal checks the browser sign-in of each provider whose last answer is older, in the background
       * (one check at a time, never while a run is active). 0 turns the scheduled checks off.
       */
      signInCheckHours: z.number().min(0).max(168).default(6),
      /** An entry whose renewal needs a recipe and falls due within this many days gets a warning while the browser is signed out or unknown. 0 = no warnings. */
      renewalWarnDays: z.number().int().min(0).max(90).default(7),
      /**
       * Every this many days the portal runs a live check against the real accounts: a read-only test of every connected integration
       * and a dry run of every browser recipe (stops before the first token is created). 0 turns it off.
       */
      liveCheckDays: z.number().int().min(0).max(90).default(7),
      /** Optional webhook that receives the ids of failed items after a check with failures. `url` names where the address is read from (never written here). */
      liveCheckNotify: z.object({ url: SourceSpecSchema }).strict().optional(),
      /** Verlangsamt jede Browseraktion (Millisekunden), zum Zuschauen. */
      slowMoMs: z.number().int().min(0).max(5000).optional(),
      /** Zusaetzliche Ordner mit Rezepten (*.yaml). Zusaetzlich immer <Ordner des Inventars>/recipes. */
      recipesDirs: z.array(z.string().min(1)).optional(),
      /** Rezepte aus anderen Ordnern als den mitgelieferten laden. Rezepte sind ausfuehrbare Browserskripte: nur fuer Quellen, denen du vertraust. */
      allowExternalRecipes: z.boolean().default(false),
    })
    .default({ enabled: true, loginTimeoutMinutes: 10, signInFreshHours: 12, signInCheckHours: 6, renewalWarnDays: 7, liveCheckDays: 7, allowExternalRecipes: false }),
  /** Stage-Vergleich. */
  compare: z
    .object({
      /** Repositories, die der Vergleich weder anzeigt noch liest (Organisations-Vorlagen, Upptime-Repositories mit fremden Workflows ...). */
      ignoreRepos: z.array(z.string().min(1)).default([".github", ".github-private"]),
    })
    .default({ ignoreRepos: [".github", ".github-private"] }),
  /** Namenskonvention (siehe docs/NAMING.md): Ausnahmen und feste Umbenennungen fuer die Vereinheitlichung des Inventars. */
  naming: z
    .object({
      /** Alter Name -> neuer Name. Geht den allgemeinen Regeln vor, zum Beispiel MAIL_API_KEY -> RESEND_API_KEY. */
      renames: z.record(z.string().min(1), SecretName).default({}),
      /** Namen, die nie geaendert werden. */
      keep: z.array(z.string().min(1)).default([]),
    })
    .default({ renames: {}, keep: [] }),
  /** Team-Sync mit einem privaten GitHub-Repository (siehe docs/TEAM.md). Ohne Angabe aus. */
  teamSync: TeamSyncSchema.optional(),
  server: z.object({ port: z.number().int().min(1024).max(65535).default(4747) }).default({ port: 4747 }),
});
export type DeskConfig = z.infer<typeof ConfigSchema>;
/** Anbieter-Einstellungen, wie sie an provider.issue/verify/revoke durchgereicht werden. */
export type ProviderConfig = DeskConfig["providers"];

/** Parses and validates the text of a configuration file. Throws `Konfiguration ungueltig: ...` for an invalid document. */
export function parseConfig(text: string): DeskConfig {
  const parsed = ConfigSchema.safeParse(parse(text, { schema: "core" }));
  if (!parsed.success) {
    throw new Error(`Konfiguration ungueltig: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  return parsed.data;
}

/** Stage-Ids, die Agenten direkt anfassen duerfen: Richtlinie oder, ohne Angabe, alle Stages der Art dev. Nie live. */
export function agentStageIds(config: { policy: Pick<DeskConfig["policy"], "agentStages"> }, defs: readonly StageDef[]): string[] {
  const ids = config.policy.agentStages ?? defs.filter((d) => d.kind === "dev").map((d) => d.id);
  // Produktionsgrad (live) braucht immer eine Freigabe, auch wenn die Richtlinie die Stage nennt.
  return ids.filter((id) => defs.find((d) => d.id === id)?.kind !== "live");
}

/**
 * Stage ids an agent works on without an approval (agent actions v2): the explicit `agentStages` when set, otherwise every stage whose
 * kind is in `policy.agents.directKinds`. Live stages are never direct. Differs from `agentStageIds` (environment files, new entries),
 * which stays dev-only by default.
 */
export function agentDirectStageIds(config: Pick<DeskConfig, "policy">, defs: readonly StageDef[]): string[] {
  const explicit = config.policy.agentStages;
  const ids = explicit ?? defs.filter((d) => config.policy.agents.directKinds.includes(d.kind)).map((d) => d.id);
  return ids.filter((id) => defs.find((d) => d.id === id)?.kind !== "live");
}
