# AX Mission 191 — Database Enforcement

Migration: `migrations/0042_ax_mission_transition_security.sql`  
Environment verified locally: `node:sqlite`, D1-compatible SQL. Remote D1 trigger behavior is unverified because no remote database was touched.

## Objects added

### Transition authorization ledger

`habitat_ax_mission_transitions` stores one row per authorized transition attempt:

- `transition_id` primary key, `mission_id`
- `from_status`, `to_status` with canonical-status CHECK constraints
- `expected_version` integer >= 1, `next_version` integer = expected_version + 1
- `transition_type` in `execute`, `external_outcome`, `owner_approval`, `repair`
- nonempty `actor`, `authority_json`, `reason`, `evidence_json`
- optional `event_type`/`event_payload_json`, `extra_event_type`/`extra_event_payload_json`
- `created_at`, `consumed_at`, `consumed_version`
- `UNIQUE (mission_id, expected_version)`

Index: `habitat_ax_mission_transitions_status (mission_id, consumed_at, expected_version)`.

### Triggers

1. **`habitat_ax_missions_insert_guard`** (BEFORE INSERT on `habitat_ax_missions`)
   - Rejects noncanonical status, non-integer/less-than-1 version, invalid JSON, or `record_json.status`/`record_json.version` disagreement with columns.

2. **`habitat_ax_missions_metadata_guard`** (BEFORE UPDATE, `OLD.status = NEW.status`)
   - Status cannot change without transition guard.
   - Rejects noncanonical status, requires `NEW.version = OLD.version + 1`, requires `record_json` status/version agreement.

3. **`habitat_ax_missions_transition_guard`** (BEFORE UPDATE, `OLD.status <> NEW.status`)
   - Rejects noncanonical old/new status.
   - Requires integer `NEW.version = OLD.version + 1` and `record_json` agreement.
   - Requires an unconsumed ledger row matching mission id, expected version, next version, from/to status, with nonempty reason.
   - Enforces transition graph: `execute`/`external_outcome` only from `planned`/`running` to allowed destinations; `repair` only `failed`/`verification_failed -> running`; `owner_approval` only `approval_required`/`running -> running`/`rejected` with valid owner attestation JSON fields.
   - Requires `mission.completed` event in the ledger when `NEW.status = 'completed'`.

4. **`habitat_ax_missions_transition_audit`** (AFTER UPDATE OF status, `OLD.status <> NEW.status`)
   - Consumes the matching pending ledger row (`consumed_at`, `consumed_version`).
   - Inserts `event_type`/`event_payload_json` and optional `extra_event_type`/`extra_event_payload_json` into `habitat_ax_mission_events`.
   - Runs in the same SQLite statement transaction as the mission UPDATE, so an event insertion failure rolls back the mission status/version update and leaves the ledger row pending for deterministic retry without duplicate completion events.

5. **`habitat_ax_mission_transitions_update_guard`** (BEFORE UPDATE)
   - Consumed rows are immutable; even pending rows cannot rewrite identity/authorization fields (only consumption metadata can change).

6. **`habitat_ax_mission_transitions_delete_guard`** (BEFORE DELETE)
   - Consumed authorization rows cannot be deleted.

## Rollback safety

Rollback is additive-only: drop triggers and index, then drop optional transition ledger table. Existing mission rows, mission events and approval nonces are untouched; mission statuses are not rewritten. `scripts/migration-rollback-check.mjs` verifies drop/recreate/rollback behavior and reports `droppedMissionTransitionTables: 1`; 107/107 checks pass. `scripts/migration-check.mjs` checks migration presence, table/index/triggers, and direct SQL rejection; 142/142 checks pass.

## Tests against the actual migration-derived schema

- `tests/mission-191-authoritative-transition.test.mjs` builds the full real migration chain into `node:sqlite` and uses the real repository, engine, graph runtime, gateway and trigger schema. No fake columns/triggers.
- M191-18 attempts raw SQL status/version/status bypasses, creates/forges invalid ledger attempts and checks trigger errors, checks consumed-ledger immutability and deletion guard, and documents the forged-ledger limitation.
- M191-11/12 inject completion-event insert failure and verify transaction rollback, deterministic retry, and exactly one completion event.
- M191-13 starts concurrent transitions with the same version and verifies one winner/one truthful refusal and monotonic version.
- `scripts/migration-check.mjs`, `migration-rollback-check.mjs`, `tests/migrations-integrity.test.mjs`, `tests/staging-migrate.test.mjs` cover migration ordering, schema checks, rollback and scoped staging allowlists.

## Explicit database limitations

- **No caller authentication in SQLite/D1 triggers.** A trigger can verify ledger fields and one-time consumption, but a principal that can write arbitrary SQL to both `habitat_ax_missions` and `habitat_ax_mission_transitions` can create a self-consistent forged ledger row and use it to satisfy the database guard. Cryptographic owner attestation and application authorization remain the authenticating control. Do not claim full protection against a malicious SQL-writing principal.
- **Legacy isolated schemas.** `createMissionRepository().initialize()` creates only the legacy three-table schema. On such schemas the repository still applies the policy and exact CAS, but event insertion is not atomic with status update because migration 0042 triggers are absent. Runtime/deployment must have migration 0042 applied before relying on database-enforced atomic transition/event guarantees.
- **D1 compatibility.** SQLite triggers with `RAISE(ABORT)`, JSON validation/extraction and standard DDL are used; local `node:sqlite` passes all checks. Actual Cloudflare D1 behavior is UNVERIFIED because no remote D1 operation was performed.
