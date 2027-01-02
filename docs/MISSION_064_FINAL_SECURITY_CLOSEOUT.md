# Mission 064 — Final security closeout

Date: 2027-01-02 UTC
Authorization: source code, tests, documentation and canonical records only.
Live operations: not authorized.
Verdict: **`NOT_READY`**

The Android verification side-effect finding is fixed in source and verified by JVM tests and CI. The D1 atomicity finding is **not closed**: Cloudflare does not document an all-or-nothing rollback guarantee for the D1 REST `batch` body, and no live D1 write or migration application was permitted to test it. Migration `0040` remains unapplied and must not be proposed for staging until the D1 blocker is resolved or separately verified.

## 1. Reconciliation and commits

- Repository: `kushxwookiex420/Habitat`.
- Working branch: `mission/ax-credential-rotation-hardening-063`.
- Branch head before edits: `55a29f0680fc11ac746e92e49279d841ad502efb` (expected records head; matched).
- Prior source commit verified: `6a8d2a185a2f9deb8f2560a7d4b1998d42e92f8c` (expected; matched).
- Remote heads verified: mission branch `55a29f0680fc11ac746e92e49279d841ad502efb`, `staging/integration` `7be5332d5681221377422029eb9a53efb9032928`, prior Mission 062 branch `da2d2b18e1912ccef80e5a074502f82eb80dd1fc`.
- `staging/integration` is an ancestor of the mission branch; merge commit `e7624c0407716790cd4aca2afbe803820170e20a` and all Mission 059–063 commits are preserved. No history was rewritten.
- Prior Android CI run `53237860628` verified: `push`, completed `success`, source `6a8d2a185a2f9deb8f2560a7d4b1998d42e92f8c`, job `164865980295`.
- **Source commit:** `d3f3318e4baf9e281dc76de6496d7c4b5b629708` (9 files, +868/-30).
- **Records commit:** the separate commit containing this document and the three canonical record entries (child of `d3f3318e4baf9e281dc76de6496d7c4b5b629708`).
- Records read and checked: `MISSION-035/MASTER-REGISTER.md`, `AX_CONTINUITY.md`, `docs/MISSION_LEDGER.md`, and Mission 061–063 records. Migration `0040`, rotation route, D1 adapter, Android import flow, heartbeat route and related tests were inspected directly.

## 2. Finding 1 — D1 transaction behavior (OPEN BLOCKER)

### Evidence

- The Cloudflare D1 API reference for `POST /accounts/{account_id}/d1/database/{database_id}/query` documents the `{ batch: [{ sql, params }, ...] }` request shape. It does not state that a REST batch commits or rolls back as one all-or-nothing transaction.
- Cloudflare documents the explicit transaction guarantee for the Workers binding `D1Database.batch()`: "D1 runs the statements in order in one SQLite transaction and commits them together. If a statement fails or D1 cannot commit the transaction, none of the changes in the batch take effect." The SQL statements reference repeats this and recommends one guarded `UPDATE ... WHERE ... RETURNING` for conditional transitions.
- Cloudflare retry guidance states that the D1 REST API does not support `Idempotency-Key` on `/query` and that a REST write may commit after timeout, abort or a dropped response.
- Cloudflare developer-platform issue #79, "D1 REST API: are batch queries transactionally all-or-nothing?", opened 2026-09-27, remains open with no Cloudflare answer confirming REST batch rollback semantics. A related cloudflare-docs issue #35889 (2026-12-01) also requests clarification for REST batch error/lost-response outcomes.
- Live D1 writes, migration application and deploying are prohibited by Mission 064. Therefore actual D1 REST batch behavior could not be tested safely, and migration `0040` was not applied.

### Adversarial tests added (`tests/mission-064-final-security-closeout.test.mjs`)

- **M064-D01 batch rejection / contract:** adapter sends two statements in one REST `batch` body; batch HTTP 500 fails closed with 503, no credential, old credential valid, nonce `consumed`, replay refused. Source comments now state REST atomicity is not proven.
- **M064-D02 partial commit (blocker):** fake D1 and route tests simulate a non-atomic REST batch where only the device token-hash update commits. Result: 503 with no credential, old credential invalid, but nonce outcome stays `consumed` while the token changed. This violates the unambiguous-durable-outcome requirement. A fresh proof still recovers, but an observer cannot tell whether the token changed from the nonce row alone.
- **M064-D03 ambiguous transport loss after both updates:** 503 no credential, old credential invalid, nonce `rotated_unaudited`, replay refused, no second credential for the same proof; a fresh proof rotates successfully.
- **M064-D04 replay and concurrency:** duplicate request yields `[200, 403]`; two fresh racing proofs yield `[200, 409]`; exactly one winner per proof, old credential invalid, earlier winning credential invalid after the next rotation.
- **M064-D05 audit persistence and completion failure:** security-event failure returns 503 `rotation_audit_incomplete` with no credential and row `audit_failed`; final-mark failure returns 503 with row `rotated_unaudited`; replay refused in both cases.
- **M064-D06 normal consistency/disclosure:** one new credential returned once with `no-store`, old invalid, new valid, device identity and metadata unchanged, nonce `audited`, one `credential.rotation` event; logs, response, event and nonce contain no credential, hash, MAC, key or nonce material.

The D1 adapter and migration comments were corrected to remove the false claim that the REST batch is an atomic transaction. Migration `0040` schema is unchanged from Mission 063; only comments changed. Migration `0040` remains a proposal and is not applied to staging or production.

## 3. Finding 2 — Android import verification side effect (FIXED IN SOURCE + CI)

- Added staging-only read-only route `POST /device/credential/verify`, classified as authenticated with middleware proof `requireCredentialVerifyDevice` (`markAuth`, registered in `ax-route-policy.mjs`).
- The route reuses the exact staging target validation (`validateOwnerDeviceRotationTarget`: pinned staging environment, account, staging D1, production guard, pinned base URL, expected commit equal to deployed commit). Production or mismatch fails closed with 403 before any store call.
- It calls only `store.verifyDeviceToken(token, deviceId)` — a read-only `SELECT` with SHA-256 `timingSafeEqual`. It never calls `touchDevice`, `updateDeviceInfo`, pairing, nonce or security-event writes. Device `last_seen_at`, `device_json`, pairing, nonce and security-event state remain unchanged.
- Authentication failures (wrong token, unknown device, revoked device, invalid device ID shape, missing token) return one uniform HTTP 401 body, so arbitrary device-ID existence is not revealed. Malformed requests return HTTP 400. Storage errors return HTTP 503 with static text. No credential, hash, token or device ID is logged or returned; success returns only `{ ok: true, verified: true, deviceId }` with `Cache-Control: no-store`.
- Rate limiting is per client address (never keyed by device ID or credential), default 30 attempts per 60 seconds, with a bounded 4096-entry map that prunes expired buckets and fails closed (HTTP 429 with `Retry-After`) when live capacity is full.
- `AndroidDeviceBridge.verifyRotatedCredential()` now calls `POST /device/credential/verify` with only `{ deviceId: existingDeviceId }`, requires `ok: true`, `verified: true` and matching `deviceId`, and fails closed on any HTTP/network/parse error. It never reads or sends `deviceDetails()` and no longer calls the mutating heartbeat route. Normal heartbeat polling still uses `/device/heartbeat` with its existing metadata behavior.
- Local safeguards retained: existing paired device ID required and never written/removed; old ciphertext untouched until verification succeeds; snapshot re-check and process-wide `CREDENTIAL_STORE_LOCK` serialize import/store/clear; AES-GCM with existing non-exportable Keystore alias; `.commit()` plus restore on failure; masked password field, disabled selection/long-click/autofill, cleared input, `FLAG_SECURE`, credential-free messages/Toast, backup exclusions and `allowBackup=false`.
- Tests added: `M064-A01` (no device writes, uniform refusals, staging binding, malformed input, metadata unchanged), `M064-A02` (per-client rate limit, 429, bounded limiter fail-closed), `M064-A03` (Android static contract, read-only endpoint, heartbeat unchanged, backup/UI safeguards). Mission 063 static test `M063-A01` was updated to the new endpoint and read-only wording.

**Limitation:** no live phone import was performed because live operations and real credential rotation are not authorized. The new route is not deployed. On-device verification remains a separately approved step.

## 4. Files changed in source commit `d3f3318e`

- `ax-owner-device-rotation.mjs` — verify route constant and bounded rate limiter.
- `device-command-bridge.mjs` — read-only verification middleware/route with no device writes.
- `ax-route-policy.mjs` — route classification.
- `app/src/main/java/com/habitat/AndroidDeviceBridge.kt` — verify via read-only route, no heartbeat metadata.
- `app/src/main/java/com/habitat/MainActivity.kt` — read-only wording in import help/status.
- `d1-device-command-repository.mjs` — correct unproven REST batch atomicity comments.
- `migrations/0040_ax_owner_device_rotation.sql` — comment-only blocker notice; no schema change, not applied.
- `tests/mission-063-credential-rotation-hardening.test.mjs` — updated endpoint/read-only assertions and REST batch wording.
- `tests/mission-064-final-security-closeout.test.mjs` (new) — D1 adversarial evidence and Android verification tests.

## 5. Verification evidence

- Focused Missions 061–064 tests: **37/37 pass**, 0 fail, 0 cancelled, 0 skipped, 0 todo, exit 0.
- Route-policy tests: **8/8 pass**, exit 0.
- `npm run check`: exit 0.
- Full `npm test`: **3,495 tests, 3,495 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo** (97,174.840752 ms), exit 0.
- `npm run migrations:check`: **118 passed, 0 failed**, exit 0.
- `npm run migrations:rollback`: **100 passed, 0 failed**, exit 0.
- Workflow parity CLI (`node scripts/check-staging-d1-workflow-parity.mjs`): exit 0.
- `git diff --check`: exit 0.
- Source and records secret scans: 0 credential-pattern matches. Test fixtures only; no real credential used.
- Android CI push-triggered run **53240767875** on source commit `d3f3318e4baf9e281dc76de6496d7c4b5b629708` completed **success** (job `164875258618`, 2027-01-02T03:15:34Z→03:17:50Z): Java 17.0.21+2, Gradle 8.10.2, Android platform 35/build-tools 34.0.0, `:app:testDebugUnitTest` and `:app:assembleDebug`, 41 actionable tasks executed, `BUILD SUCCESSFUL in 1m 50s`. No APK artifact uploaded, no release built and no manual workflow dispatch. Local workspace still has no Android toolchain; Android verification ran in GitHub Actions.
- Links: [CI run 53240767875](https://github.com/kushxwookiex420/Habitat/actions/runs/53240767875), [source commit d3f3318e](https://github.com/kushxwookiex420/Habitat/commit/d3f3318e4baf9e281dc76de6496d7c4b5b629708), [Cloudflare D1 REST query reference](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/query), [D1Database.batch() transaction guarantee](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch), [D1 retry guidance](https://developers.cloudflare.com/d1/best-practices/retry-queries/#timeouts-aborts-and-idempotent-writes), [developer-platform issue #79](https://github.com/cloudflare/developer-platform/issues/79), [cloudflare-docs issue #35889](https://github.com/cloudflare/cloudflare-docs/issues/35889).

## 6. Migration status, remaining blockers and exact next action

- Migration `0040`: **not applied** to staging or production; schema is the Mission 063 proposal; only blocker comments changed. Staging migration readiness is **NOT_READY**.
- Remaining blocker: actual Cloudflare D1 REST batch atomicity for the coupled `habitat_paired_devices.token_hash` update and `habitat_ax_owner_device_rotation_nonces.outcome` transition is unproven. Under a partial REST batch commit, the device token changes while the nonce outcome stays `consumed` (M064-D02).
- Other gates remain: owner review; separate approval for any safe staging D1 transaction probe (isolated test table, no real credentials, backup/ownership, migration 0040 still unapplied) or a source redesign to avoid relying on unproven REST batch semantics; separate staging deployment/config and Android on-device verification; separate live rotation approval.
- **Exact next action:** owner decides whether to authorize a narrowly scoped live staging D1 transaction verification mission (isolated non-production test table, no real owner credential, no migration 0040 application) or a redesign using a guaranteed single-statement/trigger or Workers binding primitive. Until that evidence exists, do not apply migration `0040`, deploy, or rotate a real credential.
- **No live rotation occurred:** no credential generated, rotated, revoked or exposed; no migration applied; no deploy or merge; no GitHub variable or secret changed; no workflow dispatched (the Android run above was push-triggered by the source commit); no credential rotation endpoint called; no D1 write; no Galaxy reset/reinstall/clear/re-pair; no scheduler ack/tick/recovery; no Nexus/providers activation; no paid service or spend.
