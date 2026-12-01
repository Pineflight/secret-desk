# Command line reference

The CLI (`packages/cli`) offers the same operations as the portal for scripts and CI. It acts as a human (`cli`), so it is not bound by the agent policy.

```bash
node packages/cli/dist/bin.js <command> [options]
```

After `pnpm build`, `packages/cli/dist/bin.js` is the entry point; the package declares the binary name `secret-desk`. This document writes `secret-desk` for short. Run `secret-desk help` for the built-in overview.

Notes that apply to all commands:

- **Output language.** The text the CLI prints (including the built-in help) is currently German. Command names and options are as documented here.
- **Tokens.** The CLI reads access tokens from the configured sources: environment variable, 1Password reference, or the vault. A token that you entered in the portal for the session lives only in the portal's memory and is not available to the CLI.
- **Exit codes.** `0` success, `1` the command ran but reports a problem (see each command), `2` an error such as invalid input, an unknown command or a missing option.
- `--config <file>` is the path to `secret-desk.config.yaml`.

| Command | Purpose |
|---|---|
| [`doctor`](#doctor) | Read-only pre-check before the first real use |
| [`check`](#check) | Expiry check, offline |
| [`status`](#status) | List secrets with status, optionally live against GitHub |
| [`renew`](#renew) | Create, review, confirm and write a new value |
| [`vars list / status / set / apply / adopt / add`](#vars) | Manage variables |
| [`env export`](#env-export) | Write a dev `.env`, or a file of variables and dev values |
| [`team export / import`](#team) | Share the configuration without values |
| [`browser doctor / run`](#browser) | Check and dry-run browser recipes |
| [`live-check`](#live-check) | Last live check of all integrations and recipes |
| [`vapid`](#vapid) | Generate a VAPID key pair |

## doctor

```bash
secret-desk doctor --config <file>
```

A read-only pre-check. It reads the configuration and inventory, checks the connections (GitHub always, plus the ones the providers in the inventory need), checks every GitHub target for write access to secrets (a public-key read, it writes nothing), checks the Cloudflare token when Cloudflare providers are used, and reports the agent policy. It creates, writes and revokes nothing and prints no value.

Each finding is one line `[ok  ]`, `[warn]` or `[fail]` with a label and, if useful, a hint. Exit `1` if any finding is `fail`, otherwise `0`. See [TRIAL-RUN.md](TRIAL-RUN.md).

## check

```bash
secret-desk check (--inventory <file> | --config <file>) [--json] [--today YYYY-MM-DD]
```

Checks expiry dates **offline** (no network). One finding per level: `expired`, `due` (within the smallest threshold, default 7 days), `soon` (30 and 14 days by default) and `no-date` (provider forces an expiry but the inventory has none).

| Option | Description |
|---|---|
| `--inventory <file>` | Read this inventory directly. |
| `--config <file>` | Take the inventory from this configuration. One of the two is required. |
| `--json` | Print the findings as JSON (`level`, `id`, `key`, `text`). |
| `--today YYYY-MM-DD` | Pretend today is this date (testing). |

Exit `1` if any finding is `expired` or `due`, otherwise `0`. The [expiry workflow template](../examples/workflows/secret-desk-expiry.yml) uses `--json` to open one issue per finding.

## status

```bash
secret-desk status --config <file> [--stage <id>] [--repo <name>] [--live]
```

Lists every secret: status, days left, stage, id, provider (and `automatisch` for providers that generate values). `--live` additionally checks in GitHub whether the names exist (read-only). Exit `0`.

| Option | Description |
|---|---|
| `--stage <id>` | Only this stage. |
| `--repo <name>` | Only secrets with a target in this repository. |
| `--live` | Compare with GitHub (network). |

Status values: `ok`, `unknown`, `soon`, `no-date`, `due`, `missing` (live only), `expired`.

## renew

```bash
secret-desk renew <secret-id> --config <file> [--dry-run] [--yes]
```

Runs the full two-stage flow for one secret: create the value at the provider, verify, print the review report, ask you to confirm each checklist item, then write to GitHub and revoke the old value.

| Option | Description |
|---|---|
| `--dry-run` | Only print the plan (provider, targets, whether the old value will be revoked). Nothing is created. |
| `--yes` | Tick **all** checklist items without asking. Use it only when you have checked them. |

Without `--yes` the CLI asks for each checklist item (`j` to confirm; anything else counts as not confirmed). If not every item is confirmed the new value is discarded (and deleted at the provider again) and the exit code is `1`. After a successful write each target is printed with its outcome. Exit `0` on success, `1` if not complete: the old value then stays valid.

## vars

Variables are `vars.*` configuration values with an expected value in the inventory. All subcommands need `--config <file>`.

```bash
secret-desk vars list   --config <file> [--stage <id>] [--repo <name>]
secret-desk vars status <id> --config <file>
secret-desk vars set    <id> --value <value> --config <file> [--ack-public]
secret-desk vars apply  <id> --config <file> [--ack-public]
secret-desk vars adopt  <id> --config <file>
secret-desk vars add    --id <id> --name <NAME> --stage <id> --place <repo[:env]> [--place ...] [--value <value>] --config <file> [--ack-public]
```

| Subcommand | What it does |
|---|---|
| `list` | Prints stage, id, name and expected value. |
| `status <id>` | Compares expected value and GitHub per target (`in-sync`, `missing`, `different`, `unknown-expected`, `unreachable`). Exit `1` unless every target is in sync. |
| `set <id> --value` | Changes the expected value **in the inventory** only. |
| `apply <id>` | Writes the expected value to GitHub. Prints `created`, `updated`, `unchanged` or `failed` per target; exit `1` if any failed. |
| `adopt <id>` | Takes the current value from GitHub as the expected value. |
| `add` | Creates a variable in the inventory. `--place repo` is repository level, `--place repo:env` an environment. `--value` is optional. Writes nothing to GitHub. |

`--ack-public` confirms that a value which only looks suspicious (long random string, JWT, name containing `TOKEN` or `KEY`) is really public. Values that clearly are secrets (Stripe keys, GitHub tokens, private keys, service-role JWTs and so on) are always rejected.

## sync

Brings GitHub in line with the inventory and the vault: variables with a different or missing value are set, secrets with a stored value
are written. Never deletes anything in GitHub. Details and the rules per case: [FULL-SYNC.md](FULL-SYNC.md#sync-everything-to-github).

```bash
secret-desk sync --to-github --config <file> [--dry-run] [--yes] [--repo <name>]
```

| Option | What it does |
|---|---|
| `--dry-run` | Prints the plan grouped by repository (`[x]` = would be written, `[ ]` = skipped or switched off) and writes nothing. |
| `--yes` | Writes without asking. Confirms the production checklist item as well; use it only after reading the dry run. |
| `--repo <name>` | Restricts the plan to one repository. |

Without `--yes` the CLI asks once, and a second time when a selected line is in a live stage. Overwrites of secrets that GitHub changed
after the inventory value are left out and counted. The output shows progress per batch, one line per write (`created`, `updated`,
`failed` with GitHub's reason) and never a value. Exit `0` when everything was written or nothing was to do, `1` if a line failed or you did not confirm.

## env export

`env export` has two modes. Without `--from-template`, `--template`, `--overwrite`, `--prompt` or `--no-commands` it runs the [file of variables and dev values](#env-export-file-of-variables-and-dev-values) below (the default). With one of those options it creates a dev `.env` from the repository's template. The whole developer flow is in [DEV-ENV.md](DEV-ENV.md).

```bash
secret-desk env export --from-template --config <file> --repo <name> [--repo <name>]... [--stage <id>] [--template <id>] [--out <path>] [--overwrite] [--prompt KEY=VALUE]... [--no-commands]
```

Creates a dev `.env` per repository from its template. The values come into existence now and are stored nowhere except in the files (mode 600). Output is English and never contains a value: only paths, counts and key names.

| Option | Description |
|---|---|
| `--repo <name>` | Repository whose template to use; repeatable. Templates of one run that refer to each other (`ref`) are exported in dependency order and share the generated values. |
| `--from-template` | Selects the template mode without any other option. |
| `--stage <id>` | Stage of the template. Default: the first stage of kind `dev`. |
| `--template <id>` | A specific template id instead of `--repo`. |
| `--out <path>` | Target file, with a single `--repo` only. Default: `<linked folder>/<template file>` when the repository is linked (see [REPOSITORIES.md](REPOSITORIES.md)), otherwise `<current directory>/<template file>`. It must lie inside `policy.envRoots` (when set) or the linked folder. |
| `--overwrite` | Replace existing files. |
| `--prompt KEY=VALUE` | Value for a `prompt` entry; repeatable. The environment variable `SECRET_DESK_PROMPT_<KEY>` works too. |
| `--no-commands` | Do not run the allowlisted commands of `command` entries; those keys are written as commented, empty lines. |

Exit codes: `0` all files written, `1` a required `prompt` value is missing (the keys are listed) or no template matches, `2` an error (for example a `ref` without a value or a failing `supabase status`). It warns when Git does not ignore a file; the check runs in the folder of the target file.

### env export: file of variables and dev values

```bash
secret-desk env export --config <file> --repo <name> [--stage <id>] [--out <path>] [--format dotenv|json] [--include variables|all] [--force]
```

This is the default mode; it runs unless `--template`, `--overwrite` or `--prompt` is given (the template mode above ignores `--format`, `--include` and `--force`). It writes the variables with a place in the repository and stage and, with `--include all`, the dev secrets and template keys that have a value (source `default`, `generate` or `variable`). Everything without a value is a comment line `# NAME= (missing: reason)`; secret values of stages that are not of kind `dev` are never written. Nothing is issued at a provider.

| Option | Description |
|---|---|
| `--stage <id>` | Default: the first stage of kind `dev`. Variables can be exported for any stage. |
| `--out <path>` | Default `.env.local` for dev, `.env.<stage>` otherwise, `env.<stage>.json` for JSON, in the current directory. |
| `--format dotenv\|json` | File format. Default `dotenv`. |
| `--include variables\|all` | `variables` (default) or also secrets with a dev value. |
| `--force` | Overwrite an existing file, or write to a path that Git tracks (with a warning). |

The file gets mode 600. Without `--force` the command exits `1` when the file exists or Git tracks the path (`git ls-files --error-unmatch`). Missing names are listed on stderr; no value is ever printed. There is no stdout mode: the values go only to the file, so a pipe or a log cannot capture them.

## team

```bash
secret-desk team export --config <file> [--out <file>]
secret-desk team import <file> --inventory <file> [--replace]
```

`export` writes the configuration without values (stages, secrets, variables, templates, custom providers) to `--out` or to the terminal. `import` merges it into the inventory (created if missing): existing ids stay unchanged, new ones are added, unknown stage ids are added. `--replace` takes the file over completely (local fields `externalId`, `rotatedAt`, `verifiedAt` and `verifiedBy` of secrets with the same id are kept). See [TEAM.md](TEAM.md).

## inventory

```bash
secret-desk inventory normalize --config <file> [--apply all|<id>,<id>...] [--yes]
```

Without `--apply` the command prints the normalization plan grouped by kind (rename, provider, source, stage, merge, manual-only): names, stages, providers and parameter keys, never values. With `--apply all` it applies every unambiguous change; with a list of change ids (as printed) only those. It asks for confirmation unless `--yes` is given. Only the inventory file changes: nothing is written to GitHub, issued or revoked. A merge, a manual-only entry or a source without a clear resource cannot be applied and is an error. After a provider switch, complete the parameters in the portal. See [NAMING.md](NAMING.md).

## browser

```bash
secret-desk browser doctor [--recipes <dir>]... [--chrome-path <path>] [--profile-dir <dir>] [--cdp <url>]
secret-desk browser run <recipe-id> --dry [--recipes <dir>]... [--chrome-path <path>] [--profile-dir <dir>] [--cdp <url>]
                        [--name <n>] [--owner <o>] [--days <n>] [--date <YYYY-MM-DD>] [--description <text>]
                        [--repos a,b] [--permissions k=v,k=v] [--stage <id>] [--secret-id <id>]
                        [--param <key>=<value>]...
                        [--login-timeout <minutes>] [--out <dir>]
```

`--param <key>=<value>` (repeatable) sets a parameter the recipe declares under `params` (for example `--param projectId=proj1a2b3c`); defaults of the recipe apply to the rest, and a missing required parameter aborts before the browser opens. See [RECIPES.md](RECIPES.md#parameters).

`browser doctor` checks that `playwright-core` is installed, finds Chrome, shows the profile folder, and loads and validates all recipes (the bundled ones plus `--recipes` folders), printing each recipe's `# STATUS` comment. Exit `1` if anything fails.

`--cdp <url>` (or the environment variable `SECRET_DESK_BROWSER_CDP`) selects a remote browser, for example the sidecar from [DOCKER.md](DOCKER.md#browser-on-the-pi). Then `browser doctor` prints the mode and asks the endpoint for its version instead of looking for a local Chrome and the profile folder, and `browser run` uses that browser. The address is shown without credentials.

`browser run <id> --dry` opens a visible browser and runs the recipe **up to, but not including,** the step that creates the token (the first step marked `createsToken: true` or `stopsDryRun: true`). You sign in in the window yourself. Nothing is created. Real runs are started from the portal. Variables for the recipe come from the options (`--name`, `--owner`, `--days`, ...); defaults: name `<recipe>-probe-<date>`, `days` 30, stage `dev`, secret id `probelauf`. `--out <dir>` saves the evidence screenshots as PNG files. Press Ctrl+C to abort. See [RECIPES.md](RECIPES.md).

## live-check

```bash
secret-desk live-check --config <file> [--json] [--run] [--strict]
```

Prints the last report of the weekly live check ([TROUBLESHOOTING.md](TROUBLESHOOTING.md#reading-the-live-check)): when it ran, the counts, and one line for everything that is not simply fine (integration or recipe id, result, the step and error kind of a failed recipe step, a short sanitized text). The reports are the ones the portal stores next to the sign-in memory (`live-check-state.json` in the data directory), so the CLI shows what the portal did.

- **Exit `1`** when the last report has a failure, when there is no report yet, or when it is older than twice `automation.liveCheckDays` (the schedule is not keeping up). Otherwise `0`. With `liveCheckDays: 0` the age is not judged. `2` is an error such as a missing `--config`, or `--run` while the browser is busy with another run.
- **Recipes that need a sign-in** could not be checked (provider sessions expire, so this can be the normal outcome). The report stays ok and the exit code `0`, but the output ends with a warning ("N Rezepte konnten nicht geprueft werden: bitte anmelden"). With `--strict` it exits `1` (`reason` `needs-sign-in` in JSON).
- `--json` prints one JSON object: `ok`, `reason` (`null`, `failed`, `none`, `stale` or `needs-sign-in`), `needsSignIn` (count), `intervalDays` and the whole `report` (or `null`). For monitoring scripts.
- `--run` runs a check in this process first and stores it. It tests every connected integration read-only and dry-runs every recipe in the configured browser (see `cdpEndpoint`), so a recipe that needs a person (signed out, a "Confirm access" prompt) is reported as *needs sign-in* and not waited for. `--run` is refused (exit `2`) while something listens on the configured portal port on `127.0.0.1`, because the portal and this process would drive the same browser: use the *Check now* button of the portal instead. With the browser sidecar it queues behind other runs like any other check.

The check creates nothing at any provider and prints no value.

## agent-token

```bash
secret-desk agent-token create --name <n> --tools a,b|* --stages s1,s2|* [--expires YYYY-MM-DD]
secret-desk agent-token list
secret-desk agent-token revoke --name <n>
```

Manages scoped tokens for AI agents (agent actions v2, see [AGENTS.md](AGENTS.md#migration-to-scoped-tokens)). A scoped token carries an allow-list of MCP tools and stages and an optional expiry.

| Option | Meaning |
|---|---|
| `--name <n>` | Token name; also the file name and the name shown in the audit log. |
| `--tools a,b\|*` | Comma-separated tool names (for example `desk_plan_run,desk_run_status`), or `*` for all. |
| `--stages s1,s2\|*` | Comma-separated stage ids, or `*` for all. The stage policy still applies on top. |
| `--expires YYYY-MM-DD` | Last day of validity. Without it the token does not expire. |

`create` writes the token to its own file (mode 600, never overwritten) and prints **only the file path**, never the token. Point `SECRET_DESK_AGENT_TOKEN_FILE` at it. The portal stores only a SHA-256 hash. `list` shows name, scope, expiry and state, never a token. `revoke` takes effect at once; the legacy token `~/.secret-desk/agent-token` is not affected.

## vapid

```bash
secret-desk vapid
```

Prints a new VAPID key pair for web push as `VAPID_PUBLIC_KEY=...` and `VAPID_PRIVATE_KEY=...`. The private key appears in your terminal: store it straight into a secret, do not keep the output.
