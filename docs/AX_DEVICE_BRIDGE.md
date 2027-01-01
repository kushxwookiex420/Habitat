# AX Device Bridge — Phase 1

## Purpose

Create a secure, phone-initiated command channel so Habitat can receive a small set of approved tasks from an authenticated Ax client and return results. The phone polls outbound over HTTPS; no inbound phone port, public tunnel, root access, or unrestricted shell is required.

## Current phase

This branch adds a D1-backed command queue, one-time device pairing, per-device revocable credentials, and an Android foreground polling agent. Ax can create a high-entropy pairing code that expires after 10 minutes and can be used once; an optional server-seeded bootstrap code supports the first phone pairing without placing the Ax credential on the phone. The phone exchanges it for a per-device bearer token; D1 stores only the token hash, and Android encrypts the raw token with an Android Keystore AES-GCM key. The Android agent supports only the read-only `device.status` command and polls outbound over HTTPS every 20 seconds only while Habitat is foregrounded. This remains a development integration: backend secrets/configuration, an Ax/MCP connector, and a real Galaxy round trip are still outstanding.

## Security model

- `HABITAT_AX_BRIDGE_TOKEN` authenticates the trusted Ax/MCP caller and remains server-side.
- `HABITAT_OPERATOR_TOKEN` authenticates the Control Center operator and is deliberately separate from the bridge credential. When it is unset the console falls back to `HABITAT_AX_BRIDGE_TOKEN`, which keeps older deployments working but shares one secret across two surfaces. Set both in Render → Environment (or Secrets) and never in the repository.
- Each paired Android device receives its own random 256-bit bearer token. D1 stores only its SHA-256 digest; Android stores the raw token encrypted with Android Keystore.
- Pairing codes are high-entropy, single-use, expire after 10 minutes, and are stored only as SHA-256 digests. The initial bootstrap code is supplied as a server-side hash plus expiry and bound to the first device that redeems it.
- Device revocation invalidates the device token and any outstanding pairing codes for that device.
- HTTPS only. Phone polls outbound; no open port on Android.
- Foreground polling is 20 seconds; background check-ins use Android JobScheduler at a 15-minute interval and may be deferred by the OS.
- Commands are allowlisted. Arbitrary shell, file access, app interaction, accessibility gestures, purchases, messages, and publishing are excluded.
- Every command is scoped to one registered device, expires after five minutes, and records a structured result.
- Successful phone polls update a durable last-seen timestamp. Every 60 seconds the phone also reports a small allowlisted diagnostic snapshot (model, Android version, app version, battery percentage, charging, and interactive state); no location, contacts, messages, or screen contents are collected.
- D1 is mandatory for command storage. If D1 is unavailable, the bridge fails closed instead of silently using process memory.
- Public publishing, purchases, destructive changes, and permission changes remain user-approval gated.

## Where the one-time code comes from

The Bridge app never generates the code; it only redeems one. The code is always minted by the
Habitat backend and handed to the owner:

1. Open the Command Center at `https://<habitat-host>/bridge/console` and sign in with the operator
   token.
2. PHONE tab → PAIR PHONE → **GENERATE PAIRING CODE**. Optionally type the phone's device ID (shown
   in the Bridge dialog) to bind the code to that phone; otherwise it binds to the first phone that
   redeems it.
3. Paste the code into the Bridge app → LINK. The code is single use, expires after 10 minutes, and
   is shown once. The console then reports the registered phone ID, its pairing time, and its last
   authenticated check-in.

Without a generator in the console the owner has no way to obtain the code the Bridge asks for, so
that panel is part of the pairing contract, not an optional convenience.

## API

Operator/Control Center side (operator token or HttpOnly session):
- `POST /bridge/console/pairing` with optional `deviceId` — mint a one-time pairing code for the owner.
- `GET /bridge/console/dashboard` — relay state plus `devices`: link state (`UNPAIRED`/`LINKED`/`LIVE`),
  the registered phone, pairing time and last authenticated check-in. No token, hash or code is returned.

Ax/MCP side (Ax bearer token):
- `POST /ax/device/pairings` with `deviceId` — issue a one-time pairing code.
- `POST /ax/device/commands` — enqueue an allowlisted command for a paired device.
- `GET /ax/device/commands/:id` — read its status and result.
- `POST /ax/device/:deviceId/revoke` — revoke one device credential and outstanding pairing codes.
- `GET /ax/device/devices` — list paired devices, their last authenticated check-in, and allowlisted diagnostic snapshot.
- `POST /device/heartbeat` — update the authenticated device's bounded diagnostic snapshot.

Android side:
- `POST /device/pair` with `deviceId` and one-time `code` — exchange pairing code for a per-device token.
- `POST /device/gateway-client` with the paired-device bearer token — register the phone-generated gateway client hash only, with fixed label `chatgpt-heartbeat-readonly` and sole scope `status:read` (Mission 055 staging-only route).
- `POST /device/gateway-client/revoke` with the paired-device bearer token — revoke the fixed-label gateway client on the server (Mission 055 staging-only route).
- `GET /device/commands/next?deviceId=...` with the device bearer token — claim one pending command.
- `POST /device/commands/:id/result` with the device bearer token — return a bounded structured result.

## Phone-owned heartbeat client (Mission 055, source only)

The Android Bridge can generate its own separate gateway credential in memory: client ID, random
secret, and the `axg_<clientId>_<secret>` token expected by the gateway. It encrypts the raw token in
a separate SharedPreferences file (`habitat_ax_gateway_bridge`) with a separate Keystore AES-GCM key
alias (`habitat_ax_gateway_bridge_v1`), never in the paired-device prefs/alias. Backup is disabled and
both credential files are explicitly excluded. Keystore/encryption/decryption failures fail closed and
never erase or replace the paired-device credential.

Registration uses the existing paired-device authentication and sends only client ID, SHA-256 token
hash, fixed label `chatgpt-heartbeat-readonly`, and fixed scope `status:read`. Ownership is bound to
the authenticated paired-device identity: the client ID is derived from that identity and the token
hash, registration and revocation verify the derived owner, and another paired device cannot claim
the fixed label, replay idempotent success, revoke, or replace the owner's client. The staging-only
server route verifies the staging identity pin before any write, refuses production, rejects arbitrary
labels/scopes/malformed values, stores only the hash, is idempotent/conflict-safe, returns metadata
only, and audits without recording the secret or hash. It does not weaken existing gateway auth.

The phone retrieves events with `GET /ax/v1/heartbeat` using only
`Authorization: Bearer <gateway token>`; it enforces the staging host, uses bounded timeouts/retries,
parses only safe fields, never logs raw bodies or tokens, never calls heartbeat ack, never requests
`events:write`, never falls back to the paired-device token, and stops on HTTP 401/403.

Owner controls in the Bridge app: Connect heartbeat, show secret-free status, Disconnect local-only,
and Replace/server revoke. Local Disconnect clears only the gateway credential and stops its polling.
Server-side revocation is separate: it invalidates the client in the gateway database and requires
the Replace/server-revoke action; local deletion alone does not revoke a server credential.

## Remaining integration steps

1. Configure the Ax bridge secret and, for first-time setup, a short-lived bootstrap-code hash plus expiry in the intended Render service without exposing the Ax credential; verify existing D1 credentials and runtime deployment.
2. Implement or connect a supported authenticated Ax/MCP connector that can create pairing codes, queue commands, and poll results. This ChatGPT conversation cannot call an arbitrary private phone URL directly.
3. Add rate limiting and operational audit visibility for pairing and command routes.
4. Expand read-only diagnostics beyond model/OS identification, then add separately permission-gated and user-approved phone actions.
5. Run backend tests for pairing replay, expiry, token hashing, device scoping, revocation, command expiry, duplicate claims and result ownership; then verify a real round trip on the Galaxy S26 Ultra.

## Verification

Run `npm test` and `npm run check`; then deploy to a staging service first. Test unauthorized requests, command allowlisting, device scoping, expiry, duplicate claims, and result ownership before production rollout. Mission 055 adds `tests/mission-055-heartbeat-client.test.mjs`, `tests/mission-055-android-heartbeat.test.mjs`, and JVM tests in `app/src/test/java/com/habitat/GatewayHeartbeatCredentialTest.kt`; Android CI runs the JVM tests before building a staging-pinned debug APK.
