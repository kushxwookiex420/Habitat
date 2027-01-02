# Mission 055 — Live staging autonomy evidence

This mission does not add autonomy behaviour. It adds the one thing the project was missing: a
command that can only report a capability as live when the live staging service actually showed it.

## The command

```bash
node scripts/live-staging-acceptance.mjs
node scripts/live-staging-acceptance.mjs --expected-commit <sha>
node scripts/live-staging-acceptance.mjs --offline .scratch/mission-055/snapshot.json
```

It issues `GET` requests only, to one pinned host (`habitat-staging-e3ie.onrender.com`), and refuses
anything else — including every production host — before a request is built. It cannot deploy,
migrate, tick the scheduler, enable recurring execution, activate a provider, notify anyone, or
spend money. The credential is read from the environment only and is never printed or written to the
report.

Output: `.scratch/mission-055/live-acceptance.json`.

## Classification

| Label | Meaning |
| --- | --- |
| `VERIFIED_STAGING` | The live response showed the positive condition in this run. |
| `DEGRADED` | The live response was readable but the condition is stale, false or disabled. |
| `BLOCKED` | The evidence could not be obtained, or an owner gate must be flipped first. |
| `NOT_IMPLEMENTED` | The deployed build reports no such subsystem at all. |
| `VERIFIED_SIMULATED` | Proven only by the local suites, read from the acceptance matrix. |

A module existing, a flag being on, or a previous report's claim is never enough. The report carries
the evidence object and blocker code for every capability, so the label can be checked.

## What each capability needs before it can be `VERIFIED_STAGING`

| Capability | Live evidence required |
| --- | --- |
| `staging_identity` | `environment.name=staging`, `marked=true`, `databaseGuardActive=true` |
| `deployment_commit` | `commit` present in `/system/status` |
| `durable_task_store` | `storage.adapter=cloudflare-d1`, `durable=true`, `state=ready` |
| `migration_0031` | provider-gateway schema verified for `0031_ax_provider_executions` |
| `migration_0032_artifacts` | an artifacts component reporting ready |
| `scheduler_readable` | scheduler component configured |
| `scheduler_freshness` | `fresh=true` and `serviceState=healthy` |
| `scheduler_executor_gate` | `executorEnabled=true` |
| `mission_queue` | mission store initialized |
| `mission_execution` | at least one mission reached completion |
| `workforce` | workforce store initialized |
| `independent_verification` | at least one verified result |
| `restart_recovery` | recovery state fresh with a successful last run |
| `failure_retry` | an observed scheduler failure or failed result |
| `owner_notifications` | a notification ledger with a confirmed delivery, or the credential to read it |
| `provider_adapters` | at least one provider configured with the execution gate on |
| `device_bridge` | a paired device that is not offline |
| `status_redaction` | `secretsExposed=false` |
| `production_isolation` | no request was made to a production host |

## Activation boundaries closed here

`staging-scheduler-tick.yml` and `staging-ax-execution.yml` no longer have a `push` trigger on a
request file. A tick can claim and run queued work and an Ax run executes an objective, so both were
automatic execution paths reachable by an ordinary commit. They are now owner-dispatched only, gated
on `github.actor == github.repository_owner`, and the tick's dispatch input is authoritative (a
committed request file can no longer override it).

`tests/autonomy-activation-boundaries.test.mjs` locks this in and records the older request-file
workflows that are the owner's existing decision, so a new automatic execution path fails CI instead
of appearing silently.

Recurring staging execution remains behind `HABITAT_STAGING_SCHEDULER_ENABLED`, compared against the
literal `true`, defaulting off.

## Owner activation sequence

1. Merge the canonical stack (`#190 → #192 → #193 → #194 → #199 → #201 → #202 → #203 → #204 → #205 → #206`).
2. Confirm the staging Render service deploys the merged staging commit. It currently runs
   `8b9a0fd8`, which predates the durable-artifact merge `#188`; the report says so as a blocker.
3. Dispatch **Staging D1 migration 0032 only (owner dispatch)** with `apply-0032-staging`.
4. Provide a staging Ax credential to the runner (`HABITAT_AX_COMMAND_TOKEN`, environment only).
5. Dispatch **Staging scheduler tick (manual, one shot)** with `tick`.
6. Rerun `node scripts/live-staging-acceptance.mjs --expected-commit <merged sha>`.
7. Only after that report shows the operating loop's capabilities as `VERIFIED_STAGING`, set
   `HABITAT_STAGING_SCHEDULER_ENABLED=true` to enable recurring execution.

Steps 3, 5 and 7 are owner actions. This mission does not perform them.

## Evidence recorded on 2026-12-07

- **Manual tick** (`staging-scheduler-tick.yml`, run `47889610323`, branch head `4f17f1b0`): every step passed — staging target and credential gate, staging-D1 binding probe, read-only scheduler status, one tick, durable-record confirmation, duplicate-protection probe.
- **Durable write/read**: the scheduler row moved from `2026-12-05T02:58:39.318Z` to `2026-12-07T18:22:00.100Z`, revision 6, read back from staging D1 by the workflow itself.
- **Truthful refusal**: the tick returned `ok:true` with `executor_unavailable`, `agent_at_capacity`, `independent_verification_required` and `provider_unconfigured` inside. It did not report work it could not verify.
- **Live classification after the tick**: 11 `VERIFIED_STAGING`, 2 `DEGRADED`, 6 `BLOCKED`, 0 `NOT_IMPLEMENTED`.
- **Deployment**: the Render service `habitat-staging-e3ie` is free plan, branch `staging/integration`, auto-deploy off. It runs `8b9a0fd8` while the branch head is `70dd1617`, so the merged durable-artifact work is not deployed yet.
- **Isolation**: the staging and production D1 identifiers are distinct UUIDs, the service reports `environment=staging` with `databaseGuardActive=true`, and the tick workflow refuses to run if the two identifiers match. No production host was contacted by any command in this mission.

## Residual risk

Thirteen older push-triggered request-file workflows remain as the owner left them (listed in the
boundary test). They are not part of the canonical stack and were not changed here.
