# AX / HABITAT — MISSION 197 OWNER VERIFIER WIRING

## Scope

M196-NEW-02: pass the real owner-verification dependency through every legitimate production composition path and fail closed when it is missing or invalid.

## Composition paths

- `server.mjs` builds/validates the owner verifier and passes it to the workforce runtime.
- `ax-workforce-runtime.mjs` passes `ownerVerifier` to `createMissionService` and exposes `ownerVerifierConfigured`.
- `mission-runtime.mjs` (`createMissionService`) validates the verifier and passes it to the mission engine.
- `ax-mission-runtime.mjs` (`createMissionRuntime`) validates the verifier, passes it to the fallback engine, and refuses an attached service whose status reports `ownerVerifierConfigured: false` when the runtime has a verifier (`owner_verifier_not_wired`).
- `ax-mission-engine.mjs` uses the verifier for approve/reject decisions and execution checks.

## Startup validation

`validateOwnerVerifier` in `ax-owner-attestation.mjs` requires an object exposing `verify`. `validateMissionOwnerVerifierConfiguration`:

- rejects an invalid verifier even when mission/workforce flags are off;
- requires a valid verifier when `HABITAT_MISSIONS_ENABLED=true` or `HABITAT_WORKFORCE_ENABLED=true`;
- allows a missing verifier when both flags are off, while reporting `configured: false`.

`server.mjs` exits with `AX_STARTUP_OWNER_VERIFIER_INVALID` before listening when startup validation fails. Runtime status reports `ownerVerifierConfigured`.

## Fail-closed behavior

- Valid owner approvals work through the actual composed workforce runtime service.
- Invalid MAC, missing attestation, expired approval/attestation, and replayed attestation fail closed.
- A replayed attestation on a still-pending mission is refused with `owner_attestation_replayed`; same-operation recovery after a real restart uses a fresh verifier instance with an empty in-process replay cache and resolves from durable evidence.
- Fallback runtimes without a verifier return `owner_attestation_not_configured`.
- Attached services with a missing verifier are refused as `owner_verifier_not_wired`.
- No permissive verifier is substituted; no secrets or signature material are logged.

## Test evidence

`M197-NEW-02` in `tests/mission-197-approval-recovery.test.mjs` exercises the real `createWorkforceRuntime` composition with SQLite-backed repositories, plus `createMissionRuntime` fallback and mismatch paths, and `createMissionService` invalid-verifier rejection. Focused suite exit 0, 107/107 pass; gateway/owner/workforce focused batch exit 0, 109/109 pass.
