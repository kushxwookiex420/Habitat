# Mission 063 — Credential rotation hardening and finish-line reconciliation

Date: 2027-01-02 UTC
Authorization: source code, tests, documentation and canonical records only.
Live operations: not authorized.
Result: **READY_FOR_FINAL_SECURITY_REVIEW** (source and Android CI complete; migration/deploy/live rotation remain separately gated).

## 1. Branch reconciliation and commits

- Repository: `kushxwookiex420/Habitat`.
- Isolated mission branch: `mission/ax-credential-rotation-hardening-063`, created from Mission 062 records commit `da2d2b18e1912ccef80e5a074502f82eb80dd1fc`.
- Verified Mission 061 commits `878aafcb652b3938509de51ca1c7d23ea02a9f0b` and `d7e245b9ae263f85951da4198dc7cca01cffa686`; verified Mission 062 source commit `0ffa59d6fa73207ba76536bed91c822af751b66c` and records commit `da2d2b18e1912ccef80e5a074502f82eb80dd1fc`. No history was rewritten; all existing mission commits are preserved.
- Reconciled `staging/integration` head `7be5332d5681221377422029eb9a53efb9032928` into the isolated branch at merge commit `e7624c0407716790cd4aca2afbe803820170e20a`. Merge base was `e3a27eaaa4a5886063b36a13a26bdbcb879f5f40`; staging was 1 ahead / branch 5 ahead before reconciliation. `git merge-tree` reported no conflicts, and the merge completed without conflict resolution or content loss.
- Source commit: `6a8d2a185a2f9deb8f2560a7d4b1998d42e92f8c` (12 files, +908/-101). After the merge, `staging/integration` is an ancestor of the mission branch.
- No merge, push, or change was made to `staging/integration`, `main`, or production.

## 2. Review findings and disposition

### 2.1 Android: shape-valid but wrong credential could replace the local credential

**Disposition: hardened and verified at source/JVM/CI build level; no live device import performed.**

- `AndroidDeviceBridge.importRotatedCredential()` now requires a verified candidate before any local write.
- `verifyRotatedCredential(candidate, existingDeviceId)` sends the candidate only to the exact pinned staging origin (`GatewayHeartbeatCredential.isStagingBaseUrl(BuildConfig.HABITAT_BASE_URL)`) using the existing authenticated `POST /device/heartbeat` device route. It requires HTTP success, `ok: true`, and a response `deviceId` equal to the existing paired ID. Any network, HTTP, format or server error fails closed to `false`.
- The existing encrypted credential is read only as ciphertext for snapshot/rollback; it is never decrypted, displayed, logged, copied or transmitted by the import path.
- An incorrect candidate fails verification before any `encrypted_token` write, so the existing ciphertext and pairing stay intact. A crash or cancellation before commit also leaves prefs unchanged. A failed synchronous commit restores the previous ciphertext (or restores absence if there was none).
- A single process-wide `CREDENTIAL_STORE_LOCK` serializes `importRotatedCredential`, `storeToken`, and `clearCredentials` across bridge instances. Import also re-checks the ciphertext snapshot under the lock before committing; a concurrent writer makes the second import fail without overwriting the winner. Keystore AES-GCM encryption still uses the existing non-exportable alias `habitat_ax_device_bridge_v1`.
- The existing device ID is required (`OwnerCredentialImport.existingDeviceId(prefs.getString("device_id", null))`) and is never created, changed, or removed by import. Masked input, disabled long-click/selection/autofill, clearing the field after submit, `FLAG_SECURE`, credential-free messages, and backup exclusions remain in place.
- **Remaining limitation:** no live phone import was executed because live operations and real credential rotation are not authorized. The verification path is implemented against the existing server authentication model and was compiled with the app and JVM test suite in GitHub Actions. A real on-device import must be included in the separate post-approval live verification.

### 2.2 Server: audit completion and durable rotation outcome

**Disposition: fixed in source and adversarial tests; migration 0040 remains a proposal and was not applied.**

- Migration `0040_ax_owner_device_rotation.sql` now adds an explicit `outcome` column with four states: `consumed`, `rotated_unaudited`, `audited`, and `audit_failed`. No credential material columns were added.
- `consumeRotationNonce` inserts `outcome = 'consumed'`. `rotateDeviceToken` performs the conditional device `token_hash` update and the nonce `outcome = 'rotated_unaudited'`/`rotated_at` transition in one D1 REST `batch` transaction; the outcome update also requires the new hash to be present on the same active device. Concurrent rotations/revocations still have one winner; the losing nonce stays `consumed` and needs a fresh proof.
- After replacement commits, the route records the `credential.rotation` security event. Only when the event is durably recorded **and** `markRotationAudited` transitions the nonce to `audited` does the route return the one-time credential. The response remains `Cache-Control: no-store` and is not logged or persisted.
- If security-event storage fails, the route returns HTTP 503 `rotation_audit_incomplete` with no credential, and best-effort marks `audit_failed` (if that mark also fails, the durable row remains `rotated_unaudited`). If final audit marking fails after the event, the route returns the same 503 with no credential and the row stays `rotated_unaudited`. In every case the old credential is already invalid, the nonce is spent, replay is refused, and no second credential is issued for that proof.
- Missing nonce/replacement/audit-completion methods refuse before any mutation. Error bodies and logs contain no token, hash, MAC, or private attestation key. The raw token exists only in memory and the single successful response.
- **Risk/assumption:** atomic replacement relies on the Cloudflare D1 REST `batch` body running statements in one SQLite transaction (documented D1 batch behavior). This was tested with a fake D1 transport, not against live D1; migration/deploy approval must verify it on staging.

## 3. Android CI verification

- Added `.github/workflows/android-unit-tests.yml`: push/pull-request only on app/Gradle/workflow paths, `permissions: contents: read`, no secrets, no release build, no APK upload, no manual dispatch. It pins `actions/checkout@11d5960a...`, `actions/setup-java@cf277c60...`, and `gradle/actions/setup-gradle@748248dd...`, uses Java 17, Gradle 8.10.2, Android platform 35, and build-tools 34.0.0, then runs `gradle :app:testDebugUnitTest :app:assembleDebug -PhabitatBaseUrl=<pinned staging>`.
- `.github/workflows/android-apk.yml` no longer triggers on push; it remains manual-dispatch only so source-only pushes do not build/upload APK artifacts or use release signing. It was not dispatched.
- Registered the new workflow as `non-staging`/`build` in `.github/staging-d1-workflow-policy.json`; workflow parity CLI exited 0.
- Push-triggered CI run `53237860628` on source commit `6a8d2a185a2f9deb8f2560a7d4b1998d42e92f8c` completed **success** (job `164865980295`, 2027-01-02T02:47:42Z→02:49:30Z). Logs show Java 17.0.21+2, Gradle 8.10.2, `:app:testDebugUnitTest`, `:app:assembleDebug`, 41 tasks executed, and `BUILD SUCCESSFUL in 1m 20s`. No artifact was uploaded and no release was created.

## 4. Files changed

Source commit `6a8d2a18`:

- `.github/workflows/android-unit-tests.yml` (new), `.github/workflows/android-apk.yml`, `.github/staging-d1-workflow-policy.json`
- `app/src/main/java/com/habitat/OwnerCredentialImport.kt`, `AndroidDeviceBridge.kt`, `MainActivity.kt`
- `app/src/test/java/com/habitat/OwnerCredentialImportTest.kt`
- `device-command-bridge.mjs`, `d1-device-command-repository.mjs`, `migrations/0040_ax_owner_device_rotation.sql`
- `tests/mission-062-owner-credential-rotation.test.mjs`, `tests/mission-063-credential-rotation-hardening.test.mjs` (new)

Documentation and canonical records are in the separate records commit: this document, `MISSION-035/MASTER-REGISTER.md`, `AX_CONTINUITY.md`, and `docs/MISSION_LEDGER.md`.

## 5. Verification evidence

- Focused `tests/mission-061-owner-credential-recovery.test.mjs` + `tests/mission-062-owner-credential-rotation.test.mjs` + `tests/mission-063-credential-rotation-hardening.test.mjs`: **28/28 pass**, 0 fail.
- `npm run check`: exit 0.
- Full `npm test`: **3,486 tests, 3,486 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo** (90,181 ms), exit 0.
- `npm run migrations:check`: **118 passed, 0 failed**, exit 0.
- `npm run migrations:rollback`: **100 passed, 0 failed**, exit 0.
- Route-policy, owner-attestation, security-event, migration, workflow policy and Android source tests are included in the full suite; workflow parity CLI exit 0.
- `git diff --check`: exit 0. Added-line secret scans (source commit and records): 0 matches. Test fixtures only; no real credential used.
- Android build and JVM unit tests ran in GitHub Actions and passed; local workspace has no `java`/`gradle`/`kotlinc`/Android SDK, so local Android execution was unavailable.

## 6. Boundaries, remaining approval gates and next action

**No live rotation occurred.** No real credential was generated, rotated, revoked, or exposed; no migration was applied; no deploy, merge, GitHub variable/secret change, workflow dispatch, endpoint call, D1 write, pairing/device identity change, scheduler acknowledgement/tick/recovery, Nexus activation, paid service or spend occurred. Migration `0040` remains unapplied and the new route is not deployed.

Remaining gates, all separate from Mission 063:

1. Owner final security review of source commit `6a8d2a185a2f9deb8f2560a7d4b1998d42e92f8c` and the records commit.
2. Separate approval to apply migration `0040` (now including `outcome`) to staging with backup and pinned-identity verification.
3. Separate approval to deploy and configure staging pins, owner device ID, service token, and owner attestation keys.
4. Separate approval for on-device verification/install and then a live rotation operation; do not reset, clear data, or re-pair the Galaxy.
5. Keep the manual `android-apk.yml` workflow undispached unless a separate APK build/distribution decision is approved.

**Exact next action:** owner performs final security review of the source and records commits; if accepted, approve migration `0040` on staging first, then staging deploy/config, then on-device verification and a separately approved live rotation. Stop before all live operations until each gate is approved.
