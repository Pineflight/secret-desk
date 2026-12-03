# Agent API reference

The local portal serves an HTTP interface for AI agents under `/api/agent`. The [MCP server](AGENTS.md) is a thin client of exactly this API; you can also call it directly from scripts. An [OpenAPI 3.1 description](openapi-agent.yaml) is available. Systems other than agents (issue trackers, wikis, CI) should build on the [integration API](INTEGRATION-API.md), the stable subset of this surface.

The interface returns **metadata only**. No response ever contains a secret value, an integration token or the agent token. It cannot confirm a review, enter a value, set a connection, upload an attachment or change stages; for everything outside the policy it creates an [approval](#approvals-and-policy) that a human grants in the portal.

The portal that serves it must be running (`pnpm dev`). Default base URL: `http://127.0.0.1:4747` (the MCP server reads `SECRET_DESK_URL`). A portal on another machine works too, see [Remote use](#remote-use-for-example-the-pi).

Since agent actions v2 (SD-129) agents can also run a complete flow: plan and start a run, hand over to a human where one is unavoidable, confirm the review, write to targets, sync and leave an audit trail. Production actions need a single-use user approval. See [Approvals and policy](#approvals-and-policy) and the [v2 routes](#agent-actions-v2-routes).

Source of truth: [`apps/desk/src/server/router.ts`](../apps/desk/src/server/router.ts) (routes), [`packages/runtime/src/agent-api.ts`](../packages/runtime/src/agent-api.ts) (policy), [`packages/core/src/patch.ts`](../packages/core/src/patch.ts) (input schemas).

- [Authentication](#authentication)
- [Conventions](#conventions)
- [Errors](#errors)
- [Approvals and policy](#approvals-and-policy)
- [Routes](#routes)
- [Agent actions v2 routes](#agent-actions-v2-routes)
- [Remote use](#remote-use-for-example-the-pi)

## Authentication

Every request carries the agent token as a bearer token:

```http
Authorization: Bearer <agent-token>
```

Two kinds of token work:

- **Legacy agent token:** a random 256-bit value stored in `~/.secret-desk/agent-token` (mode 600). The portal creates it the first time it handles an API request, so opening the portal once is enough. It keeps working unchanged and has the full tool scope, still limited by the policy.
- **Scoped token** (agent actions v2): created with `secret-desk agent-token create --name <n> --tools a,b|* --stages s1,s2|* [--expires YYYY-MM-DD]`. It carries an allow-list of tools and stages and an expiry, lives in its own file (mode 600), is never printed and is stored only as a SHA-256 hash. Revoke it with `secret-desk agent-token revoke --name <n>` (see [CLI.md](CLI.md#agent-token)). Effective permission is token scope AND stage policy AND the kill switch.

The MCP server finds the token in `SECRET_DESK_AGENT_TOKEN`, else in the file named by `SECRET_DESK_AGENT_TOKEN_FILE`, else in `~/.secret-desk/agent-token`. Anyone who holds a token can use this API within its scope; see the [limit for agents with shell access](SECURITY-MODEL.md#limit-agents-with-shell-access-as-the-same-os-user).

Optional headers label the call in approvals and in the audit log. None is verified; all are shortened and reduced to printable characters:

| Header | Meaning |
|---|---|
| `X-Agent-Name` | Caller name (`requestedBy`), 40 characters, `A-Za-z0-9 ._:@/-`, default `agent`. The MCP server sends `claude` or `SECRET_DESK_AGENT_NAME`. |
| `X-Agent-Session` | Session id: `SECRET_DESK_AGENT_SESSION` or a random id per MCP process. An approval can only be executed by the session that asked. |
| `X-Item-Key` | Ticket key from your tracker of the work (for example `SD-129`); written to the audit log. Set per call by the MCP tools (`itemKey`). |
| `X-Agent-Reason` | Short reason where the route has no `reason` field. |
| `X-Secret-Desk-Lang` | `en` for English messages (the MCP server always sends it). |

Before authentication, every request must pass these checks:

| Check | Failure |
|---|---|
| `Host` header is `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>` (DNS rebinding protection) | `403` |
| If a browser sends `Sec-Fetch-Site`, it must be `same-origin` or `none` | `403` |
| Non-GET request without an `Origin` header and without an `Authorization` header | `403` (a bearer token makes the Origin header unnecessary) |
| `Authorization: Bearer` token matches | `401` |

```bash
TOKEN=$(cat ~/.secret-desk/agent-token)
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4747/api/agent/overview
```

## Conventions

- Paths are relative to `/api/agent`; a trailing slash is ignored. Names in path segments must be URL-encoded.
- Requests with a body use `Content-Type: application/json`. The body must be a JSON object (an array, a string or `null`-like primitives are `400`).
- Input schemas are **strict**: an unknown or forbidden field is a `400` that names it (for example `Field not allowed: stage`), never silently ignored.
- Responses are JSON with `Cache-Control: no-store`, except `GET team-export` (YAML).
- Language of messages: backend messages are German by default; send `X-Secret-Desk-Lang: en` to get English. (The MCP client always sends it.)
- Boolean query flags are `1` for true.
- Stage ids come from `GET stages`.
- Routes that exist only for humans (reveal an approval code, enter a value, connections, stage definitions, force-confirm) answer `404`, not `403`, to the agent API. The review routes (`reviews/:id/confirm`, `reject`, `write-targets`) are agent routes since v2 and follow the policy.
- A mutating call that needs a user approval answers `202` with `{ "status": "pending-approval", ... }`, see [Approval flow](#approval-flow-for-production-actions).

## Errors

Error bodies are `{ "error": "<message>" }` plus optional fields.

| Status | Meaning | Extra fields |
|---|---|---|
| `400` | Invalid input: schema violation, unknown field, unknown stage, invalid inventory change, invalid template, secret-like variable value. | `code`: `secret-blocked` or `secret-ack` for variable values that look like secrets |
| `401` | Token missing or wrong. | |
| `403` | Policy violation (agents may not do this, stage needs approval for direct action, review/approval/report not found or expired), the token scope does not include the tool or stage, or Host/Origin/fetch-site check failed. | |
| `404` | Unknown route, or a route that exists only for humans; also an approval that belongs to another agent session. | |
| `409` | State conflict: a provider connection is missing, the vault is unavailable, an issuance cannot proceed, a browser run is already active. | `code: "not-connected"` with `connection` and `hint`; `code: "vault-unavailable"`; `code: "run-in-progress"` |
| `503` | Agent actions are switched off (kill switch `policy.agents.enabled: false` or `SECRET_DESK_AGENTS_OFF=1`). Do not retry. | `code: "agents-disabled"` |
| `429` | Rate limit at GitHub or at a provider. | `code: "rate-limit"`, `detail` |
| `500` | Unexpected error. The message is generic; details are logged on the server without values. | |
| `502` | GitHub or a provider denied access or failed. | `code`: `github-denied`, `provider-denied` or `provider-error`; `detail` |

## Approvals and policy

Whether an agent may act **directly** depends on the stage of the entry it touches:

- The stages in `policy.agentStages` (default: every stage of kind `dev`) are *direct*. A stage of kind `live` is never direct, even if listed.
- Everything else, and every entry **without targets** (`places` empty), creates an **approval**: the call answers `status: "pending-approval"` with an `approvalId` and nothing happens until a human approves in the portal (**Approvals**). `GET approvals/:id` shows the state: `pending`, `approved`, `denied`, `failed` or `stale`.
- An approval is bound to the content that was current when it was requested (stage, provider, parameters, targets, expected value). If the entry changes before approval, the approval becomes `stale` and is discarded.
- Approvals live in memory; after a portal restart open requests are gone and must be requested again.
- Providers that create their value through a browser window (id ending in `-browser`) always need an approval, in every stage, because a window opens on the human's machine.
- Even after approval nothing is written to GitHub until the review is confirmed: by a human in the portal, or (agent actions v2) by the agent through `POST reviews/:id/confirm`, which in production needs its own user approval.

What agents can never do, in any stage: enter or paste a value, set or remove connections, upload attachments, change stage definitions, delete entries, adopt variable values from GitHub, import a team file with replace, force-confirm a review, read evidence images, see local folder paths, overwrite existing files.

### Policy per action (agent actions v2)

`GET policy` answers what applies to the calling token right now. Summary (full table in [AGENTS.md](AGENTS.md#agent-actions-v2-sd-129)):

| Action | Direct stages (dev, test, shared) | Production (`live`) |
|---|---|---|
| plan, run status, evidence, list approvals, policy, audit log | agent | agent |
| start run, renew | agent | after a user approval |
| confirm review (writes the new value), write targets, reject review | agent | after a user approval |
| apply variable, sync to GitHub | agent | after a user approval |
| team pull, team push | agent | after a user approval when a live stage holds entries |
| cancel run | the agent that started it | the agent that started it |
| revoke | user approval each time | user approval each time |

The configuration lives in the host configuration (`policy.agents`: `enabled`, `directKinds`, `liveApproval`, `approvalTtlMinutes`, `requireSeparateConfirmer`, `auditFile`), never in the inventory, so an agent cannot widen its own rights.

### Approval flow for production actions

1. The agent calls a mutating route on a cell that needs approval. The answer is `202`:

```json
{
  "status": "pending-approval", "approvalId": "ap-3f9c", "summary": "Write the new ACME_API_KEY to acme-web (production) and acme-api (production)",
  "stage": "production", "targets": ["acme-web/env:production", "acme-api/env:production"],
  "expiresAt": "2026-12-01T10:30:00.000Z", "approveWith": "Ask the user for the one-time code from the portal"
}
```

   Nothing has happened yet. `summary` says in plain words what will happen (never a value). `approveWith` is an instruction for the user, not a proof.
2. The agent shows `summary` to the user in chat and asks.
3. The user opens the pending approval in the portal (**Approvals**) and reveals the **one-time code** (8 characters, valid 5 minutes, 3 wrong tries deny the approval; the route that reveals it is human-only and never reachable with an agent token). The user tells the code to the agent. With `liveApproval: portal` the user decides in the portal instead and no code is needed; with `liveApproval: chat` (lowest assurance, opt-in) no proof is needed.
4. The agent calls `POST approvals/:id/execute` with `{ "code": "<code from the user>" }`. The portal checks the kill switch and token scope, that the caller is the agent (name, session and token) that asked, that the approval is open, unexpired and unused, the policy again, the proof, and that the exact action is unchanged (else the approval becomes `stale`). It writes the audit entry, marks the approval used (single use, also when the action fails) and runs the action.

The agent must never invent, guess or reuse a code.

## Remote use (for example the Pi)

The portal can run on another machine; the MCP server and scripts reach it through `SECRET_DESK_URL`. Requests carry only the bearer token: no cookie and no launch secret are needed. Prefer a scoped token and keep the traffic inside your network.

```json
{
  "mcpServers": {
    "secret-desk": {
      "command": "node",
      "args": ["/PATH/TO/secret-desk/packages/mcp/dist/server.js"],
      "env": {
        "SECRET_DESK_URL": "http://192.0.2.88",
        "SECRET_DESK_AGENT_TOKEN_FILE": "/home/alice/.secret-desk/agent-tokens/claude.token",
        "SECRET_DESK_AGENT_NAME": "claude"
      }
    }
  }
}
```

```bash
curl -s -H "Authorization: Bearer $(cat /home/alice/.secret-desk/agent-tokens/claude.token)" \
  -H "X-Agent-Name: claude" -H "X-Item-Key: SD-129" http://192.0.2.88/api/agent/policy
```

Copy the token file to the agent machine over a channel you trust (it is shown nowhere else) and keep mode 600.

## Routes

Summary:

| Method and path | Purpose |
|---|---|
| `GET overview` | Totals by stage and status, items needing attention |
| `GET stages` | Stage definitions with usage |
| `GET inventory/version` | Freshness probe: a counter that changes with every inventory change |
| `GET normalization` | Read-only plan to normalize names and sources (names, stages, providers, parameter keys; no values). Applying is humans only, see [NAMING.md](NAMING.md) |
| `GET secrets` | List secrets (metadata) |
| `GET secrets/:id` | One secret |
| `POST secrets` | Add a secret entry |
| `PATCH secrets/:id` | Change descriptive metadata |
| `GET compare` | Compare stages and repositories |
| `POST compare/sync-plan` `{ repo? }` | Read-only plan of what a sync inventory to GitHub would set or write (names, places, reasons, no values). Running it is humans only, see [FULL-SYNC.md](FULL-SYNC.md#sync-everything-to-github) |
| `GET variables` | List variables |
| `GET variables/:id` | One variable |
| `POST variables` | Add a variable |
| `PATCH variables/:id` | Change expected value or description |
| `GET variables/:id/status` | Expected against actual in GitHub |
| `POST variables/:id/apply` | Write the expected value to GitHub |
| `POST renewal-requests` | Ask for a new value |
| `GET reviews`, `GET reviews/:id` | Open reviews (waiting for a human) |
| `GET evidence/:secretId`, `GET evidence/:secretId/:reportId` | Earlier review reports |
| `GET approvals`, `GET approvals/:id` | Approval requests |
| `GET providers`, `POST providers` | Providers, add a guide-only provider |
| `GET connections` | Connection state (yes or no) |
| `GET dev-templates` | Dev `.env` templates |
| `POST env-templates`, `POST env-templates/:id/entries` | Create or extend a template |
| `POST env-export` | Write a dev `.env` |
| `POST env/export` | Export a repository and stage as `.env` or JSON content (dev stages for agents) |
| `GET repos` | Repositories (no local paths) |
| `GET team-export` | Team file as YAML |
| `GET team-sync/status` | State of the team file sync (no values) |
| `GET vendors` | Known vendors by category |
| `GET about` | Version, license and third-party licenses |
| `GET policy` | What this token may do now (v2) |
| `GET audit` | Audit log of agent actions (v2) |
| `GET approvals/:id`, `POST approvals/:id/execute` | Run an approved action (v2) |
| `POST runs/plan`, `POST runs`, `GET runs/:secretId`, `POST runs/:secretId/cancel` | Renewal runs (v2) |
| `POST reviews/:id/confirm`, `POST reviews/:id/reject`, `POST reviews/:id/write-targets` | Review decisions (v2) |
| `POST secrets/:id/renew`, `POST secrets/:id/revoke` | Renew in one call, revoke the old value (v2) |
| `POST sync` | Sync inventory targets to GitHub, dry run by default in the MCP tool (v2) |
| `POST team/pull`, `POST team/push` | Team file sync (v2) |

### GET overview

```bash
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4747/api/agent/overview
```

Response:

```json
{
  "total": 8,
  "byStage": { "dev": 1, "staging": 4, "production": 0, "shared": 3 },
  "byStatus": { "ok": 5, "unknown": 1, "soon": 0, "no-date": 1, "due": 1, "missing": 0, "expired": 0 },
  "attention": [ /* SecretView[], up to 25, the most urgent first */ ],
  "variables": 3,
  "pendingReviews": 0,
  "pendingApprovals": 0
}
```

### GET stages

Returns the stage definitions: `[{ "id", "label"?, "kind", "environment"?, "tone"?, "environmentName": string|null, "usage": { "secrets", "variables", "templates", "policy": boolean } }]`. Read-only; only a human changes stages (Settings).

### GET secrets

Query parameters (all optional): `stage`, `repo`, `product`, `status` (`ok`, `unknown`, `soon`, `no-date`, `due`, `missing`, `expired`), `provider`, `q` (free text over id, name, title, description, owner, product, service, tags, repositories), `tag`, `live=1` (compare with GitHub, network).

Response: `SecretView[]`, most urgent first. A `SecretView`:

```json
{
  "id": "cloudflare-deploy-acme-app",
  "name": "CLOUDFLARE_API_TOKEN",
  "title": null,
  "description": "Deploy access for the Workers and Pages of Acme App",
  "owner": "alice",
  "link": "https://dash.cloudflare.com/profile/api-tokens",
  "tags": ["deploy", "cloudflare"],
  "product": "acme-app",
  "stage": "shared",
  "service": "cloudflare",
  "provider": "random-hex",
  "automatic": true,
  "browser": false,
  "readOnly": false,
  "expiry": "possible",
  "expires": "2026-11-02",
  "daysLeft": 5,
  "status": "due",
  "rotatedAt": null,
  "verifiedAt": null,
  "verifiedBy": null,
  "ttlDays": 90,
  "places": [{ "repo": "acme-app", "scope": "repository" }],
  "guide": null,
  "connection": null,
  "notes": null,
  "params": { "status": "ok", "missing": [] }
}
```

`params` is the provider parameter status of the entry: `status` is `ok`, `missing` (required parameters not set; `missing` lists the keys), `invalid` (a value has the wrong type) or `none` (the provider needs no parameters). Only keys, never values. Agents have no route to discover resources at the provider, to read parameter values or to set them; a human does that in the portal.

With `live=1` a `liveErrors` array may appear: targets GitHub could not read (403, 429, 5xx); for them "missing" is unknown.

### GET secrets/:id

One `SecretView`. `400` if the id is unknown.

### POST secrets

Adds an inventory entry (metadata only; nothing is created or written).

Body (strict): `id`, `name`, `service`, `stage` (default `shared`), `provider` (default `manual`), `params`, `expiry`, `ttlDays`, `product`, `title`, `description`, `owner`, `link`, `tags`, `notes`, `source`, `rotation`, `places`. Not allowed for agents: `expires`, `rotatedAt`, `verifiedAt`, `verifiedBy`, `externalId`. See [CONFIGURATION.md](CONFIGURATION.md#secrets) for the types.

Policy:

- `stage` must be a direct stage (`403` otherwise). A stage not in `policy.agentStages` needs a human.
- `provider` must exist or be `manual` (`400`).
- `params` must not contain network targets: keys `baseUrl`, `url`, `endpoint`, `host`, `hostname`, `origin`, `webhookUrl`, `server` (compared case-insensitively) are rejected with `403`.
- Outside stages of kind `dev` at least one place is required (`400`).

Response: the new `SecretView`.

### PATCH secrets/:id

Changes descriptive metadata. Body (strict, all optional, `null` clears): `title`, `description` (max 500), `owner` (max 80), `link` (http(s) URL), `tags` (max 12), `notes` (max 2000), `product`. Everything else (stage, places, provider, params, expiry, verification stamps) is a `400`; only a human changes those. Response: the updated `SecretView`.

### GET compare

Read-only comparison of secrets and variables across stages. Details: [COMPARE.md](COMPARE.md).

| Query | Meaning |
|---|---|
| `live=1` | Read the actual state from GitHub (read-only). Without it: expectations from the inventory only. |
| `all=1` | With `live`: also read repositories of the organization that have no inventory entry. |
| `workflows=1` | Evaluate workflow files for names they need (local linked folder, otherwise GitHub Contents API with `live`). |
| `compare=a,b` | Stage ids whose presence is compared for parity. Default: all stages of kind `test` and `live`. |
| `kinds=secret,variable` | Restrict to secrets and/or variables (`secrets` and `variables` also accepted). |
| `repo=name` | One repository. |
| `normalize=1` | Merge names that differ only by a stage word (`STAGING`, `PRODUCTION`, `PROD`, `DEV`, stage ids). |

Response (shape, abbreviated):

```json
{
  "stages": [{ "id": "staging", "label": "Staging", "kind": "test", "environment": "staging" }],
  "compared": ["production", "staging"],
  "rows": [{
    "repo": "acme-app", "name": "ACME_API_KEY", "kind": "secret", "ids": ["acme-api-key-acme-app-staging"],
    "cells": { "staging": { "state": "ok", "expected": true, "present": true } },
    "parity": "gap", "missingIn": ["production"], "tags": [], "neededMissing": false, "levelMismatch": false
  }],
  "summary": { "perStage": { "staging": { "expected": 7, "present": 5, "missing": 2, "unexpected": 0, "error": 0, "needed": 0, "levelMismatch": 0 } }, "gaps": 5, "orphans": 0, "neededMissing": 0, "levelMismatch": 0 },
  "ignored": [".github"],
  "repos": [ /* every known repository with notes, rename hints and counters */ ],
  "live": true,
  "errors": []
}
```

### GET variables, GET variables/:id

Query for the list (all optional): `stage`, `repo`, `product`, `q`, `tag`. A `VariableView`:

```json
{ "id": "site-url-acme-web-staging", "name": "NEXT_PUBLIC_SITE_URL", "description": null, "owner": null, "link": null, "tags": [], "product": "acme-web", "stage": "staging", "value": "https://app-staging.example.com", "places": [{ "repo": "acme-web", "scope": "environment", "environment": "staging" }] }
```

`value` is the **expected** value from the inventory (a variable is configuration, not a secret); it is `null` if still unknown.

### POST variables

Adds a variable to the inventory. Body (strict): `id`, `name`, `stage`, `places` (at least one), and optional `value`, `description`, `owner`, `link`, `tags`, `product`. Nothing is written to GitHub. Values that clearly look like secrets are rejected with `400` and `code: "secret-blocked"`; values that only look suspicious are rejected with `code: "secret-ack"` (an agent cannot acknowledge them; a human can in the portal). Unlike secrets, variable entries are not restricted to direct stages, because creating one only edits the inventory; applying it follows the approval rules below.

### PATCH variables/:id

Body (strict, all optional): `value`, `description`, `owner`, `link`, `tags`, `acknowledgedPublic` (ignored for agents). `stage`, `places`, `id` and `name` are not fields of this route (`400`). Changes the inventory only. Response: the `VariableView`.

### GET variables/:id/status

Expected against actual, read live from GitHub:

```json
{
  "variable": { "id": "...", "name": "...", "value": "..." },
  "drift": [{ "variableId": "...", "place": { "repo": "acme-web", "scope": "environment", "environment": "staging" }, "placeLabel": "acme-web/env:staging", "state": "different", "expected": "https://a.example.com", "actual": "https://b.example.com", "updatedAt": "2026-10-20T08:00:00Z" }]
}
```

`state` is `in-sync`, `missing`, `different`, `unknown-expected` (no expected value yet) or `unreachable` (with `error` and `errorStatus`).

### POST variables/:id/apply

Body (optional): `reason` (shown to the approver), `acknowledgedPublic` (ignored for agents). Sets the expected value in GitHub.

- Direct stage with targets: `{ "status": "applied", "outcomes": [{ "place": "acme-web/env:staging", "outcome": "created" | "updated" | "unchanged" | "failed", "error"? }] }`.
- Otherwise: `{ "status": "pending-approval", "approvalId": "...", "message": "..." }`. The variable is set when a human approves.

### POST renewal-requests

Asks for a new value for a secret at its provider.

Body: `secretId` (required), `reason` (optional, shown to the approver), `dryRun` (optional boolean).

Results (field `status`):

| `status` | When | Other fields |
|---|---|---|
| `dry-run` | `dryRun: true` (checked before the approval rule; nothing is created) | `plan`: `{ secretId, stage, provider, automatic, readOnly, places: string[], revokesOld, ttlDays, params: { ok, missing: string[], problems } }` |
| `awaiting-review` | Direct stage with targets and an API provider: the value was created and verified, and waits for a human to confirm in the portal | `issuance`: an `IssuanceView` (see below), `message` |
| `pending-approval` | Stage not direct, no targets, or a browser provider | `approvalId`, `secretId`, `message` |

Nothing is ever written to GitHub by this call. The new value exists in the portal's memory for at most 15 minutes; a human confirms or rejects it under **Reviews**.

An `IssuanceView`:

```json
{
  "id": "aa102594-374e-427f-a6bc-cdab308275f6",
  "secretId": "cloudflare-deploy-acme-app",
  "secretName": "CLOUDFLARE_API_TOKEN",
  "stage": "shared",
  "provider": "random-hex",
  "kind": "issued",
  "createdAt": "2026-10-28T08:37:25.377Z",
  "expiresAt": "2026-10-28T08:52:25.377Z",
  "overall": "pass",
  "preparedBy": { "name": "alice", "kind": "human" },
  "requestedBy": { "name": "claude", "kind": "agent" },
  "approvalId": "...",
  "report": {
    "id": "...", "label": "...", "targets": ["acme-app/repo"],
    "checks": [{ "id": "shape", "label": "...", "status": "pass" }],
    "checklist": [{ "id": "...", "text": "..." }],
    "fingerprint": "2b4bd2f23d95",
    "attachments": []
  }
}
```

`overall` is `pass`, `warn` or `fail`. The `fingerprint` is the first 12 hex characters of a SHA-256 of the value: it allows later comparison but does not reveal the value. `preparedBy` names who prepared the review, that is who caused it to run (`name`, `kind`, and a `principalId` only when the deployment supplies one). `requestedBy` and `approvalId` appear when the review came from an approval: who asked (for example the agent) and which approval it belongs to. None of them is a value. Agents can read these names and ids.

### GET reviews, GET reviews/:id

Open reviews (values waiting for a human), as `IssuanceView[]` and one `IssuanceView`. Expired reviews are hidden. An unknown or expired id is `403`.

### GET evidence/:secretId, GET evidence/:secretId/:reportId

The review reports of a secret (newest history, with confirmation and attachment metadata) as `VerificationReport[]`, or one report (`403` if not found). Evidence images and attachments are available to humans only.

### GET approvals, GET approvals/:id

`Approval[]` (newest first) and one `Approval` (`403` if unknown):

```json
{
  "id": "...", "action": "issue", "targetId": "acme-api-key-acme-app-staging", "requestedBy": "claude",
  "requestedByRef": { "name": "claude", "kind": "agent" },
  "reason": "Key expires next week", "createdAt": "2026-10-28T08:40:00.000Z",
  "state": "pending", "snapshotHash": "...", "snapshot": { },
  "result": "optional short text after execution",
  "decidedBy": { "name": "alice", "kind": "human" },
  "decidedAt": "2026-10-28T08:45:00.000Z"
}
```

`action` is `issue` or `apply-variable`; `state` is `pending`, `approved`, `denied`, `failed` or `stale`. `requestedBy` is the name (kept for compatibility), `requestedByRef` the same as a reference with `kind` and, when there is one, a `principalId`. `decidedBy` and `decidedAt` appear once a human has approved or denied the request (`decidedBy` has the same shape as `preparedBy` above; names only, never a value).

### GET providers, POST providers

`GET`: `[{ "id", "label", "kind": "automatic" | "manual", "browser": boolean, "readOnly": boolean, "connection": string|null, "guide": { "url", "steps" } | null }]`.

`POST` adds a provider without an API: body `{ "id", "label", "url", "steps"? }` (`url` must be http(s); the id must not exist yet, not even a built-in one, else `400`). Response: the created definition.

### GET connections

Connection state without tokens: `[{ "id", "connected", "source": "session" | "env" | "op" | "vault" | "none", "hint"?, "expires"?, "fingerprint"?, "canRemember", "daysLeft", "savedAt", "label", "description", "url", "openUrl", "steps", "permissions" }]`. Agents cannot set or remove connections.

### GET dev-templates

`[{ "id", "repo", "stage", "file", "entries": [{ "key", "source": "default" | "generate" | "issue" | "prompt" | "variable", "description", "variable"?, "secret"?, "value"? }] }]`. `value` appears only for `default` entries (non-secret by definition).

### POST env-templates

Creates a dev template. Body: `id`, `repo`, `stage` (default `dev`), `file` (default `.env.local`), `entries` (at least one: `{ key, from, description? }`, see [CONFIGURATION.md](CONFIGURATION.md#env-templates)). Policy for agents: the stage must be direct; `file` must be named `.env` or `.env.<suffix>` (not `.envrc`, `.npmrc`, `Makefile`, shell or script files); `issue` sources only for secrets in direct stages. Response: the template.

### POST env-templates/:id/entries

Appends one entry `{ key, from, description? }` to a template, with the same policy. Response: the updated template.

### POST env-export

Writes a dev `.env` file. Body: `repo` (required), `path` (target file; may be omitted if the repository is linked to a local folder), `template`, `stage` (default: the first stage of kind `dev`), `overwrite`, `prompts`.

Policy for agents (`403` unless stated): `overwrite` is forbidden; `prompts` (values) are forbidden; the stage must be direct; `policy.envRoots` must not be empty; the file name must be `.env` or `.env.*`; the path must lie inside `policy.envRoots` or the repository's linked folder (`400`).

Responses:

```json
{ "status": "written", "path": "/home/alice/projects/acme-app/.env.local", "keys": ["NEXT_PUBLIC_SITE_URL", "RATE_LIMIT_SECRET"], "sources": { "RATE_LIMIT_SECRET": "generate" }, "gitIgnored": true, "warnings": [] }
```

```json
{ "status": "needs-input", "keys": ["STRIPE_SECRET_KEY"], "message": "A human must provide these values in the portal or with `secret-desk env export --prompt KEY=VALUE`." }
```

The file gets mode 600. The response never contains values; do not read the file afterwards.

### POST env/export

Builds the environment file of one repository and stage and returns it as content (nothing is written on the server). Body: `repo` (required), `stage` (required), `format` (`dotenv` default, or `json`), `include` (`variables` default, or `all`).

- `variables`: every variable with a place in the repository and stage, with its expected value.
- `all`: additionally every secret of the stage with a place in the repository, and the keys of the dev template. A secret has a value **only on a stage of kind `dev` and only when a dev template of the repository supplies one** (source `default`, `generate` or `variable`; generated values are fresh each call). Secrets with `issue` or `prompt` sources, secrets without a template entry and every secret of another stage are listed as comment lines `# NAME= (missing: reason)`. A secret value of a stage that is not `dev` is never exported, for nobody.
- Names come from the place (`place.name`, else the entry name), sorted by name. Values are quoted by dotenv rules (single quotes, double quotes with escapes when the value holds a single quote). The header names repository, stage and time and says not to commit the file.

Policy: agents may export only the stages in `policy.agentStages` (`403` otherwise); humans may export any stage (variables only outside dev). Unknown stage or parameter: `400`.

Response:

```json
{ "repo": "acme-app", "stage": "dev", "format": "dotenv", "filename": ".env.local", "content": "# Generated by secret-desk ...\nSITE_URL=http://localhost:3000\n# STRIPE_SECRET_KEY= (missing: needs a value from a human)\n", "keys": ["SITE_URL"], "missing": [{ "name": "STRIPE_SECRET_KEY", "reason": "needs a value from a human" }] }
```

`content` holds values: keep it out of logs and chat. The MCP tool `desk_env_export` never returns it to the agent: it writes the file (parameter `out`, mode 600) or, without `out`, returns only names and missing reasons. The portal cannot tell that tool from a raw agent call, so an agent that calls this route directly does receive the content; hand agents the MCP tool, not the token.

### GET repos

`GET repos?live=1` returns `{ "owner", "github": "ok" | "unavailable" | "off", "repos": [{ "name", "secrets", "variables", "templates", "inInventory", "github": { "private", "archived", "pushedAt" } | null, "link": { "path": null, "exists", "remote", "remoteMatches" } | null, "renamedTo"? }] }`. For agents `link.path` is always `null`: an agent sees that a folder is linked, not where.

### GET team-export

Returns the team file as YAML (`Content-Type: text/yaml`, `Content-Disposition: attachment; filename="secret-desk.team.yaml"`). No values. See [TEAM.md](TEAM.md).

## Agent actions v2 routes

All answers are metadata only. A mutating call may answer `202 pending-approval` (see [Approval flow](#approval-flow-for-production-actions)). Mutating calls accept the headers `X-Item-Key` and `X-Agent-Reason`; the MCP tools send them from `itemKey` and `reason`.

| Route | Body or query | Answer |
|---|---|---|
| `GET policy` | | Direct stages, actions that need approval, approval mode, token scope (tools, stages, expiry), kill-switch state |
| `GET audit` | query `item` (item key), `limit` | Newest entries: time, tool, actor, agent name, session, item key, stage, target ids, approval id, outcome |
| `GET approvals` | | Pending approvals of this agent (agent view: no code, no hash) |
| `GET approvals/:id` | | One approval (agent view) |
| `POST approvals/:id/execute` | `{ code? }` | The result of the approved action, or an error (`stale`, wrong code, expired) |
| `POST runs/plan` | `{ secretId }` | Plan: provider, recipe, steps, whether a human will be needed, targets |
| `POST runs` | `{ secretId, reason? }` | `{ status: "run-started" }` for a browser provider, or the result; `409 run-in-progress` while another run is active |
| `GET runs/:secretId` | | `state`: `running`, `waiting-human` (with `reason`: `sign-in`, `2fa` or `paste-in`), `awaiting-review`, `failed`, `done`. A run that failed at a recipe step also carries `pageOutline` (otherwise `null`): see below |
| `POST runs/:secretId/cancel` | | Cancels; only the agent that started the run |
| `POST reviews/:id/confirm` | `{ ticks[], note? }` | Confirms the review and writes to the targets. Every ticked item must exist in the report; `force` is human-only |
| `POST reviews/:id/reject` | `{ note? }` | Discards the new value |
| `POST reviews/:id/write-targets` | none | Writes a confirmed review to its targets (same operation as confirm) |
| `POST secrets/:id/renew` | `{ reason? }` | Plan, run and review in one call where no human is needed |
| `POST secrets/:id/revoke` | `{ reviewId }` | Revokes the old value; approval in every stage |
| `POST variables/:id/apply` | `{ reason? }` | Answers per policy (unchanged route) |
| `POST sync` | `{ dryRun?, repo?, keys? }` | Plan lines, or the outcome per target |
| `POST team/pull` | `{ resolution?: "merge" }` | Team file merge |
| `POST team/push` | none | Writes the team file |
| `GET evidence/:secretId/:reportId` | | One review report |

`pageOutline` (SD-155) is a value-free text outline of the page the failed step stood on, for diagnosing a selector that did not match (agents cannot read evidence images): one line per visible element with tag, role, id, class names, the names (never the values) of `data-*` attributes, texts of buttons, links, headings and table rows (truncated), the path of a link (no query), per frame. It never contains the value of an input, the text of a password-like or secret-like field, or any value the run knows; long key-like strings are replaced; it is at most 8 KB.

`waiting-human` is a state, not an error: the agent reports the reason (sign-in, 2FA, paste-in) to the user instead of retrying.

Existing routes are unchanged.
