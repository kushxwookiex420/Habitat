# Mission 093 — recovery remediation

This file maps the Mission 092 audit findings to the hardened implementation. It records local
changes only. No migration, deployment, credential action or live recovery occurred.

## Finding map

| Mission 092 finding | Status | Evidence |
|---|---|---|
| High: mission status not rechecked at task CAS | FIXED | Final CAS includes `EXISTS` on `habitat_ax_missions` with the three allowed statuses. Tests `RCV-29`, `ROUTE-10` cancel the mission during CI and prove the task stays `blocked`. |
| Approval expiry bypassed on pending path | FIXED | Expiry is checked in `reconcilePending`, in `execute` via the ledger predicate, and in the final CAS. Tests `RCV-19`, `RCV-30`, `RCV-31`. |
| Empty or incomplete CI runs accepted | FIXED | `strictSnapshot` refuses empty arrays, missing ids, wrong commit, non-terminal, non-success, duplicate, malformed and missing required workflows. Tests `RCV-32`, `RCV-33`, `ROUTE-11`. |
| Ledger `approved → applied` without task CAS | FIXED | `finalize` requires `status = 'pending'`. Test `RCV-38` proves an approved row is refused. |
| CAS-zero path ignored finalize result | FIXED | CAS-zero reconciliation checks `finalize` and never reports `applied` on failure. Test `RCV-34`. |
| Evidence shape differs on replay | FIXED | Both normal and replay paths store the same recovery evidence object, including `priorEvidence`, `priorEvidenceText`, `runs` and `recovery`. Tests `RCV-18`, `RCV-23`, `RCV-35`, `SCHEMA-02`, `SCHEMA-04`. |
| Existing task evidence overwritten | FIXED | Mission 095: prior `last_error` is kept byte-for-byte in `priorEvidenceText` and parsed in `priorEvidence`. Test `RCV-35`, `SCHEMA-02`. |
| Nonexistent `evidence` column selected and written | FIXED IN 095 | The real task column is `last_error` (migration 0025); `readTask` exposes it as `task.evidence`. Tests `SCHEMA-01`, `SCHEMA-02`. |
| Final CAS did not bind mission, kind and directive | FIXED IN 095 | The task CAS now requires the exact `mission_id`, `kind` and `directive`. Test `SCHEMA-03`. |
| Duplicate OpenAPI path parameters | FIXED IN 095 | Recovery routes declare one `id` path parameter; the generator and tests reject duplicates. Test in `ax-gateway-openapi.test.mjs`. |
| Rollback harness left the recovery migration behind (0036 historically, now 0041) | FIXED IN 095 | The harness drops and recreates the recovery ledger. Direct run: 85/85 checks, exit 0. |
| Replay leaks details to a different owner key | FIXED | Key binding is checked before any applied result. Test `RCV-36`. |
| Nonce-store or database failure produced 500 | FIXED | The verifier catches nonce-store failures and returns `owner_attestation_replay_unavailable` (503). Both recovery routes turn any storage exception into a generic 503 `recovery_ledger_unavailable`. Test `RCV-37`; the database catch is inspected, not exercised by a fault-injection test. |
| OpenAPI missing both routes | FIXED | Both paths are in `OPENAPI` and the regenerated `openapi/ax-gateway.json`. |
| Weak `RCV-22` | FIXED | The test now compares the mission record byte-for-byte before and after recovery. |
| Device identity absent | DEFERRED — OWNER DECISION | No trustworthy device identity exists in the HMAC scheme. The docs state key identity is not device identity. No identity was invented. |
| Recovery client has no expiry | DEFERRED — OWNER DECISION | Provisioning is unchanged. A mandatory expiry policy needs owner approval. |
| Residual CI race after the second snapshot | DOCUMENTED LIMITATION | The final CAS adds mission, ledger, expiry and active-work checks. A run appearing after the second snapshot is still outside the decision; this is recorded and not claimed as atomic. |

## Verification constraints

- Tests use `node:sqlite`, not live D1.
- Route tests use the pre-existing `node_modules` from `wt-083`. No package was installed and no
  network access was used.
- D1 `RETURNING` shape, `CHECK` enforcement, unique-error text and concurrent HTTP writer behavior
  still need an isolated D1 test database before live use.
