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

## Agent actions v2 (SD-129)

Status: **policy approved by the owner on 2026-12-01 (production behaves like staging for agents, plus a single-use user approval for every mutating production action). The runtime core (policy, approvals, audit, scoped tokens, operations) is built in `packages/runtime`; the HTTP routes and the MCP tools follow in the router and `packages/mcp`.** The sections above describe the metadata-only interface that stays; this section describes what is added.

### Goal

A Claude agent runs a complete secret-management flow through MCP tools: plan, start a recipe run, hand over to a human only where a human is unavoidable (sign-in, 2FA, paste-in), confirm the review, write to targets, sync, and leave an audit trail. No tool ever returns or accepts a secret value.

### Threat model

| Asset | Threat | Control |
|---|---|---|
| Secret values (browser downloads, vault, `.env`) | Agent reads or exfiltrates a value | No tool input or output carries a value. Values stay in runtime memory and the target. Paste-in (`manual value`) is human-only, no token scope can grant it. |
| Production targets | Prompt-injected or confused agent writes or revokes in production | Policy per stage: in a non-direct stage (production) every confirm, write, sync, run and apply needs a single-use user approval (see Approval flow); revoke and delete need one in every stage. |
| Agent token | Token leak gives full access | Scoped tokens: allow-list of tools and stages, expiry, own file (mode 600), never printed, only a SHA-256 hash stored, revocable. The legacy single agent token keeps working (`FULL_AGENT_SCOPE`) and is still limited by the policy. |
| Review confirmation | Agent rubber-stamps its own run | The checklist is recorded with `by = agent:<name>`. Every ticked item must exist in the report; `force` is human-only. `requireSeparateConfirmer` (default off outside live, on in live) demands another agent than the one that started the run. |
| Audit | Agent hides what it did | Append-only audit log written by the portal process (never by the agent): one JSON line per action with time, tool, actor kind, agent name, session, item key, stage, target ids, approval id, mode and outcome. No values. The entry is written BEFORE the action runs: when it cannot be written, the action does not happen. |
| Runaway | Loop or injection fans out | Kill switch `policy.agents.enabled: false` in the host configuration or the host variable `SECRET_DESK_AGENTS_OFF=1`: every agent action is refused. One browser run at a time (a second start is `RunInProgressError`, code `run-in-progress`, the router answers 409). |
| Policy tampering | The agent widens its own rights | The policy lives in the host configuration file (`config.policy`), not in the inventory: an agent can edit inventory entries but never this file. |

### Configuration (`policy.agents`, host configuration, human-edited)

```yaml
policy:
  agents:
    enabled: true                 # kill switch
    directKinds: [dev, test, shared]   # stage kinds an agent works on directly; live is never direct
    liveApproval: code            # code | portal | chat  (how the user proves an approval)
    approvalTtlMinutes: 10        # 1..1440
    requireSeparateConfirmer: ~   # unset: off outside live, on in live; true/false applies to all stages
    auditFile: ~                  # default: audit.jsonl next to the inventory file
  agentStages: [dev]              # unchanged: explicit direct stage ids override directKinds (live is stripped)
```

`agentStageIds` (environment files, new entries) keeps its meaning (kind dev by default). The new `agentDirectStageIds` (runs, variables, sync, team) follows `directKinds`.

### Policy

`decideAgentAction(rt, actor, { tool, stage, destructive })` answers `allow`, `approval` or `deny` with a code and a German reason. Order: human allowed; kill switch; human-only tool; unknown tool (no policy = no right); token scope (tool, then stage); destructive; read; no stage; direct stage; otherwise approval.

| Action | direct stages (dev/test/shared) | live (production) |
|---|---|---|
| plan, run status, evidence, list approvals, policy, audit log | agent | agent |
| start run, renew | agent | agent after a user approval |
| confirm review (= the write step), write targets, reject review | agent | agent after a user approval |
| apply variable, sync to GitHub | agent | agent after a user approval |
| team pull (merge), team push | agent | agent after a user approval when a live stage holds entries |
| cancel run | the agent that started it | the agent that started it |
| revoke (and delete) | user approval each time | user approval each time |
| paste-in, connections, stage definitions, import with replace, policy, force-confirm | human only | human only |

Confirming a review writes the value to its targets (there is no second write step): `write_targets` is the same operation under its own tool name.

### Approval flow (the agent never approves itself)

1. The agent calls a mutating tool on a cell that needs approval. The runtime creates a pending approval and answers `{ status: "pending-approval", approvalId, summary, stage, targets, expiresAt, approvalMode, approveWith }`. `summary` says in plain words what will happen (stage, target ids, never a value). Nothing has happened yet.
2. The agent shows `summary` to the user and asks.
3. The user gives a proof the agent cannot produce:
   - `code` (default): the human opens the pending approval in the portal and calls `revealApprovalCode` (human-only). It shows a fresh **8-character one-time code** (alphabet without `0 O 1 I L`), stored only as a salted hash, valid 5 minutes from that moment (never past the approval's deadline), 3 wrong tries in total (the third denies the approval; showing the code again gives a new code but not more tries), consumed on use. The code never travels on an agent route; the user passes it to the agent, which calls `executeApproval { approvalId, code }`.
   - `portal`: the human decides in the portal (`resolveApproval`, human-only). For an approval of agent actions v2 this only records the decision; the agent then calls `executeApproval { approvalId }`. A recorded human decision is valid proof in every mode.
   - `chat` (lowest assurance, opt-in): `executeApproval` without proof, only when the configuration says `liveApproval: chat`.
4. `executeApproval` checks, in order: kill switch and token scope; that the caller is the agent that asked (name, session and token name all equal; anyone else gets "not found"); the approval is open, unexpired, unused; the policy again for the original tool; the proof; that the binding hash (the exact action: entry snapshot, review id and ticks, sync plan lines, team file sha) is unchanged (else the approval becomes `stale`). It then writes the audit entry, marks the approval used (single use, also when the action fails) and runs the action as the agent.

Why not trust the chat message alone: the agent reads the chat, so a pasted message, a prompt injection in a page or tool result, or the agent's own claim "the user said yes" is not proof. The portal cannot see the chat. The code (or the portal decision) is the only thing that crosses from the human to the portal without passing through agent-controlled text.

Residual risks, accepted: a user who pastes the code for an injected request authorizes the displayed action only (compare the summary shown next to the code); an agent with shell access as the same OS user can read the portal's files (see Limits); `chat` mode gives no cryptographic assurance.

### Scoped agent token

`AgentTokenStore` (`agent-tokens.ts`): `agent-tokens.json` holds name, tool allow-list, stage allow-list, expiry, created, revoked and a SHA-256 hash; the secret is written to `agent-tokens/<name>.token` (mode 600, never overwritten) and never returned or printed. `verify(bearer)` returns the `AgentTokenScope` or null (unknown, revoked, expired). Effective permission = token scope AND stage policy AND kill switch. The CLI (`secret-desk agent-token create|list|revoke`) and the bearer lookup in the portal follow with the router work.

### Operations (`packages/runtime/src/agent-actions.ts`)

All take `(rt, actor, ...)`, return metadata only, and answer `PendingApprovalResult` where the policy asks for an approval.

| MCP tool | Function |
|---|---|
| `desk_plan_run` | `planRun(rt, actor, secretId)` |
| `desk_start_run` | `startRun(rt, actor, secretId, { reason?, dryRun? })` (a browser provider runs in the background: `{ status: "run-started" }`, poll `runStatus`) |
| `desk_run_status` | `runStatus(rt, actor, secretId)` (`state: "waiting-human"` with `reason: "sign-in" \| "2fa" \| "paste-in"`) |
| `desk_cancel_run` | `cancelRun(rt, actor, secretId)` |
| `desk_confirm_review` / `desk_write_targets` | `confirmReview` / `writeTargets(rt, actor, reviewId, { ticks, note?, force? })` |
| `desk_reject_review` / `desk_revoke` | `rejectReview` / `revoke(rt, actor, reviewId, note?)` |
| `desk_vars_apply` | `applyVariableAs(rt, actor, variableId, { reason? })` |
| `desk_sync_to_github` | `syncToGitHub(rt, actor, { dryRun?, keys?, repo? })` |
| `desk_team_pull` / `desk_team_push` | `teamPull(rt, actor)` / `teamPush(rt, actor)` |
| `desk_renew` | `renew(rt, actor, secretId, { reason?, dryRun? })` |
| `desk_execute_approval` | `executeApproval(rt, actor, { approvalId, code? })` |
| `desk_list_approvals` | `listPendingApprovals(rt, actor)`, `getAgentApproval(rt, actor, id)` (agent view: no code, no hash) |
| `desk_get_evidence` | `agentEvidence(rt, actor, secretId, reportId)` |
| `desk_audit_log` | `agentAuditLog(rt, actor, { itemKey?, agentName?, limit? })` |
| `desk_agent_policy` | `describeAgentPolicy(rt, actor)` |
| portal route (human only) | `revealApprovalCode(rt, humanActor, approvalId)` |

Every mutating tool takes optional `itemKey` and `reason`; the MCP client sends `x-agent-name`, `x-agent-session`, `x-item-key` (sanitize with `sanitizeAgentLabel`).

### Hard rules

1. No response contains a value; no request accepts one except human routes.
2. `needs human` is a state, not an error: `runStatus` returns `waiting-human` with the reason and the agent reports it to the owner instead of retrying.
3. Every mutating action in a non-direct stage needs a single-use user approval; no policy means deny.
4. An audit write failure fails the action (no unlogged agent action).

### Rollout

1. Runtime core (done): config, policy, approvals with one-time codes, audit sink, scoped token store, operations.
2. Router: agent routes for the operations, bearer lookup against `AgentTokenStore`, the human reveal route, 503 on the kill switch, 409 on `run-in-progress`, rate limit per token; MCP tools in `packages/mcp`; `docs/AGENT-API.md` and `openapi-agent.yaml` extended.
3. Read-only security review before merge; live test with a harmless variable (`vars apply`) and a staging review.
