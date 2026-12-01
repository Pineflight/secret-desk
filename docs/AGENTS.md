# AI agents (MCP server and skill)

secret-desk lets AI agents do the tedious part of secret management (keep the inventory tidy, find what expires, ask for renewals, set up dev environments) without ever seeing a value and without the power to confirm anything.

- The **MCP server** `secret-desk-mcp` offers 24 tools. It is a thin client of the portal's [agent HTTP API](AGENT-API.md).
- The **skill** `skills/secret-desk/SKILL.md` teaches an agent the rules and typical workflows.
- The **policy** is enforced by the portal, not by the agent ([below](#policy)).

## Setup

1. Build (`pnpm build`) and start the portal (`pnpm dev`). The agent token `~/.secret-desk/agent-token` (mode 600) is created when the portal first handles an API request.
2. Register the MCP server in your agent's configuration (see [`examples/mcp.json`](../examples/mcp.json)):

```json
{
  "mcpServers": {
    "secret-desk": {
      "command": "node",
      "args": ["/PATH/TO/secret-desk/packages/mcp/dist/server.js"],
      "env": { "SECRET_DESK_URL": "http://127.0.0.1:4747" }
    }
  }
}
```

The server talks to the portal at `SECRET_DESK_URL` (default `http://127.0.0.1:4747`) and reads the token from `SECRET_DESK_AGENT_TOKEN` or from `~/.secret-desk/agent-token`. The portal must be running; if not, tools fail with a "portal not reachable" message.

3. Install the skill. For Claude Code copy the folder, or include it in a plugin:

```bash
mkdir -p ~/.claude/skills && cp -r skills/secret-desk ~/.claude/skills/secret-desk
```

## Tools

All tools return JSON text. Errors come back as an MCP error result with the portal's message and HTTP status. Stage ids come from `desk_list_stages`.

### Read

| Tool | Parameters | Returns |
|---|---|---|
| `desk_overview` | none | Totals by stage and status plus the most urgent entries. |
| `desk_list_stages` | none | Stage definitions: id, label, kind, environment, usage. Read-only. |
| `desk_list_secrets` | `stage?`, `repo?`, `product?`, `status?` (`ok`, `soon`, `due`, `expired`, `no-date`, `unknown`), `provider?`, `q?`, `tag?` | Secret metadata. |
| `desk_get_secret` | `id` | One secret with targets, expiry, provider, guide. |
| `desk_list_providers` | none | Providers: automatic or manual, needed connection, guide. |
| `desk_list_connections` | none | Which connections exist (yes or no, source), never tokens. |
| `desk_list_variables` | `stage?`, `repo?`, `product?`, `q?`, `tag?` | Variables with their expected value. |
| `desk_variable_status` | `id` | Expected against actual in GitHub per target (`in-sync`, `different`, `missing`, `unknown-expected`, `unreachable`). |
| `desk_list_reviews` | none | Open reviews waiting for a human: findings, checklist, fingerprint. |
| `desk_list_evidence` | `secretId` | Earlier review reports of a secret. |
| `desk_get_approval` | `id` | State of an approval request. |
| `desk_compare_stages` | `live?`, `compare?` (stage ids), `kinds?` (`secret`, `variable`), `repo?`, `normalize?`, `all_repos?`, `workflows?` | The stage comparison, see [COMPARE.md](COMPARE.md). `live` reads GitHub. |
| `desk_team_export` | none | The team file (YAML, no values). |

### Write metadata (inventory only; nothing is created or written in GitHub)

| Tool | Parameters | Effect |
|---|---|---|
| `desk_add_secret` | `id`, `name`, `service`, `stage`, `provider?`, `params?`, `expiry?`, `ttlDays?`, `product?`, `notes?`, `description?`, `owner?`, `link?`, `tags?`, `places?` | Adds an entry. Direct stages only; outside `dev`-like stages `places` is required. |
| `desk_update_secret` | `id`, `title?`, `description?`, `owner?`, `link?`, `tags?`, `notes?`, `product?` | Changes descriptive metadata only. Stage, targets, provider, parameters, expiry and stamps are human-only. |
| `desk_add_provider` | `id`, `label`, `url`, `steps?` | Adds a guide-only provider (no API). |
| `desk_add_env_template` | `id`, `repo`, `stage?`, `file?`, `entries[]` (`key`, `description?`, `from`) | Adds a dev `.env` template. |
| `desk_add_env_entry` | `template`, `key`, `from`, `description?` | Appends an entry to a template. |
| `desk_add_variable` | `id`, `name`, `stage`, `places[]` (at least one), `value?`, `description?`, `owner?`, `link?`, `tags?`, `product?` | Adds a variable to the inventory. Values that look like secrets are rejected. |
| `desk_set_variable_value` | `id`, `value` | Changes the expected value in the inventory. |
| `desk_update_variable_meta` | `id`, `description?`, `owner?`, `link?`, `tags?` | Changes descriptive fields. |

### Act (rules of the policy apply)

| Tool | Parameters | Effect |
|---|---|---|
| `desk_request_renewal` | `secretId`, `reason?`, `dryRun?` | Asks for a new value. `dryRun` returns only the plan. In a direct stage the value is created and verified and waits for a human to confirm (**Reviews**); otherwise an approval is created. **Never writes to GitHub itself.** |
| `desk_apply_variable` | `id`, `reason?` | Writes the expected value to GitHub: immediately in a direct stage, otherwise as an approval request. |
| `desk_env_export` | `repo`, `stage?` (default `dev`), `format?` (`dotenv`\|`json`), `include?` (`variables`\|`all`), `out?` | Exports the environment file of a repository and stage (see [AGENT-API.md](AGENT-API.md#post-envexport)). Agents may export only the stages of `policy.agentStages`. Without `out` the content comes back. With `out` (a path inside the working directory, named `.env`/`.env.*`, or `env.<name>.json`) the file is written with mode 600 and only path, names and the missing entries come back; an existing file is never overwritten and a path Git tracks is refused. |
| `desk_export_dev_env` | `repo`, `path`, `template?` | Writes a dev `.env` (stage: the first stage of kind `dev`). Returns path, key names and origin, never values; or `needs-input` for keys a human must supply. |

`place` objects are `{ repo, scope: "repository" | "environment" | "organization", environment?, name? }`. `from` objects are `{ type: "default", value }`, `{ type: "generate", kind: "hex" | "base64" | "uuid", bytes }`, `{ type: "issue", secret }`, `{ type: "prompt", hint }` or `{ type: "variable", variable }`.

### Example calls

What expires soon:

```json
{ "tool": "desk_list_secrets", "input": { "status": "due" } }
```

Add a dev secret (stage `dev` is a direct stage by default):

```json
{
  "tool": "desk_add_secret",
  "input": {
    "id": "lead-token-dev", "name": "LEAD_INTAKE_TOKEN", "service": "internal", "stage": "dev",
    "provider": "random-hex", "description": "Local token for the lead intake during development.",
    "owner": "alice", "tags": ["dev"]
  }
}
```

Ask for a renewal, plan first:

```json
{ "tool": "desk_request_renewal", "input": { "secretId": "acme-api-key-acme-app-staging", "dryRun": true } }
{ "tool": "desk_request_renewal", "input": { "secretId": "acme-api-key-acme-app-staging", "reason": "Expires in 5 days" } }
```

In `staging` the second call answers `pending-approval` with an `approvalId`. Follow up with `desk_get_approval` and `desk_list_reviews`; tell the human, do not ask them to confirm in chat.

Compare stages live and look at gaps:

```json
{ "tool": "desk_compare_stages", "input": { "live": true, "kinds": ["secret"], "workflows": true } }
```

Write a dev environment:

```json
{ "tool": "desk_export_dev_env", "input": { "repo": "acme-app", "path": "/home/alice/projects/acme-app/.env.local" } }
```

## Policy

Enforced by the portal ([`agent-api.ts`](../packages/runtime/src/agent-api.ts)), not by the agent:

- An agent may act directly on the stages in `policy.agentStages` (default: all stages of kind `dev`). Everything else only with a human **approval**. A stage of kind `live` always needs an approval, even if the policy lists it. Agents can read the stage definitions; only a human changes them (**Settings**).
- A new value is **never** written immediately: it waits for a **human's confirmation** (**Reviews**). The old value is revoked only after that.
- Agents do not confirm or reject, do not enter values, do not set connections, do not upload attachments, do not overwrite files and do not see local folder paths.
- `.env` files only for stages of kind `dev` that are direct, only inside `policy.envRoots` (or the repository's linked folder), and only named `.env` or `.env.*` (not `.envrc`, `.npmrc`, `Makefile`, shell or script files). The agent receives path and key names, never contents.
- Agents cannot put network targets (`url`, `baseUrl`, `host` ...) into a secret's `params`.
- Input is strict: forbidden fields are rejected, not ignored.

The full rule set with status codes is in the [Agent API reference](AGENT-API.md#approvals-and-policy).

## Browser providers

Providers that create their value through a browser window (id `<recipe>-browser`) are never started by agents: `desk_request_renewal` returns `pending-approval` in every stage, because a window opens on the human's machine. A human approves in the portal and signs in in the window. State and cancellation of a run are portal-only. See [BROWSER-AUTOMATION.md](BROWSER-AUTOMATION.md).

## Skill

[`skills/secret-desk/SKILL.md`](../skills/secret-desk/SKILL.md) describes the rules and typical flows to the agent: never touch a value, stages, always describe new entries, defaults in `.env` templates only for non-secret values, and how to handle `not-connected` and HTTP 403 errors.

## Limits

- The agent interface is only as strong as its token. An agent with shell access as the same operating-system user can read `~/.secret-desk/agent-token`, `.env` files and the browser profile. Run agents in a separate sandbox or user and give them only the token. See [SECURITY-MODEL.md](SECURITY-MODEL.md#limit-agents-with-shell-access-as-the-same-os-user).
- The MCP client does not request English messages; server messages arrive in German unless you call the HTTP API with `X-Secret-Desk-Lang: en`.
- Some HTTP routes have no MCP tool: `GET repos`, `GET dev-templates`, `GET variables/:id`, `GET approvals` (list), `GET reviews/:id` and `GET evidence/:secretId/:reportId`.

## Agent actions v2 (design, SD-129)

Status: **proposal, not yet implemented.** Today's sections above describe the metadata-only interface; this section describes the target. The owner confirms the policy before code is written.

### Goal

A Claude agent runs a complete secret-management flow through MCP tools: plan, start a recipe run, hand over to a human only where a human is unavoidable (sign-in, 2FA, paste-in), confirm the review, write to targets, sync, and leave an audit trail. No tool ever returns or accepts a secret value.

### Threat model

| Asset | Threat | Control |
|---|---|---|
| Secret values (browser downloads, vault, `.env`) | Agent reads or exfiltrates a value | No tool input or output carries a value. Values stay in runtime memory and the target. `desk_set_variable_value` is limited to non-secret variables (existing detector). Paste-in (`manual-value`) is human-only, no agent token scope can grant it. |
| Production targets | Prompt-injected or confused agent writes or revokes in production | Per-stage policy: in production the agent may plan and start runs; confirm, write, revoke, delete need a human approval or a recorded release order. |
| Agent token | Token leak gives full access | Scoped tokens: allow-list of tools and stages, expiry, own file, never printed, hashed at rest on the portal, revocable. The legacy full agent token keeps working on localhost only. |
| Review confirmation | Agent rubber-stamps its own run | Checklist items are recorded with `actor = agent:<name>`, session and item key. Policy may require that the confirming agent differs from the starting one (`separateConfirmer`, default off for staging, forced on for production). Every ticked item must exist in the report; `force` is human-only. |
| Audit | Agent hides what it did | Append-only audit log written by the portal (not by the agent), one JSON line per action: time, tool, actor kind, agent name, session id, item key, stage, target ids, outcome. No values. |
| Runaway | Loop or injection fans out | Kill switch `policy.agents.enabled: false` (settings, human-only, also via `SECRET_DESK_AGENTS_OFF=1`): all agent routes answer 503. Rate limit per token. One browser run at a time (existing); a second start answers `409 run-in-progress` with the current state. |
| Host exposure | Pi portal reachable in the LAN | Agent routes need a bearer token, `Host` allow-list stays, no cookie or launch secret is needed for agent routes. The UI keeps the launch secret and CSRF. |

### Policy (proposal)

Stored in the inventory settings, per stage kind (`dev`, `test`, `shared`, `live`), editable only by a human:

| Action | dev / test / shared | live (production) |
|---|---|---|
| read, list, status, plan (dry-run), evidence | agent | agent |
| start recipe run | agent | agent |
| confirm review (tick checklist) | agent (owner rule 2026-11-19) | human approval or recorded release order |
| write to GitHub targets, vars apply, sync `--to-github` apply | agent | human approval or release order |
| team pull (merge), team push | agent | n/a (inventory-level, no values) |
| renew | agent where the recipe supports it | approval |
| revoke, delete | approval each time | approval each time, never agent-only |
| paste-in value, connections, stage definitions, import with replace | human | human |

A **release order** is a record `{ item: "<MC key>", stages: [...], expires, issuedBy: human }` that a human creates in the portal; while valid, the agent may do the production actions it names. Absent order: the call creates an approval (existing mechanism) and answers `pending-approval`.

### Scoped agent token

- File `~/.secret-desk/agent-tokens/<name>.token` (mode 600), or on the Pi `/data/agent-tokens/<name>.token`. The portal stores only a SHA-256 hash plus metadata in `agent-tokens.json`: name, tool allow-list, stage allow-list, expiry, created. Human-only CLI: `secret-desk agent-token create|list|revoke`. The secret is written to the file, never printed.
- The MCP server reads `SECRET_DESK_AGENT_TOKEN_FILE` (or the legacy variable and file). Remote use: `SECRET_DESK_URL=http://192.168.178.88`. No cookie or launch secret involved.
- Effective permission = scoped token allow-list ∩ stage policy ∩ kill switch.

### Tool list

Existing 24 tools stay (names and semantics unchanged; `desk_request_renewal` stays as alias of `desk_plan_run` / `desk_start_run` depending on `dryRun`). New:

| Tool | Effect | Policy |
|---|---|---|
| `desk_plan_run` | dry-run of a renewal or recipe run: steps, targets, provider, what needs a human | read |
| `desk_start_run` | start a recipe run for a secret | stage policy |
| `desk_run_status` | state, step, `waiting-human` reason (`sign-in`, `2fa`, `paste-in`), host, no values | read |
| `desk_cancel_run` | cancel a run the same actor started | stage policy |
| `desk_confirm_review` | tick checklist items, note; actor recorded | stage policy |
| `desk_reject_review` | reject a review, revoke the new value | stage policy |
| `desk_write_targets` | write a confirmed value to its GitHub targets (value stays server-side) | stage policy |
| `desk_vars_apply` | apply a variable's expected value (existing `desk_apply_variable`, now direct per policy) | stage policy |
| `desk_sync_to_github` | `dryRun` first (diff of names and states), then apply | stage policy |
| `desk_team_pull` / `desk_team_push` | merge a team bundle into the inventory / push the local inventory | dev-level, no values |
| `desk_renew` / `desk_revoke` | where the recipe supports it | renew: stage policy; revoke: approval |
| `desk_get_evidence` | review report with findings and checklist | read |
| `desk_audit_log` | recent entries of the audit log, filtered by item or agent | read |
| `desk_agent_policy` | the resolved policy and scope of the calling token (what am I allowed) | read |

Every mutating tool takes optional `itemKey` (Mission Control key) and `reason`; both land in the audit log. The MCP client sends `x-agent-name`, `x-agent-session`, `x-item-key`.

### Hard rules

1. No response contains a value; no request accepts one except human routes.
2. `needs human` is a state, not an error: the tool returns `{ state: "waiting-human", reason, host }` and the agent reports it to the owner instead of retrying.
3. Production is deny-by-default; policy absent means deny.
4. Audit write failure fails the action (no unlogged agent action).

### Rollout

1. Policy + audit log + scoped tokens in `packages/runtime` and the router (agent routes for run/review/write/sync/team).
2. MCP tools in `packages/mcp`; legacy tool names unchanged, `docs/AGENT-API.md` and `openapi-agent.yaml` extended.
3. Tests per route and per policy cell (agent allowed, agent denied, kill switch, scope miss, production without order).
4. Read-only security review before merge; live test on the Pi with a harmless variable (`vars apply`) and a staging review.
