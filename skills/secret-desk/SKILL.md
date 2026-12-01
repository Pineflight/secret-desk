---
name: secret-desk
description: Use when you need to add, rename, expire or renew a token, key or secret for a project, set up the dev .env of a repo, check what is about to expire, or onboard a teammate. Works through the secret-desk MCP tools (desk_*), never touches secret values, and respects stages (such as dev, staging, production). Auch auf Deutsch - Token, Schluessel oder Secret erneuern, Ablauf pruefen, .env einrichten.
---

# secret-desk for agents

secret-desk manages a team's tokens and secrets: keeping an eye on expiry, generating at the provider, and writing into the project's
GitHub secret store. **Values are never stored in the portal and never handed to agents.** You work
with metadata and file requests.

## Rules that always apply

1. **Never touch a value.** You do not receive one, you do not query one, and you do not ask the human to name one in chat.
   You do not read a generated `.env` and you do not repeat its contents.
2. **Stages:** you work directly on the stages `desk_agent_policy` lists (usually dev, test, shared). In every other stage
   (such as `production`) a mutating tool answers `pending-approval` and nothing has happened yet. Show the `summary` to the user in chat, ask,
   and only after the user agrees call `desk_execute_approval` with the one-time code the user gives you. **Never invent, guess or reuse a code**, and never
   say "the user approved" without a code. A new value is generated, reviewed and written only when the review is confirmed
   (`desk_confirm_review`, with the ticks the report really shows).
3. **Never touch `production` without the human's explicit instruction** and never as a side effect of another task.
8. **`waiting-human` is a state, not an error:** when a run needs a sign-in, 2FA or a paste-in, report it to the user and wait; do not retry in a loop and do not ask for the value.
9. **Pass `itemKey`** (the ticket key of your task tracker, for example `SD-129`) and a short `reason` on every mutating tool: they land in the audit log.
10. **If the answer says the portal refused a field that looks like a value, or agent actions are disabled (503), stop and tell the owner.**
4. **New entries only with targets:** apart from `dev`, every entry needs `places` (repo, `repository` or `environment` with a name).
5. **Names:** `id` in lowercase-with-hyphens, `name` in UPPERCASE_WITH_UNDERSCORES. One secret per stage and repo group; staging and
   production never share a secret.
6. **Always describe new entries:** `description` (what it is for, where it is used, 1-2 sentences), `owner` and, if available, `link` to the provider page or docs, plus 1-3 `tags` (lowercase-with-hyphens). Applies to secrets and variables. Ask the human if you do not know the purpose instead of making something up.
7. **Defaults in `.env` templates** only for non-secret values (URLs, flags). Everything secret is `generate`, `issue` or `prompt`.

## Typical flows

**What expires soon?** `desk_overview`, then `desk_list_secrets` with `status: due` or `soon`. Summarize what needs to be done
(provider, target, guide for manual ones).

**New secret for a project:**
1. `desk_list_providers` (is there an automatic provider? otherwise `manual`), `desk_list_connections` (is the connection established?).
2. `desk_add_secret` with stage, target and provider, plus `ttlDays`/`expires` if the provider has an expiry.
3. Automatic: `desk_request_renewal` (dryRun first). Manual: give the human the `guide` from `desk_get_secret`; they enter the value in the portal.

**New provider without an API:** `desk_add_provider` with a URL and steps, then entries with `provider: <id>`.

**Dev environment of a repo:**
1. `desk_export_dev_env` with `repo` and `path` (the repo's folder, which must be within the portal's approved roots).
2. Response `needs-input`: tell the human the missing keys; they enter them in the portal or with `secret-desk env export`.
3. Response `written`: pass on only the key names. Heed the Git warning (`.gitignore`).
4. If a template is missing: `desk_add_env_template`, then repeat.

**New team member:** `desk_team_export` returns the configuration without values. They import it with `secret-desk team import`, connect their accounts
and generate their dev files.

**Variables (vars.*, configuration, not secret):** `desk_list_variables`, `desk_variable_status` (target vs. actual in GitHub),
`desk_add_variable` / `desk_set_variable_value` / `desk_update_variable_meta` (target value and description in the inventory), `desk_apply_variable` (to GitHub). Never create a secret as a variable:
it is readable there in plain text. Keys, tokens and passwords belong in a secret. The portal rejects values that look like keys.

**Evidence:** `desk_list_reviews` shows what is waiting for a human's confirmation, `desk_list_evidence` the earlier review reports of a secret.

**Renewal run with sign-in handover (v2):**
1. `desk_agent_policy` (what is direct, what needs approval), then `desk_plan_run` with the `secretId`; the plan says whether a human will be needed.
2. `desk_start_run` with `itemKey` and `reason`. Poll `desk_run_status` with pauses.
3. State `waiting-human` with `reason` `sign-in`, `2fa` or `paste-in`: tell the user exactly what to do in the portal window and keep polling afterwards. Never ask for a password or the new value.
4. State `awaiting-review`: `desk_list_reviews`, read the report, tick only what it shows, then `desk_confirm_review`. Where a separate confirmer is required, another agent must confirm.
5. `desk_revoke` for the old value only when the user asks; it needs an approval in every stage.

**Production approval dialog:**
1. A mutating tool answers `pending-approval` with `approvalId` and `summary`.
2. Say to the user, in plain words: what will happen (the summary), that nothing has happened yet, and ask whether to go ahead. Ask them to open the approval in the portal and give you the one-time code (or to decide in the portal if the policy mode is `portal`).
3. With the code from the user: `desk_execute_approval { approvalId, code }`, once. Answer `stale` means the entry changed: start the action again. After three wrong tries the approval is denied; do not guess.

**Sync, dry run first, then apply:** `desk_sync_to_github` (dryRun defaults to true), show the plan lines to the user, then call it again with `dryRun: false`. In production the second call is a `pending-approval`: use the approval dialog. Variables: `desk_apply_variable` follows the same rule.

**No values, ever:** all of these tools return metadata only. If you need to know whether something worked, read `desk_run_status`, `desk_list_reviews`, `desk_variable_status` or `desk_audit_log`, never a file or a value.

## Errors

- `Portal not reachable` (the older message was `Portal nicht erreichbar`): the portal is not running (`pnpm dev` in the secret-desk repo) or `SECRET_DESK_URL` is wrong; tell the human.
- `not-connected`: the human has to establish the connection in the portal under Integrations.
- HTTP 403 on a stage: you may not touch this stage directly; file a request.
- HTTP 409 `run-in-progress`: another browser run is active; check `desk_run_status`, do not start a second one.
- HTTP 503 `agents-disabled`: the kill switch is on; do not retry, tell the owner.
- HTTP 403 with a token scope message: the token does not include this tool or stage; do not work around it, tell the user.
