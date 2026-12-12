# Authoritative paths: supervision and execution

This note names one authoritative path for each operational concern. It does not remove anything.
It records which module owns a fact, which modules are layers over it, and which callers would break
if a legacy path were deleted.

Evidence is from `staging/integration` at `8f696c5a`.

## 1. Supervision

Two modules supervise. They answer different questions and persist different rows.

| | `ax-supervisor.mjs` | `ax-supervisor-service.mjs` |
| --- | --- | --- |
| Question | "Is an external signal unhealthy?" | "Is any task or subsystem stuck, and what would I do?" |
| Input | `collectSignals()` from `/system/status` style probes | task list, subsystem health, operational state |
| Persists | cockpit incidents, `supervisor_last_scan` flag, emergency stop flag | cycle rows, operational events, recovery decisions, autonomy state |
| Dedupe | stable fingerprint per finding; one incident per fingerprint | deterministic event id; `INSERT OR IGNORE`; alert cooldown |
| Alerting | `notify(event)` per created, escalated or resolved incident | `notify(alert)` after cooldown, plus `notification.raised` / `notification.suppressed` events |
| Stop control | `emergency_stop` flag refuses the scan | control state `stopped` refuses recovery application |
| Recovery | none | allowlisted actions only, level-gated, owner-only raise |
| Callers | `server.mjs:380`, `scripts/milestone-001-acceptance.mjs:330`, `tests/ax-cockpit.test.mjs` | `device-command-bridge.mjs:395`, `scripts/nexus-recovery.mjs:216`, `scripts/supervisor-acceptance.mjs:152`, `tests/ax-supervisor-service.test.mjs`, `tests/mission-021-restart-acceptance.test.mjs` |

### Authoritative choices

| Concern | Authoritative module | Why |
| --- | --- | --- |
| Cycle records | `ax-supervisor-service.mjs` | Only it writes `habitat_ax_supervisor_cycles`; `beginCycle` refuses an overlap and `finishCycle` only updates a `running` row (`ax-supervisor-repository.mjs:1-20`) |
| Failure detection | both, by scope | cockpit signals for external health; service for task and lease state. Neither duplicates the other's findings |
| Stale heartbeat | `ax-supervisor.mjs` for device/phone (`stalePhoneMs`, `ax-supervisor.mjs:182`); service for worker heartbeat events (`worker.heartbeat` in `ax-operational-events.mjs:20-25`) | different subjects, not two implementations of one check |
| Event deduplication | `ax-supervisor-service.mjs` + `ax-operational-events.mjs` | event id is derived from content; repository append is idempotent (`ax-operational-events.mjs:1-15`) |
| Alert delivery | `ax-supervisor-service.mjs` calls `notify`; `ax-notifications.mjs` records the durable row | service applies the cooldown; notifications owns the inbox row and retry |
| Notification retry | `ax-notifications.mjs` `deliverPending` | bounded attempts, backoff, `delivering` rows survive a restart (`ax-notifications.mjs:148-200`) |
| Restart continuity | `ax-supervisor-service.mjs` | `reapStaleCycles` closes a cycle that never finished and emits `cycle.interrupted` (`ax-supervisor-service.mjs:310-320`) |
| Recovery approval | `ax-supervisor-service.mjs` | level 0 observe; raise above current requires `by === "owner"`; level 2+ requires owner (`ax-supervisor-service.mjs:190-205`) |

`ax-recovery.mjs` is a third, older recovery service. Its safe-action allowlist is `reconcile_run`,
`probe_subsystems`, `request_device_checkin`, `notify_owner` and `reload_incidents`; `start_scheduler`
was removed because a recovery finding must not start execution. It is not used by the recovery-only
pass, which passes `applyRecovery: null` and an empty allowlist. Do not route the recovery-only pass
through it.

## 2. Worker entrypoints

| | `scripts/habitat-worker.mjs` | `scripts/habitat-agent-worker.mjs` + `ax-agent-task-worker.mjs` | `ax-task-worker.mjs` |
| --- | --- | --- | --- |
| Purpose | deterministic `ci.status` and `queue.inspect` | provider-backed `agent.run` | legacy in-process worker |
| Transport | gateway HTTP: claim-next, GET, start, progress, complete, read-back | gateway HTTP plus provider gateway | direct ledger calls |
| Claim | `POST /ax/v1/tasks/claim-next` | same | `claimNextTask` |
| Explicit start | yes, then reads back `running` | yes, then reads back `running` | no separate start |
| Lease renewal | no | yes, every heartbeat; tested, not live-verified | yes (`renewLease`) |
| Checkpoints | no | no | no |
| Artifacts | no | file verifier plus durable execution store; the worker refuses until a durable artifact verifier is injected | no |
| Independent verification | no; evidence string only | yes, verifier must return verified | self-check of its own evidence |
| Idempotency | delivery id | stable `delivery:<taskId>` key, execution store | task id |
| Callers | `.github/workflows/habitat-task-worker.yml:55` | `.github/workflows/habitat-agent-worker.yml:104` | `tests/ax-task-worker.test.mjs`, `tests/fixtures/ax-integrated-child.mjs` |

### Authoritative execution contract

| Contract item | Authoritative entrypoint | Status |
| --- | --- | --- |
| Authentication | both remote workers use a gateway client token with `tasks:write` | implemented |
| Task ownership | gateway lease owner; both workers pass a stable `workerId` | implemented |
| Explicit start | both remote workers call `/start` and read back `running` | implemented |
| Lease acquisition | gateway `claim-next` | implemented |
| Lease renewal | the agent worker renews on every heartbeat and stops on a 409; tested for long poll, transient failure, lost lease and shutdown | implemented, not live-verified |
| Checkpoint persistence | nexus worker only; task workers do not write checkpoints | gap for task path |
| Artifact persistence | agent worker only, through the provider execution store and artifact verifier | implemented for provider path |
| Independent verification | agent worker only | implemented for provider path |
| Completion | both remote workers complete after read-back | implemented |
| Graceful shutdown | the agent worker aborts on SIGTERM or SIGINT and leaves the execution for lease recovery; the deterministic worker has no mid-task stop | implemented for the provider path |
| Restart and uncertain execution | agent worker adopts a durable execution; deterministic worker relies on the lease | implemented for provider path |

The authoritative provider path is `scripts/habitat-agent-worker.mjs` calling
`runAgentTaskWorker`. The authoritative deterministic path is `scripts/habitat-worker.mjs`.
`ax-task-worker.mjs` is test-only today.

## 3. Callers at risk if a legacy path is removed

| Path | Callers | Risk |
| --- | --- | --- |
| `ax-task-worker.mjs` | `tests/ax-task-worker.test.mjs`, `tests/fixtures/ax-integrated-child.mjs` | test-only; safe to migrate, not safe to delete first |
| `ax-supervisor.mjs` | `server.mjs:380`, `scripts/milestone-001-acceptance.mjs:330`, `tests/ax-cockpit.test.mjs` | serves cockpit incidents and the emergency stop; keep |
| `ax-recovery.mjs` | incident service callers in `server.mjs` and tests | separate from the recovery-only pass; keep until callers move |
| `scripts/habitat-worker.mjs` | `habitat-task-worker.yml`, `tests/habitat-worker-transport.test.mjs` | the only zero-cost task path; keep |

## 4. Safe consolidation

1. Keep both supervisors. They persist different rows and answer different questions. Do not merge
   them; do make `ax-supervisor-service.mjs` the only writer of cycle rows, which it already is.
2. Keep both remote workers. They have different capabilities and different gates. Document the
   choice in the runbook rather than deleting one.
3. Do not delete `ax-task-worker.mjs` until its two test callers move to the remote transport.
4. Do not route the recovery-only pass through `ax-recovery.mjs`. `start_scheduler` is no longer a
   safe action, and `/ax/v1/recover` now needs `missions:write`.
5. The provider worker stays blocked until `createDurableArtifactVerifier` returns a verdict bound to
   the task id and the provider execution id, and the provider bytes live in the durable artifact
   store. See `docs/MISSION-024-STAGING-ACCEPTANCE.md` gate G for the smallest implementation.
6. The staging acceptance order is `docs/MISSION-024-STAGING-ACCEPTANCE.md`. It replaces the gate
   sketch in `docs/MISSION-023-READINESS.md`.
