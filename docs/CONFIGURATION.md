# Configuration reference

secret-desk reads two YAML files. Both contain **metadata only**, never a value.

| File | Purpose | In Git? |
|---|---|---|
| `secret-desk.config.yaml` | Machine and account settings: where the inventory is, which GitHub owner, where access tokens come from, policy, vault, browser automation. | No (listed in `.gitignore`) |
| `inventory.yaml` | What you manage: stages, secrets, variables, dev `.env` templates, custom providers, expiry thresholds. | Yes, that is the point (it is the team's source of truth) |

The schemas are defined with zod in [`packages/core/src/config.ts`](../packages/core/src/config.ts) (configuration) and [`types.ts`](../packages/core/src/types.ts) and [`stages.ts`](../packages/core/src/stages.ts) (inventory). Unknown top-level fields are ignored by the configuration loader; invalid values stop the start with a message listing every problem as `path: message`.

The portal looks for the configuration in the file named by the environment variable `SECRET_DESK_CONFIG`, otherwise `secret-desk.config.yaml` in the repository root. The CLI takes `--config <file>`. `inventory`, `evidenceDir` and the paths under `automation` may be relative; they are resolved from the configuration file. Use absolute paths or `~` (the home directory) for `linksFile`, `vault.file` and `vault.keyFile`.

Annotated examples: [`examples/secret-desk.config.example.yaml`](../examples/secret-desk.config.example.yaml) and [`examples/inventory.example.yaml`](../examples/inventory.example.yaml).

- [Configuration file](#configuration-file)
- [Connection sources](#connection-sources)
- [Inventory (`inventory.yaml`)](#inventory-inventoryyaml)
- [Environment variables](#environment-variables)
- [Files secret-desk writes](#files-secret-desk-writes)

## Configuration file

### Top level

| Field | Type | Default | Description |
|---|---|---|---|
| `inventory` | string | required | Path to the inventory file, relative to the configuration file. |
| `evidenceDir` | string | `.secret-desk-evidence` | Folder for review reports and attachments, relative to the configuration file. Do not commit it. |
| `linksFile` | string | `~/.secret-desk/repo-links.json` | Local file with the folder links of repositories. Machine-specific, never part of the inventory. Created with mode 600. |
| `vault` | object | `{ enabled: true }` | Encrypted store for integration tokens, see [below](#vault). |
| `github` | object | required | GitHub owner and authentication, see [below](#github). |
| `connections` | map | `{}` | Where the access tokens of the providers come from, by connection id, see [Connection sources](#connection-sources). |
| `policy` | object | `{ envRoots: [] }` | What agents may do and where `.env` files may be written, see [below](#policy). |
| `providers` | object | `{ grafana: { allowedHosts: [] } }` | Provider-specific settings, see [below](#providers). |
| `automation` | object | see below | Browser automation for providers without an API. |
| `compare` | object | `{ ignoreRepos: [".github", ".github-private"] }` | Stage comparison settings. |
| `naming` | object | `{ renames: {}, keep: [] }` | Exceptions and fixed renames for the naming convention, see [`naming`](#naming). |
| `server` | object | `{ port: 4747 }` | Portal port. |

### `vault`

| Field | Type | Default | Description |
|---|---|---|---|
| `enabled` | boolean | `true` | `false` turns the vault off: tokens can then only live in memory for the session (or come from a configured source). |
| `file` | string | `.secret-desk-team-sync.json` (next to the configuration file) | Team sync state: blob SHA and hash of the last sync, time of the last push, open pull request. No values, no token. | 600 |
| `~/.secret-desk/vault.json` | Vault file (AES-256-GCM encrypted). |
| `keyFile` | string | unset | Set only deliberately. Windows: location of the DPAPI-protected key blob (default `<vault file>.key`). Linux and macOS: a file with the key (Base64, 32 bytes, mode 600) **instead of** the keychain. Key and data then sit on the same disk; use it only when no keychain is available. |

The key itself comes from, in this order: the environment variable `SECRET_DESK_VAULT_KEY`, then `keyFile` if set, then the system keychain (macOS Keychain, Linux `secret-tool`, Windows DPAPI). See [INTEGRATIONS.md](INTEGRATIONS.md#vault).

### `github`

| Field | Type | Default | Description |
|---|---|---|---|
| `owner` | string | required | GitHub user or organization that owns the repositories. |
| `auth` | object | required | One of the two variants below. |

**Personal access token** (`type: pat`):

| Field | Type | Default | Description |
|---|---|---|---|
| `type` | `"pat"` | required | |
| `source` | [source](#connection-sources) | `{ type: session }` | Where the token comes from. |

**GitHub App** (`type: app`): a token valid for one hour is created per run.

| Field | Type | Default | Description |
|---|---|---|---|
| `type` | `"app"` | required | |
| `appId` | string | required | The App's id. |
| `privateKey` | [source](#connection-sources) | required | Source of the App's private key. |
| `repositories` | string[] | unset | Restrict the installation token to these repositories. |

In App mode the installation token is requested with the permissions `secrets: write`, `environments: read` and `metadata: read` only ([`runtime.ts`](../packages/runtime/src/runtime.ts)). Variables and reading workflow files are therefore not available in App mode.

### `policy`

| Field | Type | Default | Description |
|---|---|---|---|
| `agentStages` | string[] (stage ids) | all stages of kind `dev` | Stages that agents (MCP) may act on without an approval. A stage of kind `live` is **always** removed from this list: it needs an approval even if you list it. Unknown ids produce a warning in `doctor`. |
| `envRoots` | string[] | `[]` | Folders where `.env` files may be written. Also the folders searched by *Find locally* (down to depth 2) and, next to the home folder, the allowed base for folder links. Empty means: agents may not write files, and humans are not restricted. |

See [AGENTS.md](AGENTS.md#policy) and [REPOSITORIES.md](REPOSITORIES.md#path-rules).

### `providers`

Settings that release network targets which an inventory entry could otherwise choose freely. The inventory may come from foreign sources (Git, pull requests); the configuration does not.

| Field | Type | Default | Description |
|---|---|---|---|
| `grafana.allowedHosts` | string[] | `[]` | Hosts allowed for the `baseUrl` parameter of `grafana-service-account-token` **in addition to** `*.grafana.net`. Exact host name, no port, https only. |

### `automation`

Browser automation, see [RECIPES.md](RECIPES.md) and [BROWSER-AUTOMATION.md](BROWSER-AUTOMATION.md).

| Field | Type | Default | Description |
|---|---|---|---|
| `enabled` | boolean | `true` | `false` disables browser providers. |
| `chromePath` | string | unset | Chrome, Chromium or Edge executable. Otherwise the usual locations are searched. |
| `cdpEndpoint` | string (http, https, ws or wss URL) | unset | Remote browser over the Chrome DevTools Protocol, e.g. `http://browser:9222` (the sidecar from [DOCKER.md](DOCKER.md#browser-on-the-pi)). Also settable with the environment variable `SECRET_DESK_BROWSER_CDP`, which wins. The browser's default context and profile are used; `chromePath` and `profileDir` are ignored. The endpoint gives full control over a signed-in browser: never expose it. |
| `viewerUrl` | string: a path on the portal host (`/browser/vnc.html?...`) or an http(s) URL without credentials | unset | Where a human sees the remote browser, usually the sidecar's noVNC page behind the reverse proxy. A path follows whichever address the portal was opened with. The portal shows it as *Open browser* in *Settings*, *Developer* (for recipe authors; no other screen links to it). Also settable with `SECRET_DESK_BROWSER_VIEWER_URL`, which wins. |
| `profileDir` | string | `~/.secret-desk/browser-profile` | Persistent browser profile (mode 700). |
| `loginTimeoutMinutes` | number, 1 to 120 | `10` | How long to wait for sign-in, 2FA or CAPTCHA in the window. |
| `signInFreshHours` | number, 1 to 168 | `12` | How long a browser sign-in answer (a *Check sign-in*, a scheduled check or a successful recipe run for the recipe host) counts as current. Provider sessions are short-lived, so an older answer is shown as *Sign-in unknown*, never as *Ready*. The answers are kept in `sign-in-state.json` next to the repository links file (`~/.secret-desk/`, mode 600; host, answer, time and source only), so a restart no longer forgets them. |
| `signInCheckHours` | number, 0 to 168 | `6` | The portal checks the browser sign-in of every provider whose last answer is older than this many hours, in the background: one check at a time, never while another browser run is active, and only while `enabled` is on. `0` turns the scheduled checks off. Keep it below `signInFreshHours`, otherwise cards fall back to *Sign-in unknown* between two checks. |
| `renewalWarnDays` | integer, 0 to 90 | `7` | An entry whose renewal needs a recipe and expires within this many days is flagged (overview notice and a badge on the entry) while the browser is signed out or unknown at that provider, so the sign-in can be done before the renewal. `0` turns the warning off. |
| `liveCheckDays` | integer, 0 to 90 | `7` | Every this many days the portal runs the live check ([TROUBLESHOOTING.md](TROUBLESHOOTING.md#reading-the-live-check)): a read-only test of every connected integration and a dry run of every browser recipe against the real accounts, so a provider change shows up within a week. It creates nothing at any provider and never reads or stores a value. Due is judged from the last stored report, so a restart neither repeats nor forgets it. `0` turns it off. |
| `liveCheckNotify` | `{ url: <source> }` | unset | After a check with failures, or with recipes that need a sign-in, the portal sends one POST with `{ ok, failedConnections, failedRecipes, needsSignIn, finishedAt }` (ids only; `needsSignIn` lists recipes that need a sign-in) to this address. `url` is a value source like the ones under `connections` (`{ type: env, name: LIVE_CHECK_WEBHOOK }`, `{ type: op, ref: op://... }`), so the address, which may carry a token, never stands in this file. A failing webhook is logged and never fails the check. |
| `slowMoMs` | integer, 0 to 5000 | unset | Slows every browser action down (milliseconds), so you can watch. |
| `recipesDirs` | string[] | unset | Additional folders with recipes (`*.yaml`). `<inventory folder>/recipes` is always read as well. |
| `allowExternalRecipes` | boolean | `false` | Load recipes from folders other than the bundled one. Recipes are executable browser scripts: enable this only for sources you trust. A recipe with the id of a bundled recipe never overrides it. |

### `compare`

| Field | Type | Default | Description |
|---|---|---|---|
| `ignoreRepos` | string[] | `[".github", ".github-private"]` | Repositories that the comparison neither shows nor reads (no GitHub calls, no workflow files). They appear only as *Ignored repositories*. Add, for example, an Upptime `status` repository with foreign template workflows. Setting the field replaces the default list. |

### `naming`

Used by **Normalize** ([NAMING.md](NAMING.md)). Both fields are optional.

| Field | Type | Default | Description |
|---|---|---|---|
| `renames` | map name to name | `{}` | Old name to new name. Wins over the generic rules, for cases they cannot know (`MAIL_API_KEY: RESEND_API_KEY`). The new name must be `UPPER_SNAKE_CASE`. |
| `keep` | string[] | `[]` | Names that are never changed. Wins over `renames`. |

### `teamSync`

Optional. Keeps the team file (structure without values, see [Team](TEAM.md#team-sync-with-a-private-github-repository)) in step with a file in a private GitHub repository. Without the section, team sync is off.

| Field | Type | Default | Description |
|---|---|---|---|
| `repo` | string `owner/name` | required | The repository that holds the team file. |
| `path` | string | `secret-desk.team.yaml` | Path of the team file in the repository. |
| `branch` | string | `main` | Branch that is read, and the target of pull requests. |
| `mode` | `pull`, `pull-push` | `pull` | `pull` only reads. `pull-push` can also push portal changes back (after a confirmation). |
| `push.strategy` | `pull-request`, `direct` | `pull-request` | `pull-request` commits to `push.branch` and opens or updates a pull request. `direct` commits to `branch`. |
| `push.branch` | string | `secret-desk/team-sync` | Branch for pull requests. |
| `pullOnStart` | boolean | `true` | Ask the repository (read only) when the portal starts. Nothing is taken over without a preview. |

Without an own token, team sync **uses the GitHub integration** (`github.auth`: a PAT as it is, or a GitHub App installation token requested per run for this one repository with only the needed rights, see [Team](TEAM.md#team-sync-with-a-private-github-repository)). An own token is the connection `team-sync` (session, vault, `connections.team-sync` with `env` or `op`, or `SECRET_DESK_TEAM_TOKEN`) and takes precedence. It never goes into a file.

```yaml
teamSync:
  repo: acme/team-config
  path: secret-desk.team.yaml
  branch: main
  mode: pull-push
  push: { strategy: pull-request, branch: secret-desk/team-sync }
```

### `server`

| Field | Type | Default | Description |
|---|---|---|---|
| `port` | integer, 1024 to 65535 | `4747` | The port the portal's Host check expects. The portal always binds to `127.0.0.1`. |

The `pnpm dev` and `pnpm start` scripts of `apps/desk` start Next.js on port 4747 regardless of this field. If you change the port, start Next.js yourself with the same port, for example `pnpm --filter @secret-desk/desk exec next dev -H 127.0.0.1 -p 4800`, and set `server.port: 4800`.

## Connection sources

A **source** says where an access token comes from. It is never the value itself. Used by `github.auth.source`, `github.auth.privateKey` and every entry of `connections`.

| `type` | Fields | Meaning |
|---|---|---|
| `session` | none | Entered in the portal; kept in memory until the portal stops. |
| `env` | `name` | Read from the environment variable `name`. |
| `op` | `ref` (must start with `op://`) | Read with the 1Password CLI (`op read <ref>`). |

`connections` is keyed by connection id. The ids in use are `github`, `github-app-key`, `cloudflare`, `cloudflare-turnstile`, `supabase`, `stripe`, `stripe-test`, `stripe-live`, `resend`, `revenuecat`, `revenuecat-write`, `grafana`, `grafana-cloud` and `google` (one JSON text with the client ID, client secret and refresh token, see [INTEGRATIONS.md](INTEGRATIONS.md#google-google)); a custom provider may bring its own. The GitHub entry is set through `github.auth`, not `connections`.

```yaml
connections:
  cloudflare: { type: session }
  supabase: { type: env, name: SUPABASE_ACCESS_TOKEN }
  resend: { type: op, ref: "op://Private/Resend/api key" }
```

**Resolution order** for a token at the time it is needed: a token entered in this portal session, then the vault, then the configured source. An expired session or vault token does not fall back silently: the connection reports the problem. See [INTEGRATIONS.md](INTEGRATIONS.md).

## Inventory (`inventory.yaml`)

Top level:

| Field | Type | Default | Description |
|---|---|---|---|
| `version` | `1` | required | Schema version. |
| `thresholds` | integer[] (days) | `[30, 14, 7]` | Expiry warning levels. The **largest** value starts *soon*, the **smallest** is *due*. `secret-desk check` opens one finding per level. |
| `stages` | [stage](#stages)[] | the four default stages | Stage definitions. Missing or empty means `dev`, `staging`, `production`, `shared`. |
| `secrets` | [secret](#secrets)[] | `[]` | Managed secrets. |
| `variables` | [variable](#variables)[] | `[]` | Managed GitHub Actions variables. |
| `envTemplates` | [template](#env-templates)[] | `[]` | Dev `.env` templates. |
| `providers` | [provider](#custom-providers)[] | `[]` | Custom providers without an API. |
| `integrationDefaults` | map of connection id to map | unset | Non-secret default parameters per integration, for example `cloudflare: { accountId: ... }`. See [RESOURCES.md](RESOURCES.md). |
| `resourceMap` | list of `{ kind, repo, stage?, value, label? }` | unset | Explicit mapping from repository (and optionally stage) to a provider resource, for example a Resend domain or a Supabase project. Takes precedence over the name rules of the suggestions. Not a secret. See [RESOURCES.md](RESOURCES.md#mapping-repositories-to-resources). |

**Several writers.** The portal, the CLI and scripts may use the same file at the same time; no restart is needed after a change from outside. Every `InventoryStore` remembers the content hash (and mtime, size, inode as a cheap pre-check) of what it last loaded or wrote and reloads when the file differs, before a read and, in the portal, also on a debounced `fs.watch` hint on the directory (a hint only: it is unreliable on bind mounts, so reads check the file regardless). A file that does not parse or validate is not taken: the old state stays and the file is looked at again shortly; if it stays unreadable for more than 3 seconds the portal shows a notice. Writes are atomic (temp file in the same directory, `fsync`, `rename`, mode `0600`) under a short-lived lock file `inventory.yaml.lock` (a lock older than 15 seconds is treated as left over by a crashed process and removed), and a save never overwrites a file that changed since it was loaded: the change is applied again to the fresh content, or the save fails with a conflict (HTTP 409, code `inventory-conflict`). A writer that does not use secret-desk (an editor, `sed`) is not locked out: its write is detected by the hash check, but the window between that check and the `rename` is a few milliseconds and not closed for it. The configuration file `secret-desk.config.yaml` is read once at start: **changes to it need a restart** of the portal.

Validation across the file: ids are unique across secrets and variables; every `stage` exists; a secret outside stages of kind `dev` needs at least one `places` entry; `issue` and `variable` sources in templates must reference existing entries; stages and places are resolved (see [STAGES.md](STAGES.md)).

### Stages

| Field | Type | Default | Description |
|---|---|---|---|
| `id` | string | required | Slug: `^[a-z0-9][a-z0-9-]{0,30}$`. |
| `label` | string, 1 to 40 | the id | Display name. |
| `kind` | `dev` \| `test` \| `live` \| `shared` | required | Behavior, see [STAGES.md](STAGES.md). |
| `environment` | string (1 to 100) \| `null` | `id` for `test` and `live`, none for `dev` and `shared` | Name of the GitHub environment. `null` means explicitly none. |
| `tone` | `info` \| `ki` \| `stage-prod` \| `neutral` \| `primary` \| `success` \| `warn` | by kind | Color in the portal. |

At most 12 stages. Ids must be unique.

### Secrets

| Field | Type | Default | Description |
|---|---|---|---|
| `id` | slug | required | Unique id: lowercase letters, digits, hyphens. |
| `name` | string | required | Name in GitHub: `^[A-Z][A-Z0-9_]*$`, for example `CLOUDFLARE_API_TOKEN`. |
| `title` | string | unset | Optional display title. |
| `description` | string, max 500 | unset | What it is for and where it is used. |
| `owner` | string, max 80 | unset | Person or team responsible. |
| `link` | http(s) URL | unset | Provider dashboard, documentation or ticket. |
| `tags` | string[], max 12 | `[]` | Lowercase letters, digits, hyphens (`^[a-z0-9][a-z0-9-]{0,30}$`). |
| `product` | string | unset | Free grouping label. |
| `stage` | stage id | `shared` | The stage the secret belongs to. |
| `service` | string | required | Free label for the service (`cloudflare`, `stripe`, `internal`). |
| `provider` | string | `manual` | Provider module that creates the value ([PROVIDERS.md](PROVIDERS.md)). `manual` means a human pastes the value. |
| `params` | map | `{}` | Provider parameters, for example `accountId` or `projectRef`. See [PROVIDERS.md](PROVIDERS.md#parameters-per-provider). |
| `expiry` | `none` \| `possible` \| `required` \| `unknown` | `unknown` | Whether the value expires. `required` without a date is flagged *No date*. |
| `expires` | `YYYY-MM-DD` \| `null` | `null` | Expiry day. Not allowed together with `expiry: none`. |
| `ttlDays` | positive integer | unset | Lifetime of a newly created value, used to compute `expires` after a renewal when the provider does not report one. |
| `rotatedAt` | `YYYY-MM-DD` | unset | Set by the portal after a confirmed renewal. |
| `verifiedAt`, `verifiedBy` | date, string | unset | When and by whom the value was confirmed after review. Set by the portal. |
| `externalId` | string | unset | Identifier at the provider, used to revoke the old value. Not a secret. Set by the portal. |
| `source`, `rotation`, `notes` | string | unset | Free text. |
| `places` | [place](#places)[] | `[]` | Where the secret lives: in the GitHub secret store, or as a secret of a Cloudflare Worker. |

The status shown in the portal derives from `expires`, `expiry` and `thresholds`: `expired` (date passed), `missing` (live check: not in GitHub), `due` (within the smallest threshold), `no-date` (`expiry: required` without a date), `soon` (within the largest threshold), `unknown` (`expiry: unknown` without a date), otherwise `ok` ([`status.ts`](../packages/core/src/status.ts)).

### Variables

GitHub Actions variables (`vars.*`) are configuration, not secrets. The expected value lives in the inventory.

| Field | Type | Default | Description |
|---|---|---|---|
| `id`, `name`, `description`, `owner`, `link`, `tags`, `product` | as for secrets | | |
| `stage` | stage id | `shared` | |
| `value` | string, max 1000 \| `null` | `null` | The expected value. `null` means unknown: adopt it from GitHub. Values that look like secrets are rejected (hard) or need an explicit acknowledgement (soft). |
| `from` | `{ connection, kind, resource, field }` | unset | Optional source of the expected value in an integration (public fields only). See [RESOURCES.md](RESOURCES.md#5-variables-from-a-provider). |
| `places` | GitHub [place](#places)[] | required, at least one | GitHub places only: Worker variables are out of scope, a variable with a Worker place is rejected. |

### Places

A place is a target for the value: a GitHub secret store, or the secrets of a deployed Cloudflare Worker.

**GitHub places** (`scope` is `repository`, `environment` or `organization`):

| Field | Type | Default | Description |
|---|---|---|---|
| `repo` | string | required | Repository name (for scope `organization` it is still required by the schema). |
| `scope` | `repository` \| `environment` \| `organization` | required | Repository-level, environment-level or organization-level. The portal form does not offer `organization` yet. |
| `environment` | string | from the stage | Environment name for scope `environment`. If omitted, the stage's environment is used; a stage without an environment (`dev`, `shared`) makes this an error. |
| `name` | secret-style name | the entry's `name` | A different name in the target (rare). |

**Worker places** (`scope: cloudflare-worker`) write a secret the way `wrangler secret put NAME --env staging` does, for apps that read their keys as Worker secrets instead of GitHub secrets. Only for secrets, never for variables.

| Field | Type | Default | Description |
|---|---|---|---|
| `scope` | `cloudflare-worker` | required | |
| `accountId` | 32 hexadecimal characters | required | The Cloudflare account that owns the Worker. The portal form takes the integration default or the only account the token sees. |
| `script` | string, letters, digits, `-`, `_`, at most 63 | required | The **deployed** Worker name. A Worker with an `env.staging` block is deployed as `<name>-staging`: use that name, for example `acme-portal-staging`. The portal form suggests the Workers of the account. |
| `name` | secret-style name | the entry's `name` | A different name on the Worker (rare). |

```yaml
places:
  - { scope: cloudflare-worker, accountId: "0123456789abcdef0123456789abcdef", script: acme-portal-staging }
```

Writing needs the `cloudflare` connection with *Account > Workers Scripts > Edit* ([PROVIDERS.md](PROVIDERS.md#permissions-per-integration)). The Cloudflare API only lists names of Worker secrets and never returns a value, so the portal shows *present* or *missing* by name and cannot compare values or change times. A stage's production confirmation applies to its Worker places like to any other place. Deleting a Worker secret is not part of secret-desk.

### Env templates

Dev `.env` templates, see [GETTING-STARTED.md](GETTING-STARTED.md#8-dev-env-for-a-repository).

| Field | Type | Default | Description |
|---|---|---|---|
| `id` | slug | required | |
| `repo` | string, one line | required | Repository the file belongs to. |
| `stage` | stage id | `dev` | Only stages of kind `dev` are exported for agents. |
| `file` | string, one line | `.env.local` | File name relative to the repository's linked folder (when no path is given). |
| `entries` | entry[] | required, at least one | See below. |

Each entry has `key` (`^[A-Za-z_][A-Za-z0-9_]*$`), an optional one-line `description` (max 300) and a `from` source:

| `from.type` | Fields | Value comes from |
|---|---|---|
| `default` | `value` | A fixed string. Only for non-secret values such as URLs. |
| `generate` | `kind` (`hex` \| `base64` \| `base64url` \| `uuid` \| `vapid-public` \| `vapid-private`, default `hex`), `bytes` (8 to 128, default 32), `prefix` (optional, `[A-Za-z0-9_-]{1,24}`, e.g. `whsec_`), `pair` (optional slug) | A fresh random value, with `prefix` in front. `vapid-public`/`vapid-private` are the two halves of a Web Push key pair (base64url); entries with the same `pair` (default `default`) in one export share one pair. `prefix` is not allowed on VAPID keys. |
| `issue` | `secret` (secret id) | A personal dev token created at the provider for that secret. The provider must be automatic. |
| `prompt` | `hint` (one line, optional), `optional` (default `false`) | A value you enter (portal field, `--prompt KEY=VALUE`, or the environment variable `SECRET_DESK_PROMPT_<KEY>`). With `optional: true` a missing value does not block the export: the key is written as a commented, empty line (`# KEY= (optional: hint)`). |
| `ref` | `template` (template id), `key` | The value the other template's entry `key` has: from the same CLI run (`--repo` given more than once), otherwise read from the file that template already produced in its linked folder. Stored nowhere else. The target must exist, must not be the template itself and must not be a `ref`. |
| `command` | `command` (`supabase-status`), `key`, `optional` (default `false`) | A runtime-local value read from an allowlisted command, run by the CLI on the developer machine in the repository's linked folder. `supabase-status` runs `supabase status -o env` (fixed arguments, no shell) and picks `key` (e.g. `ANON_KEY`, `SERVICE_ROLE_KEY`, `API_URL`). Output and errors are never logged; a failure names the command and exit code only. In the portal, over MCP and with `--no-commands` nothing runs and the key is written as a commented, empty line. |
| `variable` | `variable` (variable id) | The expected value of an inventory variable. |

### Custom providers

A provider without an API: a guide only.

| Field | Type | Default | Description |
|---|---|---|---|
| `id` | slug | required | Use it as `provider` in a secret. Must not collide with a built-in provider id. |
| `label` | string | required | Display name. |
| `url` | http(s) URL | required | Where the human creates the token. |
| `steps` | string[] | `[]` | The guide steps. |

### Example

```yaml
version: 1
thresholds: [30, 14, 7]

stages:
  - { id: dev, kind: dev, environment: null }
  - { id: staging, label: Staging, kind: test, environment: staging }
  - { id: production, label: Production, kind: live, environment: production }
  - { id: shared, kind: shared, environment: null }

secrets:
  - id: cloudflare-deploy-acme
    name: CLOUDFLARE_API_TOKEN
    description: Deploy access for the Workers of both repositories
    owner: team-platform
    link: https://dash.cloudflare.com/profile/api-tokens
    tags: [deploy, cloudflare]
    stage: shared
    service: cloudflare
    provider: cloudflare-token
    params:
      accountId: "0123456789abcdef0123456789abcdef"
      permissions: ["Workers Scripts Write", "Account Settings Read"]
    ttlDays: 90
    expiry: possible
    places:
      - { repo: acme-app, scope: repository }
      - { repo: acme-website, scope: repository }

variables:
  - id: site-url-staging
    name: NEXT_PUBLIC_SITE_URL
    stage: staging
    value: "https://staging.example.com"
    places:
      - { repo: acme-app, scope: environment }   # environment taken from the stage

envTemplates:
  - id: acme-app-dev
    repo: acme-app
    stage: dev
    entries:
      - { key: NEXT_PUBLIC_SITE_URL, from: { type: variable, variable: site-url-staging } }
      - { key: RATE_LIMIT_SECRET, from: { type: generate, kind: hex, bytes: 32 } }

providers:
  - id: acme-api
    label: Acme API
    url: https://acme.example.com
    steps: ["Sign in to the Acme dashboard", "Open API access", "Create a key and paste it into the portal"]
```

## Environment variables

| Variable | Used by | Meaning |
|---|---|---|
| `SECRET_DESK_CONFIG` | portal | Absolute path of the configuration file (default: `secret-desk.config.yaml` in the repository root). If it is set and the file is missing, the portal creates a minimal configuration and an empty `inventory.yaml` there (only if the folder is writable) and shows the first-start wizard. |
| `SECRET_DESK_VAULT_KEY` | portal, CLI | Vault key: 32 bytes, Base64 (`openssl rand -base64 32`). Takes precedence over the keychain. |
| `SECRET_DESK_USER` | portal | Name shown as the acting user (default: the operating-system user). |
| `SECRET_DESK_ALLOWED_HOSTS` | portal | Comma-separated extra `host:port` values accepted in the `Host` and `Origin` headers, for example `192.168.1.20:4747,pi.local:4747`. Default: loopback only. See [Docker](DOCKER.md). |
| `SECRET_DESK_BEHIND_TLS` | portal | `1` says that TLS stands in front of the portal: silences the startup warning about non-loopback hosts in `SECRET_DESK_ALLOWED_HOSTS`. Default: unset (the warning is logged once). |
| `SECRET_DESK_ALLOW_INSECURE_HTTP` | MCP server | `1` allows a plain `http://` `SECRET_DESK_URL` to a machine other than this one. Default: refused, because the agent token would cross the network in clear text. See [AI agents](AGENTS.md). |
| `SECRET_DESK_LAUNCH_SECRET_FILE` | portal | Path of a file that keeps the launch secret across restarts. An existing file is used (mode 600 is enforced), otherwise a 256-bit secret is created there with mode 600. Unset: a new secret at every start. See [Docker](DOCKER.md#open-the-portal). |
| `SECRET_DESK_TEAM_REPO` | portal | `owner/name` of the team repository. With the other `SECRET_DESK_TEAM_*` variables it sets up team sync at the first start without clicking (see [Docker](DOCKER.md#first-start-without-a-configuration)). Only used when `teamSync` is not configured yet. |
| `SECRET_DESK_TEAM_PATH` | portal | Path of the team file (default `secret-desk.team.yaml`). |
| `SECRET_DESK_TEAM_BRANCH` | portal | Branch (default `main`). |
| `SECRET_DESK_TEAM_TOKEN` | portal, CLI | Access token for the team repository (connection `team-sync`, source `env`). Never shown. |
| `SECRET_DESK_NO_LAUNCH_SECRET` | portal | `1` turns the launch secret off. For demos and development only. |
| `SECRET_DESK_DEMO` | portal | `1` starts the demo mode with a simulated GitHub. |
| `SECRET_DESK_AGENT_TOKEN` | MCP server | Agent token; otherwise `~/.secret-desk/agent-token` is read. |
| `SECRET_DESK_URL` | MCP server | Portal address (default `http://127.0.0.1:4747`). |
| `SECRET_DESK_PROMPT_<KEY>` | CLI `env export` | Value for the `prompt` entry `<KEY>`, instead of `--prompt`. |

## Files secret-desk writes

| Path | Content | Mode |
|---|---|---|
| `inventory.yaml` | Your inventory, updated by the portal (metadata only). | as you created it |
| `<evidenceDir>/` | Review reports (JSON) and attachments (PNG, JPEG, WebP up to 5 MB). | 600 files, 700 folder (POSIX) |
| `~/.secret-desk/vault.json` | Encrypted integration tokens (if you store any). | 600 |
| `~/.secret-desk/repo-links.json` | Folder links of repositories. | 600 |
| `~/.secret-desk/agent-token` | Bearer token for the agent API. | 600 |
| `~/.secret-desk/browser-profile/` | Persistent browser profile for recipes. | 700 |
| `.env` files you export | Your dev environment. | 600 |
