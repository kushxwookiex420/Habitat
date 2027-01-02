# Mission 062 — Owner credential rotation (source-only implementation)

Mission: `AX-NEXUS-M062-OWNER-CREDENTIAL-ROTATION`
Date: 2027-01-02 (UTC)
Authorization: source code, tests, documentation and canonical records only.
Live operations: not authorized. No credential was generated, rotated, revoked or exposed; no staging or production write, deploy, dispatch, acknowledgement, tick or recovery was performed.

## 1. Reconciliation

- Worktree: `MISSION-055/worktree`, branch `mission/ax-mobile-heartbeat-055`, base commit `d7e245b9ae263f85951da4198dc7cca01cffa686` (clean before Mission 062 edits).
- Verified Mission 061 commits: `878aafcb652b3938509de51ca1c7d23ea02a9f0b` (design and tests) and `d7e245b9ae263f85951da4198dc7cca01cffa686` (canonical records). Both exist in history; no mission history was rewritten.
- Staging target used for the pinned checks remains `https://habitat-staging-e3ie.onrender.com`, account `e43f2644d05e76ecbcf537d67480d607`, staging D1 `0fdf1ac9-65a3-4e83-8042-f3fa52282068`, production guard `3a906029-bc64-4e2a-b648-163e34a2d502`. No live service or D1 was contacted in Mission 062.

## 2. Security finding corrected from Mission 061

Mission 061's design test passed `deviceId` and `statementHash` to the owner attestation helper, but the helper's canonical payload ignored both fields. That meant a signature covered only `operation`, not the exact device or statement. Mission 062 adds optional binding fields to `attestationPayload`: existing callers keep their exact payload shape, while device rotation now signs and verifies `operation`, `deviceId` and `statementHash` cryptographically. `M062-C01` proves that a signature for one device or statement fails verification for another.

## 3. Implemented files

- `ax-owner-device-rotation.mjs` — pure staging target validation, device allowlist, rotation statement and attestation fields, service/operator decision helper.
- `device-command-bridge.mjs` — staging-only `POST /ax/command/device/:deviceId/rotate` route.
- `d1-device-command-repository.mjs` — durable nonce consume, conditional token replacement and completion marker; no credential material is returned.
- `migrations/0040_ax_owner_device_rotation.sql` — additive durable nonce/audit table; not applied anywhere.
- `ax-owner-attestation.mjs` — optional `deviceId`/`statementHash` cryptographic binding.
- `ax-route-policy.mjs` — owner-level classification for the rotation route with handler owner proof.
- `scripts/schema-contract.mjs`, `scripts/migration-rollback-check.mjs` — contract and rollback coverage for migration 0040.
- `app/src/main/java/com/habitat/OwnerCredentialImport.kt` — pure token-shape validation and credential-free status messages.
- `app/src/main/java/com/habitat/AndroidDeviceBridge.kt` — `importRotatedCredential()` using the existing non-exportable Keystore key, AES-GCM and atomic commit/restore.
- `app/src/main/java/com/habitat/MainActivity.kt` — masked, non-selectable, autofill-disabled owner import field in the pairing dialog, FLAG_SECURE and field clearing after submission.
- `app/src/test/java/com/habitat/OwnerCredentialImportTest.kt` — JVM unit test for validation and credential-free messages.
- `tests/mission-062-owner-credential-rotation.test.mjs` — adversarial and implementation tests.
- `tests/mission-061-owner-credential-recovery.test.mjs` — updated design-time "route absent" assertions to the implemented staging-gated route and refusal behavior.
- `tests/staging-migrate.test.mjs` — scope fixtures include migration 0040.

## 4. Server rotation design

Route: `POST /ax/command/device/:deviceId/rotate`.

Order of checks before any credential generation or token update:

1. Staging identity: `HABITAT_ENVIRONMENT=staging`, pinned account, pinned staging D1, pinned production guard when present, no production database, pinned base URLs when present, expected staging commit and deployed commit both full 40-hex and equal. Any mismatch returns 403 before storage access.
2. Service/operator credential: operator or Ax bridge bearer token (`x-habitat-service-token` also accepted). The Ax command token is not accepted. A service token alone is never enough.
3. Request shape: only `deviceId`, `statement`, `attestation`; path and body device IDs must match and be valid; device must be in the owner allowlist; statement must equal the canonical device-bound rotation statement.
4. Fresh owner attestation: active owner key only, short 2-minute TTL, HMAC over operation `owner.device.rotate`, exact device ID and statement hash; revoked/unknown key, invalid MAC, expired timestamp or replay are refused.
5. Paired device must exist, be active, and match the exact device ID.
6. Durable single-use nonce is inserted with `(key_id, nonce)` primary key before the token update. A conflict returns replay refusal. The nonce row stores only key ID, nonce, owner device ID, operation, statement hash, timing, rotation ID and completion marker; it contains no credential material.
7. Only after all checks and nonce consumption does the route generate a fresh 32-byte base64url token, hash it, and call the repository conditional update.
8. The repository reads the current hash internally and atomically updates `token_hash` only when the same device is active and the current hash still matches. Concurrent rotations or a concurrent revocation cannot both succeed. Only the target row changes; `created_at`, `last_seen_at`, `device_json` and `revoked_at` are preserved.
9. A successful rotation marks the nonce row complete and records a `credential.rotation` security event with actor `owner:<deviceId>`, target device ID, key ID, nonce fingerprint, rotation ID, timestamp and correlation ID. No raw token, token hash, MAC, attestation key or raw nonce appears in the event or logs. A missing audit store refuses before any mutation.
10. The raw token is returned exactly once in the authenticated response with `Cache-Control: no-store` and `Pragma: no-cache`. It is not logged, stored in audit, or returned in error bodies.

Failure behavior: an invalid request or failed nonce insertion produces no mutation. A failed conditional replacement keeps the old credential valid and spends the nonce; a retry needs a fresh signed statement. If the update commits and delivery is interrupted, the old credential is already invalid and no token is delivered; recovery requires a fresh signed rotation or the existing pairing flow. No production fallback exists.

## 5. Android secure import

The phone does not hold the owner attestation key and does not call the rotation endpoint. After the owner invokes the staging route through an approved channel, the owner pastes the one-time value into the masked owner-only field in the pairing dialog. `importRotatedCredential()`:

- accepts only 40–512 character base64url token shape via `OwnerCredentialImport.normalizeToken`;
- encrypts with the existing `AES/GCM/NoPadding` cipher and non-exportable Android Keystore alias `habitat_ax_device_bridge_v1`;
- commits only the `encrypted_token` SharedPreferences entry; it never changes `device_id`;
- restores the previous ciphertext if the synchronous commit fails; invalid input or Keystore failure leaves the existing credential untouched;
- never logs, displays, copies to the clipboard, notifies or transmits the credential.

The UI field uses password masking, disables long-click selection and autofill, clears after submission, and the dialog sets `FLAG_SECURE` to block screenshots. Backup exclusion and `allowBackup=false` remain unchanged.

## 6. Verification and limitations

- Focused Mission 062 tests, Mission 061 regression tests, schema contract, migrations, rollback, staging migration scope, route policy and owner-security tests were run; exact final counts are recorded in the canonical records after the full suite completes.
- `npm run check` and full `npm test` are run before commit; see canonical records for exact totals and exit codes.
- Android build and JVM unit tests were not executed in this workspace: no `java`, `gradle` or `kotlinc` toolchain is installed. The new Kotlin test is source-verified by the Node test suite only; CI must run `gradle :app:testDebugUnitTest` (or the existing Android workflow) before review approval.
- Migration `0040` is not applied to staging or production. The route is not deployed or invoked. No live credential was generated or rotated.

## 7. Remaining blockers and approval requirements

- Owner review of this source-only implementation.
- Separate approval to apply migration `0040` to staging through the reviewed migration runner, with backup and pinned identity verification.
- Separate approval to deploy the implementation to staging and configure the pinned staging URL, account, staging D1, production guard, `HABITAT_ENVIRONMENT=staging`, expected staging commit matching the deployment commit, `HABITAT_OWNER_DEVICE_ID` (masked existing owner device), `HABITAT_OPERATOR_TOKEN`/`HABITAT_AX_BRIDGE_TOKEN`, and the owner attestation key.
- Android build/unit-test verification and owner-approved installation/update path; no pairing reset or app data clear.
- Separate, explicitly approved live rotation operation after all checks above. Until then, do not substitute `HABITAT_AX_BRIDGE_TOKEN` for the owner credential, extract the phone credential, call the rotation route against staging or production, dispatch workflows, or acknowledge/tick the scheduler.
