# Mission 021 — finish-line runbook

This branch makes the recovery pass fail-closed, fences the provider worker to the exact staging
identity, and adds deterministic restart/failure acceptance tests. It does not deploy, merge, write
to D1 or enable a provider.

## What changed

| Area | Change |
| --- | --- |
| `scripts/nexus-recovery.mjs` | Required staging and production D1 identities; malformed, mismatched and production targets refused; failed task or mission reads fail the pass; empty and missing tables are distinguished; report redacts tokens, D1 URLs and database ids |
| `scripts/habitat-agent-worker.mjs` | Exact staging host, production host, staging D1 id and production D1 id required; localhost, non-HTTPS, ports, paths, credentials, query and fragment refused before any claim |
| `tests/nexus-recovery.test.mjs` | 20 tests, including 10 adversarial failure paths |
| `tests/agent-worker-staging-guard.test.mjs` | 14 tests, including a fetch spy that proves no network call on refusal |
| `tests/mission-021-restart-acceptance.test.mjs` | 19 restart and failure scenarios, each asserting persisted state |

## Identity requirements

Recovery:

```
CLOUDFLARE_ACCOUNT_ID
HABITAT_D1_DATABASE_ID
HABITAT_D1_API_TOKEN
HABITAT_EXPECTED_STAGING_D1_DATABASE_ID
HABITAT_PRODUCTION_D1_DATABASE_ID
```

The target must equal the expected staging id and differ from the production id. A missing or
malformed value exits 3 before any read.

Worker:

```
HABITAT_BASE_URL
HABITAT_STAGING_HOST
HABITAT_PRODUCTION_HOST
HABITAT_STAGING_D1_DATABASE_ID
HABITAT_EXPECTED_STAGING_D1_DATABASE_ID
HABITAT_PRODUCTION_D1_DATABASE_ID
HABITAT_WORKER_TOKEN
WORKER_ID
HABITAT_AGENT_ARTIFACTS_DIR
HABITAT_PROVIDER_EXECUTION_ENABLED=true
HABITAT_AGENT_PROVIDER
HABITAT_OPENHANDS_BASE_URL
HABITAT_OPENHANDS_API_KEY
CLOUDFLARE_ACCOUNT_ID
HABITAT_D1_API_TOKEN
```

Every refusal happens before the first claim.

## Recovery-only observation (approval A)

Command:

```
node scripts/nexus-recovery.mjs
```

Expected writes on the current staging ledger:

| Write | Count |
| --- | --- |
| Supervisor cycle row | 1 |
| Cycle event | 1 |
| Recovery decisions | 0 |
| Reaped cycles | 0 |
| Reaped tick runs | 0 |

Reads: non-terminal task deliveries, `approval_required` missions, tick-run rows.

Stop conditions: exit 3, exit 1, `repaired` above 0, `tasksClaimed` above 0, `providerInvocations`
above 0, or any write outside the four audit tables.

## One-shot scheduler observation (approval B)

Workflow: `Staging scheduler tick (manual, one shot)` on `main`. Inputs: `confirm=tick`,
`first_mission` empty, `mission_id` empty, `acknowledge_overrun=false`. The job runs only for the
repository owner.

Expected writes with an empty queue: one scheduler state update, one tick-run row, operational
events. No task or mission row.

Stop conditions: queue not empty, deployed commit differs from the expected commit, provider
execution enabled, or the tick reports an overrun.

## Deterministic task test (approval C)

Task type: `ci.status` through `scripts/habitat-worker.mjs`. It reads the GitHub Actions API for one
commit. No provider, no spend.

Sequence: create the task, claim, explicit start, progress, complete with evidence, read back.
Duplicate prevention comes from the stable delivery id.

It proves steps 1–5, 9 and 10 of the operating loop. Steps 6–8 need the provider worker in this
branch, a provider URL and key, and `HABITAT_PROVIDER_EXECUTION_ENABLED=true`.

## Remaining owner approvals

1. Merge this branch to `staging/integration`.
2. Deploy the merged commit to staging.
3. Run the recovery-only observation.
4. Dispatch one scheduler tick.
5. Submit and claim the `ci.status` task.
6. For the full ten-step test: set the provider URL and key and enable provider execution.

Each approval is separate. None is implied by another.
