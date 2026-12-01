import { appendFile, chmod, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { filterAudit, type AuditEntry, type AuditFilter, type AuditSink } from "./audit.js";

/**
 * The audit log as an append-only JSON Lines file (mode 600), written by the portal process, never by the agent. Each `append` opens the
 * file for appending, writes one line and returns when the write is done; a failure throws and so fails the agent action.
 */
export class FileAuditSink implements AuditSink {
  readonly path: string;
  #ready = false;

  constructor(path: string) {
    this.path = path;
  }

  async append(entry: AuditEntry): Promise<void> {
    if (!this.#ready) {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      // A folder made earlier may be looser than 700: tightened, best effort (it may be a shared folder that belongs to somebody else).
      await chmod(dirname(this.path), 0o700).catch(() => undefined);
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
