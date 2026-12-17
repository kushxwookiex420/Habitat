# AX / HABITAT — MISSION 202 FAIL-CLOSED START AND UNCERTAIN READ HANDLING

**Status:** IMPLEMENTATION, LOCAL CHECKS AND INDEPENDENT VERIFICATION COMPLETE; BOTH MISSION 201
DEFECTS CLOSED; NOT PUSHED; OWNER AUTHORIZATION FOR DRAFT PR PUBLICATION PENDING.

- Mission 200 head / baseline for remediation:
  `057ec817554cedcb40e060ed51c31a79b1e188b3` (tree
  `18fb06439deca2edd0429be2fb4f532783c02778`; parent/implementation
  `af4c8fe9eac4133fc0357d336376405167c97784`).
- Isolated remediation branch: `mission/202-fail-closed-start`.
- Isolated worktree: `AX-M202-remediation`.
- Implementation commit: `436662f8e0a6b3fb61fa8e49238edc692ae287bb` (tree
  `29d4ba4643401c0c3feff2ef8722e2b9fa7bebd4`; parent
  `057ec817554cedcb40e060ed51c31a79b1e188b3`).
- This report is a report-only follow-up commit on the same branch.
- Mission 200 worktree `AX-M200-recovery` remained clean at
  `057ec817554cedcb40e060ed51c31a79b1e188b3`.
- Mission 198 worktree `AX-M198-recovery` remained clean at
  `3be63e86c4540f2930597e0f45308424e3612a25`.
- No push, PR publication, merge, deploy, remote migration, D1 mutation, environment flag change,
  live task execution, secret exposure, or spending occurred.

## 1. Defects targeted

Mission 201 rated Mission 200 **FAIL** with two reproduced Audit B defects:

- **M201-H1 (High):** a schema-probe read failure made `taskBridgeAvailable` return false, so the
  gateway `/ax/v1/tasks/:id/start` route selected legacy `startTask`. A request with no receipt and
  no lease token returned HTTP 200, changed the task to `running`, created one execute attempt and
  one `execution.started` event, and returned null lease/fencing/attempt metadata.
- **M201-M1 (Medium):** for a missionless task (`mission_id IS NULL`), a mission-table read
  failure threw from `startTask`; direct `acknowledgeExecutionStart` threw and gateway
  `/acknowledge-start` and `/start` returned HTTP 500 `gateway_handler_failed` without structured
  uncertainty. Durable state stayed acknowledged with zero attempts, but the response contract was
  broken.

## 2. Reproducible baseline evidence (before modification)

The exact M201 edge probe in `AX-M201-audit/edge-probe.mjs` (SHA-256
`0326f3b7edf42a7a02de51f32dbe500d762fc1729e76fe4572ae67876e61fb80`) was run against the untouched
Mission 202 worktree before any edit. Output: `AX-M202-audit/baseline-defects.json` (SHA-256
`fb142d254a12f6f9f134953f01a8a502c038383f0800d8e40d3a474d373397de`).

- `missionlessPreReadFailure.bugReproduced = true`: direct call threw
  `m201_mission_table_read_down`; `/acknowledge-start` and `/start` returned HTTP 500
  `gateway_handler_failed`; durable state remained `acknowledged`, attempts `0`, execution-attempt
  rows `0`.
- `schemaProbeOutageStartBypass.bypassReproduced = true`: `/acknowledge-start` returned 503
  `bridge_migration_missing`; `/start` with `{}` returned HTTP 200, state `running`, attempts `1`,
  leaseToken/fencingVersion/executionAttempt/idempotencyKey all `null`; durable execution-attempt
  rows `1`, execution-started events `1`.

The same probe after implementation (`AX-M202-audit/fixed-edge-probe.json`, SHA-256
`8235b040f47f18e27e145430b18e7959215e579c578ffa11da152d3c167ae52c`) reports both defects not
reproduced: missionless failure returns structured `start_outcome_uncertain` on direct and gateway
calls with HTTP 503, `uncertain:true`, `retryable:true`, `committed:null`,
`detail:"mission_read_unavailable"`; schema outage returns HTTP 503 `start_outcome_uncertain`
`detail:"schema_probe_unavailable"`, durable state unchanged, zero attempts/events.

## 3. Implementation summary

### `ax-task-deliveries.mjs`

- Added `taskBridgeSchemaState(query)` with four distinct outcomes:
  - `{ok:true, state:"present", bridge:true}` only when all five bridge tables exist;
  - `{ok:true, state:"absent", bridge:false}` only when zero bridge tables exist (positive legacy
    schema absence);
  - `{ok:true, state:"incomplete", bridge:false}` when some but not all bridge tables exist;
  - `{ok:false, code:"bridge_schema_unavailable", uncertain:true, retryable:true,
    detail:"schema_probe_unavailable"}` when the schema probe throws.
- Kept `taskBridgeAvailable` as a compatibility boolean derived from the new state function.
- Added `missionTableState(query)` to distinguish positive mission-table absence from an unreadable
  mission table.
- `startTask` now checks schema state before any clock, mission-table read, lease grant or write:
  - schema probe error returns `start_outcome_uncertain` (`uncertain:true`, `retryable:true`,
    `committed:null`, `detail:"schema_probe_unavailable"`);
  - incomplete schema returns `bridge_schema_incomplete` (`retryable:false`, `committed:null`) and
    never takes the legacy path;
  - only positively absent schema sets `bridge:false` and keeps the legacy contract;
  - mission-table read failure returns `start_outcome_uncertain` with
    `detail:"mission_read_unavailable"` and `committed:null`;
  - bridge lease-grant failures propagate structured uncertainty, and bridge starts still require
    the receipt, owner, lease token, fencing generation and in-flight attempt protections.
- `bridgeLeaseGrant`, `verifyBridgeLeaseToken`, `verifyCompletionReplay`,
  `appendTaskLifecycleEvent`, `persistTaskEscalation`, claim paths, `sweepExpiredLeases`,
  `recordProgress`, `completeTask` and `renewLease` now use the schema/mission state helpers so
  schema-probe errors are not mistaken for legacy absence.
- `claimTask`, `claimExpectedTask`, `claimNextTask` and `sweepExpiredLeases` fail closed with
  structured uncertainty under schema-probe failure and no longer enter legacy mutation paths when
  schema detection is uncertain.

### `ax-execution-bridge.mjs`

- Added `bridgePrecondition` for bridge-only operations. Probe errors return
  `bridge_schema_unavailable` with uncertainty; incomplete schema returns
  `bridge_schema_incomplete`; genuine absence returns `bridge_migration_missing`; only present
  schema proceeds.
- `acknowledgeExecutionStart` checks schema state first. Probe error returns
  `start_outcome_uncertain` with `detail:"schema_probe_unavailable"`, `committed:null`; incomplete
  schema returns `bridge_schema_incomplete`; only present schema reaches receipt, mission-gate,
  ownership and token checks.
- Missionless mission-table read failures in acknowledgement, delivery, adapter parking, manual
  recovery and uncertain reporting are converted into structured `*_outcome_uncertain` responses
  with no raw throw and no state mutation.
- Bridge operations preserve existing receipt, lease-token, fencing, attempt and mission-gate
  enforcement.

### `ax-gateway.mjs`

- `/ax/v1/tasks/:id/start` now calls `taskBridgeSchemaState` directly:
  - probe error -> HTTP 503 `start_outcome_uncertain` with uncertainty and safe detail;
  - incomplete schema -> HTTP 503 `bridge_schema_incomplete`, `retryable:false`;
  - bridge present -> `acknowledgeExecutionStart` (receipt/ownership/token/fencing path);
  - positively absent schema -> legacy `startTask` compatibility path.
- `/complete` checks schema state before the lease-token gate, fails closed with structured
  uncertainty on probe error or incomplete schema, and still skips token binding only on positively
  absent legacy schema.
- Added recovery metadata mapping for new uncertain outcome codes, preserved existing status
  contracts (including existing renew-lease 409 behavior), and returns recovery fields for claim,
  progress, renew, complete, history and escalation failures.

### `ax-runtime.mjs`

- `executeOnce` now uses `taskBridgeSchemaState`; schema-probe failure returns
  `bridge_schema_unavailable` in recovering status with uncertainty, incomplete schema returns
  `bridge_schema_incomplete`, only present bridge schema returns `bridge_worker_required`, and only
  positively absent schema can proceed on the legacy runtime path.

### Regression tests

New `tests/mission-202-fail-closed-start.test.mjs` (4 tests, 419 lines):

1. Schema outage repeated and concurrent start/acknowledge-start requests, legacy claim/sweep/runtime
   fallbacks, and interrupted retry during committed start: all rejected without state change;
   healthy start commits once; post-commit schema outage leaves one attempt/event; healthy exact
   concurrent replays return the same attempt, lease token, fencing version and idempotency key.
2. Missionless mission-table read failure repeated direct calls and 3-way concurrent gateway calls:
   structured uncertainty and no mutation; recovery starts once and exact retry replays.
3. Partial bridge schema (2 of 5 tables): direct and gateway start use `bridge_schema_incomplete`,
   no legacy fallback, zero mutation.
4. Genuine legacy schema with zero bridge tables keeps legacy `claimNextTask`/`startTask` behavior
   and gateway route handling without tokens/attempt rows.

No migration or OpenAPI schema file changed.

## 4. Local verification results on implementation commit `436662f8`

All commands ran in clean worktree `AX-M202-remediation` with the real migration chain, local
SQLite-compatible repository, real gateway and tests.

| Check | Result | Exit |
| --- | --- | --- |
| New M202 regression tests (`node --test tests/mission-202-fail-closed-start.test.mjs`) | `4/4` pass | `0` |
| Focused suites (M202, M200, M198 claim, M181 worker/security, M183 fencing, task deliveries) | `76/76` pass, `0` fail, `0` skipped | `0` |
| Full suite `node --test tests/*.test.mjs` | `3608/3608` pass, `0` fail, `0` skipped | `0` |
| `npm run check` | Passed | `0` |
| `npm run migrations:check` | `159` passed, `0` failed | `0` |
| `npm run migrations:rollback` | Passed | `0` |
| `npm run migrations:assurance` | `37/37` passed, `0` failed; remote validation `NOT EXECUTED; requires separate explicit owner approval` | `0` |
| `npm run openapi:check` | `openapi_current`, `83` paths | `0` |
| `git diff --check` | Clean empty output | `0` |

## 5. Independent verification

An independent read-only auditor verified the exact implementation commit
`436662f8e0a6b3fb61fa8e49238edc692ae287bb` (tree
`29d4ba4643401c0c3feff2ef8722e2b9fa7bebd4`) and returned **PASS for the remediation**:

- Re-ran the edge probe on independent clean `/tmp` archives of `057ec817` and `436662f8`.
  Confirmed both original defects reproduce on `057ec817` and do not reproduce on `436662f8`.
- **M201-H1 CLOSED:** schema outage on direct/gateway start and acknowledge-start, repeated and
  4-way concurrent, empty body and full auth, all returned structured 503/uncertain with no
  mutation. Partial schema (2/5 tables) failed closed with `bridge_schema_incomplete`. Post-commit
  schema outage during retry stayed uncertain with one durable attempt/event; recovered exact replay
  returned 200 replay with same attempt/lease/fencing/idempotency. Genuine zero-bridge legacy schema
  still started successfully. Claim, sweep and runtime paths failed closed without legacy mutation.
- **M201-M1 CLOSED:** missionless mission-table read failure returned structured
  `start_outcome_uncertain` (`detail:"mission_read_unavailable"`, `committed:null`) on direct,
  repeated and 3-way concurrent calls; durable state stayed acknowledged with zero attempts/events;
  recovery then started once.
- Authorization enforcement remained intact: empty start 409 `start_arguments_required`; missing
  token 409 `lease_token_required`; bad receipt 403 `receipt_invalid`; bad token 409
  `lease_token_invalid`; wrong owner 403 `lease_not_held`; no mutation on refusal.
- Independently observed checks: new tests `4/4`, full suite `3608/3608`, `npm run check`,
  `migrations:check` `159/159`, `migrations:rollback`, `migrations:assurance` `37/37`,
  `openapi:check` `83` paths, `git diff --check` all exit `0`.

### Residual low findings (not blockers; documented for follow-up)

1. `/complete` on a pre-existing completed replay can lose `recoveryFields` if a schema probe fails
   on the second check inside `verifyCompletionReplay` (`completion_replay_unavailable` mapped to
   409). No fallback or mutation occurs.
2. Gateway `/recover` failure response does not include `recoveryFields` for a manual-recovery schema
   failure; it returns 503 `bridge_schema_unavailable` without uncertainty fields.
3. `listTasks` still reads `missionTableAvailable` directly; a mission-table read failure outside
   the start path can still escape as 500.
4. Exported `taskBridgeAvailable` remains a compatibility boolean that collapses schema errors to
   false. All internal callers use `taskBridgeSchemaState`; future callers should use the three-state
   API.
5. The untracked `node_modules` test symlink observed by the auditor was removed. The implementation
   worktree is clean before and after this report commit.

No critical, high or medium findings remained in the independent audit.

## 6. Safety and boundary statement

- No production or staging access, deployment, remote migration, D1 write, merge, push, PR creation,
  environment flag change, live task/approval/revocation execution, secret access or spending
  occurred.
- All checks used local in-memory/file SQLite-compatible databases and the real repository,
  migration chain, gateway and modules in isolated worktrees/archives.
- M201-H1 and M201-M1 are closed under independent verification. Mission 200 remains unpublished;
  Mission 198 staging validation remains a separate owner-gated milestone.

## 7. Evidence locations and SHA-256 checksums

Evidence directory: `AX-M202-audit/` (workspace sibling of the worktree).

| File | SHA-256 |
| --- | --- |
| `baseline-defects.json` | `fb142d254a12f6f9f134953f01a8a502c038383f0800d8e40d3a474d373397de` |
| `baseline-defects.sha256` | `7b5768ce066dc8d6dc5bad178ed60aa11253727162af31cd71a93ac91684bc43` |
| `fixed-edge-probe.json` | `8235b040f47f18e27e145430b18e7959215e579c578ffa11da152d3c167ae52c` |
| `m202-regression.log` | `b62dbeefc9e8a7d963f3f55273fc99a1a5b770cf7067a02c4ce17be0dc893cea` |
| `implementation.patch` | `93893af96244499071130bf76e93404b6ad8dc9f70cd26f8bac70339bafa5d11` |
| `focused.log` | `ffaf4b8f1a1c1006631dc3fac2eaae5f6b500852b0fd70d293e47d6fccaa2ee2` |
| `full-suite.log` | `f3034a4efd0584e4efec93ff123d71fcbe092d282a51af611fbfc499ed9d74f1` |
| `check.log` | `5f8c8e33211e52d8e1179c17d829fe6af58a03eac0f3b6f0dc701f505d340a71` |
| `migrations-check.log` | `d6dc36306859485903ce053b2c38cb1e2c123487e7e6791aaa6e2433a36a99f7` |
| `migrations-rollback.log` | `70e896faf94d377ec3f91ffa9af01a2a6f3b418ee90e8ed88ccf933b1e26d8fc` |
| `migrations-assurance.log` | `876cbc18e2e29d3bd3f9490cce3a8e7809d53458a237258adfe372ac02a6d357` |
| `openapi-check.log` | `7a61d34943a688a26bb79e2003283ef00b019ef57516bfc22918520cdad9cc21` |
| `diff-check.log` | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |

A consolidated `AX-M202-audit/SHA256SUMS` file records these digests and the report file digest
after report creation. The implementation patch is the exact diff
`057ec817554cedcb40e060ed51c31a79b1e188b3..436662f8e0a6b3fb61fa8e49238edc692ae287bb`.

## 8. Next step

Both original Mission 201 defects are independently verified closed. Request owner authorization for
draft PR publication of `mission/202-fail-closed-start` (or the combined Mission 200/202 remediation
branch as owner directs) targeting `mission/198-recovery-reconciliation`. Do not push or open the
draft PR until the owner authorizes it. Keep Mission 198 staging validation as a separate
owner-gated milestone.
