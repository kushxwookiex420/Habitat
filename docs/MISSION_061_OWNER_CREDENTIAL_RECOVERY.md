# Mission 061 — Owner credential recovery (source-only investigation)

Mission: `AX-NEXUS-M060-OWNER-AUTH-READINESS` follow-up `AX-NEXUS-M061-OWNER-CREDENTIAL-RECOVERY`
Date: 2027-01-02 (UTC)
Verdict: **ROTATION_DESIGN_READY**

Staging target for design: `https://habitat-staging-e3ie.onrender.com`
Expected staging commit: `7be5332d5681221377422029eb9a53efb9032928`
Pinned staging identity: account `e43f2644d05e76ecbcf537d67480d607`, staging D1 `0fdf1ac9-65a3-4e83-8042-f3fa52282068`, production guard `3a906029-bc64-4e2a-b648-163e34a2d502`.
No credential was generated, rotated, revoked, or exposed. No live state, workflow, pairing, scheduler, or production state was changed.

## 1. Reconciliation

- Canonical records at start: `MISSION-035/MASTER-REGISTER.md`, `AX_CONTINUITY.md`, and `docs/MISSION_LEDGER.md` on `mission/ax-mobile-heartbeat-055` at `a2f2a9e89e4892af7c4c0f0b32f54af6f75e5680` (Mission 059 records).
- Merged commit: PR #369 merge commit and `staging/integration` head `7be5332d5681221377422029eb9a53efb9032928` (PR head `e3a27eaaa4a5886063b36a13a26bdbcb879f5f40`). The mission branch is records-only ahead and has no application diff beyond that merge.
- Mission 059 evidence: acknowledgement-only preflight stopped with `NOT_READY`; no acknowledgement was sent. Required config missing: `HABITAT_EXPECTED_STAGING_COMMIT` was stale `d0bdc94b…`; `HABITAT_OWNER_DEVICE_ID` absent; `HABITAT_OWNER_DEVICE_TOKEN` and owner attestation secret(s) absent. `HABITAT_AX_BRIDGE_TOKEN`, `HABITAT_AX_COMMAND_TOKEN`, `HABITAT_D1_API_TOKEN` present.
- Mission 060 evidence: read-only checklist confirmed the sole active paired device ID is `android-b01dcf…cb70` (masked; model SM-S948U1, one non-revoked row), the deployed staging commit is `7be5332d…`, the ack-only workflow at the merge commit has all four pinned identity constants and no tick path, and the same variables/secrets remain missing. Mission 060 evidence lives under workspace `MISSION-060/` and does not modify canonical records.
- Current repository state examined: server device repository and routes (`d1-device-command-repository.mjs`, `device-command-bridge.mjs`, `ax-owner-authority.mjs`, `command-auth.mjs`, `home-bridge-console.mjs`), Android bridge (`app/src/main/java/com/habitat/AndroidDeviceBridge.kt`, `MainActivity.kt`, backup rules), and existing tests.

## 2. Device-token lifecycle trace

### Generation and delivery
- Pairing code: generated server-side as 16 random bytes base64url in `POST /ax/device/pairings` (requires Ax bridge token) and `POST /bridge/console/pairing` (requires operator session or Ax bridge token). Only `SHA-256(code)` is stored in `habitat_device_pairings.code_hash` with a short TTL and single-use consumption.
- Device token: generated only inside `POST /device/pair`, function `issueToken`, as `randomBytes(32).toString("base64url")` (32 random bytes, base64url). It is returned once in that exchange response as `token`, `deviceToken`, and `device.token`/`device.deviceToken` aliases. The server stores only `SHA-256(deviceToken)` in `habitat_paired_devices.token_hash` via `registerDevice`.
- There is no route that returns an existing raw device token. `GET /ax/device/devices` and the console phone registry return metadata only (`deviceId`, timestamps, `deviceInfo`, revoked flag). `latestPairing` omits the code hash; `listDevices` omits the token hash.
- The same consumed pairing code, replayed by the same `deviceId` before expiry, triggers lost-response recovery (`recovered: true`) and rotates the token hash (old token invalidated). A replay by another device is refused (`pairing_used_other_device`); expired or unknown codes are refused.

### Android storage
- `AndroidDeviceBridge.pair()` posts `deviceId` and `code` to `/device/pair`, reads `response.device.token`, and calls private `storeToken()`.
- `storeToken()` encrypts with AES-GCM (`AES/GCM/NoPadding`) using a key in Android Keystore alias `habitat_ax_device_bridge_v1`; it stores `iv + ciphertext`, base64-encoded, in app-private SharedPreferences `habitat_ax_device_bridge` key `encrypted_token`.
- `readToken()` decrypts only through the Keystore key. There is no export, share, copy, log, or UI path for this value. `authHeaders()` exposes it only to in-process HTTP clients.
- Backups exclude `habitat_ax_device_bridge.xml` in both backup rule files, and `AndroidManifest.xml` sets `android:allowBackup="false"`. The bridge token is not present in the Android source.
- `clearCredentials()` removes only local `encrypted_token` and stops local polling; it does not change server pairing. `HABITAT_OWNER_DEVICE_TOKEN` is therefore unrecoverable from the phone without unsupported extraction (root/modified app/debug dump), which would itself be credential disclosure and is refused.

### Server authentication
- `verifyDeviceToken(token, deviceId)` selects `token_hash` where `device_id = ? AND revoked_at IS NULL`, hashes the supplied token with SHA-256, and compares with `timingSafeEqual`. Missing/revoked device or wrong token is false.
- `requireDevice` requires a valid device ID and bearer token; failure is 401. `createOwnerAuthority` reads `x-owner-device-id` and `x-owner-device-token`, verifies the device hash, then requires the device ID in `HABITAT_OWNER_DEVICE_ID`/`HABITAT_OWNER_DEVICE_IDS`; wrong token/device is 401, valid non-owner device is 403, missing configurability is 503. A service/bridge bearer token cannot satisfy this owner proof.
- Revocation (`POST /ax/device/:deviceId/revoke`, requires Ax bridge token) sets `revoked_at`, consumes open pairings for that device, and cancels queued/claimed commands. Replacement/re-pair uses `registerDevice` `ON CONFLICT(device_id)` to replace `token_hash`, reset timestamps/device info, and clear `revoked_at`; the old token stops working. Pairing identity is the same `device_id`; no new device row is created.
- Supported interfaces found: `/device/pair` one-time exchange and same-device lost-response recovery; console pairing-code minting (`/bridge/console/pairing`, `/ax/device/pairings`); device list; revoke. Console login accepts operator token or existing paired device ID+token. None recovers or reveals an existing raw token.

## 3. Credential separation

`HABITAT_OWNER_DEVICE_TOKEN` is the per-device random token issued once by `/device/pair`, stored as a hash server-side and encrypted on the phone. `HABITAT_AX_BRIDGE_TOKEN` is a server-side shared service secret in the process environment, accepted by `requireAx`/bridge guards and used to mint pairing codes. The two are distinct and not interchangeable: the pairing exchange never accepts or returns the bridge token; the bridge token cannot satisfy `createOwnerAuthority` or `verifyDeviceToken`; no bridge token exists in the APK. The ack-only workflow uses the bridge token for transport authentication and separately requires owner device ID/token headers plus owner attestation. Never substitute one for the other.

## 4. Recovery conclusion

The existing paired owner credential is **not safely recoverable**. The server cannot reconstruct it from the SHA-256 hash. The phone cannot export it from the non-exportable Android Keystore under `allowBackup=false`. There is no owner-only raw-token reveal/recovery endpoint, and log or network capture is neither supported nor acceptable. The existing pairing can remain intact for the phone, but it cannot populate GitHub Actions secret `HABITAT_OWNER_DEVICE_TOKEN` without unsafe extraction. A secure rotation is required.

## 5. Minimal-diff rotation design (not implemented; separate approval required)

Goal: rotate the owner device credential for the exact paired device while keeping the same pairing identity, staging-only, with one-time delivery and durable audit. No route, migration, or Android change is implemented in Mission 061.

1. **Staging-only surface.** Add one route, e.g. `POST /ax/command/device/:deviceId/rotate`, mounted only when the process proves pinned staging identity (`https://habitat-staging-e3ie.onrender.com`, account `e43f…d607`, staging D1 `0fdf…2068`, production guard `3a90…d502`, expected staging commit). Reuse the ack-only workflow's exact staging pin and production-refusal checks; refuse non-staging, wildcard, or production targets before any read/write. Use the existing shared D1 repository; no production access.
2. **Fresh owner authentication.** Require an owner attestation (`ax-owner-attestation` active key, `owner-1`, HMAC over `operation=owner.device.rotate`, exact `deviceId`, `issuedAt`, single-use `nonce`, and statement hash) with a short TTL, plus a valid owner/operator service session. A bridge token alone is never enough. Reject expired timestamps, unknown/revoked keys, invalid MAC, or missing attestation. Owner identity must be in the owner allowlist or an explicitly owner-bound session.
3. **Explicit device binding.** `deviceId` in path, body, and signed statement must be identical and match exactly one existing active `habitat_paired_devices` row. Reject unknown, revoked, or mismatched devices; reject wildcard `*`; do not create or rename a device. Rotation updates only that row's `token_hash` (keep `created_at`, `last_seen_at`, `device_json`, and `revoked_at` unchanged) so pairing identity remains intact and other devices are untouched.
4. **One-time credential delivery.** Generate 32 random bytes base64url server-side; store only SHA-256 hash; atomically replace the old hash for that exact device (conditional update with the current hash as concurrency guard, single winner). Return the raw token exactly once in the authenticated response with `Cache-Control: no-store` and `Pragma: no-cache`; never log, audit, or store the raw token/hash/MAC. Old token must fail immediately; any second request needs a fresh nonce/attestation and rotates again. Owner stores the delivered token in GitHub Actions secret `HABITAT_OWNER_DEVICE_TOKEN` through secure settings and imports it into the phone through a minimal owner-only password field that calls the existing `storeToken()` Keystore path (no display/log; no pairing reset).
5. **Replay protection.** Add a durable single-use rotation nonce table (additive migration, e.g. `0040_owner_device_rotation_nonces.sql`; separate approval) or extend an existing durable nonce store with the new operation, unique on `(key_id, nonce)` and operation, consumed atomically before/with the token update. Reject duplicate nonce, expired statement, replay of an old request, and concurrent double rotation. Existing pairing-code single-use/expiry remains for phone pairing; same-device lost-response recovery is not reused as an owner rotation primitive.
6. **Audit evidence.** Record a durable security/control event (`credential.rotation`/`device.pairing`, allowed category already present) with actor `owner:<deviceId>`, target device ID, key ID, nonce fingerprint, timestamp, outcome, and request correlation ID. Never include raw token, hash, MAC, or private material. The event is readable through existing audit surfaces.
7. **Failure behavior and rollback.** Fail closed before any mutation on identity, auth, nonce, or binding mismatch. If the atomic update fails, keep the old token and return an explicit refusal with no token. If delivery is lost after update, old token is already invalid; recovery is a new owner-authorized rotation with fresh nonce, or a fresh pairing code using the existing pairing flow. No auto-deploy, no production fallback, $0 spend.

Minimal future diff likely touches: `device-command-bridge.mjs` (staging-gated route), `d1-device-command-repository.mjs` (atomic token replacement + nonce/audit method), one additive migration only if approved, `AndroidDeviceBridge.kt`/`MainActivity.kt` (owner-only import field using existing `storeToken`), and tests. Not implemented now.

## 6. Adversarial tests added

`tests/mission-061-owner-credential-recovery.test.mjs` proves against real modules/routes:
- Unauthorized rotation surface: pairing-code minting, revoke, and console pairing refuse missing/wrong/device-token credentials; no rotation route exists yet; bridge/command token cannot satisfy owner authority.
- Replay: cross-device pairing-code replay refused, expired code refused, owner attestation replay refused, old token invalid after replacement; same-device lost-response reissue is bounded and replaces the old token.
- Wrong device: code bound to one device cannot pair another; token cannot authenticate as another device; owner authority rejects mismatched device ID and non-owner device.
- Credential disclosure: inventory/console metadata excludes raw token/hash/code; error responses and captured logs omit token/hash; Android source shows Keystore encryption, backup exclusion, no export/log; design contract asserts one-time delivery/no-store/no logging and distinct credentials.
- Recovery impossibility/static evidence and rotation design requirements are checked from source and this document.

## 7. Risks and unresolved items

- GitHub repository variable/secret configuration remains incomplete from Missions 059/060: expected commit variable stale, `HABITAT_OWNER_DEVICE_ID` absent, `HABITAT_OWNER_DEVICE_TOKEN` and owner attestation secret(s) absent. Mission 061 does not modify them.
- Current `/device/pair` has no `Cache-Control: no-store` header on its one-time token response; the new rotation design requires it. Do not reuse `/device/pair` as the owner rotation endpoint without fixing headers/attestation.
- Same-device consumed pairing code can reissue within the original TTL (lost-response recovery). This is bounded by code secrecy, TTL, and device binding, but the rotation design must use fresh owner attestation and durable nonces instead.
- The rotation design adds a durable nonce migration; that migration and route need separate owner approval and staging-only verification. None is applied or implemented here.
- No live or Android device tests were run; source-only and unit tests only. No credentials, hashes, MACs, or private material appear in this document or tests.

## 8. Smallest next action

Owner reviews this recovery conclusion and approves a separate staging-only rotation implementation mission (server route + durable nonce/audit migration + minimal Android import path + adversarial tests). Until then, do not substitute `HABITAT_AX_BRIDGE_TOKEN` for the owner credential, do not extract credentials from the phone, do not reset pairing, and do not dispatch any workflow or acknowledge the scheduler.
