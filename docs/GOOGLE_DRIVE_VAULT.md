# Google Drive vault adapter

## Outcome

Google Drive is an opt-in, preview cloud storage provider. S3
remains an advanced `ObjectStore` adapter; a new tab starts in explicit
Ephemeral page memory until a durable provider is chosen. Both feed the same encrypted journal,
workspace, retrieval publisher, and index-shard composition; agent code does not
branch on the provider.

The browser creates this user-visible hierarchy with the non-sensitive
`drive.file` scope:

```text
Airship Workspace/        # user renameable
  root/
    .airship-root-v1.enc  # client-encrypted object routing index
    segments/
      <opaque-id>.enc     # encrypted composition objects
```

The folder is created by Airship and remains visible in My Drive. `drive.file`
lets Airship revisit files it created without granting access to the rest of the
user's Drive. The top folder can be renamed in Airship or Drive because folder
identity is its stable Drive file ID, not its display name.

Only the top-level folder is a human workspace affordance. `root`, `segments`,
`.airship-root-v1.enc`, and opaque `.enc` files are an implementation surface,
not a second file browser. The product must label them “Airship encrypted data”
and provide an **Open in Drive** action without inviting users to rename, move,
or edit internal objects. A missing or moved internal folder blocks adoption;
Airship does not silently rebuild it into a competing authority.

## Browser-only account flow

`GoogleIdentityServicesAuthorizer` loads the official GIS browser library only
after the Google surface is opened. One click requests:

- `openid email profile` for page-memory account context;
- `https://www.googleapis.com/auth/drive.file` for app-created files.

The connection view calls `prepare()` while it opens so the GIS script is ready;
`authorize()` then opens the token dialog synchronously inside the user's click.
The public OAuth client ID is configuration, not a secret. The access token and
UserInfo result stay in page memory. There is no client secret, refresh token,
backend exchange, or simulated silent refresh. When the short-lived token is
near expiry, storage fails with `GoogleDriveAuthorizationRequiredError`; a new
click/tap must obtain another token. Disconnect drops the token immediately.

**Renew Google access** hints the original Google account and verifies the
candidate grant with UserInfo before the active store can use it. The stable
Google subject (`sub`), not the displayed email or the hint, must match.
Cancellation, a different account, or a failed lookup does not replace the
original grant. A disconnect cancels any pending renewal. Each grant requests
only the listed scopes, without including prior grants for unrelated scopes.

Google account authorization does **not** derive or recover the Airship client-encryption
root key. Google owns ciphertext, not decryption authority. A user must retain
the one-time recovery material for another browser/device.

`src/storage/workspace-key-handle-store.ts` implements the same-origin IndexedDB
cache for that reload case: a structured-cloned non-extractable `CryptoKey`
keyed by `google-drive:<googleSubject>` alongside the non-secret folder
descriptor and account label, in its own `airship-workspace-key-handles-v1`
database. `list()` lets a reconnect affordance render before any click, and
`adoptCachedWorkspaceKey` gates adoption on a **live** rediscovery of the
hierarchy whose ids must equal the cached ones — the stored descriptor is a
lookup hint, never the authority. Raw key bytes are never a fallback. Its
read-back validator runs in `workspace-key-handle-store.test.ts` against a
substitute IndexedDB, because Node has none; no browser has yet exercised this
database.

**The product does not use this unattended cache.** Instead, once a Drive
workspace is active, use **Set up a passkey** and confirm the saved recovery
key. On return choose **Unlock with passkey**, then **Continue with Google**.
The [PRF wrapper](KEY_CUSTODY_AND_DEVICE_ENROLLMENT.md#passkey-prf) stays in
this browser, one link for Drive. Airship always calls `connectExisting` on
return and checks the linked workspace folder before using it. The browser
still needs a fresh Google grant; another browser needs the recovery key.

Creation and recovery are deliberately different operations. A newly generated
key may call `connectOrCreate`; an imported key calls `connectExisting` and is
not allowed to create any folder. If the user chooses the wrong Google account,
mistypes the key, or an internal encrypted-data folder was moved, recovery fails
closed with no replacement hierarchy. This prevents an empty second vault from
masquerading as a successful cross-device recovery.

If Drive reports a partial or paginated folder or index search, Airship stops
instead of treating the first page as proof of uniqueness. Recovery requires
the original encrypted index. A missing index never authorizes a new one.

## Object-store mapping and concurrency

`GoogleDriveObjectStore` implements the existing strict interface:

- immutable object bodies are uploaded as opaque segment files;
- a client-encrypted index maps logical keys to stable Drive IDs, byte lengths,
  content digests, and timestamps;
- `putIfAbsent` and `compareAndSwap` advance only that index with HTTP
  `If-Match`;
- a lost index race leaves an unreferenced opaque segment and never acknowledges
  the losing mutation;
- exact range reads use Drive's authorized `Range` response and validate the
  returned `Content-Range` against the committed index;
- concurrent reads share one in-flight index download/decrypt and a 1.5-second
  bounded cache rather than scanning or repeatedly decrypting the root;
- every conditional write bypasses that read cache and loads a fresh root before
  applying `If-Match`.

The adapter sends `If-Match`, but Google's current Drive API documentation does
not publish an object-store-style atomic CAS guarantee for media updates. The
strict capability therefore remains **live-conformance-required**: deterministic
fakes prove Airship's reaction to `412`, not that production Drive will enforce
the precondition. Until release gates 1 and 2 pass against real Google, the
defensible concurrency mode is one active browser writer or explicit
conflict/multi-head preservation—not a production CAS claim.

Airship's journal/workspace/vector publishers already envelope content before
calling `ObjectStore`. The Drive routing index is encrypted inside the adapter.
A bare storage-conformance probe uses recognizable test bytes by design; it is
not production state.

At initial creation, concurrent browsers can each create an index candidate
because Drive filenames are not unique. Airship re-lists after creation and
fails closed if more than one candidate exists. It never selects a winner by
filename or Drive ID. An explicit repair/migration flow must inspect both roots,
prove ancestry, select authority, and retire the other before reconnection.

## Bounded and resumable work

The adapter bounds object, range, index, list, and retry sizes. Small encrypted
objects use one multipart request. Encrypted immutable shards of at least 8 MiB
use Drive's resumable upload protocol in 4 MiB chunks. If an acknowledgement is
lost or a retryable response follows a committed chunk, the client queries the
session's committed range and resumes within that same active operation.

The resumable session URI is a bearer-like capability. It is kept only on the
call stack and is never returned, logged, stored, or reused after refresh;
cross-refresh upload resumption is therefore not implemented. A failed or
expired session retries the immutable shard in a later operation. Completion
uploads only ciphertext, and the uploaded file remains an unreferenced orphan
until the separately encrypted routing index wins its `If-Match` update. Drive
resumption does not weaken or replace that sole CAS linearization point.

## Release gates

The adapter contract and deterministic fake-provider tests are necessary but
not sufficient for a production claim. Drive remains preview-only until all of
these gates pass:

1. **Real Google CAS:** a live browser test proves Drive exposes a usable ETag
   through CORS and rejects stale `If-Match` media updates with no index change.
2. **Two-context races:** two independent browser contexts, using the same
   Google account and recovery key, prove exactly one winner for create and CAS,
   observe the winner, and surface duplicate-root initialization as blocked.
3. **Garbage collection:** a bounded, resumable client job identifies only
   unreferenced opaque segments after an index snapshot, observes a safety age,
   rechecks a fresh index, and moves candidates to trash with an auditable
   receipt. 

   **Landed, deterministic.** Three cooperating mechanisms, each covered by
   unit suites and the deterministic Drive fake:

   - *Aged candidate queue.* `EncryptedObjectWorkspace` and
     `VaultContextFabricPort` record every supersession at commit time into one
     encrypted, CAS-guarded durable queue
     ([reclamation-queue.ts](../src/vault/reclamation-queue.ts)): workspace file
     revisions on `write()`/`remove()`, replaced context-generation segments on
     `install()`. Recording is best-effort by contract — it never falsifies a
     committed write — and it stamps the supersession time the safety age is
     measured from.
   - *Bounded sweep with fresh-root recheck.*
     `VaultCoordinator.runReclamationSweep()`
     ([reclamation.ts](../src/vault/reclamation.ts)) ages queued candidates
     (default seven days, one-hour floor, ninety-day ceiling), re-verifies
     every aged candidate against the freshest committed manifest — or routing
     mirror, for context segments — and only then offers survivors to
     `ReclaimableObjectStore.trash()` in bounded batches. Still-referenced
     candidates are reconciled out of the queue without being offered;
     unverifiable kinds are skipped; providers without a reclamation capability
     get an honest "cannot reclaim" note; and the queue commits exactly which
     removals the provider confirmed. The Vault route exposes the run as an
     explicit **Reclaim storage** action, and the sweep is interruption-safe by
     construction: every durable decision is the queue document plus the
     provider's own trash state, so the next run re-derives all progress.
   - *Segments-folder enumeration.* `GoogleDriveObjectStore` implements
     `UntrackedObjectSweepStore`: it pages the segments folder for bodies no
     index entry names (upload-then-crash windows and leakage from
     index-entry-first trash), ages them by Drive's own `createdTime`, and
     `trashUntrackedProviderObjects()` re-loads a fresh index per call so a
     body that became tracked between listing and trash is answered
     `became-tracked` and never patched. The documented bound of that recheck
     is one network round-trip against an upload that waited the whole safety
     age before its index commit — the reason the safety age exists at all.

   Superseded revisions remain deliberately **not** trashed inline after a
   manifest CAS: a reader holding an older manifest generation would hard-fail
   on the missing object, which is what the queue's safety window protects.
   Journal segments whose append CAS lost a race stay recoverable ciphertext —
   an append retry re-mints the same key and adopts them — and conversation
   deletion already trashes journal objects head-first inline. What this gate
   still is not: a live-Google run. Sweep correctness is proven
   deterministically; Drive's production `createdTime`, paging, and trash
   semantics are asserted live together with gates 1 and 2 before any
   production badge.

4. **Sharded index:** before the single encrypted root approaches its bounded
   size or practical Drive latency limit, route key prefixes into independently
   encrypted index shards under one CAS-protected directory root. Load and list
   budgets, shard split races, and recovery must pass conformance.
5. **Opaque-folder UX:** the visible workspace has clear encrypted-data
   labeling, an Open in Drive affordance, rename support for the top folder, and
   recovery guidance when internal objects were moved or edited.

No “synced,” “cross-device ready,” or production CAS badge is valid before the
real-Google and two-context gates pass.

### Deterministic browser acceptance

`npm run test:e2e:google-drive` starts an isolated strict-port Vite acceptance
server with a syntactically valid synthetic OAuth client ID. Playwright drives the real setup UI,
GIS wrapper, workspace manager, object store, coordinator probes, encrypted
composition, and runtime adoption. Only the external GIS and Google HTTP
boundaries are deterministic browser fakes. The test proves requested scopes,
Bearer authorization, rejection of a different account on renewal, encrypted
writes, ranges, CAS success/rejection, adopted
UI state, and absence of token/client-secret/recovery persistence. It then opens
a storage-empty second browser context, imports only the recovery value, obtains
an independent page-memory grant, reopens the exact existing hierarchy, and
proves that no competing authority root was created. Desktop and mobile
Chromium projects run the same two-context ceremony.

The production build and artifact budgets are covered separately by
`npm run check`; this provider-boundary test does not replace that gate.

Passing this test is **not** real-Google acceptance and does not satisfy release
gates 1 or 2.

### Opt-in Google acceptance

From the project root, `node scripts/google-drive-live.mjs --preflight`
opens the real Airship setup in a fresh Playwright Chromium context, loads
Google's public GIS library and checks that an anonymous Drive request is
rejected. Four anonymous OPTIONS requests check CORS for UserInfo, downloads,
multipart uploads and conditional updates from the local test origin. These do
not prove exposure of ETag or enforcement of conditional updates.
A synthetic ID enables the UI only. This makes no OAuth request,
does not open an account, and does not create or read Drive files.

To run the **writing** test, install Google Chrome and register both
`http://localhost` and `http://localhost:4193` as authorized JavaScript
origins on the Web application client, as [Google recommends for local testing](https://developers.google.com/identity/oauth2/web/guides/get-google-api-clientid).
Enable the Drive API and allow a dedicated test account on the OAuth consent screen.
Supply only the public Web client ID in the shell environment, not a client
secret or an access token:

```sh
VITE_GOOGLE_CLIENT_ID='<your Web client ID>' node scripts/google-drive-live.mjs --live
```

1. Read the unique folder name and type `CREATE` in the terminal. The script
   uses an isolated loopback Vite server without hot reload and a fresh Chrome
   profile, not your normal browser or the connected Google Drive integration.
2. Save the new test recovery key privately. Confirm in Airship and click
   **Create with Google Drive**. Select the test account and grant consent.
   Airship writes conformance probes, an encrypted index and opaque segments.
   The script sends a unique, non-sensitive marker through Airship's local
   demo chat and checks the Drive upload for an encrypted envelope, no literal
   marker, successful index updates, media reads and exact-range responses.
3. In the storage-empty second browser, paste that same test key **in Airship**,
   click **Recover with Google Drive**, and authorize the same account. Recovery
   must open the same named workspace, create no folders and read back the
   original chat at its exact address. The terminal reports only test stages,
   counters and the generated folder name. It never asks for Google credentials
   or the recovery key. No traces, screenshots or saved browser state are used.
4. Airship tries to move disposable probe segments to Trash during verification.
   It does not delete the test folder. Inspect and manually remove only that
   named folder when finished. A failed run may also leave it in Drive.

The live runner checks both browsers' Drive requests. It restricts file reads,
conditional updates and probe cleanup to IDs returned from creates in this run.
It rejects an unrelated namespace, uploads outside these folders, and attempts
to create a replacement folder or index on reopen. The deterministic browser
suite exercises the same checks, including the wrong recovery key case.

If Google blocks the browser or popup, account consent fails, CORS hides the
ETag, or a storage check fails, record that as a blocked or failed run. Never
turn off browser protections. Even a pass proves one writer and sequential
recovery only, not stale-write rejection, concurrent writers, other browser
engines, or the deployed host's policy. A fake-provider run cannot substitute
for this live journey.

## Deployment checklist

1. Create a Google OAuth **Web application** client.
2. Add each exact Airship origin under Authorized JavaScript origins. For a
   Pages project at `https://<owner>.github.io/airship/`, register
   `https://<owner>.github.io` (no project path or trailing slash), or use
   the actual custom-domain origin. Local preview `http://localhost:4173`
   and the live test `http://localhost:4193` are separate origins.
3. Enable Google Drive API and configure the OAuth consent screen.
4. Configure the public client ID at deployment time; never add a client secret.
   Airship reads it from `VITE_GOOGLE_CLIENT_ID`.
5. Keep the exact Google `script-src` and `frame-src` grants. HTTPS API egress
   is covered by the dynamic endpoint policy; do not add wildcard script hosts.
6. Run object-store conformance and encrypted composition probes before adopting
   the Drive runtime, then complete every release gate above before a production
   synchronization claim.

### An unconfigured build cannot offer Drive

`VITE_GOOGLE_CLIENT_ID` is read at build time. Vite inlines it, so an
unconfigured build has no connect branch left in the bundle and **no runtime
toggle can restore Drive on that artifact**. Because of that, the default vault
provider must move with the client ID rather than assume Drive:

- `isDeployableGoogleOAuthClientId`
  (`src/storage/google-drive-configuration.ts`) is the single source of the
  accepted shape. Both `GoogleIdentityServicesAuthorizer` and
  `resolveDefaultVaultBackend` consult it, so a missing or malformed deployment
  value cannot make an unreachable Drive provider the default. The authorizer
  still refuses invalid direct construction and normalizes an accepted value
  before it is ever sent as `client_id`.
- `.github/workflows/pages.yml` forwards `vars.VITE_GOOGLE_CLIENT_ID` and sets
  `VITE_AIRSHIP_DEFAULT_VAULT_PROVIDER` to `google-drive` only when that
  repository variable is non-empty, and to `ephemeral` otherwise. **This
  repository ships unconfigured unless a maintainer sets that variable**, so the
  published GitHub Pages artifact starts in explicit Ephemeral page memory;
  Local Device is available as the first durable choice on the Vault page.
- A browser that already visited a previous build may have
  `vaultBackend="google-drive"` persisted in
  `airship.display-preferences.v1`. `loadPreferenceOverrides` revalidates that
  preference against the current build and falls back to the configured
  available provider—Local Device in an unconfigured release—rather than
  stranding the returning user on an unavailable setup surface.

The shipped application also uses `Cross-Origin-Opener-Policy: same-origin` to
unlock cross-origin-isolated WASM paths. Google's GIS setup guidance says popup
communication can require `same-origin-allow-popups` when FedCM is unavailable.
Real-provider acceptance must therefore prove the token dialog on every target
browser under the deployed headers; deterministic GIS substitution does not
clear that compatibility gate. Do not weaken the global runtime header or claim
Firefox/Safari support merely because Chromium FedCM succeeds.

## Primary references

- Google Identity Services browser token model:
  https://developers.google.com/identity/oauth2/web/guides/use-token-model
- Token client options and Google account identifiers:
  https://developers.google.com/identity/oauth2/web/reference/js-reference
  https://developers.google.com/identity/openid-connect/openid-connect
- Google Drive scope guidance:
  https://developers.google.com/workspace/drive/api/guides/api-specific-auth
- Drive folders/files:
  https://developers.google.com/workspace/drive/api/guides/about-files
- Partial downloads:
  https://developers.google.com/workspace/drive/api/guides/manage-downloads
- Resumable uploads:
  https://developers.google.com/workspace/drive/api/guides/manage-uploads
- GIS CSP setup:
  https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid
