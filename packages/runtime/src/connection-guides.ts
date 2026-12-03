import { ANTHROPIC_KEY_KIND_PROBLEM, GOOGLE_REDIRECT_URI, googleCredentialProblem, isAnthropicAdminKey, isAnthropicApiKey } from "@secret-desk/providers/portable";
import { parseStripeConnectionId, type StripeAccountMode } from "@secret-desk/core/portable";

/** Beschreibung der Zugaenge, mit denen das Portal arbeitet: Wofuer, wo man ihn anlegt und was er koennen muss. Keine Werte. */
export interface ConnectionGuide {
  label: string;
  description: string;
  /** Feste Seite des Anbieters. */
  url: string;
  /** Seite mit vorausgefuellten Feldern, falls der Anbieter es per Link erlaubt. */
  openUrl?: string;
  steps: string[];
  /** Rechte, die der Zugang braucht. */
  permissions: string[];
}

/** Direktlink auf die Service Accounts eines Stacks, nur fuer eine plausible https-Stack-Adresse. */
export function grafanaServiceAccountsUrl(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined;
  try {
    const u = new URL(baseUrl);
    return u.protocol === "https:" && !u.username && !u.password ? `${u.origin}${u.pathname.replace(/\/+$/, "")}/org/serviceaccounts` : undefined;
  } catch {
    return undefined;
  }
}

/** Guide of a Stripe connection bound to one account and mode (`stripe:<acct_id>:<mode>`). */
function stripeAccountGuide(account: string, mode: StripeAccountMode): ConnectionGuide {
  const live = mode === "live";
  const base = live ? `https://dashboard.stripe.com/${account}/apikeys` : `https://dashboard.stripe.com/${account}/test/apikeys`;
  return {
    label: `Stripe ${account} (${live ? "Live" : "Sandbox"})`,
    description: live
      ? `Legt Webhook-Endpunkte im Live-Modus des Kontos ${account} an und widerruft sie. Wird von Eintraegen mit diesem Konto fuer Stages der Art live genutzt.`
      : `Legt Webhook-Endpunkte in der Sandbox des Kontos ${account} an und widerruft sie. Wird von Eintraegen mit diesem Konto fuer Stages der Art test und dev genutzt.`,
    url: base,
    steps: [
      "Mit \"Mit Anmeldung verbinden\" erzeugt das Portal den Schluessel selbst im Browserfenster.",
      `Von Hand: im Dashboard des Kontos ${account} (${live ? "Live" : "Sandbox"}) einen eingeschraenkten Schluessel erstellen.`,
      "Alle Ressourcen auf \"None\" lassen und nur \"Webhook Endpoints, Event Destinations\" auf \"Write\" setzen.",
      live ? "Der Schluessel beginnt mit rk_live_. Ein Sandbox-Schluessel (rk_test_) wird hier abgelehnt." : "Der Schluessel beginnt mit rk_test_. Ein Live-Schluessel (rk_live_) wird hier abgelehnt.",
      `Das Portal prueft beim Test, dass der Schluessel zum Konto ${account} gehoert.`,
    ],
    permissions: ["Webhook Endpoints, Event Destinations: Write (schliesst Lesen ein)", "Optional Balance: Read (Funktionstest des Schluessels, ohne das Recht nur ein Hinweis)"],
  };
}

export function connectionGuide(id: string, owner: string, options: { grafanaBaseUrl?: string; teamRepo?: string; teamRights?: string[] } = {}): ConnectionGuide | undefined {
  const stripeAccount = parseStripeConnectionId(id);
  if (stripeAccount) return stripeAccountGuide(stripeAccount.account, stripeAccount.mode);
  switch (id) {
    case "github": {
      const q = new URLSearchParams({
        name: "secret-desk",
        description: "secret-desk: Secrets und Variablen verwalten",
        target_name: owner,
        expires_in: "90",
        secrets: "write",
        actions_variables: "write",
        environments: "write",
        contents: "read",
        metadata: "read",
      });
      return {
        label: "GitHub",
        description: "Schreibt Secrets und Variablen in die Repositories. Hier liegen am Ende alle Werte.",
        url: "https://github.com/settings/personal-access-tokens/new",
        openUrl: `https://github.com/settings/personal-access-tokens/new?${q.toString()}`,
        steps: [
          "Der Link oeffnet das Formular mit Name, Eigentuemer, Ablauf (90 Tage) und Rechten schon eingetragen: kurz gegenpruefen.",
          "Unter Repository access \"Only select repositories\" waehlen und nur die Repositories ankreuzen, die das Portal verwalten soll (das kann GitHub nicht vorausfuellen).",
          "Token erzeugen, kopieren und unten einfuegen.",
          "Fuer Organisations-Secrets braucht der Token zusaetzlich das Organisationsrecht \"Secrets\" (Read and write).",
          "Optional: Contents (Read-only). Damit liest der Stage-Vergleich die Workflow-Dateien (.github/workflows) und zeigt, welche Secrets und Variablen sie brauchen. Ohne das Recht funktioniert alles andere; lokal verknuepfte Repositories brauchen es nicht.",
        ],
        permissions: ["Secrets: Read and write", "Variables: Read and write", "Environments: Read and write (needed for environment secrets)", "Contents: Read (optional, to read workflow files)", "Metadata: Read"],
      };
    }
    case "team-sync": {
      const repo = options.teamRepo ?? "";
      const [repoOwner, repoName] = repo.split("/");
      const rights = options.teamRights ?? ["Contents: Read", "Metadata: Read"];
      const q = new URLSearchParams({
        name: "secret-desk team sync",
        description: "secret-desk: Team-Datei im Team-Repository lesen und schreiben (keine Werte)",
        target_name: repoOwner || owner,
        expires_in: "90",
        contents: rights.some((r) => r.startsWith("Contents: Read and write")) ? "write" : "read",
        ...(rights.some((r) => r.startsWith("Pull requests")) ? { pull_requests: "write" } : {}),
        metadata: "read",
      });
      return {
        label: "Team-Repository",
        description: "Liest (und, wenn eingestellt, schreibt) die Team-Datei im privaten GitHub-Repository. Ohne eigenes Token hier wird die GitHub-Integration verwendet; bei einer GitHub App fordert das Portal je Lauf ein kurzlebiges Token nur fuer dieses Repository an. Die Datei enthaelt nur Struktur, keine Werte.",
        url: "https://github.com/settings/personal-access-tokens/new",
        openUrl: `https://github.com/settings/personal-access-tokens/new?${q.toString()}`,
        steps: [
          "Nur noetig, wenn die GitHub-Integration nicht reicht (zum Beispiel ein PAT ohne Zugriff auf das Team-Repository). Fine-grained Tokens lassen sich bei GitHub nicht per API erzeugen.",
          `Der Link oeffnet das Formular mit Name, Eigentuemer${repoOwner ? ` (${repoOwner})` : ""}, Ablauf (90 Tage) und Rechten schon eingetragen: kurz gegenpruefen.`,
          `Unter Repository access "Only select repositories" waehlen und genau ${repoName ? `${repoName}` : "das Team-Repository"} ankreuzen (das kann GitHub nicht vorausfuellen).`,
          `Rechte: ${rights.join(", ")}.`,
          "Token erzeugen, kopieren und unten einfuegen. Er wird nie in eine Datei geschrieben.",
          "Mit Browser-Automatisierung (nicht im Container) laesst sich dafuer ein Eintrag mit dem Anbieter github-fine-grained-token anlegen; die Rechte oben gelten auch dort.",
        ],
        permissions: rights,
      };
    }
    case "cloudflare":
      return {
        label: "Cloudflare",
        description: "Erzeugt, prueft und widerruft weitere Cloudflare-Tokens (Benutzer-Tokens).",
        url: "https://dash.cloudflare.com/profile/api-tokens",
        steps: [
          "My Profile, API Tokens, \"Create Token\", dann die Vorlage \"Create additional tokens\" waehlen.",
          "Keine weiteren Rechte hinzufuegen: Ein Token, der Tokens erzeugen darf, kann Zugriff auf alle Ressourcen deines Benutzers vergeben.",
          "Ablauf kurz setzen (zum Beispiel 1 bis 7 Tage) und wenn moeglich die IP-Adresse des Rechners eintragen, auf dem das Portal laeuft.",
          "Konten und Zonen lassen sich im Portal nur auswaehlen, wenn das Token sie lesen darf. Mit der Vorlage geht das nicht: Dann die Konto-ID einmal von Hand als Standardwert eintragen (Cloudflare-Dashboard, Konto-Uebersicht, Konto-ID kopieren).",
          "Token erzeugen, kopieren und unten einfuegen.",
        ],
        permissions: [
          "User > API Tokens > Edit (nur in der Vorlage \"Create additional tokens\" waehlbar)",
        ],
      };
    case "cloudflare-turnstile":
      return {
        label: "Cloudflare Turnstile",
        description: "Erneuert das Secret eines Turnstile-Widgets. Eigener Token, weil das Recht zum Erzeugen von Tokens nicht mit anderen Rechten kombiniert werden kann.",
        url: "https://dash.cloudflare.com/profile/api-tokens",
        steps: [
          "My Profile, API Tokens, \"Create Token\", dann \"Create Custom Token\" waehlen.",
          "Recht \"Account, Turnstile, Edit\" hinzufuegen und unter Account Resources nur das Konto mit dem Widget waehlen.",
          "Ablauf kurz setzen, Token erzeugen, kopieren und unten einfuegen.",
        ],
        permissions: [
          "Account > Turnstile > Edit (der Name in Cloudflares Rechteliste kann abweichen, siehe GET /user/tokens/permission_groups)",
          "Konto-Ressource: nur das Konto mit dem Widget",
        ],
      };
    case "supabase":
      return {
        label: "Supabase",
        description: "Liest, erzeugt und loescht API-Keys von Supabase-Projekten ueber die Management-API und setzt Datenbank-Passwoerter.",
        url: "https://supabase.com/dashboard/account/tokens",
        steps: [
          "Account, Access Tokens, \"Generate new token\".",
          "Als Zugriff nur die Organisation bzw. die Projekte waehlen, deren Keys das Portal verwalten soll, und die oben genannten Rechte setzen. Ein Token kann nie mehr als deine eigene Rolle im Projekt (Owner oder Admin noetig).",
          "Ein Token mit vollem Kontozugriff (\"Legacy\") funktioniert auch, ist aber nicht empfohlen.",
          "Token kopieren und unten einfuegen. Er wird nur einmal angezeigt.",
        ],
        permissions: [
          "API Keys: Read-write (Keys erzeugen und loeschen)",
          "API Key Secrets: Read (Keys mit Wert lesen)",
          "Optional Project Settings: Read, Projects: Read (Projekt nachschlagen)",
          "Database config: Write (nur fuer supabase-db-password, das Datenbank-Passwort setzen)",
        ],
      };
    case "stripe-test":
    case "stripe-live": {
      const live = id === "stripe-live";
      return {
        label: live ? "Stripe (Live)" : "Stripe (Sandbox)",
        description: live
          ? "Legt Webhook-Endpunkte im Live-Modus an und widerruft sie. Wird fuer Stages der Art live bevorzugt."
          : "Legt Webhook-Endpunkte in der Sandbox an und widerruft sie. Wird fuer Stages der Art test bevorzugt.",
        url: "https://dashboard.stripe.com/apikeys",
        steps: [
          live ? "Developers, API keys, im Live-Modus \"Create restricted key\"." : "In der Sandbox: Developers, API keys, \"Create restricted key\".",
          "Alle Ressourcen auf \"None\" lassen und nur \"Webhook Endpoints\" auf \"Write\" setzen.",
          live ? "Der Schluessel beginnt mit rk_live_. Ein Sandbox-Schluessel (rk_test_) wird hier abgelehnt." : "Der Schluessel beginnt mit rk_test_. Ein Live-Schluessel (rk_live_) wird hier abgelehnt.",
          "Schluessel kopieren und unten einfuegen. Er wird nur einmal angezeigt.",
        ],
        permissions: [
          "Webhook Endpoints: Write (schliesst Lesen ein)",
          "Optional Balance: Read (Funktionstest des Schluessels, ohne das Recht nur ein Hinweis)",
        ],
      };
    }
    case "stripe":
      return {
        label: "Stripe",
        description: "Legt Webhook-Endpunkte an und widerruft sie, und liest damit deren Signaturschluessel.",
        url: "https://dashboard.stripe.com/apikeys",
        steps: [
          "Developers, API keys, \"Create restricted key\".",
          "Alle Ressourcen auf \"None\" lassen und nur \"Webhook Endpoints\" auf \"Write\" setzen.",
          "Pro Modus ein Schluessel: Sandbox (rk_test_) fuer Test-Stages, Live (rk_live_) fuer Produktion.",
          "Schluessel kopieren und unten einfuegen. Er wird nur einmal angezeigt.",
        ],
        permissions: [
          "Webhook Endpoints: Write (schliesst Lesen ein)",
          "Optional Balance: Read (Funktionstest des Schluessels, ohne das Recht nur ein Hinweis)",
        ],
      };
    case "resend":
      return {
        label: "Resend",
        description: "Erzeugt, listet und widerruft Resend-API-Keys.",
        url: "https://resend.com/api-keys",
        steps: [
          "API Keys, \"Create API Key\" mit der Berechtigung \"Full access\".",
          "Key kopieren und unten einfuegen. Er wird nur einmal angezeigt. Die von secret-desk erzeugten Keys sind dagegen eng gefasst (\"Sending access\", optional auf eine Domain beschraenkt).",
        ],
        permissions: [
          "Full access (nur dieser Typ darf API-Keys verwalten; \"Sending access\" kann nur Mails senden)",
        ],
      };
    case "revenuecat":
      return {
        label: "RevenueCat",
        description: "Liest Projekte, Apps und oeffentliche SDK-Schluessel von RevenueCat, damit Variablen wie Projekt-Kennung und SDK-Schluessel nicht abgetippt werden. Nur lesend.",
        url: "https://app.revenuecat.com",
        steps: [
          "Im RevenueCat-Dashboard das Projekt oeffnen: Project settings, API keys, \"+ New secret API key\" (Direktlink: https://app.revenuecat.com/projects/<Projekt-Kennung>/api-keys/new).",
          "Version v2 waehlen und bei \"Project configuration\" die Berechtigung \"Read only\" setzen, alle anderen Bereiche auf \"None\".",
          "Schluessel kopieren (er beginnt mit sk_) und unten einfuegen. Ein v1-Schluessel funktioniert mit der API v2 nicht.",
        ],
        permissions: ["Project configuration: Read only (Projekte, Apps und oeffentliche Schluessel lesen)", "Alle anderen Bereiche: None"],
      };
    case "revenuecat-write":
      return {
        label: "RevenueCat (Schreibzugriff)",
        description: "Eigener Schluessel mit Schreibrecht, nur damit secret-desk einen neuen Store-Schluessel (In-App-Purchase-Key von Apple, Dienstkonto-Schluessel von Google Play) aus dem Speicher direkt in die RevenueCat-App uebergibt. Die lesende Verbindung revenuecat bleibt davon getrennt.",
        url: "https://app.revenuecat.com",
        steps: [
          "Im RevenueCat-Dashboard das Projekt oeffnen: Project settings, API keys, \"+ New secret API key\" (Direktlink: https://app.revenuecat.com/projects/<Projekt-Kennung>/api-keys/new).",
          "Version v2 waehlen und bei \"Project configuration\" die Berechtigung \"Read & write\" setzen, alle anderen Bereiche auf \"None\". Das Rezept revenuecat-secret-api-key (projectConfiguration \"Read & write\") kann den Schluessel im angemeldeten Browser anlegen; er wird dann hier eingefuegt.",
          "Schluessel kopieren (er beginnt mit sk_) und unten einfuegen.",
        ],
        permissions: ["Project configuration: Read & write (Apps anlegen und Store-Schluessel hinterlegen)", "Alle anderen Bereiche: None"],
      };
    case "openai":
      return {
        label: "OpenAI",
        description: "Der Admin-Key der Organisation. Damit legt secret-desk Service-Accounts mit eigenem Schluessel in einem Projekt an und widerruft sie wieder.",
        url: "https://platform.openai.com/settings/organization/admin-keys",
        steps: [
          "In der OpenAI-Plattform unter Settings, Organization, Admin keys \"Create new admin key\" waehlen (nur Organisationsinhaber).",
          "Admin-Key kopieren (er beginnt mit sk-admin-) und unten einfuegen. Er wird nur einmal angezeigt.",
          "Einfacher geht es ueber \"Mit OpenAI verbinden\": der angemeldete Browser legt den Key an.",
        ],
        permissions: ["Admin-Key der Organisation (Projekte und Service-Accounts verwalten)"],
      };
    case "anthropic":
      return {
        label: "Anthropic",
        description: "Zwei Arten: Team-Organisation oder persoenlich. Mit dem Admin-Key einer Team-Organisation listet secret-desk Workspaces auf und prueft und deaktiviert API-Schluessel. Mit einem normalen API-Schluessel (auch ein persoenliches Konto) prueft secret-desk nur, dass er funktioniert; Workspaces und das Deaktivieren per API gibt es dann nicht. Neue API-Schluessel kann die Admin-API nicht anlegen: das geht nur in der Console, secret-desk macht es ueber den angemeldeten Browser.",
        url: "https://platform.claude.com/settings/keys",
        steps: [
          "Team-Organisation: in der Anthropic-Console unter Settings, Admin keys einen Admin-Key anlegen (nur Organisations-Admins). Er beginnt mit sk-ant-admin.",
          "Persoenlich: unter Settings, API keys einen normalen API-Schluessel anlegen. Er beginnt mit sk-ant-usr oder sk-ant-api. Der Schluessel wird nur einmal angezeigt.",
          "Den Schluessel kopieren und unten einfuegen. Einfacher geht es ueber \"Mit Anthropic verbinden\": der angemeldete Browser legt den Schluessel an.",
        ],
        permissions: ["Team: Admin-Key der Organisation (Workspaces lesen, API-Schluessel lesen und deaktivieren)", "Persoenlich: normaler API-Schluessel (nur Pruefung, dass er funktioniert)"],
      };
    case "google":
      return {
        label: "Google",
        description: "Meldet secret-desk bei Google an (OAuth 2.0 mit einem eigenen OAuth-Client). Damit aktiviert secret-desk APIs, legt Dienstkonten und Schluessel an und gibt dem Dienstkonto in der Play Console Zugriff auf Apps. Nur ein Refresh-Token wird gehalten, nie ein Passwort.",
        url: "https://console.cloud.google.com/apis/credentials",
        steps: [
          "Einmal in der Cloud-Konsole: Google Auth Platform (APIs und Dienste, OAuth-Zustimmungsbildschirm) einrichten, Nutzertyp Extern, die eigene Google-Adresse als Testnutzer eintragen.",
          "Unter Clients einen OAuth-Client vom Typ \"Desktop-App\" anlegen. Client-ID und Client-Secret kopieren.",
          "Hier beide eintragen und den Anmeldelink erzeugen. Der Link oeffnet sich im eigenen Browser: dort bei Google anmelden und beide Rechte erlauben.",
          `Danach laedt die Seite nicht (${GOOGLE_REDIRECT_URI}): das ist richtig. Die ganze Adresse aus der Adresszeile kopieren und hier einfuegen.`,
          "Steht der Zustimmungsbildschirm auf \"Testing\", laeuft das Refresh-Token nach 7 Tagen ab. Fuer eine dauerhafte Verbindung den Status auf \"In production\" setzen.",
        ],
        permissions: ["https://www.googleapis.com/auth/cloud-platform (Service Usage und IAM: APIs aktivieren, Dienstkonten und Schluessel)", "https://www.googleapis.com/auth/androidpublisher (Play Developer API: Nutzer und Rechte der Play Console)"],
      };
    case "grafana":
      return {
        label: "Grafana Cloud",
        description: "Erzeugt und widerruft Token von Service-Accounts in einem Grafana-Stack.",
        // Ohne Stack-Adresse fuehrt grafana.com/profile/org angemeldete Nutzer auf ihre Organisation (grafana.com/orgs braucht einen Slug und liefert 404).
        url: "https://grafana.com/profile/org",
        ...(grafanaServiceAccountsUrl(options.grafanaBaseUrl) ? { openUrl: grafanaServiceAccountsUrl(options.grafanaBaseUrl)! } : {}),
        steps: [
          "Den Stack oeffnen (ueber den Link oder in grafana.com unter Ihrer Organisation, dann \"Launch\").",
          "Im Stack unter Administration, Users and access, Service accounts einen Service-Account fuer secret-desk anlegen (Rolle Admin, damit er Tokens anderer Service-Accounts verwalten darf).",
          "Fuer diesen Service-Account einen Token mit kurzem Ablauf erzeugen, kopieren und unten einfuegen.",
          "Die Basis-Adresse des Stacks und die Id des Ziel-Service-Accounts tragen die Secrets im Inventar als Parameter.",
        ],
        permissions: [
          "serviceaccounts:write auf serviceaccounts:id:* (Token erzeugen und loeschen)",
          "serviceaccounts:read auf serviceaccounts:id:* (Token auflisten, pruefen)",
          "Praktisch: Service-Account des Stacks mit der Rolle Admin",
        ],
      };
    case "grafana-cloud":
      return {
        label: "Grafana Cloud (Konto)",
        description: "Erzeugt und widerruft Access-Policy-Token einer Grafana-Cloud-Organisation (grafana.com), zum Beispiel fuer Terraform oder einen Log-Shipper.",
        url: "https://grafana.com/profile/org",
        steps: [
          "In grafana.com unter Ihrer Organisation, Security, Access Policies eine Zugriffsrichtlinie fuer secret-desk anlegen.",
          "Der Richtlinie nur die Geltungsbereiche unten geben, sonst nichts.",
          "Fuer diese Richtlinie einen Token mit kurzem Ablauf erzeugen, kopieren und unten einfuegen.",
          "Die Id der Ziel-Richtlinie und ihre Region tragen die Secrets im Inventar als Parameter.",
          "Einfacher geht es ueber \"Mit Anmeldung verbinden\": der Browser meldet sich bei grafana.com an und legt Richtlinie und Token an.",
        ],
        permissions: [
          "accesspolicies:write (Token erzeugen)",
          "accesspolicies:read (Richtlinien auflisten)",
          "accesspolicies:delete (Token widerrufen; nicht sicher, ob der Bereich so heisst)",
          "stacks:read (Stacks auflisten)",
          "stack-service-accounts:write (Service-Accounts im Stack anlegen; nicht sicher, ob der Bereich so heisst)",
        ],
      };
    default:
      return undefined;
  }
}

/**
 * Passt das Praefix des Tokens zur Verbindung? Nur fuer Stripe getrennt nach Modus (stripe-test / stripe-live).
 * Gibt eine Fehlermeldung zurueck oder undefined. Unbekannte Praefixe werden nicht beanstandet.
 */
export function tokenPrefixProblem(id: string, token: string): string | undefined {
  if (id === "google") return googleCredentialProblem(token);
  if (id === "grafana-cloud") return /^glc_/.test(token.trim()) ? undefined : "Das ist kein Grafana-Cloud-Access-Policy-Token (es beginnt mit glc_). Stack-Tokens (glsa_) gehoeren zur Verbindung Grafana.";
  if (id === "openai") return /^sk-admin-/.test(token.trim()) ? undefined : "Das ist kein OpenAI-Admin-Key (er beginnt mit sk-admin-). Normale Schluessel koennen keine Schluessel erzeugen.";
  if (id === "anthropic") return isAnthropicAdminKey(token) || isAnthropicApiKey(token) ? undefined : ANTHROPIC_KEY_KIND_PROBLEM;
  if (id === "revenuecat" || id === "revenuecat-write") return /^sk_/.test(token.trim()) ? undefined : "Das ist kein RevenueCat-v2-Secret-Key (er beginnt mit sk_). Schluessel der API v1 funktionieren mit v2 nicht.";
  const mode = /^[rs]k_(test|live)_/.exec(token.trim())?.[1];
  if (!mode) return undefined;
  const account = parseStripeConnectionId(id);
  if (account && account.mode === "sandbox" && mode === "live") return `Das ist ein Live-Schluessel (rk_live_). Die Verbindung ${account.account} (Sandbox) braucht einen Sandbox-Schluessel (rk_test_).`;
  if (account && account.mode === "live" && mode === "test") return `Das ist ein Sandbox-Schluessel (rk_test_). Die Verbindung ${account.account} (Live) braucht einen Live-Schluessel (rk_live_).`;
  if (id === "stripe-test" && mode === "live") return "Das ist ein Live-Schluessel (rk_live_). Die Verbindung Stripe (Sandbox) braucht einen Sandbox-Schluessel (rk_test_). Fuer Live die Verbindung Stripe (Live) verwenden.";
  if (id === "stripe-live" && mode === "test") return "Das ist ein Sandbox-Schluessel (rk_test_). Die Verbindung Stripe (Live) braucht einen Live-Schluessel (rk_live_). Fuer die Sandbox die Verbindung Stripe (Sandbox) verwenden.";
  return undefined;
}
