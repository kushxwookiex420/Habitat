# Mission 056 — unblock the first verified staging mission

## What was actually wrong

The staging tick returned four refusal codes. Each one traces to a specific place, not to a missing
credential:

| Code | Source | Cause |
| --- | --- | --- |
| `executor_unavailable` | `ax-mission-engine.mjs` task execution: `const execute = executors[agent.adapterId]; if (typeof execute !== "function")` | The engine defaults an unspecified task requirement to `"coding"`. No mission worker has `"coding"`; only `coder.workforce` does, and its adapter is `habitat-planner`, which the mission executor map does not mount. So the agent is selected and then cannot be executed. |
| `agent_at_capacity` | `ax-workforce.mjs` `assign()`: `activeFor(agent.id).length >= agent.availability.maxConcurrent` | The plan-only agent already holds an active assignment from an earlier tick, so a second assignment to it is refused. Correct behaviour, wrong agent for the work. |
| `independent_verification_required` | `ax-workforce.mjs` `finalize()` when `verifierAgentId` is null | The workforce runner has no executor for the registered verification adapter (`habitat-verifier` is absent from `defaultExecutors()` in `ax-workforce-runtime.mjs`), so it finalizes with no verifier and records `unverified`. |
| `provider_unconfigured` | `ax-providers.mjs`: `configured.length === 0 ? "provider_unconfigured"` | No model provider is configured. This is expected and is not needed for the read-only mission. |

The mission worker kit was already present and mounted: `worker-executors.mjs` registers
`worker-engineering` (`eng.repo`), `worker-qa` (`qa.tests`), `worker-research`, `worker-business`,
`worker-content`, `worker-operations` and `worker-verifier` (`verifier.recompute`), and
`mission-runtime.mjs` mounts `createMissionExecutors({ kit })`. A mission whose task requires
`"engineering"` already has a real zero-cost, no-network executor and an independent recompute
verifier. The defect was the default requirement, plus agent selection that could pick an agent the
mission map cannot execute.

## The change

- `ax-mission-engine.mjs`: the default task requirement is now `["engineering"]` (the capability the
  read-only repository worker actually has), and the implicit two-task plan is a repository analysis
  followed by an allowlisted test-file run instead of `["coding"]` + `["coding","tests"]`.
- `ax-mission-engine.mjs` `agentFor()`: only agents whose `adapterId` is present in the mounted
  executor map may be selected. A task that cannot be executed now fails as `no_eligible_agent`
  before an assignment is created, instead of failing later as `executor_unavailable`.

No new provider, adapter, account or paid service was added. The worker path reuses
`worker-executors.mjs` and `mission-pipeline.mjs`.

## The first mission

`scripts/staging-first-mission.mjs` submits exactly one mission:

- objective: analyse the repository tests tree;
- one task, `requires: ["engineering"]`, one acceptance criterion;
- idempotency key `staging-first-mission-v1`, so a re-dispatch replays instead of creating a second
  mission;
- constraints declare read-only, no external action, no deploy, no spend.

It follows the mission to a terminal state, then performs a second independent read of the same
mission and compares the state and per-task verifier. The outcome is `VERIFIED_INDEPENDENT_RESULT`
only when every task completed, the verifier is a different agent from the implementer, the
implementer produced evidence, the verifier produced its own recomputed evidence, and at least one
check ran with zero failures. A completed mission without that is reported `DEGRADED`; a blocked or
failed mission is reported `BLOCKED` with the recorded task error.

`staging-first-mission.yml` runs it: manual dispatch only, repository owner only, exact phrase
`run-first-mission`, staging pinned, staging database identity checked against production before any
request. It never ticks, deploys, migrates or enables anything.

Advancing the mission requires the separate owner dispatch of `staging-scheduler-tick.yml`.

## Order of operations (owner)

1. Merge the canonical stack and deploy the merged commit to staging.
2. Dispatch **Staging first verified mission** with `run-first-mission`.
3. Dispatch **Staging scheduler tick (manual, one shot)** with `tick`.
4. Re-run the mission driver with `--evidence --mission <id>` (or wait for the workflow's poll window).

Step 2 and 3 are separate on purpose: submitting work and executing work are different decisions.

## Boundaries

No merge, deploy, Render restart, migration, recurring execution, provider activation, notification,
publish, purchase, customer contact, phone command or production request is performed by this work.
The thirteen legacy request-file workflows were converted to owner dispatches; no workflow is
triggered by a push to a request file any more, and the boundary test asserts that set stays empty.
