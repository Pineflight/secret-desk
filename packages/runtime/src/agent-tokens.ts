import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LEGACY_TOKEN_NAME, MUTATING_TOOLS, READ_TOOLS, toolId, type AgentTokenScope } from "./agent-policy.js";
import { PolicyError } from "./agent-api-core.js";
import { constantTimeEqual } from "./approvals.js";

// Scoped agent tokens (SD-129), Node side. A token is a random secret in its own file (mode 600, outside the repository). The portal keeps
// only its SHA-256 hash and the metadata in `agent-tokens.json` (mode 600). The secret is written to the file and never returned, printed
// or logged: the human hands the file path to the agent's environment (`SECRET_DESK_AGENT_TOKEN_FILE`). The legacy single agent token keeps
// working elsewhere (it carries `FULL_AGENT_SCOPE`).

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const KNOWN_TOOLS: readonly string[] = [...READ_TOOLS, ...MUTATING_TOOLS];

/** What the store keeps about a token (the hash is never shown by `list`). */
export interface AgentTokenRecord {
  name: string;
  /** Unique per creation: the principal id of the agent identity. Absent in files written before it existed (the name stands in). */
  id?: string;
  /** Tool ids without the `desk_` prefix, or `*`. */
  tools: string[];
  /** Stage ids, or `*`. */
  stages: string[];
  /** ISO time after which the token no longer works, or null. */
  expires: string | null;
  createdAt: string;
  revoked: boolean;
  /** SHA-256 (hex) of the token secret. */
  hash: string;
}

export type AgentTokenInfo = Omit<AgentTokenRecord, "hash">;

interface Document {
  version: 1;
  tokens: AgentTokenRecord[];
}

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

export class AgentTokenStore {
  readonly #dir: string;
  readonly #now: () => Date;

  /** `dir`: the folder that holds `agent-tokens.json` and the `agent-tokens/` folder with the token files. */
  constructor(dir: string, options: { now?: () => Date } = {}) {
    this.#dir = dir;
    this.#now = options.now ?? ((): Date => new Date());
  }

  get file(): string {
    return join(this.#dir, "agent-tokens.json");
  }

  /** The path of the file that holds the secret of the token `name`. */
  tokenFile(name: string): string {
    return join(this.#dir, "agent-tokens", `${name}.token`);
  }

  async #read(): Promise<Document> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch {
      return { version: 1, tokens: [] };
    }
    const doc = JSON.parse(text) as Document;
    return { version: 1, tokens: Array.isArray(doc.tokens) ? doc.tokens : [] };
  }

  async #write(doc: Document): Promise<void> {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    // A folder made earlier (or by something else) may be looser than 700: tightened, best effort (it may belong to somebody else).
    await chmod(this.#dir, 0o700).catch(() => undefined);
    const tmp = `${this.file}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, this.file);
    await chmod(this.file, 0o600);
  }

  /**
   * Creates a token and writes its secret to `agent-tokens/<name>.token` (mode 600, never overwritten). Returns the name and the path of
   * the file, never the secret. `tools` and `stages` default to nothing: a token that lists nothing can do nothing.
   */
  async create(input: { name: string; tools: string[]; stages: string[]; expires?: string | null }): Promise<{ name: string; file: string }> {
    if (input.name === LEGACY_TOKEN_NAME) throw new PolicyError("Der Name legacy gehoert dem alten Einzel-Token.");
    if (!NAME.test(input.name)) throw new PolicyError("Der Name des Tokens darf nur Buchstaben, Ziffern, Punkt, Unterstrich und Bindestrich enthalten (hoechstens 40 Zeichen).");
    const tools = [...new Set(input.tools.map(toolId))];
    const unknown = tools.filter((t) => t !== "*" && !KNOWN_TOOLS.includes(t));
    if (unknown.length > 0) throw new PolicyError(`Unbekannte Werkzeuge: ${unknown.join(", ")}`);
    const stages = [...new Set(input.stages)];
    if (tools.length === 0 || stages.length === 0) throw new PolicyError("Ein Token braucht mindestens ein Werkzeug und eine Stage.");
    const expires = input.expires ?? null;
    if (expires !== null && Number.isNaN(Date.parse(expires))) throw new PolicyError("Das Ablaufdatum des Tokens ist ungueltig.");
    const doc = await this.#read();
    if (doc.tokens.some((t) => t.name === input.name && !t.revoked)) throw new PolicyError(`Ein Token mit diesem Namen gibt es schon: ${input.name}`);
    const secret = `sdat_${randomBytes(32).toString("base64url")}`;
    const file = this.tokenFile(input.name);
    // Only the owner enters these folders: a process of the same user outside the owner's tools is the agent sandbox's business (docs/SECURITY-MODEL.md).
    const tokenDir = join(this.#dir, "agent-tokens");
    await mkdir(tokenDir, { recursive: true, mode: 0o700 });
    await chmod(tokenDir, 0o700).catch(() => undefined);
    // `wx`: an existing file (of a revoked token with the same name, or something else) is never overwritten.
    try {
      await writeFile(file, `${secret}\n`, { mode: 0o600, flag: "wx" });
    } catch {
      throw new PolicyError(`Die Token-Datei gibt es schon: ${file}`);
    }
    doc.tokens = doc.tokens.filter((t) => t.name !== input.name);
    doc.tokens.push({ name: input.name, id: randomBytes(8).toString("hex"), tools, stages, expires, createdAt: this.#now().toISOString(), revoked: false, hash: sha256(secret) });
    await this.#write(doc);
    return { name: input.name, file };
  }

  /**
   * The scope of the token a request carries, or null (unknown, revoked, expired). Compares the hash with every stored hash in constant
   * time per comparison and does not stop at the first match, so the time says nothing about which token matched.
   */
  async verify(bearer: string): Promise<AgentTokenScope | null> {
    const wanted = sha256(bearer.trim());
    const nowMs = this.#now().getTime();
    let found: AgentTokenRecord | null = null;
    for (const t of (await this.#read()).tokens) {
      if (constantTimeEqual(wanted, t.hash) && !t.revoked && (t.expires === null || Date.parse(t.expires) > nowMs)) found = t;
    }
    return found ? { name: found.name, ...(found.id ? { id: found.id } : {}), tools: [...found.tools], stages: [...found.stages] } : null;
  }

  /** Every token without its hash. */
  async list(): Promise<AgentTokenInfo[]> {
    return (await this.#read()).tokens.map(({ hash: _hash, ...info }) => ({ ...info, tools: [...info.tools], stages: [...info.stages] }));
  }

  /** Revokes a token: it stops working at once. The file stays (for the human to remove). False when there is no such active token. */
  async revoke(name: string): Promise<boolean> {
    const doc = await this.#read();
    const t = doc.tokens.find((x) => x.name === name && !x.revoked);
    if (!t) return false;
    t.revoked = true;
    await this.#write(doc);
    return true;
  }
}
