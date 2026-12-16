# AX Mission 191 — Root-Cause Analysis

## Why Mission 190 findings existed

Mission 189 added a guarded save predicate only on selected callers. Mission status was not a single database or policy invariant: each execution path decided independently whether a status change was allowed, and several paths wrote mission rows directly with only `id` and `version` compare-and-swap. There was no canonical transition ledger, no database trigger, no strict expected-version validation, and no atomic coupling between a mission status transition and its required mission event.

## Findings and root causes

### M190-F-01 — `/ax/v1/recover` recovery bypass

**Baseline cause:** `/ax/v1/recover` called delivery recovery, which could reconcile a durable completed delivery for a blocked mission and then advance the mission through the engine. The engine historically treated `blocked`/`failed` as active statuses in advancement (`activeStatuses` included them), and/or allowed `attachExternalOutcome` / `save` to update a blocked mission. Recovery did not require a policy-authorized transition or an owner-authenticated recovery decision; it inferred authority from delivery state.

**Reproduction:** Baseline scripts `m190-audit/audit-recover-bypass.mjs` and `audit-recover-to-completed.mjs` produced HTTP 200 with blocked v2 -> running v4 and blocked v2 -> completed v5 using durable CI delivery. Logs: `m191-evidence/baseline-recover-running.json`, `baseline-recover-completed.json`.

**Fix:** `/ax/v1/recover` only returns recovery results; blocked missions are refused by engine/repository policy. The recovery route returns 409 when delivery recovery is not ok. No ordinary transition from blocked exists. M191-01/02 and fixed audit scripts prove blocked v2 remains blocked with no events.

### M190-F-02 — Generic repository `save` bypass

**Baseline cause:** `d1-mission-repository.mjs` `save(record, expectedVersion)` accepted a status field and optional caller-supplied `allowedStatuses`; when omitted, the SQL updated only by `id` and `version`. Callers therefore had a generic status-writing API with no intrinsic policy. Raw SQL had no database guard.

**Reproduction:** Baseline audit-core `FINDING-DB-05` and `FINDING-DB-06` failed (`blocked -> completed` through default save and caller whitelist). Log: `m191-evidence/baseline-m190-core.tap`.

**Fix:** `save` strips/rejects status changes and forbids caller-controlled transition authorization (`allowedStatuses_removed`). Status changes require `transition(record, expectedVersion, options)`, which applies the canonical policy, validates actor/reason/evidence/authority, performs exact status+version CAS, and writes a one-time ledger row consumed by database triggers. M191-03/04 pass and fixed audit-core DB-05/06 pass.

### M190-F-03 — Direct engine, graph runtime, legacy pipeline bypasses

**Baseline cause:** `engine.execute`/`advance` and `attachExternalOutcome` included non-active statuses or called unguarded repository saves. Mission graph runtime derived status and called `missions.save` without an explicit transition policy. Legacy `mission-pipeline.mjs` directly resumed/failed missions and could emit escalation events after refused repair. Task completion proof was treated as sufficient authority to advance the aggregate.

**Reproduction:** Baseline audit-core `FINDING-ENG-05/06/07` failed; baseline audit-graph `FINDING-GRAPH-10` failed. Baseline logs: `baseline-m190-core.tap`, `baseline-m190-graph.tap`.

**Fix:**
- Engine `persist()` routes all status changes through repository `transition`; status-preserving writes use metadata-only save.
- `execute`/`advance` start only from canonical active (`planned`, `running`) statuses; blocked, failed, verification_failed, completed and rejected are refused or skipped without mutation.
- Graph runtime refuses inactive advance and uses explicit `missions.transition` for status changes/completion event.
- Pipeline uses explicit bounded repair only from failed/verification_failed -> running; blocked refusal does not append escalation events.
- Task receipt/completion proof never authorizes a mission transition by itself.

M191-05/06/07/08, fixed graph suite, and fixed audit-core ENG-05/06/07 pass.

### M190-F-04 — Noncanonical status whitelist

**Baseline cause:** Different modules maintained independent status arrays/whitelists; task delivery and legacy paths referenced phantom states such as `working`/`queued`/`approved`, while mission writes did not validate all statuses from one canonical source. The missions table had no CHECK constraint on status.

**Fix:** `ax-mission-transition-policy.mjs` exports one `MISSION_STATUSES` constant and derives active states; task deliveries, engine, graph runtime, repository, and SQL triggers all use that set. Noncanonical/missing/unknown statuses are rejected without normalization. Migration 0042 adds CHECK/trigger validation. M191 canonical-policy and M191-09 prove acceptance/rejection.

### M190-F-05 — Coercive expected-version validation

**Baseline cause:** Repository and engine used `Number(expectedVersion)`, silently coercing strings, booleans, whitespace, empty strings and fractions into numbers or failing inconsistently.

**Fix:** `validateExpectedVersion` accepts only a `number` that is a finite positive integer; no coercion. Repository `transition`, gateway `/complete` fencing/version path, and engine direct calls reject malformed versions. Tests cover `"1"`, `"1.0"`, `" 1 "`, `"true"`, `"null"`, empty, fractions, negative, zero, NaN, Infinity, objects, missing. M191-10 passes.

### M190-F-06 — Mission completion and event consistency

**Baseline cause:** Mission status update and event append were separate writes. Event insertion failure could leave a mission updated without the required completion event while the caller saw success or an inconsistent state; pending marker repairs used separate writes and could be blocked/unreachable.

**Fix:** Repository transition for completion requires a `mission.completed` event. Migration 0042's transition guard requires the matching ledger row to carry `mission.completed`; the after-update trigger consumes the ledger and inserts ledger events in the same SQLite statement transaction. Any event insert failure aborts the mission UPDATE and ledger consumption. Retrying with the same expected version/policy is deterministic and emits exactly one completion event. Repository/engine translate trigger failure to `mission_completion_event_not_durable` / `mission_event_not_durable`, never success. M191-11/12 test failure injection, rollback, retry, and duplicate prevention on the full migration-derived schema. Legacy schemas without 0042 lack atomic event triggers and are documented as a limitation.
