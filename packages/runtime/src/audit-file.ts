import { appendFile, chmod, mkdir, readFile } from "node:fs/promises";
import { dirname, relative, resolve, isAbsolute } from "node:path";
import { filterAudit, type AuditEntry, type AuditFilter, type AuditSink } from "./audit.js";

/**
 * The audit log as an append-only JSON Lines file (mode 600), written by the portal process, never by the agent. Each `append` opens the
 * file for appending, writes one line and returns when the write is done; a failure throws and so fails the agent action.
 */
export class FileAuditSink implements AuditSink {
  readonly path: string;
  readonly #dataDir: string | undefined;
  #ready = false;

  /** `dataDir`: the folder secret-desk owns. A log folder inside it is tightened to 700; one outside it (chosen by the user) only when this class made it. */
  constructor(path: string, options: { dataDir?: string } = {}) {
    this.path = path;
    this.#dataDir = options.dataDir === undefined ? undefined : resolve(options.dataDir);
  }

  #insideDataDir(dir: string): boolean {
    if (this.#dataDir === undefined) return false;
    const rel = relative(this.#dataDir, resolve(dir));
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  }

  async append(entry: AuditEntry): Promise<void> {
    if (!this.#ready) {
      // `mkdir` names the first folder it had to make: absent when the folder was there already.
      const made = await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      // A folder made earlier may be looser than 700. Tightened only when it is ours: made just now, or inside the data folder. A folder the
      // user chose (a shared one, a home folder) belongs to somebody else and is left as it is. Best effort.
      if (made !== undefined || this.#insideDataDir(dirname(this.path))) await chmod(dirname(this.path), 0o700).catch(() => undefined);
      this.#ready = true;
    }
    await appendFile(this.path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    // `mode` only applies to a new file: a file created by something else (or with a looser mode) is tightened.
    await chmod(this.path, 0o600);
  }

  async recent(filter?: AuditFilter): Promise<AuditEntry[]> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch {
      return [];
    }
    const entries: AuditEntry[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line) as AuditEntry);
      } catch {
        /* a torn line is skipped; the rest of the log stays readable */
      }
    }
    return filterAudit(entries, filter);
  }
}
