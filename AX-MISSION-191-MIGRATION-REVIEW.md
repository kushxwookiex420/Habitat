# AX Mission 191 — Migration Review

## Availability and ordering

- Baseline migration tail at PR #323 was `0041_ax_task_recoveries.sql`; migration discovery is lexical and contiguous 0001–0041.
- Next available number was verified **0042**. New migration: `migrations/0042_ax_mission_transition_security.sql`.
- No existing migration file was edited or renumbered. PR #323/#321/#322 migrations remain unchanged.
- `scripts/migration-check.mjs` and `scripts/migration-rollback-check.mjs` discover the file automatically and were extended with explicit 0042 checks.

## Migration content and safety

- Additive only: one new table `habitat_ax_mission_transitions`, one index, six triggers on `habitat_ax_missions` / `habitat_ax_mission_transitions`.
- Does not rewrite existing mission rows, events, deliveries, approvals or nonces.
- Rollback documented in migration header: drop triggers/index/table in dependency-safe order; existing mission data unaffected. A rollback removes database transition enforcement and audit authorization rows but does not change mission status.
- Uses SQLite/D1-compatible DDL/DML: `CREATE TABLE/INDEX/TRIGGER IF NOT EXISTS`, `CHECK`, `BEFORE/AFTER UPDATE`, `RAISE(ABORT, ...)`, `json_valid`, `json_extract`, `SELECT` inserts.
- Trigger enforcement details and known limitations are in `AX-MISSION-191-DATABASE-ENFORCEMENT.md`.

## Staging migration runner compatibility

`scripts/staging-migrate.mjs` exact-scope allowlist was updated so 0042 is part of the approved tail from 0034–0042 and has its own 0042-only scope, with `MIGRATION_CREATES` (new table/index), `MIGRATION_REQUIRES` (missions/mission_events), and expected schema table/index lists updated. `tests/staging-migrate.test.mjs` was updated for the new migration count and passes as part of full `npm test`. No remote migration was run.

## Verification evidence

| Check | Result | Log |
|---|---|---|
| `node scripts/migration-check.mjs` | 142/142 checks passed, exit 0 | `m191-evidence/m191-migcheck2.txt` |
| `node scripts/migration-rollback-check.mjs` | 107/107 checks passed, exit 0; `droppedMissionTransitionTables: 1` | `m191-evidence/m191-migrollback2.txt` |
| Clean archive migration preflight | 142/142 passed, exit 0 | `m191-evidence/clean-migcheck.json` |
| Clean archive rollback | 107/107 passed, exit 0 | `m191-evidence/clean-migrollback.json` |
| `tests/migrations-integrity.test.mjs` | pass in full `npm test` | `m191-evidence/m191-npmtest3.txt` |
| `tests/staging-migrate.test.mjs` | pass in full `npm test` | `m191-evidence/m191-npmtest3.txt` |
| `npm run openapi:check` | `openapi_current`, 83 paths | `m191-evidence/m191-openapi.txt` |
| Clean archive OpenAPI | `openapi_current`, 83 paths | `m191-evidence/clean-openapi.txt` |

## Compatibility and limitations

- Migration 0042 assumes the baseline legacy mission tables `habitat_ax_missions` and `habitat_ax_mission_events` exist (migration 0011); `MIGRATION_REQUIRES` encodes that dependency.
- Application repository `initialize()` still creates only the legacy three-table schema for isolated legacy tests. It detects 0042 lazily; legacy schemas keep application policy/CAS but do not gain atomic trigger/event enforcement until 0042 is applied.
- Remote Cloudflare D1 application is **not verified** and was not performed. Local behavior uses `node:sqlite` (D1-compatible SQL), matching prior mission verification boundaries.
- SQLite triggers cannot authenticate callers or verify owner signatures; a SQL principal able to write both ledger and mission tables can forge authorization. Application owner attestation remains the authentication boundary.

## Migration review verdict

**PASS locally for merge-readiness review; remote D1/staging migration NOT EXECUTED and UNVERIFIED.** Mission 192 should independently verify migration DDL/trigger behavior on the actual schema before any remote migration decision.
