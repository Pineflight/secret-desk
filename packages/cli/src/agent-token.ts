import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { AgentTokenStore } from "@secret-desk/runtime";
import type { Io } from "./index.js";

// `secret-desk agent-token create|list|revoke` (SD-129): scoped tokens for agents. The secret goes to a file (mode 600) and is never
// printed: the command prints the path of the file and the scope. The portal reads the same store (see `AgentTokenStore`).

const USAGE = "agent-token create --name <n> --tools a,b|* --stages s1,s2|* [--expires JJJJ-MM-TT] [--dir <pfad>] | agent-token list [--dir <pfad>] | agent-token revoke --name <n> [--dir <pfad>]";

/** The folder of the token store: `--dir`, else SECRET_DESK_AGENT_TOKENS_DIR, else ~/.secret-desk (where the portal looks by default). */
function storeDir(dir: string | undefined): string {
  return dir || process.env["SECRET_DESK_AGENT_TOKENS_DIR"]?.trim() || join(homedir(), ".secret-desk");
}

const csvList = (text: string): string[] => text.split(",").map((x) => x.trim()).filter(Boolean);

/** A date (JJJJ-MM-TT) becomes the end of that day (UTC): the token still works on that day. */
function expiryOf(text: string | undefined): string | null {
  if (text === undefined) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(Date.parse(`${text}T00:00:00Z`))) throw new Error("--expires: Datum als JJJJ-MM-TT");
  return `${text}T23:59:59.999Z`;
}

export async function agentTokenCmd(args: string[], io: Io): Promise<number> {
  const sub = args[0]?.startsWith("-") ? undefined : args[0];
  const rest = sub === undefined ? args : args.slice(1);
  const { values } = parseArgs({ args: rest, options: { name: { type: "string" }, tools: { type: "string" }, stages: { type: "string" }, expires: { type: "string" }, dir: { type: "string" } } });
  const store = new AgentTokenStore(storeDir(values.dir));
  switch (sub) {
    case "create": {
      if (!values.name || !values.tools || !values.stages) throw new Error(USAGE);
      const tools = csvList(values.tools);
      const stages = csvList(values.stages);
      const made = await store.create({ name: values.name, tools, stages, expires: expiryOf(values.expires) });
      io.out(`Token-Datei: ${made.file}`);
      io.out(`Werkzeuge: ${tools.join(", ")}`);
      io.out(`Stages: ${stages.join(", ")}`);
      io.out(`Gilt bis: ${values.expires ?? "unbegrenzt"}`);
      io.out("Der Token steht nur in der Datei (Modus 600) und wird nie angezeigt: den Pfad in SECRET_DESK_AGENT_TOKEN_FILE der Agenten-Umgebung eintragen.");
      return 0;
    }
    case "list": {
      const tokens = await store.list();
      if (tokens.length === 0) io.out("Keine Agenten-Token.");
      for (const t of tokens) io.out(`${t.name.padEnd(24)} Werkzeuge: ${t.tools.join(",")}  Stages: ${t.stages.join(",")}  gilt bis: ${t.expires ?? "unbegrenzt"}  angelegt: ${t.createdAt}${t.revoked ? "  WIDERRUFEN" : ""}`);
      return 0;
    }
    case "revoke": {
      if (!values.name) throw new Error(USAGE);
      if (!(await store.revoke(values.name))) throw new Error(`Es gibt keinen aktiven Token mit dem Namen ${values.name}.`);
      io.out(`Token ${values.name} widerrufen: er gilt sofort nicht mehr. Die Datei ${store.tokenFile(values.name)} kann geloescht werden.`);
      return 0;
    }
    default:
      throw new Error(USAGE);
  }
}
