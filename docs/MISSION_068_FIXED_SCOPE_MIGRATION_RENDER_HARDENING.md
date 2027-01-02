# Mission 068 — Fixed-scope migration and Render configuration hardening

- Mission: `AX-NEXUS-M068-FIXED-SCOPE-MIGRATION-RENDER-HARDENING`
- Mode: **SOURCE-ONLY — NO LIVE INFRASTRUCTURE OPERATION**
- Date: 2027-01-02 UTC
- Isolated branch: `mission/ax-fixed-scope-migration-render-hardening-068`
- Starting source: `cfc73b146bb1bd122f0b560ab5be5b3692d84766`
- Mission 066 closure: `6b4349a599e56b918a311f03d54ed7d98a3e9f2c`
- Mission 067 records head: `c3971f35cf82a09e13558396483c5bc76571dac5`
- Source commit: `c3b82831e776956b7635c456de9abfeccb01e261`
- Records commit: child of the source commit on the same branch (not pushed)
- Reconciled staging baseline: `7be5332d5681221377422029eb9a53efb9032928`
- **Verdict: `SOURCE_READY_FOR_INDEPENDENT_REVIEW`**

Passing this mission authorizes independent review only. It does not authorize pushing, merging,
deploying, changing secrets, applying migration `0040`, or rotating any credential.

## 1. Reconciliation

Reconciliation ran before any edit. It stopped on no identity or ancestry mismatch.

| Item | Result |
| --- | --- |
| Remote `staging/integration` (`git ls-remote`) | `7be5332d5681221377422029eb9a53efb9032928` (expected baseline) |
| Remote Mission 066 branch (`git ls-remote`) | `6b4349a599e56b918a311f03d54ed7d98a3e9f2c` (expected closure) |
| Local `origin/staging/integration` | `7be5332d5681221377422029eb9a53efb9032928` |
| Local `staging/integration` branch | `b1972d9d366043bb9a1b177bfe91d326ad7e37b0`; an ancestor of `origin/staging/integration` (70 commits behind). The local branch is stale, not rewritten; the remote baseline matches. |
| Mission 067 local branch | `mission/ax-staging-deployment-readiness-067` at `c3971f35cf82a09e13558396483c5bc76571dac5`, clean, not pushed |
| Source ancestry | `cfc73b14…` (source), `9655bf4a…` (Mission 066 records), `6b4349a5…` (closure), `c3971f35…` (Mission 067 records), and `7be5332d…` (baseline) are ancestors of the Mission 068 source commit; no history rewrite |
| Mission 066 CI | GitHub API confirms run `53246185592` `success` on exact source `cfc73b14…` (Owner rotation D1 Worker tests, created 2027-01-02T04:08:27Z) |
| Mission 068 branch base | Created `mission/ax-fixed-scope-migration-render-hardening-068` from `c3971f35cf82a09e13558396483c5bc76571dac5` |
| Canonical records read | `MISSION-035/MASTER-REGISTER.md`, `AX_CONTINUITY.md`, `docs/MISSION_LEDGER.md`, and `docs/MISSION_067_STAGING_DEPLOYMENT_READINESS.md` |

No new CI run exists for the Mission 068 source commit: this mission prohibits push and workflow
dispatch. All Mission 068 verification below is local and source-only.

## 2. Workstream A — Dedicated migration 0040 workflow

Added:

- `.github/workflows/staging-migrate-0040.yml` — owner-dispatch workflow fixed to exactly
  `0040_ax_owner_device_rotation.sql`.
- `scripts/staging-migrate-0040-preflight.mjs` — local guard plus read-only live identity preflight.
- `tests/mission-068-fixed-scope-0040-workflow.test.mjs` — 13 tests (`M068-W01..W04`,
  `M068-P01..P09`).

Workflow design:

- Trigger: `workflow_dispatch` only with required `confirm` and `expected_commit` inputs. No push,
  schedule, pull_request, workflow_call, or request-file trigger.
- `permissions: contents: read`; checkout of `${{ github.sha }}` with `persist-credentials: false`.
- Shared concurrency `habitat-staging-d1-operations`, `cancel-in-progress: false` (registered as
  `staging-d1` in `.github/staging-d1-workflow-policy.json`).
- Owner-only actor check; exact phrase `apply-staging-migration-0040`; exact 40-character lowercase
  commit input; checked-out `git rev-parse HEAD` and dispatched `github.sha` must equal it.
- Fixed scope checks: `STAGING_MIGRATE_FROM=0040` and
  `STAGING_MIGRATE_EXPECT=0040_ax_owner_device_rotation.sql` in both preflight and migration steps;
  `SCOPE_FROM`/`SCOPE_EXPECT` cannot be changed.
- Pinned identity: staging account `e43f2644d05e76ecbcf537d67480d607`, staging D1
  `0fdf1ac9-65a3-4e83-8042-f3fa52282068`, production guard
  `3a906029-bc64-4e2a-b648-163e34a2d502`, and expected owner device
  `android-b01dcf50-4053-41af-ac89-ebfc1260cb70` (masked in evidence as `android-b01dcf…cb70`).
  Production target, target equal to guard, guard mismatch, account mismatch, malformed ids, and
  missing owner-device pin are rejected before any request.
- Missing `HABITAT_D1_API_TOKEN` secret is rejected in the guard step; the preflight also rejects a
  missing token before any network request.
- Read-only preflight (`scripts/staging-migrate-0040-preflight.mjs`) runs **before**
  `node scripts/staging-migrate.mjs`:
  1. Rejects missing/renamed/duplicate/later/checksum-changed/non-additive migration files and any
     scope other than exact `0040`. The expected migration SHA-256 is
     `6dc3e40c2e56bf5df60e4805baa5e3b5dac8c875364a2393eb1aa2e9e1a3a92d`.
  2. Fetches `GET https://habitat-staging-e3ie.onrender.com/health`: HTTP 200, exact expected commit,
     `nexus.configured:false`.
  3. Fetches `GET /system/status`: HTTP 200, `ok:true`, `secretsExposed:false`, exact commit,
     environment `staging` marked, `databaseGuardActive:true`,
     `productionDatabaseRefused:false`, storage `ready`/`cloudflare-d1`/durable, owner device
     configured with exactly one owner device, and autonomy flags not enabled.
  4. Sends one read-only `SELECT device_id FROM habitat_paired_devices WHERE revoked_at IS NULL`
     to the pinned staging D1 query endpoint and requires exactly one active row matching the
     pinned owner device. Only the masked id enters evidence.
- Evidence artifacts: `staging-migration-0040-preflight.json` and
  `staging-migration-0040-evidence.json`, uploaded as `staging-migration-0040-evidence` with
  30-day retention. Reports contain booleans, public commit/identifiers, a database fingerprint,
  and masked device id; no token, no full owner-device id, no customer data.
- Not dispatched; migration `0040` not applied. Existing unscoped workflows were not reused.

Adversarial tests cover: non-owner actor, missing/mismatched confirmation (including whitespace),
invalid/mismatched commit, missing head commit, broad/missing/wrong scope, multi-file expectation,
missing credentials, owner pin mismatch, production target/guard, account/staging mismatch,
malformed ids, missing/duplicate/later/modified migration files, health failure/wrong commit/nexus
enabled, every `/system/status` identity/guard/storage/owner/flag failure, device count/id
mismatch, production URL avoidance, and sanitized evidence. Rejected local guards perform zero
network calls; status failures never reach the D1 query.

## 3. Workstream B — Render blueprint reconciliation

History and code evidence show the root `render.staging.yaml` is authoritative:

- Added in `99dde39b` (2026-11-24 03:24 UTC) after `deploy/render.staging.yaml` (`e1ab6ff5`,
  00:21 UTC), then updated in `0cc002a5` with `HABITAT_ENVIRONMENT=staging`.
- Read by `scripts/staging-deploy-preflight.mjs` and the staging isolation/readiness/preflight
  tests.
- Live evidence in Mission 067 and setup docs shows Docker runtime, free plan, branch
  `staging/integration`, `autoDeploy:false`, health `/health`, and staging guard active.
- The stale `deploy/render.staging.yaml` used `runtime: node`, `plan: starter`,
  `HABITAT_ENV`, `CLOUDFLARE_API_TOKEN`, and provider keys. No code or test read it.

Changes (source-only; no live Render setting changed):

- Canonical root `render.staging.yaml` keeps: service template name `habitat-staging`, Docker
  runtime with `./Dockerfile`/`.` context, free plan, branch `staging/integration`,
  `autoDeploy:false`, health `/health`, `HABITAT_ENVIRONMENT=staging`, staging D1 pins, autonomy
  flags false, and no production host or production database UUID literal.
- Declared the remaining keys the staging runtime/rotation route reads, with secrets/deployment
  values left as Render `sync: false` and no fake value or placeholder:
  `HABITAT_PRODUCTION_D1_DATABASE_ID`, `HABITAT_EXPECTED_STAGING_COMMIT`,
  `HABITAT_AX_BRIDGE_TOKEN`, `HABITAT_OPERATOR_TOKEN`, `HABITAT_OWNER_DEVICE_ID`,
  `HABITAT_ROTATION_WORKER_URL`, `HABITAT_ROTATION_WORKER_TOKEN`. Pinned public values:
  `CLOUDFLARE_ACCOUNT_ID`, `HABITAT_STAGING_D1_DATABASE_ID`, and
  `HABITAT_BASE_URL=https://habitat-staging-e3ie.onrender.com`.
- Removed the stale `deploy/render.staging.yaml` duplicate and rewrote `docs/RENDER_STAGING_PLAN.md`
  to the reconciled canonical/free-plan record.
- Added `account_id = "e43f2644d05e76ecbcf537d67480d607"` to
  `workers/owner-credential-rotation/wrangler.toml`; database, production guard, name, and
  single-binding pins are unchanged. No production binding, preview binding, migrations dir, or
  secret literal was added.
- Tests: `tests/mission-068-render-configuration-parity.test.mjs` (`M068-B01..B06`) verifies the
  canonical file, retirement of the duplicate, preserved identity/runtime/free/branch/health flags,
  key matrix with `sync:false`, no fake/placeholder values, no production UUID, and parity across
  Render, Worker config, staging identity, workflow pins, and the 0040 migration checksum.

## 4. Workstream C — Cross-component contract review

- Missing Worker URL or token fails closed: `createOwnerRotationWorkerClient` is unconfigured for
  missing/invalid URL or token shorter than 32 characters, performs no fetch, and
  `rotateDeviceToken` throws before reading/writing D1 (`M068-C01`; existing `M065-R06`,
  `M066-I09`).
- Worker account and D1 identity remain pinned: `wrangler.toml` pins the staging account, Worker
  name, single staging D1 binding (`ax-nexus-habitat-nonprod`), staging database id and production
  guard var. Worker source keeps the pinned staging/production constants. No production binding
  (`M068-C03`, `M066-CONFIG-01` unchanged).
- Android retains the existing paired `device_id` and Keystore alias `habitat_ax_device_bridge_v1`
  (gateway alias `habitat_ax_gateway_bridge_v1` unchanged). `importRotatedCredential` reads the
  existing `device_id` through `OwnerCredentialImport.existingDeviceId`, never writes or removes
  `device_id`, verifies through pinned staging `POST /device/credential/verify` before writing,
  encrypts with the existing non-exportable alias, and commits only `encrypted_token` with restore
  on failure (`M068-C04`; existing `M064-A03`).
- Credential verification remains read-only: the verify route middleware calls only
  `store.verifyDeviceToken`; no metadata, pairing, nonce, heartbeat or audit write; uniform 401;
  no credential logging (`M068-C05`; existing `M064-A01/A02`).
- No automatic rotation or retry of a consumed attestation proof was introduced. The Worker client
  makes one attempt on network failure, 409, 503 mixed outcome, or transaction failure; the route
  and existing replay/nonce/concurrency tests remain in force (`M068-C02`; existing `M062–M066`).
- Mixed D1 `[0,1]` (and `[1,0]`) remains documented in
  `docs/MISSION_066_PREDEPLOYMENT_SECURITY_CORRECTION.md` as application-level response validation,
  not database rollback. The Worker returns 503 `rotation_outcome_not_recorded` with no credential
  and one batch call; `[0,0]` returns 409 `rotation_conflict`; a batch failure returns 503
  `rotation_transaction_failed` (`M068-C06`; existing `M066-I05/I06`).
- No application code was changed. No security control was weakened.

## 5. Workstream D — Unresolved external prerequisites

These remain owner/external actions and are not resolved by source-only Mission 068:

1. **GitHub variables/secrets access.** Previous read returned HTTP 403; current repository
   variables/secrets are **UNKNOWN**. Gate B needs `HABITAT_D1_API_TOKEN` secret and
   `CLOUDFLARE_ACCOUNT_ID`, `HABITAT_STAGING_D1_DATABASE_ID`, `HABITAT_D1_DATABASE_ID` variables
   with the pinned staging/production values.
2. **Render secret/config provisioning.** No Render API credential is in the workspace; live key
   presence/value formats are **UNKNOWN**. The owner must enter every `sync: false` value directly
   in Render for `habitat-staging-e3ie`: production guard UUID, expected staging commit, owner
   device id, bridge/operator tokens, owner attestation key, existing D1 API token/MCP key, and
   the exact Worker URL/token after Gate C. Never paste values in chat or repository files.
3. **Cloudflare Workers deployment permissions.** The existing token is proven only for read/list/
   query operations. A least-privilege Workers Scripts Edit token (staging account only) and the
   exact approved `wrangler` version/path remain **UNKNOWN/unverified**.
4. **Exact Worker origin.** The `workers.dev` account subdomain/URL is **UNKNOWN** until Gate C
   deploys the Worker; Gate D must set that exact origin.
5. **Migration execution approval.** Adding the fixed-0040 workflow does not approve or execute
   migration `0040`. Gate B dispatch, Time Travel restore point, apply, verification, and any
   rollback need separate owner approval.
6. **Installed phone build provenance.** The installed `0.8.6-staging` APK contents are
   **UNKNOWN**; no APK was built or uploaded by Mission 068, and local Java/Gradle/Android SDK are
   absent (`java: command not found`, `ANDROID_HOME` unset). Gate F still needs separately approved
   in-place verification.
7. **Owner-facing attestation/signing and rotation-request tool.** No approved tool is identified
   in the repository; Gate G still requires an exact separately approved procedure that keeps the
   attestation key and service token out of logs/chat.
8. Other Mission 067 unknowns remain: writes to workers.dev only after deploy; production live
   identity out of scope; no logical D1 export tool established (Time Travel bookmark is the
   established backup mechanism); live verification remains separate.

## 6. Verification results

All commands ran locally in this workspace on the Mission 068 source state. Test fixtures use fake
D1/HTTP/Worker objects unless stated; no live D1, Worker, Render, GitHub mutation, or phone call was
made.

| Check | Result |
| --- | --- |
| New Mission 068 tests (`mission-068-*.test.mjs`, 3 files) | **25 tests, 25 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo**, exit 0 |
| Focused Missions 061–068 plus related staging/migration/workflow/render tests (21 files) | **179 tests, 179 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo**, exit 0 |
| `npm run check` | exit 0 (now includes syntax checks for the new preflight script and three test files) |
| Full `npm test` | **3,542 tests, 3,542 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo** (94,590.409709 ms), exit 0 |
| `npm run migrations:check` | **118 checks, 118 passed, 0 failed**, exit 0 |
| `npm run migrations:rollback` | **100 checks, 100 passed**, exit 0 |
| Workflow parity (`node scripts/check-staging-d1-workflow-parity.mjs`) | exit 0, errors 0, total workflows 72, discovered staging-D1 44, profile `pr357` |
| Worker/client/repo/bridge/rotation/preflight syntax (`node --check`) | exit 0 |
| Shell syntax (`bash -n scripts/build-android-apk.sh`) | exit 0 |
| Full `npm test` repeated on the records state | **3,542 tests, 3,542 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo** (77,951.956522 ms), exit 0 |
| `git diff --check` | exit 0 (source commit and records diff) |
| Secret scan of source and records changes | 0 matches (source commit diff, records diff, worktree diff) |
| Android build/JVM tests | **NOT RUN**: no local Java (`java: command not found`), Gradle, Android SDK (`ANDROID_HOME` unset) in the workspace; prior CI run `53240767875` succeeded on `d3f3318e…`, and no new Android CI run exists because push is prohibited |
| New CI runs | **NONE**: push/dispatch are prohibited. Prior CI evidence is Mission 066 run `53246185592` on `cfc73b14…`; Mission 068 checks are local source evidence only. |

## 7. Prohibitions and exact next action

No push, PR, merge, deployment, Cloudflare resource/token change, GitHub variable/secret change,
Render environment/service change, workflow dispatch, D1 migration application/write, credential
generation/rotation/revocation, authenticated rotation endpoint call, phone reset/uninstall/clear/
unpair/re-pair, scheduler acknowledgement/tick/recovery, Nexus/provider activation, paid service,
or spending occurred. No secret was requested or written to a repository file.

**Single safest next action:** owner reviews source commit `c3b82831e776956b7635c456de9abfeccb01e261`
and this records commit, then authorizes a separate independent review. Before any live gate, keep
the external prerequisites in Section 5 unresolved and separately approve each gate in order
(A→B→C→D→E→F→G); stop on any identity mismatch, unverified secret path, unexpected migration file,
or unexplained D1 behavior.
