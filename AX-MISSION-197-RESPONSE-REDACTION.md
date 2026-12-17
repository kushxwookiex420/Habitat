# AX / HABITAT — MISSION 197 RESPONSE REDACTION

## Scope

M196-NEW-06: return only the documented safe approval projection; exclude MACs, raw signatures, private statements, nonce secrets, and authorization internals from responses, readback, errors, and logs.

## Implementation

- `command-routes.mjs`:
  - `safeApprovalView` whitelists approval identity, task binding, status, decision, actor, timestamps, reason, action/target, expiry, and public parameter fingerprint.
  - Public event projection recursively removes `signed`, `mac`, `statement`, `rejectStatement`, `nonce`, `signature`, and internal authorization fields.
  - Approve/revoke responses use `missionView` and safe uncertain fields.
  - Error diagnostics use `redactDiagnostic` before logging.
- `ax-gateway.mjs`:
  - `safeGatewayApproval` redacts mission readback and decision responses.
  - Mission/status/submission/recover responses use safe projections.
- `openapi/ax-gateway.json` and `docs/HABITAT_AUTHORIZATION_API.md` document the safe response shape and delivery lifecycle fields.

## Test evidence

`M197-NEW-06` tests in `tests/mission-197-approval-recovery.test.mjs` inject secret MAC, statement, nonce, signature, fingerprint, params, and key values into mission/approval/event/error data and assert they never appear in command readback, approve, revoke, error responses, captured logs, gateway readback, or gateway decision responses. Focused suite exit 0, 107/107 pass; gateway OpenAPI test exit 0, 4/4 pass.
