# Writing browser recipes

A **recipe** is a YAML file that tells secret-desk how to create a token in a provider's web interface, for providers that offer no API (GitHub fine-grained tokens, Supabase access tokens, Stripe restricted keys). secret-desk drives a visible Chrome through the form; **you sign in yourself** (password, 2FA, CAPTCHA stay with you). The value is read from the page into memory and then follows the normal [review and confirm flow](ARCHITECTURE.md#the-path-of-a-new-value).

This page is the how-to. To add a whole provider, start with [DEVELOPING-INTEGRATIONS.md](DEVELOPING-INTEGRATIONS.md). The design, principles and implementation status are in [BROWSER-AUTOMATION.md](BROWSER-AUTOMATION.md). Schema source: [`packages/automation/src/recipe.ts`](../packages/automation/src/recipe.ts).

> **Status of the bundled recipes.** `peecho-api-keys` (read-only) was read in full live on 2026-11-04 on both portals with an existing sign-in; its sign-in form is not verified. Four ran end to end against the live provider pages on 2026-11-03: `supabase-access-token`, `vesselapi-api-key`, `openai-api-key` (owner *You* only) and `revenuecat-secret-api-key` (the sign-in form steps after the email are still unchecked). `stripe-restricted-key` was checked in the sandbox but not run end to end, and `github-fine-grained-token` is not verified. Each recipe starts with a `# STATUS:` comment that says what is verified (the bundled recipes' comments are in German). Do a supervised trial run with a throwaway token first.

## Bundled recipes

| Recipe | Creates | Status |
|---|---|---|
| `github-fine-grained-token` | GitHub fine-grained personal access token (also used for the team token, see [TEAM.md](TEAM.md)) | form, repository picker and confirmation dialog read live 2026-11-05 (organization owner); the token display after creation not verified |
| `supabase-access-token` | Supabase access token | full run verified live 2026-11-03 (five scoped tokens) |
| `openai-admin-key` | OpenAI organization Admin API key (`sk-admin-...`) on `settings/organization/admin-keys`; used by the OpenAI facade, can revoke; includes the sign-in form | key creation verified live 2026-11-03 with the signed-in browser (admin key created, stored, tested: projects readable); the sign-in form, the single-sign-on methods (email, Google, Apple, Microsoft) and revoke are not verified |
| `grafana-cloud-access-policy` | Grafana Cloud access policy with the scopes the portal needs and a token for it (`glc_...`) on grafana.com; parameter `expiry` (`30 days`, `90 days`, `No expiry`; the facade asks for 90 days); used by the Grafana facade, can revoke; includes the sign-in form and the Google, GitHub and Microsoft buttons | **nothing verified** (every selector is a guess from memory; the status comment says so) |
| `anthropic-admin-key` | Optional Anthropic organization Admin API key (`sk-ant-admin...`) on `settings/admin-keys`; used by the Anthropic facade; includes a passwordless email sign-in (one-time code) and Google. German and English wording. On an individual organization the page has no create button: the recipe ends as `unsupported` and the facade finishes as ready | email sign-in with one-time code verified live 2026-11-04 (German Console, individual organization); the missing create button of an individual organization verified by probe; admin key creation in a real organization, the Google sign-in and revoke not verified |
| `anthropic-api-key` | Anthropic API key in a workspace (optional parameter `workspace`, empty = Default workspace; expiry from `days`, 30 by default); works without an admin key; German and English wording; revoke goes through the Admin API when the `anthropic` connection exists, else this recipe's browser steps | sign-in verified live 2026-11-04; the key dialog fields (name, expiry, workspace, submit) verified by a probe that created no key; capture of the key, other expiries, other workspaces and revoke not verified |
| `openai-api-key` | OpenAI API key (owner, expiry, permission level); can revoke | full run verified live 2026-11-03 with owner *You* (one key); *Service account* and the project choice not verified |
| `vesselapi-api-key` | VesselAPI API key (30, 60 or 90 days on the free plan); can delete the old key | full run verified live 2026-11-03 (two keys) |
| `stripe-restricted-key` | Stripe restricted key for one account and mode; parameters `account` (`acct_...`), `mode` (`sandbox` or `live`), `preset` (`webhooks`: *Webhook Endpoints, Event Destinations* Write; `full-except-sensitive`; `refunds`: *Charges and Refunds* Write, *Payment Intents* and *Invoices* Read; `checkout`: *Checkout Sessions* and *Customers* Write, *Products* and *Prices* Read, *Charges and Refunds* Write; `refunds` and `full-except-sensitive` on one form only, `checkout` on both, the wizard of 2026-12 probed read-only on 2026-12-11); can revoke (*Expire key*) | sandbox wizard, result view and expiry checked 2026-11-02/03 with a throwaway key; full run, sign-in form and live mode not verified |
| `peecho-api-keys` | **Reads** (`kind: read`) the Peecho Merchant API Key and Secret key from the dashboard of the live or the test portal (parameter `portal`); creates and revokes nothing | full read verified live 2026-11-04 on both portals with an existing sign-in (application settings, tab *API*); the sign-in form is not verified |
| `apple-push-key` | Apple Push Notifications service (APNs) key in the Apple Developer portal: registers the key, downloads the `.p8` private key straight into memory and reads key ID and team ID; parameters `keyName` (default `SecretDesk APNs`; letters, digits and spaces only; at most 15 characters, the run appends the stamp), `keyIdEntry`, `teamIdEntry`; never replaces an existing key of that name; stops with a human step when the key limit is reached; can revoke | **live-verified up to *Continue*** on 2026-12-01 (login marker, key list, form, name rules, APNs configure and save); Register, download, existing-key detection, limit notice and revoke **not verified**
| `apple-sign-in-key` | Sign in with Apple key bound to a primary App ID: same flow plus *Configure*, the primary App ID and *Save*; parameters `keyName` (default `SecretDesk SIWA`; letters, digits and spaces only; at most 15 characters, the run appends the stamp), `appId` (required), `keyIdEntry`, `teamIdEntry`; same stops and revoke | **not verified**; the *Primary App ID* step was rewritten for the react-select dropdown (open it, type the App ID, click the matching option) and has not been seen live yet |
| `app-store-connect-team-key` | App Store Connect API team key (role *App Manager*): creates the key, downloads the `.p8` private key straight into memory and reads key ID and issuer ID; parameters `keyName` (default `secret-desk-ci`; at most 15 characters, the run appends the stamp), `access`, `keyIdEntry`, `issuerIdEntry`; never replaces an existing key of that name; can revoke | **partly verified live** (2026-12-01, English UI: sign-in marker, dialog fields and the access dropdown up to the *Generate* button; key creation, download, revoke and the guided sign-in form not verified, see the recipe's STATUS header) |
| `app-store-connect-in-app-purchase-key` | App Store Connect In-App Purchase key (the *In-App Purchase* tab of *Integrations*): creates the key, downloads `SubscriptionKey_<id>.p8` straight into memory and reads key ID and issuer ID (both go to **variable** entries named by `keyIdEntry` and `issuerIdEntry`); parameter `keyName` (default `secret-desk-iap`). With `revenuecatSync: yes` (and `revenuecatProject`, `bundleId`) the provider hands the key from memory to the RevenueCat App Store app (creates or updates it), see [REVENUECAT-STORE-APPS.md](REVENUECAT-STORE-APPS.md) | sign-in page and its Apple ID field verified live 2026-12-02 without a sign-in; everything after the sign-in not verified (modelled on `app-store-connect-team-key`) |
| `google-oauth-web-client` | Ensures the redirect URIs of a Google OAuth **Web application** client (parameter `redirectUris`, the single source), adds a client secret and passes it from the panel that shows it once straight to the portal; the client ID goes to a variable entry (`clientIdVariable`). Creates the client when it does not exist. Facts read live 2026-12-03, **not run end to end**: the first run is a supervised dry run | partly verified |
| `google-play-service-account` | Google Cloud service account for the Play Developer API: enables the API, creates or reuses the account, invites it in the Play Console with app permissions, creates one JSON key (the click that creates it is the download) and routes the e-mail to a variable; parameters `projectId`, `accountId`, `displayName`, `developerId`, `appName`, `productionRelease`, `serviceAccountEmailVariable`; refuses when the account already has a key; revoke by hand | partly verified live 2026-12-01 (forms, keys dialog, API page, Play invite page); the Enable, key Create, download, Play picker and Invite clicks are not yet run: first run is supervised |
| `revenuecat-secret-api-key` | RevenueCat secret API key (V2) with one access level per section; parameters `projectId` and `projectConfiguration`, `customerInformation`, `chartsMetrics`, `audiences`, `iam` (each `No access`, `Read only` or `Read & write`, default `No access`) and `issueToken` (`yes` ticks the Actions permission Authorization / Issue token, i.e. `iam:authorization:issue_token`, default `no`); can revoke | form and key list checked 2026-11-02; the Actions checkbox was checked on the live form 2026-12-01 (not yet generated with it); full run verified live 2026-11-03 (two secret keys and one integration key via the guided sign-in); password, one-time code, approval and CAPTCHA steps of the sign-in form not verified (the browser was already signed in) |

The Google Play service account can also be created **without a browser**, through the Google APIs: provider `google-play-service-account-api` with the connection `google` ([PROVIDERS.md](PROVIDERS.md#google-play-service-account-through-the-api)). The recipe above is unchanged.

## Reading values instead of creating them (`kind: read`)

Some providers issue a fixed key once per account and offer no way to create or replace it in the dashboard (Peecho shows the *Merchant API Key* and the *Secret key* as plain text, with no button). A recipe with `kind: read` only **reads** such values:

- No step creates anything: `createsToken` is an error in a read recipe, and so are `revoke`, `capture.token`, `capture.externalId` and `capture.expires`.
- `capture.values` names one or two values (`^[a-z][A-Za-z0-9]{0,30}$`), each with a selector and a **required** `pattern`. A value that cannot be found, does not match its pattern, is empty or equals the other value ends the run (fail closed); nothing is written. Errors never contain page content or a value.
- The entry says which value it takes: `capture.pick` names a recipe parameter that is required, has no default and whose `options` are exactly the value names. With two values, `capture.companion` names an optional parameter holding the inventory id of the entry that receives the **other** value of the same read (the companion mechanism of the Cloudflare Access provider: one confirmation writes both entries). Without a companion only the picked value is written.
- `capture.fallback` (optional) is a second page with its own `steps` and `values` (same value names). The first selectors are tried first; if one is not visible within its `timeoutSeconds`, the fallback steps run and the fallback values are read. A value that was found but has the wrong shape is **not** retried on the fallback.
- The provider is marked `readOnly`. The portal labels such entries *read from the provider*, offers *Read again* instead of *Generate new value* (renewal means reading again, for example after the provider changed the key on request), and shows *does not expire · read on <date>* for entries with `expiry: none`. There is no call to test the value at the provider, so the review says *Not checked against <provider>*: only the shape was checked.

Example entries (ids, names and the repository are made up):

```yaml
secrets:
  - id: print-api-key-test
    name: PRINT_API_KEY
    stage: test
    service: peecho
    provider: peecho-api-keys-browser
    expiry: none            # the keys do not expire; verifiedAt is the date of the last read
    params: { portal: test, value: merchantKey, companionEntry: print-secret-key-test }
    places: [{ repo: acme-app, scope: repository }]
  - id: print-secret-key-test
    name: PRINT_SECRET_KEY
    stage: test
    service: peecho
    provider: peecho-api-keys-browser
    expiry: none
    params: { portal: test, value: secretKey }
    places: [{ repo: acme-app, scope: repository }]
```

Reading `print-api-key-test` fills both entries from one run and one confirmation; reading `print-secret-key-test` alone writes only the secret key. `portal` is `live` or `test`: the two portals have separate accounts and separate keys, so keep one pair of entries per portal. The dashboard login (e-mail and password) stays a manual entry.

The Peecho recipe has two portals (`hostBy: portal`, see [Several hosts](#several-hosts-hostby-and-hosts)): the guided sign-in form is declared once with `{{host}}` and works for both, and each portal has its own sign-in line, check and sign-in memory. The form is not verified live.

## Downloaded keys and companion values (`kind: create`)

Some providers hand out a private key only as a file, once, and pair it with identifiers shown on the page (App Store Connect: the `.p8` file, the key ID and the issuer ID; Apple Developer keys: the `.p8` file, the key ID and the team ID). Two additions to a `create` recipe cover this:

- `capture.token: { fromDownload: true }` takes the token from the file that a `download` step fetched, instead of from an element (`find`). It needs a `download` step and takes no `attribute`, `pattern` or `alternatives` (the pattern belongs to the step).
- `capture.companions` (at most three) reads more values from the page: `name: { find, pattern, entryParam, attribute?, timeoutSeconds? }`. `entryParam` is a recipe parameter (declared under `params`) that holds the inventory id of the entry that receives that value. The values come back as companion values of the same review (the target entries must exist, with the same stage and a target; see [ENTRIES.md](ENTRIES.md)), so one run fills three entries and one confirmation writes them. A companion equal to the token, to a recipe parameter or to another companion ends the run, and two companion parameters that name the same entry are refused before anything is created.

`login.checkUrl` (optional, a fixed address on the recipe's host) lets the sign-in check work for a recipe that has no guided `login.form`: the human signs in in the browser window and the check loads that page and tests `login.expect`. The desk shows the recipe's `login.message` and a *Check sign-in* button for such a recipe, and never asks for a password.

Selectors of `login.form` accept an optional `frame` (a CSS selector of the iframe that holds the element, for example an identity provider's sign-in widget). `login.form.mfa` takes `split: true` for a row of single-digit boxes (the code is typed key by key), and `submit` may be left out when the page submits the code itself. `login.form.trust` is an optional "trust this browser" prompt, clicked once it shows after the code.
Four more pieces for pages that split the sign-in: a `frame` may be a chain of iframe selectors separated by ` >> ` (outer first) for a frame nested in another frame; a condition may be `any` of several conditions (the same boxes in several places: the frame, the nested frame, the page); `login.form.mfa.field` may be a list of alternatives (the first one visible when the code is asked for gets it); and `login.form.prompts` lists pages between the password and the code that need one click (for example "Continue with password" after a passkey offer, at most five per run). While the sign-in waits after the password, the portal shows "waiting for the provider to confirm". When neither the signed-in state nor a code or approval request comes within `login.form.resultSeconds` after the password (default two minutes; the Apple recipes wait five, because Apple may first ask for "Allow" on a trusted iPhone), the sign-in fails. Its message names the page's title and, for every frame, the host and path, the headings, the button texts and the input kinds (type, id, class names, autocomplete), never a value, so a failed live run shows where it stopped. A sign-in that navigates to the signed-in page without a code (a trusted browser) succeeds.

A sign-in step runs within its own time limit (the `timeoutSeconds` of a `waitFor`, default 30 s) plus 5 s; a step that takes longer ends the sign-in at once as that step's failure (`step`), long before the run's overall limit. `press: { key, <selector> }` is allowed in `login.form` (for example `Enter` in the field after the email); its selector must name the field, so the key never goes to whatever has the focus.

Sign-in widgets may keep a field in the page before it is shown. Match such fields with `:visible` (`input[type="password"]:visible`), wait for them, and continue with `press` (Enter) instead of a button whose id may change. The Apple recipes (`apple-push-key`, `apple-sign-in-key`, `app-store-connect-team-key`) do this; their selectors are not fully verified against the live page.

Rules: a `download` or `readId` step must come after the `createsToken` click, and neither may appear in `revoke` or a fallback. `click` with `createsToken: true` may carry `createdName` (the name the new thing has at the provider, shown when the run fails after the click; default `{{name}}`).

Idempotency for a key that can be downloaded only once: a `fail` step with a `when: { visible: <row of the key's name> }` before the create click ends the run when the key already exists, nothing is created. Replacing it is a separate, confirmed action: revoke (the recipe's `revoke.steps`, started from the portal), then run again.

## Where recipes live

| Location | Notes |
|---|---|
| `recipes/` in the repository | Bundled. Their ids can never be overridden by other folders. |
| `<inventory folder>/recipes/` | Always read, but only loaded when `automation.allowExternalRecipes: true`. |
| Folders in `automation.recipesDirs` | Same: only with `allowExternalRecipes: true`. |

Each `*.yaml` becomes a provider named `<recipe-id>-browser` ("<label> (Browser)"). Use that id as `provider` of a secret. An invalid recipe never stops secret-desk; it is listed as a problem under *Settings*, *Developer* and by `secret-desk browser doctor`.

**Recipes are executable browser scripts.** Only load recipes from sources you trust and review them like code.

## Structure

```yaml
# STATUS: <free text, shown by `browser doctor` and in the portal>
id: github-fine-grained-token        # lowercase-with-hyphens
label: GitHub Fine-grained Token
provider: github-fine-grained-token  # optional: provider id the recipe serves, if not the recipe id
host: github.com                     # the only host the browser may be on (plus allowHosts)
allowHosts: []                       # optional: more hosts, "*.example.com" allows subdomains (also for typing a sign-in on a hosted login page)
                                     # (several portals with separate accounts: hostBy + hosts instead of host, see "Several hosts")
params: []                           # optional: per-entry parameters, see "Parameters" below
login:                               # optional
  expect: { url: "^https://github\\.com/settings/" }   # signed in when this holds
  message: Sign in to GitHub (password, 2FA).           # shown while waiting for you
kind: create                         # optional: create (default) or read, see "Reading values instead of creating them"
steps: [ ... ]                       # required, at least one; see below
capture:                             # required
  token:
    find: { css: "#new-access-token" }
    pattern: "^(github_pat_[A-Za-z0-9_]+)$"   # value must match, group 1 if present, else abort
    timeoutSeconds: 30                          # default 30, max 600
  # token.attribute: read this attribute of the element instead of its text, for a key the page shows truncated but carries whole
  #   (Stripe: `find: { css: '[data-text^="rk_"]' }`, `attribute: data-text`)
  # token.alternatives: other places the token may show up, each `{ find, attribute? }` (a page with two variants). The first of
  #   `find` and the alternatives that is visible wins; `pattern` applies to all; the receipt masks all of them.
  externalId: { from: name }         # for later revocation: { from: name|days|date|secretId } or { find: <selector>, pattern? }
  expires: { from: days }            # optional
mask:                                # regions hidden in every later screenshot
  - { css: "#new-access-token" }
revoke:                              # optional; otherwise the human removes the old token by hand
  steps: [ ... ]
```

Unknown keys anywhere are an error (the schema is strict).

## Selectors

A selector finds an element. Give **exactly one** of:

| Field | Meaning |
|---|---|
| `role` (+ optional `name`, `exact`) | ARIA role with accessible name, e.g. `{ role: button, name: "Generate token" }`. `name` belongs only to `role`. `exact: true` requires the whole name to match. |
| `label` (+ optional `exact`) | Form field by its label. `exact: true` requires the whole label to match (needed when a page search box also contains the word). |
| `text` | Element by visible text. |
| `placeholder` | Field by placeholder. |
| `testid` | `data-testid`. |
| `css` | CSS selector. **Last resort**: it breaks with every redesign. |

Two modifiers work with any of these:

- `first: true`: the element may match more than once (a button that appears in the header and in the empty state); take the first match instead of failing. Without it, an ambiguous match fails visibly.
- **Text in more than one interface language.** `name`, `label`, `text` and `placeholder` are plain texts, or a regular expression written as `/pattern/flags` (flags `i`, `m`, `s`, `u`; any other letters after the last slash make it a plain text). A site that renders in the account language is covered by listing both wordings: `name: '/^(Create key|Schlüssel erstellen)$/i'`. `exact` applies to plain texts only. An invalid pattern is rejected when the recipe loads. Prefer a placeholder, a type or the structure when the page has one: they do not depend on the language.

Prefer `role`, `label` or `text`.

## Step kinds

Every step has exactly one kind.

| Step | Form | What it does |
|---|---|---|
| `follow` | `follow: { css: "a.account-link" }` | Reads the `href` of the element and opens it under the same host rules as `goto` (relative links are resolved against the current page). Fails closed when the element or its address is missing or the address leaves `host`/`allowHosts`. For links whose address differs per account. |
| `goto` | `goto: "https://github.com/settings/..."` | Opens a page. Must start with `https://` and a **fixed host** (no variable in the host) that is `host` or in `allowHosts`. `http` only for `localhost` and `127.0.0.1`. |
| `fill` | `fill: { <selector>, value: "{{name}}" }` | Types into a field. |
| `select` | `select: { <selector>, value: "30" }` | Chooses an option. If the option does not exist the run aborts instead of guessing. |
| `check` | `check: { <selector>, checked: true }` | Ticks or clears a checkbox (default ticks). |
| `click` | `click: { <selector>, createsToken: true }` | Clicks. **Exactly the click after which something is created at the provider must carry `createsToken: true`**; at least one is required. A dry run stops right before it. With `optional: true` (and `timeoutSeconds`, default 3, max 30) the click is made only if the element shows up in time and can be acted on; otherwise the step is skipped (an element that is there but cannot be clicked, for example because it is covered, counts as "nothing to do"; an abort or a page outside the recipe's hosts still ends the run). For things that may or may not be there, such as a cookie banner (`{ role: button, name: "Reject all", exact: true, optional: true }`, never "Accept"). Not combinable with `createsToken`. `stopsDryRun: true` marks a click that already creates or changes something at the provider before the `createsToken` click (for example submitting a form that creates a policy): a dry run (also the weekly live check) stops before it, like before `createsToken`; a real run ignores it. Not combinable with `optional`, and not allowed in sign-in steps or read recipes. |
| `press` | `press: { key: "Enter", <selector>? }` | Presses a key, optionally on an element. |
| `waitFor` | `waitFor: { url \| visible \| hidden \| text \| all \| any, timeoutSeconds? }` | Waits for a URL (regular expression), a visible selector, or text on the page. `any: [<condition>, ...]` (2 to 5) holds as soon as one of them holds: for a page that comes in two variants. Max 3600 s. |
| `set` | `set: { var: variant, value: wizard }` | Sets a variable of this run for the `when` of later steps (for example which variant of a page was found). The name must be new: a parameter or a fixed variable cannot be overwritten. The caller's variables are not touched. |
| `fail` | `fail: "Message"` | Ends the run with this message (a variant the recipe does not support). Put it before the click that creates something, so nothing exists yet. |
| `pause` | `pause: { human: "Do X in the window", until: <condition> }` | Waits for **you** to do something (shown in the portal) until the condition holds. |
| `confirmAccess` | `confirmAccess: { flow: github-sudo \| stripe-verify \| generic-verify, until: <condition>, timeoutSeconds? }` | The provider may ask to confirm access or verify the identity here (GitHub *Confirm access*, Stripe *Verification required*, or any password or code page with `generic-verify`). Does nothing when `until` already holds; when the confirmation page shows, the portal asks the human how to confirm and the built-in flow clicks and types (see [BROWSER-AUTOMATION.md](BROWSER-AUTOMATION.md#confirming-access-confirmaccess)). A run without a portal to answer in waits for the human in the browser window like `pause`. Not allowed in `login.form`. |
| `download` | `download: { <selector>, pattern: '...', timeoutSeconds?, createsToken?, createdName? }` | Clicks the element, which makes the browser download a file (a private key the provider hands out **once**), and keeps the file text **in memory only** for `capture.token.fromDownload`. `pattern` is required: the text must match it (group 1 if present), or the run ends. The browser writes the file only transiently to its downloads folder (a private folder inside the profile) and the driver deletes it at once; if the delete fails a warning with the error type only is logged, and leftovers are removed when the next run opens. The text never reaches a log, report or error. Put it after the click that creates the key. With `createsToken: true` the click itself creates the key and starts the download (a dialog whose Create button hands out the file): it is then the createsToken point (a dry run stops before it) and no separate createsToken click is needed. |
| `readId` | `readId: { <selector>, pattern: '...', timeoutSeconds? }` | Reads the identifier the provider gave the new key (for example a key id in its row) into the run, with `pattern` (group 1 if present). Put it right after the key shows up and **before** a `download`: when the run fails afterwards, the error names the identifier so the key can be revoked. It is also the capture's `externalId`. A value equal to a recipe parameter (the key name) ends the run. Only after the `createsToken` click. |
| `screenshot` | `screenshot: form-before` | Saves an evidence image under that name (`[A-Za-z0-9][A-Za-z0-9._-]{0,60}`). Take it **before** the value becomes visible. |

Every step can carry a `when`: it runs only if the condition holds **when the step is reached**, otherwise it is skipped. Five forms:

- `when: { var: <variable>, equals: <value> }`: the variable (a recipe parameter, a fixed variable or one set by a `set` step; unset reads as `""`) has exactly that value. This is how one recipe serves several modes, for example a sandbox and a live address (`stripe-restricted-key` picks its `goto` by `mode`).
- `when: { visible: <selector>, timeoutSeconds? }`: an element matching the selector is visible on the page now. By default the page is looked at once; with `timeoutSeconds` (max 120) the step waits that long for the element and counts a missing element as "no". The selector may use `{{variables}}`.
- `when: { var: <variable>, notEquals: <value> }`: the variable differs from the value (give exactly one of `equals` and `notEquals`). For a parameter that is not empty, or a value other than the dialog's default (`anthropic-api-key` clicks the expiry option only when `days` is not 30).
- `when: { absent: <selector>, timeoutSeconds? }`: no element matching the selector shows up. It waits up to `timeoutSeconds` (max 120, default 0 = look once) for the element and holds when it never appears. This is how a page that lacks a feature is detected.
- `when: { all: [<var form>, <visible form>, <absent form>, ...] }`: every listed condition holds (2 to 5, evaluated in order).

A `fail` step may carry `unsupported: true`: the account or page cannot do what the recipe needs, which is not a broken recipe. The run then ends with the kind `unsupported` instead of `step`, and a caller that can live without the result (the Anthropic facade without an admin key) treats it as "nothing to do". `anthropic-admin-key` uses `fail` with `when: { absent: <create button> }` right after opening the Admin keys page.

Together with `waitFor.any` and `set`, this is how one recipe serves a page that comes in two variants: wait for either heading, `set` a variable from the one that is visible, and give each variant's steps `when: { var: variant, equals: ... }` (`stripe-restricted-key` does this for the key wizard and the older single-page form, and refuses the full-access preset on the single page with a `fail` step). A dry run stops at the first `createsToken` or `stopsDryRun` step, without looking at its `when`. Every variable must be known (a parameter, a fixed variable or the target of a `set`); `when`, `set` and `fail` are not allowed in `login.form`.

`fill`, `select`, `check`, `click` and `press` can carry `each: repos`: the step then runs once per repository with `{{item}}` set. An empty list aborts before the first click.

A **condition** (for `login.expect`, `waitFor`, `pause.until`) has exactly one of `url` (regular expression against the current address), `visible` (a selector), `hidden` (a selector; holds once no matching element is visible, for example a table row after deleting it), `text` (text anywhere on the page) or `all` (a list of two to six of the former; every one must hold). `all` is for a sign-in check where the address alone is not enough: the Anthropic Console keeps `/settings/keys` in the address while it shows its sign-in screen, so `login.expect` is `all: [ { url: ... }, { hidden: <"Continue with email" button> }, { hidden: <"Continue with Google" button> } ]`. `url` is a regular expression and is not rendered: it cannot contain `{{variables}}`.

## Parameters

Providers with several projects or accounts need a value per entry (a project id, an access level). A recipe declares them under `params`; the value comes from `params` of the inventory entry.

```yaml
params:
  - key: projectId                 # ^[a-z][A-Za-z0-9]{0,30}$, must not be a fixed variable such as name or owner
    label: RevenueCat-Projekt-ID   # German label in the portal
    labelEn: RevenueCat project ID # optional English label (default: label)
    pattern: "^[a-z0-9]{6,20}$"    # optional: the value must match (anchor it with ^ and $)
    help: Part of the dashboard address after /projects/.   # optional
  - key: iam
    label: IAM
    options: ["No access", "Read only", "Read & write"]   # optional: fixed choices
    default: No access                                     # optional: used when the entry has no value
    required: true                                         # default true; a parameter with a default is never reported missing
```

- Every declared key is a template variable `{{key}}` in steps, `capture` selectors, `mask` and `revoke`. In `goto` the value is URL-encoded like every other variable.
- Values are read from `secret.params[key]`. Strings are trimmed; numbers are stringified; anything else counts as missing.
- **Fail closed before the browser opens.** A missing required value, a value outside `options` or one that does not match `pattern` aborts with a message that names the key (never the value). This happens in the provider before the browser is opened, again in the runner, and in `browser run --dry`.
- The browser provider exposes the parameters as parameter specs (`options` as fixed choices, `pattern` as a pattern), so the portal's parameter card and the `params_invalid` check work like for API providers.
- `browser run --dry` takes them as `--param key=value` (repeatable).
- A recipe that reads `params.owner` or `params.permissions` through the fixed variables (the GitHub recipe) does not need to declare them.

## Guided sign-in (`login.form`)

**Google recipes (SD-148).** `google-play-service-account` and `google-oauth-web-client` have a `login.form`, so the sign-in happens in the portal (account, password and the 2-step code typed there; the Google card then shows *Browser angemeldet* after the check) and no longer in the browser window. Google's identifier-first flow is email, then password, then the code (`mfa`); the prompt on the phone is handled by `approval` (the portal shows the instruction and waits up to `resultSeconds`, 300), the 2-step chooser, the passkey offer and the passkey enrolment by `prompts`. The session lives in the browser's persistent profile (`~/.secret-desk/browser-profile`, or the profile of the remote browser), so one successful sign-in serves later runs. **Not verified live.** Google may block a browser it takes for automated (*This browser or app may not be secure*, *Couldn't sign you in*, or a CAPTCHA): the sign-in then fails with a message that names this likely cause. **When to use the fallback:** as soon as one of these messages shows up twice, use the OAuth connection of the Google card (*Einrichten*, a Desktop client); it needs no browser sign-in. It covers the Play service account (`google-play-service-account-api`); it does not cover the client secret of `google-oauth-web-client` (no API creates it), so that one stays a browser step, signed in once by the human.

### `google-oauth-web-client`

Does two things for a Web application client, from the same parameters: **ensures the Authorized redirect URIs**, then **adds a client secret** and hands it to the portal. Parameters (no secrets): `projectId`, `clientName`, `redirectUris` (comma separated list, the single source: for example the staging, live and local callback; used to create the client and to ensure an existing one), `ensureRedirectUris` (`yes` default / `no`), `pruneRedirectUris` (`no` default; `yes` ends the run as *unsupported* when the client has URIs that are not in the list, because removing rows is not automated), `clientIdVariable` (inventory id of the variable entry for the client ID). Run it from the portal on the secret entry (parameter fields of the entry, *Neuen Wert anfordern*): one secret entry per repository and stage with these parameters, plus the variable entry named by `clientIdVariable`.

Flow: the client list is searched by name. A **found** client is opened, the secrets panel (*Information and summary*) is looked at read-only first (two enabled secrets end the run as *unsupported* before anything is saved), then every missing redirect URI is added (second *Add URI* button, the new focused input gets the value) and *Save* is clicked only when the form is dirty (the button is enabled), so a client that is already right is left alone; finally *Add client secret* creates the secret and the panel shows it once. An **absent** client is created (Web application, name, the URIs, *Create*) and the *OAuth client created* dialog shows its first secret. The secret is read from the `aria-label` of the copy button (`Copy to clipboard: GOCSPX-...`), never logged; the evidence screenshot is taken before the panel opens and the one after the capture masks the whole dialog. The client page's *Delete* button is never used. Google applies a redirect URI change after 5 minutes up to a few hours. The window is set to 1280x900 (`viewport`).

Dry run: looks at the panel and the page, adds the missing rows to the unsaved form and stops before *Save*. The dry run stops at the first marked step (*Save*) before its condition is read, so it stops there whatever `ensureRedirectUris` is: with `ensureRedirectUris: no` it looks at the panel, closes it and stops before *Save*; it never reaches *Add client secret*. Nothing is saved and no secret is created. The part after *Add client secret* is checked by a real run only.

Not verified live: the redirect-URI check is idempotent because it finds a URI by the `value` attribute of an input (`input[value="..."]`) and skips the row when one exists. If Google renders the URI differently (for example as text, or with the value set by script only), the check adds it again; the run is then a supervised dry run until this is seen on the live console. Follow-up (not implemented): disabling the OLD secret. The portal's revoke hook belongs to the NEW value, so disabling the old one needs its own confirmed action after the new value is stored in GitHub.

Schema additions for this recipe: a parameter may declare `list: true` (comma separated, `pattern`/`options` apply to every element; the variables `{{<key>Count}}` and `{{<key>Next}}` exist), a `foreach: { list, steps }` step runs click/fill/check/press/waitFor steps once per element with `{{item}}` (each nested `when` is evaluated per element; nothing nested may create or stop a dry run), and a recipe may set `viewport: { width, height }` (a driver that cannot resize ignores it).

### Testing a Google recipe locally

`PlaywrightDriver` takes `cdpEndpoint` (attach to a running Chromium, default context; also `SECRET_DESK_BROWSER_CDP`) or `profileDir` (own persistent Chromium profile, default `~/.secret-desk/browser-profile`) with `chromePath`. `dryRunRecipe(recipe, vars, driver)` runs up to the first `createsToken`/`stopsDryRun` step and creates nothing.

`passwordless: true` marks a provider that signs in by email code (`anthropic-admin-key`): the form fills only `{{login.username}}` (and must not use `{{login.password}}`), the portal asks for the emailed code through `mfa`, and the sign-in dialog shows no password field for the email method.

Optional, next to `login.expect` (which doubles as the success condition). Used by the provider facade; the human types email and password for one run. `login.form` is the `email` method; `login.methods` adds single sign-on (`google`, `apple`, `microsoft`, `github`) by declaring only the provider-side button steps, the identity-provider flow is built in: [DEVELOPING-INTEGRATIONS.md](DEVELOPING-INTEGRATIONS.md#sign-in-methods-and-single-sign-on).

```yaml
login:
  expect: { url: "^https://app\\.example\\.com/projects/[^/]+/" }
  form:
    start: "https://app.example.com/login"    # on host; no variables (only {{host}}, see "Several hosts")
    home: "https://app.example.com/"          # optional, used by "Check sign-in"
    steps:                                     # only fill, click, press, waitFor
      - fill: { css: 'input[name="email"]', value: "{{login.username}}" }
      - click: { role: button, name: "Log in" }
      - waitFor: { visible: { css: 'input[type="password"]' } }
      - fill: { css: 'input[type="password"]', value: "{{login.password}}" }
      - click: { css: 'button[type="submit"]' }
    mfa: { detect: { visible: { css: "#code" } }, field: { css: "#code" }, submit: { css: "#verify" } }
    approval: { detect: { text: "Check your email" }, message: "...", messageEn: "..." }
    captcha: { detect: { visible: { css: "#challenge" } } }
    failure:
      - { detect: { text: "Incorrect password" }, message: "...", messageEn: "..." }
```

`{{login.username}}` and `{{login.password}}` are valid only in the `value` of a `fill` step here (both must be used); selectors, conditions and messages cannot contain variables, and no other part of a recipe knows them. Priority while waiting: success, `failure`, `mfa`, `approval`, `captcha`. Mark unverified parts with `# STATUS:`.

### Several hosts (`hostBy` and `hosts`)

A provider can run separate portals with separate accounts, for example a live and a test site. Instead of `host` the recipe then declares which parameter picks the portal and the host of each value (exactly one of the two forms):

```yaml
hostBy: portal
hosts: { live: app.example.com, test: sandbox.example.com }
params:
  - { key: portal, label: Portal, options: ["live", "test"] }   # exactly the keys of hosts
login:
  expect: { url: "^https://{{host}}/home" }
  form:
    start: "https://{{host}}/login"
    home: "https://{{host}}/"
```

Everything that depends on the host follows the **portal of the run or the entry**: the allowlist (a run for `live` may not leave `app.example.com`, plus `allowHosts`), the sign-in check, the guided sign-in (credentials are typed only at that host), the sign-in memory and its lifetime measurement, and the renewal warning of an entry (the host of the entry's `portal`). `{{host}}` is the portal's host and is allowed in `login.form.start`, `login.form.home` and `login.expect` only (in `expect.url` it is escaped for the regular expression). `goto` addresses stay fixed hosts and may name any host of `hosts`; pick one with `when` (a `goto` to the other portal is skipped, and one that is reached anyway is stopped by the allowlist). The scheduled sign-in checks look at every host of such a recipe on its own, and the provider card shows one sign-in line per host ("Print Co live: signed in · checked 2 hours ago", "Print Co test: sign-in needed") with a *Check live* / *Check test* button each. The sign-in dialog of a guided-sign-in provider takes the portal from the recipe parameter it asks for (or `host` in the request body).

## Variables

Use `{{name}}` in text. Variables are also available in `capture.token.find`, `capture.externalId.find` and `mask` selectors, which is how a selector names the entry's own row. Unknown variables are an error. In `goto`, every value is URL-encoded, except `permissionsQuery` which is already encoded.

| Variable | Content |
|---|---|
| `name` | Name for the new token (secret id plus date) |
| `stamp` | The run's start time in UTC as `YYYYMMDD HHmm`, e.g. `20261201 1257` (13 characters). The same value for the whole run, taken from the run's clock. Key recipes append it to the key name (`{{keyName}} {{stamp}}`), so each run creates a name of its own: a revoked key keeps its name at Apple for 30 days and must not be matched by a later run |
| `owner` | `params.owner` of the secret, else its `owner` |
| `days` | Lifetime from `ttlDays` (1 to 366, default 30) |
| `date` | Today |
| `description` | Description for the token |
| `repos` | Repositories of the secret's places, comma-separated |
| `permissions` | `params.permissions` as `key=value,key=value` |
| `permissionsQuery` | The same, URL-encoded as a query string |
| `stage` | The secret's stage id |
| `secretId` | The secret's id |
| `externalId` | Only in `revoke` steps: the id captured earlier |
| `item` | Only in steps with `each` |
| _declared `params`_ | One variable per key, see [Parameters](#parameters) |

## Safety rules

- **Host check.** Before every action (and before reading the token) the browser's current host must be `host` or in `allowHosts`; otherwise the run aborts. A static check at load time rejects a `goto` to a foreign host.
- **Fail closed.** Any unexpected state (element missing, wrong page, timeout) aborts; nothing is written to GitHub. If a token was already created, its name is shown so you can delete it at the provider.
- **No secrets in the recipe.** Never put a token, password or 2FA code in a recipe. secret-desk never types credentials. Sign-in is yours.
- **Mask the value.** Put the element that shows the token into `mask`, so screenshots never contain it. Evidence images are taken before the value appears, or with masked regions.
- **Error text is redacted** and never contains page content.
- **No circumvention.** No stealth plugins, no CAPTCHA services. If a bot check appears, you complete it in the window.
- Only **one** browser run at a time (one profile, one window).
- Agents can never start a browser run without a human approval, in any stage.

## Testing

1. Validate: `secret-desk browser doctor --recipes ./my-recipes` loads every recipe and prints schema errors as `file.yaml: steps.3.click: ...`, plus each recipe's `# STATUS` comment.
2. Dry run: 

```bash
secret-desk browser run my-recipe --dry --recipes ./my-recipes \
  --name probe-token --owner acme --days 7 --repos acme-app \
  --permissions contents=read,metadata=read --out ./evidence-probe
```

   A Chrome window opens, you sign in, and the run proceeds up to just before the `createsToken` click. **No token is created.** `--out` saves the screenshots as PNG files so you can check masking. Press Ctrl+C to abort.
3. Real run with a **throwaway** token and supervision, from the portal (*Generate new value* on a secret that uses `<recipe>-browser`). Delete the token at the provider afterwards.

For recipes under development, `automation.slowMoMs: 150` slows every action so you can watch.

The package's tests use a fake driver (no browser) and a local replica of a form; run `pnpm --filter @secret-desk/automation test`.

## Contributing a recipe

Recipes are data, not code, so they are maintained by pull request: a web interface changes, the fix is a YAML change. Include in the pull request: the provider and the page you tested against, the date, whether the run was supervised, and update the `# STATUS` comment honestly (for example *checked against the live page on 2026-11-02, supervised*). Do not put real tokens, account names or screenshots of real values in the pull request. See [CONTRIBUTING.md](../CONTRIBUTING.md). Check the provider's terms of use on automating its interface; that is a team decision per provider.

## Limits

- Selectors have no notion of a scope. To find an element inside a row or dialog, use Playwright CSS in `css`, for example `[role=row]:has-text("{{name}}") button[aria-label="Show key"]` or `[role=dialog] button:has-text("Confirm")`. The driver passes `css` to `page.locator()`, so `:has-text()` and `>> nth=0` work.
- The Stripe recipe offers four permission presets (`webhooks`, `full-except-sensitive`, `refunds`, `checkout`), not a free permission list. `refunds` and `checkout` run on the single-page key form only and stop on the wizard before anything is created. The `checkout` preset is not probed live yet: its row labels and levels are unverified. Its sandbox wizard was checked live on 2026-11-03; the live mode (and a possible password confirmation, which the recipe handles with a `pause`) and the sign-in form are not verified.
- Revocation through a recipe (`revoke.steps`) exists in the schema. `app-store-connect-team-key`, `apple-push-key`, `apple-sign-in-key` and `revenuecat-secret-api-key` use it (More, Revoke, Confirm in the row of the key's name); the other bundled recipes leave revoking to the human.
