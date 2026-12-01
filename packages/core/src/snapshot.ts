import { sha256Hex } from "./sha256.js";
import type { StageKind } from "./stages.js";
import { isWorkerPlace, type Place, type SecretEntry, type VariableEntry } from "./types.js";

/** Deepest nesting `canonicalJson` accepts. A real inventory is shallow; a hostile team file is not. */
export const MAX_CANONICAL_DEPTH = 32;

/** A value nested deeper than `MAX_CANONICAL_DEPTH`: refused instead of overflowing the stack. */
export class CanonicalDepthError extends Error {
  constructor() {
    super(`Wert ist tiefer als ${MAX_CANONICAL_DEPTH} Ebenen verschachtelt.`);
    this.name = "CanonicalDepthError";
  }
}

/** Stabile JSON-Darstellung: Schluessel sortiert, damit gleiche Inhalte denselben Hash ergeben. Wirft `CanonicalDepthError` bei zu tiefer Verschachtelung. */
export function canonicalJson(value: unknown, depth = 0): string {
  if (depth > MAX_CANONICAL_DEPTH) throw new CanonicalDepthError();
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item, depth + 1)).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k], depth + 1)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Whether a parsed value nests deeper than `limit` levels. Iterative, so a hostile value cannot overflow the stack while it is measured. */
export function exceedsDepth(value: unknown, limit: number = MAX_CANONICAL_DEPTH): boolean {
  const stack: [unknown, number][] = [[value, 0]];
  while (stack.length > 0) {
    const [v, d] = stack.pop()!;
    if (v === null || typeof v !== "object") continue;
    if (d >= limit) return true;
    for (const child of Array.isArray(v) ? v : Object.values(v)) stack.push([child, d + 1]);
  }
  return false;
}

export function hashOf(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

const placeLabel = (p: Place): string => isWorkerPlace(p) ? `Cloudflare Worker ${p.script} (${p.accountId})${p.name ? ` als ${p.name}` : ""}` : `${p.repo} (${p.scope === "environment" ? `environment ${p.environment ?? "?"}` : p.scope === "organization" ? "organization" : "repository"})${p.name ? ` als ${p.name}` : ""}`;

/**
 * Was zum Zeitpunkt einer Pruefung galt: Ziele, Anbieter, Parameter, Stage, Art der Stage, alte Kennung.
 * Aendert sich eines davon bis zur Bestaetigung, wird nicht geschrieben (der Eintrag koennte umgebogen worden sein).
 */
export function issuanceSnapshot(secret: SecretEntry, kind: StageKind): string {
  return hashOf({ places: secret.places, provider: secret.provider, params: hashOf(secret.params), stage: secret.stage, stageKind: kind, externalId: secret.externalId ?? null });
}

/** Inhalt einer Freigabe-Anfrage: lesbare Sicht fuer das Portal plus Hash ueber alles, was die Ausfuehrung bestimmt. */
export interface ApprovalSnapshot {
  hash: string;
  /** Anzeige fuer den Menschen. Nie ein geheimer Wert (Variablen-Sollwerte sind Konfiguration). */
  view: Record<string, string | number | null | string[]>;
}

export function secretApprovalSnapshot(secret: SecretEntry): ApprovalSnapshot {
  const view = { secret: secret.id, name: secret.name, provider: secret.provider, stage: secret.stage, ttlDays: secret.ttlDays ?? null, places: secret.places.map(placeLabel), paramsHash: hashOf(secret.params).slice(0, 12) };
  return { hash: hashOf({ view, places: secret.places, params: hashOf(secret.params) }), view };
}

export function variableApprovalSnapshot(v: VariableEntry): ApprovalSnapshot {
  const view = { variable: v.id, name: v.name, value: v.value, stage: v.stage, places: v.places.map(placeLabel) };
  // The load source is part of the binding (not of the view): a change of `from` after the approval makes the approval stale.
  return { hash: hashOf({ view, places: v.places, from: v.from ?? null }), view };
}
