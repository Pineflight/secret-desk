import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { findForbiddenField, isCheckedRoute } from "./response-filter.js";

export interface DeskClientOptions {
  baseUrl?: string;
  token?: string;
  fetch?: typeof fetch;
  /** Agent name sent as x-agent-name (default: SECRET_DESK_AGENT_NAME, else "claude"). */
  agentName?: string;
  /** Session id sent as x-agent-session (default: SECRET_DESK_AGENT_SESSION, else a random id per process). */
  agentSession?: string;
  /** Allow a plain http:// URL that is not this machine (default: SECRET_DESK_ALLOW_INSECURE_HTTP=1). The token then crosses the network in clear text. */
  allowInsecureHttp?: boolean;
}

/** Per-call context for the audit trail: item key (header x-item-key) and a short reason (header x-agent-reason). */
export interface RequestMeta {
  itemKey?: string;
  reason?: string;
}

export class DeskApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "DeskApiError";
  }
}

const PROCESS_SESSION = randomUUID();

const LOOPBACK_HOSTNAME = /^(127(\.\d{1,3}){3}|localhost|\[::1\])$/i;

/**
 * A plain http:// URL to another machine would send the bearer token in clear text: refused unless the owner allows it
 * (SECRET_DESK_ALLOW_INSECURE_HTTP=1, for a portal in a trusted network). https:// and loopback are always fine.
 */
export function insecureUrlProblem(baseUrl: string, allow: boolean): string | null {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return `SECRET_DESK_URL is not a valid URL: ${baseUrl}`;
  }
  if (allow || url.protocol !== "http:" || LOOPBACK_HOSTNAME.test(url.hostname)) return null;
  return `Refusing to send the agent token over plain http to ${url.host}. Use https://, or set SECRET_DESK_ALLOW_INSECURE_HTTP=1 if the portal is in a trusted network and you accept that the token travels in clear text.`;
}

/** Header values stay printable ASCII without control characters and short. */
export function headerSafe(value: string, max: number): string {
  return value.replace(/[^\x20-\x7e]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

const readTokenFile = async (file: string): Promise<string> => {
  try {
    return (await readFile(file, "utf8")).trim();
  } catch {
    return "";
  }
};

/**
 * Token of the agent access: SECRET_DESK_AGENT_TOKEN, else the file named by SECRET_DESK_AGENT_TOKEN_FILE,
 * else ~/.secret-desk/agent-token. The token is never printed and never part of an error message.
 */
export async function resolveAgentToken(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const fromEnv = env.SECRET_DESK_AGENT_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const file = env.SECRET_DESK_AGENT_TOKEN_FILE?.trim() || join(homedir(), ".secret-desk", "agent-token");
  const fromFile = await readTokenFile(file);
  if (fromFile) return fromFile;
  throw new Error(`No agent token found. Set SECRET_DESK_AGENT_TOKEN or SECRET_DESK_AGENT_TOKEN_FILE, or create the file ${file} (secret-desk agent-token create).`);
}

const PENDING_HINT =
  "Nothing has happened yet. Show the summary to the user in chat and ask. Only after the user agrees, call desk_execute_approval with this approvalId and the code the user gives you. Never invent, guess or reuse a code.";

const isPending = (data: unknown): data is Record<string, unknown> =>
  typeof data === "object" && data !== null && (data as { status?: unknown }).status === "pending-approval";

/** Clear message per status; the portal's own text is kept (it never contains a value). */
function errorMessage(status: number, text: string, statusText: string): string {
  let message = statusText;
  try {
    message = (JSON.parse(text) as { error?: string }).error ?? message;
  } catch {
    /* not JSON */
  }
  if (status === 409) return `${message || "Conflict"} A browser run is already in progress (run-in-progress). Check desk_run_status or desk_cancel_run; do not start another.`;
  if (status === 503) return `${message || "Unavailable"} Agent actions are disabled on this portal (kill switch). Do not retry; tell the owner.`;
  if (status === 403) return `${message || "Forbidden"} The agent token scope or the stage policy does not allow this. Do not work around it; tell the user.`;
  if (status === 401) return `${message || "Unauthorized"} The agent token is missing, expired or revoked. Tell the user.`;
  return message;
}

/** Thin client for the agent interface of the portal (local or remote). Answers carry metadata only. */
export class DeskClient {
  readonly #base: string;
  readonly #token: string | undefined;
  readonly #fetch: typeof fetch;
  readonly #agentName: string;
  readonly #agentSession: string;
  readonly #allowInsecureHttp: boolean;

  constructor(options: DeskClientOptions = {}) {
    this.#base = (options.baseUrl ?? (process.env.SECRET_DESK_URL?.trim() || "http://127.0.0.1:4747")).replace(/\/$/, "");
    this.#token = options.token;
    this.#fetch = options.fetch ?? fetch;
    this.#agentName = headerSafe(options.agentName ?? process.env.SECRET_DESK_AGENT_NAME ?? "", 64) || "claude";
    this.#agentSession = headerSafe(options.agentSession ?? process.env.SECRET_DESK_AGENT_SESSION ?? "", 64) || PROCESS_SESSION;
    this.#allowInsecureHttp = options.allowInsecureHttp ?? process.env.SECRET_DESK_ALLOW_INSECURE_HTTP === "1";
  }

  async request<T>(method: string, path: string, body?: unknown, meta: RequestMeta = {}): Promise<T> {
    const insecure = insecureUrlProblem(this.#base, this.#allowInsecureHttp);
    if (insecure) throw new DeskApiError(0, insecure);
    const token = this.#token ?? (await resolveAgentToken());
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      "x-agent-name": this.#agentName,
      "x-agent-session": this.#agentSession,
      "x-secret-desk-lang": "en",
    };
    const itemKey = meta.itemKey ? headerSafe(meta.itemKey, 100) : "";
    if (itemKey) headers["x-item-key"] = itemKey;
    const reason = meta.reason ? headerSafe(meta.reason, 200) : "";
    if (reason) headers["x-agent-reason"] = reason;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let res: Response;
    try {
      res = await this.#fetch(`${this.#base}/api/agent${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new DeskApiError(0, `Portal not reachable at ${this.#base}. Is it running and is SECRET_DESK_URL right?`);
    }
    const text = await res.text();
    if (!res.ok) throw new DeskApiError(res.status, errorMessage(res.status, text, res.statusText));
    const data = (text ? (res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text) : null) as T;
    if (typeof data === "object" && data !== null && isCheckedRoute(path)) {
      const hit = findForbiddenField(data);
      if (hit) throw new DeskApiError(0, `Response refused: field "${hit}" looks like a secret value, which an agent never receives. Tell the owner; the content was not returned.`);
    }
    if (res.status === 202 && isPending(data)) return { ...data, agentInstructions: PENDING_HINT } as T;
    return data;
  }
}
