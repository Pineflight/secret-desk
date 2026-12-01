import { parse, stringify } from "yaml";
import { exceedsDepth, MAX_CANONICAL_DEPTH } from "./snapshot.js";
import { InventoryStoreCore } from "./inventory-store.js";
import { InventorySchema, type Inventory } from "./types.js";

/**
 * Local-only secret fields: the export removes them and a replace import keeps the local values.
 * One list for both directions, so the two cannot diverge.
 */
export const KEEP_LOCAL = ["externalId", "rotatedAt", "verifiedAt", "verifiedBy"] as const;

export class TeamBundleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TeamBundleError";
  }
}

/**
 * Die Konfigurationsdatei fuer ein Team: Struktur des Inventars, Dev-Vorlagen und eigene Anbieter.
 * Enthaelt keine Werte und keine anbieterinternen Kennungen. Ein neues Teammitglied importiert sie,
 * verbindet seine eigenen Konten und erzeugt seine persoenliche Dev-Umgebung.
 */
export function exportTeamBundle(inventory: Inventory): string {
  const secrets = inventory.secrets.map((secret) => {
    const rest: Record<string, unknown> = { ...secret };
    for (const key of KEEP_LOCAL) delete rest[key];
    return rest;
  });
  const doc = { ...inventory, secrets };
  const header = [
    "# secret-desk Team-Konfiguration",
    "# Enthaelt KEINE Werte. Import: secret-desk team import <datei>",
    "# Danach Konten verbinden und `secret-desk env export --repo <repo> --stage dev` ausfuehren.",
    "",
  ].join("\n");
  return header + stringify(JSON.parse(JSON.stringify(doc)), { lineWidth: 0 });
}

/** Largest team file the portal parses (bytes). Larger files are rejected before parsing. */
export const MAX_TEAM_FILE_BYTES = 1024 * 1024;

export function parseTeamBundle(text: string): Inventory {
  if (new TextEncoder().encode(text).length > MAX_TEAM_FILE_BYTES) throw new TeamBundleError("Team-Datei ist groesser als 1 MiB: wird nicht gelesen.");
  let raw: unknown;
  try {
    raw = parse(text, { schema: "core" });
  } catch (err) {
    throw new TeamBundleError(`Ungueltiges YAML: ${(err as Error).message}`);
  }
  // A hostile file can nest without end: everything that hashes or walks the bundle later would overflow the stack.
  if (exceedsDepth(raw)) throw new TeamBundleError(`Team-Datei ist tiefer als ${MAX_CANONICAL_DEPTH} Ebenen verschachtelt: wird nicht gelesen.`);
  const parsed = InventorySchema.safeParse(raw);
  if (!parsed.success) {
    throw new TeamBundleError(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  }
  return parsed.data;
}

export interface MergeResult {
  added: string[];
  skipped: string[];
  /** Neu uebernommene Stage-Ids. */
  addedStages?: string[];
}

/**
 * merge: vorhandene ids bleiben unveraendert, Neues kommt dazu. replace: ersetzt alles, behaelt aber die lokalen Laufzeitfelder
 * (externalId, rotatedAt, verifiedAt, verifiedBy) von Secrets mit gleicher Id, denn der Export entfernt sie bewusst.
 * Beides ist atomar: erst ein Probelauf auf einer Kopie, nur bei Erfolg wird der echte Speicher veraendert.
 */
export function mergeTeamBundle(store: InventoryStoreCore, bundle: Inventory, mode: "merge" | "replace" = "merge"): MergeResult {
  const probe = InventoryStoreCore.fromText(store.toString());
  applyBundle(probe, bundle, mode); // wirft bei einem Konflikt, bevor der echte Speicher angefasst wird
  return applyBundle(store, bundle, mode);
}

function applyBundle(store: InventoryStoreCore, bundle: Inventory, mode: "merge" | "replace"): MergeResult {
  if (mode === "replace") {
    const secrets = bundle.secrets.map((s) => {
      const old = store.getSecret(s.id);
      if (!old) return s;
      const kept: Record<string, unknown> = {};
      for (const key of KEEP_LOCAL) if ((s[key] === undefined || s[key] === null) && old[key] !== undefined && old[key] !== null) kept[key] = old[key];
      return { ...s, ...kept };
    });
    store.replaceData({ ...bundle, secrets });
    return { added: bundle.secrets.map((s) => s.id), skipped: [] };
  }
  const added: string[] = [];
  const skipped: string[] = [];
  // Stages: vorhandene Ids bleiben wie sie sind (kein stilles Ueberschreiben), neue kommen dazu.
  const known = new Set(store.stages.map((d) => d.id));
  const newStages = bundle.stages.filter((d) => !known.has(d.id));
  if (newStages.length > 0) store.setStages([...store.stages, ...newStages]);
  for (const s of bundle.secrets) {
    if (store.getSecret(s.id)) skipped.push(s.id);
    else {
      store.addSecret(s);
      added.push(s.id);
    }
  }
  for (const v of bundle.variables) if (!store.getVariable(v.id)) store.addVariable(v);
  for (const p of bundle.providers) if (!store.data.providers.some((x) => x.id === p.id)) store.addProvider(p);
  for (const t of bundle.envTemplates) if (!store.data.envTemplates.some((x) => x.id === t.id)) store.addEnvTemplate(t);
  // Zuordnungen: ein vorhandener Eintrag mit gleichem Schluessel (kind, repo, stage) bleibt wie er ist.
  for (const m of bundle.resourceMap ?? []) if (!(store.data.resourceMap ?? []).some((x) => x.kind === m.kind && x.repo === m.repo && (x.stage ?? "") === (m.stage ?? ""))) store.setResourceMap(m);
  return { added, skipped, addedStages: newStages.map((d) => d.id) };
}
