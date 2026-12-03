# RevenueCat store apps (App Store and Play Store)

How secret-desk gets the store credentials of an app into RevenueCat, and the public SDK keys (`appl_`, `goog_`) out of it, without a person copying a file or a key by hand (SD-143).

## What RevenueCat needs

| Store | What RevenueCat needs for the app | Where it comes from |
|---|---|---|
| App Store | bundle id, **In-App Purchase key** (the `.p8` file), its **key ID** and the **issuer ID** (the dashboard rejects an App Store app without them) | App Store Connect, *Users and Access*, *Integrations*, *In-App Purchase* |
| Play Store | package name and, for purchase checks, the JSON key of a **service account** with Play access | Google Cloud (service account key) and Play Console (access) |

The public SDK key (`appl_...` for the App Store app, `goog_...` for the Play Store app) only exists once the app exists. The app builds read it as `REVENUECAT_SDK_KEY_IOS` and `REVENUECAT_SDK_KEY_ANDROID`.

## Design

```
App Store Connect --(recipe, browser)--> .p8 + key ID + issuer ID --(memory, RevenueCat API v2)--> App Store app in RevenueCat
Google Cloud/Play --(recipe, browser)--> service account JSON      --(memory, RevenueCat API v2)--> Play Store app in RevenueCat
RevenueCat public key --(variable source revenuecat.publicApiKey)--> REVENUECAT_SDK_KEY_IOS / _ANDROID --> GitHub
```

- **No stored key, no handoff between runs.** secret-desk never stores a value, and GitHub secrets cannot be read back, so a second recipe cannot "take the stored `.p8`". The credential therefore goes from the run that downloaded it straight to RevenueCat, inside the same issue call: the recipe provider is wrapped (`withRevenueCatStoreApp`, `packages/providers/src/revenuecat-apps.ts`, the same pattern as `withAnthropicAdmin`). The key is passed to RevenueCat over HTTPS from memory; it is never logged, returned or put into an error message (the messages are cleaned of the key text and of every line of it).
- **API instead of dashboard clicks.** RevenueCat's API v2 takes the whole App Store configuration when it creates an app (`POST /v2/projects/{project}/apps` with `app_store.bundle_id`, `subscription_private_key`, `subscription_key_id`, `subscription_key_issuer`) and the Play configuration as `play_store.package_name` and `play_service_account_credentials_json`; an existing app is changed with `POST /v2/projects/{project}/apps/{app}`. No dashboard selector can break, nothing depends on a signed-in dashboard tab. Both endpoints need `project_configuration:apps:read_write`.
- **Idempotent.** An app of the same type with the same bundle id (or package name) is **updated**; otherwise one is **created**. Running it twice does not create a second app.
- **Fail closed, before anything irreversible.** Apple and Google hand the key out once. Before the browser is opened the provider checks the connection `revenuecat-write`, lists the apps of the project and runs one write that changes nothing (the first app gets its own name again), so a read-only key or a wrong project stops the run **before** a key is created at Apple or Google. If the hand-off still fails after the key was created, the run fails with `IssuedButFailedError` (the key id is named, the revoke gate decides whether the new key is revoked; no key text in the message).
- **A separate connection.** The read-only connection `revenuecat` stays read-only. The hand-off uses `revenuecat-write`: a v2 secret key with *Project configuration: Read & write* and every other area *None* (Integrations, card RevenueCat, optional key *RevenueCat (Schreibzugriff)*). The recipe `revenuecat-secret-api-key` can create it (`projectConfiguration: Read & write`), then paste it under Connections.
- **Off by default.** The new parameter `revenuecatSync` is `no` unless an entry sets it to `yes`; without it both recipes behave exactly as before.

## Recipes and parameters

### `app-store-connect-in-app-purchase-key` (new, provider `app-store-connect-in-app-purchase-key-browser`)

Creates an In-App Purchase key on the *In-App Purchase* tab of *Users and Access, Integrations* and downloads the `SubscriptionKey_<key id>.p8` file into memory. Sign-in: Apple ID with two-factor code in the portal (guided sign-in, same widget as the other Apple recipes). Status: **sign-in page verified live, everything after the sign-in not verified** (see the `# STATUS:` header of the recipe).

| Parameter | Meaning |
|---|---|
| `keyName` | Key name at Apple, at most 15 characters, default `secret-desk-iap`; each run appends the date and time (UTC). |
| `keyIdEntry`, `issuerIdEntry` | Inventory ids of the two **variable** entries that receive the key ID and the issuer ID. Defaults `app-store-connect-iap-key-id` and `app-store-connect-iap-issuer-id`. |
| `revenuecatSync` | `yes` hands the key to RevenueCat in the same run. Default `no`. |
| `revenuecatProject` | RevenueCat project id, for example `projexample1` (required with `yes`). |
| `bundleId` | Bundle id of the iOS app, for example `com.example.app` (required with `yes`). |
| `revenuecatAppName` | Name of the new app, only used when the app has to be created. Default: the bundle id. |

### `google-play-service-account` (existing; now with the same hand-off)

Parameters added when `revenuecatSync` is `yes`: `revenuecatProject`, `packageName` (for example `com.example.app`), optional `revenuecatAppName`. An existing Play Store app of that package name is found and gets the service account JSON; otherwise one is created. **Caveat:** the recipe refuses a service account that already has a key (Google hands a key out once). To feed RevenueCat, run it with a **second** service account (`accountId` e.g. `revenuecat-play`) that has its own key; the account of an existing upload pipeline stays untouched.

The API variant `google-play-service-account-api` ([PROVIDERS.md](PROVIDERS.md#google-play-service-account-through-the-api)) carries the same hand-off with the same parameters and the same caveat (`rotate: confirmed` creates a new key for an account that has one, and the old key goes through the revoke gate).

## Entries to create (templates)

Import in the portal (*Team*, import). Names only, no values; `<owner>`, `<product-repo>` and the ids are placeholders. A product that keeps a sandbox project for staging and a live project for production has **two RevenueCat projects**. RevenueCat takes a key into one project, and Apple hands the `.p8` out once, so **each project gets its own In-App Purchase key and its own run**: one entry per stage. A production entry is prepared only: writing it needs a release order.

```yaml
version: 1
secrets:
  - id: app-store-connect-iap-key-staging
    name: APP_STORE_CONNECT_IAP_PRIVATE_KEY
    description: App Store Connect In-App Purchase key (.p8 content), also handed to the RevenueCat App Store app of the staging project.
    owner: <owner>
    link: https://appstoreconnect.apple.com/access/integrations/api/subs
    tags: [apple, revenuecat, ios]
    product: example-app
    stage: staging
    service: apple
    provider: app-store-connect-in-app-purchase-key-browser
    params:
      keyName: Example IAP stg
      keyIdEntry: app-store-connect-iap-key-id-staging
      issuerIdEntry: app-store-connect-iap-issuer-id-staging
      revenuecatSync: "yes"
      revenuecatProject: <staging-project-id>
      bundleId: com.example.app
      revenuecatAppName: Example App (App Store)
    expiry: none
    places:
      - { repo: <product-repo>, scope: environment, environment: staging }
variables:
  - id: app-store-connect-iap-key-id-staging
    name: APP_STORE_CONNECT_IAP_KEY_ID
    description: Key ID of the In-App Purchase key (companion value, not secret).
    owner: <owner>
    product: example-app
    stage: staging
    value: ""
    places:
      - { repo: <product-repo>, scope: environment, environment: staging }
  - id: app-store-connect-iap-issuer-id-staging
    name: APP_STORE_CONNECT_IAP_ISSUER_ID
    description: Issuer ID of the App Store Connect team (companion value, not secret).
    owner: <owner>
    product: example-app
    stage: staging
    value: ""
    places:
      - { repo: <product-repo>, scope: environment, environment: staging }
```

For production copy the three entries with `stage: production`, the `production` environment place, another `keyName`, the ids `...-production` and `revenuecatProject: <production-project-id>`.

After the hand-off, the public SDK keys come from RevenueCat through the existing variable source (the connection `revenuecat`, read-only). The app id is chosen in the portal's app picker (*RevenueCat SDK key (public)*, field *Production*) once the app exists; the ids below are placeholders:

```yaml
variables:
  - id: var-revenuecat-sdk-key-ios-staging
    name: REVENUECAT_SDK_KEY_IOS
    stage: staging
    value: ""
    places: [{ repo: <product-repo>, scope: environment, environment: staging }]
    from: { connection: revenuecat, kind: revenuecat.publicApiKey, field: production, resource: <ios-app-id> }
  - id: var-revenuecat-sdk-key-ios-production
    name: REVENUECAT_SDK_KEY_IOS
    stage: production
    value: ""
    places: [{ repo: <product-repo>, scope: environment, environment: production }]
    from: { connection: revenuecat, kind: revenuecat.publicApiKey, field: production, resource: <production-ios-app-id> }
  - id: var-revenuecat-sdk-key-android-production
    name: REVENUECAT_SDK_KEY_ANDROID
    stage: production
    value: ""
    places: [{ repo: <product-repo>, scope: environment, environment: production }]
    from: { connection: revenuecat, kind: revenuecat.publicApiKey, field: production, resource: <production-android-app-id> }
```

A Play Store app that exists in a project already needs no new entry for its key (`REVENUECAT_SDK_KEY_ANDROID` with `resource: <android-app-id>`); a Play Store app of another project is a separate app there (create it with the same hand-off, parameters `revenuecatProject` and `packageName`). A second product uses its own RevenueCat project and its own In-App Purchase key: keys are never shared between products. The GitHub environments of that product (for example `testflight`, `play-internal`, `production`) go into the `places` the same way.

## Run order (owner at the portal)

1. **Connection.** Create the key `revenuecat-write` (recipe `revenuecat-secret-api-key`, the project id, `projectConfiguration: Read & write`, all other sections `No access`) and connect it as `revenuecat-write` (Integrations, RevenueCat, *Test connection*). One time.
2. **Dry run** of `app-store-connect-in-app-purchase-key` (`secret-desk browser run app-store-connect-in-app-purchase-key --dry`, or *Dry run* in the portal): signs in (Apple ID, password, two-factor code typed in the portal), walks to the *In-App Purchase* tab and stops before *Generate*. This is the first time the selectors after the sign-in are seen; fix the recipe if one is wrong.
3. **Real run** of the entry above (*Renew*, the key is created at Apple and handed to RevenueCat in the same run; review, then confirm). Evidence: the check *RevenueCat-App ... angelegt/aktualisiert, Schluessel hinterlegt*.
4. **Public key.** Apply the iOS `REVENUECAT_SDK_KEY_IOS` variable entries (app picker now lists the App Store app).
5. **Play app (optional, server-side purchase checks).** Run `google-play-service-account` with a second service account and `revenuecatSync: yes`.
6. **Products, entitlements, offerings.** See below.

## Products, entitlements and offerings (investigation)

RevenueCat's API v2 can create all of it with a secret key that has *Project configuration: Read & write*:

| Object | Endpoint | Body (required) |
|---|---|---|
| Product | `POST /projects/{p}/products` | `store_identifier`, `app_id`, `type` (`subscription`, `one_time`, `consumable`, `non_consumable`, `non_renewing_subscription`); not for Web Billing |
| Push a product to the store | `POST /projects/{p}/products/{id}/create_in_store` | in-app purchases: none; subscriptions: store information (duration, group name) |
| Entitlement | `POST /projects/{p}/entitlements` | `lookup_key`, `display_name` |
| Attach products | `POST /projects/{p}/entitlements/{id}/actions/attach_products` | `product_ids` |
| Offering | `POST /projects/{p}/offerings` | `lookup_key`, `display_name` |
| Package | `POST /projects/{p}/offerings/{id}/packages` | `lookup_key`, `display_name`, optional `position` |
| Attach products to a package | `POST /projects/{p}/packages/{id}/actions/attach_products` | product ids |

Findings:

- **The store app and the catalogue are two steps.** The product's `store_identifier` must match the product that exists in App Store Connect or in Play (`productId:basePlanId`); RevenueCat can create the store-side in-app purchases with `create_in_store` for the App Store (subscriptions need duration and group). Which store ids a product sells is decided in that product's own store catalogue, not here.
- **Why this is not a secret-desk script**: it is catalogue configuration of one product, driven by that product's product list, and it needs a write key as an environment value. It belongs next to the product's own RevenueCat provisioning (list the products filtered by `app_id`, create the missing ones per store app, attach them to the same entitlements and offering packages).
- The API rate limit of the Project configuration domain is 60 requests per minute; `starting_after` paginates, `next_page` is only a "more" signal.

## Risks and limits

- **Not run live.** No run against the real Apple, Google or RevenueCat accounts was made in the PR. The RevenueCat calls follow the API reference (bodies and field names) and are tested against a mocked `fetch`; the Apple page after the sign-in is unverified.
- **Review before confirm is not a transaction.** The hand-off happens in the issue call, before the review. If the review is rejected, the Apple key is revoked (revoke recipe), but RevenueCat still holds the revoked key until the next hand-off or a dashboard change. A second run (a new key) replaces it.
- **The review text says so.** With `revenuecatSync: yes` the review's checklist states that the hand-off already happened, so the reviewer knows the new key is in RevenueCat before confirming.
- **Probe write.** Before the one-time download, the hand-off sends a name-only update to an app of the target type (or the first app of the project). It is a real write on the project that changes nothing; RevenueCat logs it.
- **Error messages.** A RevenueCat error may echo the request body. The key text is redacted in every form it can take there: the whole credential, the private key, JSON-escaped and literal line-break variants, and each line of them.
- **Dry run.** A dry run (`--dry`, or the portal's dry run) never calls the provider's issue, so it makes neither the probe write nor the hand-off.
- **Known gaps.** The hand-off map that links a review to its check is bounded (50 entries) and cleared by the next issue of the same entry or by verify. Core has no hook for a discarded review, so a rejected review keeps its entry until the bound or the next issue removes it. No project allowlist: a dev entry can name any project the write key reaches.
- **Replacing a key.** A run on an app that already has a key replaces the key in RevenueCat; the old key stays valid at Apple until it is revoked there.
- **The write key is powerful.** `revenuecat-write` can change the project configuration (not customer data). It is kept in the vault like every connection, never shown, and used only by this hand-off. Revoke it after the setup if it is not needed any more.
