# Mission 022 — live acceptance procedure

This branch closes the provider execution lifecycle, makes the D1 artifact store authoritative, and
adds a 20-stage acceptance suite. It does not merge, deploy, write to D1, enable a provider or
contact anyone.

## State at the start of Mission 022

| Item | Value |
| --- | --- |
| `staging/integration` | `8f696c5a` |
| Live staging commit | `ab8000fc` |
| PR #269 | open, head `cb944574`, green |
| PR #267 | merged to `main` |
| PR #262 | open, draft, superseded |

## Defects fixed

| Defect | Fix |
| --- | --- |
| A completed task left its provider execution row open | `reconcileTask` closes the task's rows before completion; a closure failure keeps the task `running` for lease recovery |
| A failed durable bind returned success | It now returns `dispatch_indeterminate` with `uncertain: true`; the row stays `dispatching` and a replay reports `ambiguous` |
| The local artifact store could be read as authoritative | The D1 store is checked first and the verifier requires durability; the local store is never reported as durable |
| A duplicate artifact could replace evidence | First writer wins; a different payload returns `artifact_conflict` |
| Artifact reads ignored ownership | `get` refuses an artifact bound to another task |

## Defects remaining

| Defect | Severity |
| --- | --- |
| A task completed through the server API, not the worker, does not call `reconcileTask` | Medium |
| No remote worker renews its lease during a long provider run | Medium |
| `staging-guard.mjs` is inert when `HABITAT_ENVIRONMENT` is unset | Medium |
| `recovery:write` can advance a mission through `missionRuntime.tick()` | Medium |
| No external notification transport; inbox only | Low |
| `start_scheduler` is still labelled a safe recovery action | Low |

## Gate A — recovery-only observation

Command: `node scripts/nexus-recovery.mjs` with the five identity variables.

Expected writes: 1 supervisor cycle row, 1 event, 0 decisions, 0 reaps. Reads: non-terminal
deliveries, `approval_required` missions, tick runs.

Stop: exit 3, exit 1, `repaired` above 0, `tasksClaimed` above 0, `providerInvocations` above 0.

## Gate B — authenticated task read

Workflow: `Staging tasks read verify` on `main`. Inputs: staging base URL. It needs
`vars.HABITAT_BASE_URL`, `vars.HABITAT_EXPECTED_STAGING_COMMIT` and the
`HABITAT_STAGING_TASKS_TOKEN` secret.

Expected: one authenticated `GET /ax/v1/tasks`, the deployed commit, and 401 for anonymous and bogus
tokens. Read-only.

## Gate C — single scheduler tick

Workflow: `Staging scheduler tick (manual, one shot)` on `main`. Inputs: `confirm=tick`,
`first_mission` empty, `mission_id` empty, `acknowledge_overrun=false`.

Expected writes with an empty queue: one scheduler state update, one tick-run row, operational
events. No task or mission row.

Stop: queue not empty, commit mismatch, provider enabled, overrun reported.

## Gate D — first controlled task

Task: `ci.status` through `scripts/habitat-worker.mjs`. It reads the GitHub Actions API for one
commit. No provider, no spend.

Sequence: create, claim, explicit start, progress, complete with evidence, read back. Duplicate
prevention comes from the stable delivery id.

## Gate E — provider execution

The full ten-step test. It needs the provider URL and key, and
`HABITAT_PROVIDER_EXECUTION_ENABLED=true`. Not prepared beyond the runbook in
`docs/MISSION-021-FINISH-LINE.md`.

## Owner approvals

1. Merge this branch.
2. Deploy the merged commit.
3. Gate A.
4. Gate B.
5. Gate C.
6. Gate D.
7. Gate E, with provider credentials.

Each approval is separate.
