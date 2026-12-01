import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ensureConfigFile, exportTeamBundle } from "@secret-desk/core";
import { AgentTokenStore, createLocalRuntime, hostHome, startLiveCheckScheduler, startSignInScheduler, startupTeamSync, type Runtime } from "@secret-desk/runtime";
import { PortalSession, agentTokenPath, agentTokensDir, allowedHosts, extraHostsFromEnv, loadOrCreateAgentToken, loadOrCreateLaunchSecret, warnOnLanHosts } from "./security";

export interface Desk {
  rt: Runtime;
  session: PortalSession;
  agentToken: string;
  /** Scoped agent tokens (`secret-desk agent-token create`), next to the legacy token. */
  agentTokens: AgentTokenStore;
  hosts: Set<string>;
  demo: boolean;
}

const g = globalThis as { __secretDesk?: Promise<Desk> };

/** Ohne SECRET_DESK_LAUNCH_SECRET_FILE bleibt es beim neuen Startgeheimnis je Start. */
async function launchSecretOptions(): Promise<{ launchSecret?: string }> {
  const file = process.env.SECRET_DESK_LAUNCH_SECRET_FILE?.trim();
  if (!file || process.env.SECRET_DESK_NO_LAUNCH_SECRET === "1") return {};
  return { launchSecret: await loadOrCreateLaunchSecret(file) };
}

/**
 * Options of the demo runtime: simulated GitHub, its own environment, and no vault at all (`vault: null`), so the demo never opens
 * the real vault file or the key store of the machine.
 */
export function demoRuntimeOptions(fetch: typeof globalThis.fetch): Parameters<typeof createLocalRuntime>[1] {
  return { watchInventory: true, fetch, vault: null, env: { GITHUB_DEMO_TOKEN: "demo" } as unknown as NodeJS.ProcessEnv };
}

async function init(): Promise<Desk> {
  const demo = process.env.SECRET_DESK_DEMO === "1";
  const configPath = process.env.SECRET_DESK_CONFIG ?? resolve(process.cwd(), "../../secret-desk.config.yaml");
  // Demo: simuliertes GitHub, eigener Agenten-Token im Temp-Ordner, keine echten Anfragen. The simulated team repository holds the local team
  // file with a few changes (read lazily: the runtime exists by the time the first request arrives).
  let demoRuntime: Runtime | undefined;
  const demoModule = demo ? await import("./demo") : undefined;
  const options: Parameters<typeof createLocalRuntime>[1] = demoModule
    ? demoRuntimeOptions(await demoModule.createDemoFetch({ teamFile: () => demoModule.deriveDemoTeamFile(exportTeamBundle(demoRuntime!.inventory.data)) }))
    : { watchInventory: true, persistSignIn: true };
  // Container: fehlt die Datei unter SECRET_DESK_CONFIG, wird eine Minimalkonfiguration angelegt (statt ENOENT) und der Assistent startet.
  if (process.env.SECRET_DESK_CONFIG && !demo) await ensureConfigFile(configPath);
  const rt = await createLocalRuntime(configPath, options);
  demoRuntime = rt;
  // Demo with team sync in the configuration: remember a past sync before the first check, so the preview is "changed in the repository", not a conflict.
  await demoModule?.seedDemoTeamSync(rt);
  void startupTeamSync(rt);
  // Demo: erlaubter Ordner im Temp-Ordner des Systems (die Beispielkonfiguration nennt /tmp, das es unter Windows nicht gibt).
  if (demo) rt.config.policy.envRoots = [join(tmpdir(), "secret-desk-demo")];
  const legacyTokenFile = demo ? join(tmpdir(), "secret-desk-demo", "agent-token") : agentTokenPath(hostHome(rt.host));
  const extraHosts = extraHostsFromEnv();
  warnOnLanHosts(extraHosts, process.env, console.warn);
  const desk: Desk = {
    rt,
    session: new PortalSession(await launchSecretOptions()),
    agentToken: await loadOrCreateAgentToken(legacyTokenFile),
    agentTokens: new AgentTokenStore(agentTokensDir(legacyTokenFile)),
    hosts: allowedHosts(rt.config.server.port, extraHosts),
    demo,
  };
  const launchUrl = desk.session.launchUrl(rt.config.server.port);
  if (launchUrl) console.log(`\nsecret-desk: Portal oeffnen unter\n  ${launchUrl}\n(Die Adresse enthaelt ein Startgeheimnis; nicht weitergeben.)\n`);
  // Abgelaufene, nicht bestaetigte Werte verwerfen (der neue Wert wird beim Anbieter wieder geloescht).
  // The timer only calls the sweep hook of the runtime; every access checks its own deadline, so nothing depends on this timer.
  setInterval(() => void rt.sweep().catch(() => undefined), 60_000).unref();
  // Check the browser sign-ins in the background (automation.signInCheckHours), so expired sessions show up before a renewal needs one.
  if (!demo) {
    startSignInScheduler(rt);
    // Weekly live check (automation.liveCheckDays): a read-only test of every integration and a dry run of every recipe, so a provider change shows up in a week.
    startLiveCheckScheduler(rt);
  }
  return desk;
}

/** Ein Portal-Zustand je Prozess (Laufzeit, Sitzung, Agenten-Token). Nur im Arbeitsspeicher. */
export function getDesk(): Promise<Desk> {
  g.__secretDesk ??= init();
  return g.__secretDesk;
}
