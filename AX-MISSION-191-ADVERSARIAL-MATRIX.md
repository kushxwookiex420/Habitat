# AX Mission 191 — Adversarial Regression Matrix

Tests: `tests/mission-191-authoritative-transition.test.mjs` (14 tests covering 18 required cases), run against the full real migration chain with real repository/engine/graph/gateway. Command: `node --test --test-reporter=tap tests/mission-191-authoritative-transition.test.mjs`. Result: 14/14 pass (exit 0), log `m191-evidence/m191-m189-m191.tap`.

Every rejection asserts no mutation across the checked mission row/version/status, task state, delivery state, and mission event history.

| # | Required adversarial case | Test / fixed proof | Baseline proof | Fixed result |
|---|---|---|---|---|
| 1 | `/ax/v1/recover`: blocked -> running | M191-01/02; fixed `audit-recover-bypass.mjs` | `baseline-recover-running.json` HTTP 200 blocked v2 -> running v4 | Refused; mission blocked v2, task pending, events `[]`, `/recover` recovered 0 |
| 2 | `/ax/v1/recover`: blocked -> completed using durable completed CI delivery | M191-01/02; fixed `audit-recover-to-completed.mjs` | `baseline-recover-completed.json` HTTP 200 blocked v2 -> completed v5 | Refused; completion rejected 409 `mission_not_active`; mission blocked v2, no events |
| 3 | Generic `save`: blocked -> completed | M191-03/04; fixed audit-core FINDING-DB-05 | Baseline audit-core FINDING-DB-05 failed | `save` rejects `mission_transition_required`; row unchanged |
| 4 | Generic `save` with caller-supplied `allowedStatuses` | M191-03/04; fixed audit-core FINDING-DB-06 | Baseline audit-core FINDING-DB-06 failed | Rejected `mission_transition_required` / `allowedStatuses_removed`; row unchanged |
| 5 | Direct engine execution from blocked | M191-05/06 | Baseline audit-core FINDING-ENG-05 failed | Engine refuses `mission_not_active`; mission/task/event unchanged |
| 6 | Direct engine completion from cancelled/superseded/noncanonical inactive | M191-05/06; M191-09 | Baseline audit-core FINDING-ENG-06/07 failed | Refused without normalization or mutation |
| 7 | Mission graph runtime blocked -> completed | M191-07; fixed audit-graph FINDING-GRAPH-10 | Baseline graph suite failed | Refused `mission_not_active`; row blocked v2 |
| 8 | Legacy pipeline transition bypass | M191-08 | Baseline pipeline directly resumed/failed blocked missions | Repair from blocked refused; no escalation/status event or state change |
| 9 | Noncanonical status acceptance | Canonical policy test + M191-09 | Baseline had noncanonical status leaks (`working`, etc.) | Every accepted status is in `MISSION_STATUSES`; `queued`, `working`, `approved`, `cancelled`, `superseded`, unknown/missing/empty rejected |
| 10 | String/boolean/fraction/etc. expected-version coercion | M191-10 (repository, gateway, direct engine) | Baseline version-coercion survey accepted string/boolean forms | All coercible/malformed values rejected without mutation |
| 11 | Completion event insertion failure returning success | M191-11/12; fixed audit-core ENGINE/F-06 path | Baseline audit-CONSISTENCY-12 failed | Event failure rolls back transition atomically; response is failure, mission not reported complete, no event inserted |
| 12 | Completion event retry and duplicate prevention | M191-11/12 | Baseline separate event write could leave missing event | Deterministic retry commits once; exactly one `mission.completed` event; repeat delivery does not duplicate |
| 13 | Concurrent transitions using the same version | M191-13 | Baseline non-atomic paths allowed overwrite | One winner; one truthful refusal; version monotonic; other state unchanged |
| 14 | Stale worker attempting transition after owner recovery | M191-14/15; Mission 187/188 suites | Baseline stale paths could advance/replay | Fenced/refused; blocked mission unchanged; stale worker gains no authority |
| 15 | Stale delivery attempting mission advance | M191-14/15; gateway/task delivery tests | Baseline recovery bypassed/advanced | Delivery/receipt does not authorize mission transition; unchanged |
| 16 | Missing mission and malformed transition request | M191-16 | N/A missing/ malformed fail-closed required | Fails closed (`mission_missing`/`mission_not_found`/validation error) without writes/events |
| 17 | Legitimate authorized transitions still succeed | M191-17; full lifecycle suites | N/A legitimate behavior | Planned/running execution, approval_required owner approval, failure, bounded repair, completion with evidence all succeed |
| 18 | Owner-authorized recovery from blocked, if supported | M191-14/15 + policy doc | Baseline `/recover` effectively acted as unsigned recovery | **Not supported**: no owner-recovery transition implemented; blocked remains blocked; documented as explicit limitation for Mission 192 |

## Additional regression and consistency checks

- Mission 188 adversarial suite fixed: 22/22 pass (`m191-evidence/fixed-m188-adversarial.tap`); baseline 22/22 (`baseline-m188-adversarial.tap`).
- Mission 189 atomic advancement suite fixed: 16/16 pass together with M191 (30/30).
- Mission 190 original audit graph fixed: 1/1 pass with result `{"resultOk":false,"resultStatus":"blocked","resultCode":"mission_not_active","row":{"status":"blocked","version":2}}`.
- Mission 190 original audit core fixed: 14/22; the five reproduced bypass findings pass; 8 old API/stub assertions are superseded by Mission 191's explicit transition API and are documented in the report. M191 covers the replacement paths on the real full schema.
- Full `npm test`: 3545/3545 pass; clean archive `git archive HEAD` full `npm test`: 3545/3545 pass.

## Test-quality notes

- No fake columns or simplified test-only repository: M191 test fixture applies the actual migration chain (including 0011, 0042) and uses real production modules.
- Barriers are deterministic SQL/query hooks and event failure injection; no sleeps for core transition cases.
- Rejected-transition assertions compare snapshots of mission, task, delivery and event rows before/after.
- Direct SQL bypass tests cover trigger enforcement and consumed-ledger immutability; the forged-ledger limitation is explicitly tested/documentation-scoped, not hidden.
