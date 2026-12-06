# First useful workload: `workload.repo_health`

This is the first Habitat workload that produces genuinely useful output inside the authorized,
non-consequential boundary. It reports the operational health of the repository itself, with
verifiable evidence, using only local reads.

**Status: implemented and unit/integration-test verified. Not yet run as a live staging task** (that
needs owner approval for a staging D1 write and `NEXUS_RUNTIME_ENABLED`).

## What it does

`workload.repo_health` reads a fixed set of files inside the repository and reports whether the
operating system's own durable pieces are present and wired:

| Check | Fact |
|---|---|
| `package_scripts` | `package.json` has `scripts.check`, `scripts.test`, `scripts.migrations:check`, `scripts.migrations:rollback`, `scripts.tick` |
| `required_docs` | `docs/OPERATIONS_ARCHITECTURE.md`, `docs/OPERATIONS_RUNBOOK.md`, `docs/COCKPIT_GUIDE.md` |
| `control_modules` | `ax-execution-controls.mjs`, `ax-bounded-scheduler.mjs`, `ax-control-routes.mjs` |
| `recovery_modules` | `ax-tick-run-repository.mjs`, `ax-checkpoint-d1.mjs` |
| `tick_entrypoint` | `scripts/nexus-tick.mjs` |

It performs no network request, runs no command, writes nothing, and has no external actions. It costs
nothing: no paid service is involved.

## Exact inputs

The input schema is closed. An unknown field is refused, so a task cannot smuggle in a path:

```json
{ "checks": ["package_scripts", "required_docs"], "maxEntries": 12 }
```

- `checks` — optional non-empty subset of the five names above (duplicates are collapsed).
- `maxEntries` — optional integer `1..200`, an evidence ceiling. The mount ceiling also applies; the
  tighter one wins.

There is no path input by design. Every file the adapter reads is a constant. Each constant is
resolved with `realpath` and re-checked against the shared read-only prefix allowlist, so the adapter
cannot read outside the repository even if a constant were changed by mistake.

## Evidence format

One line per check, deterministic (no timestamps, no absolute paths):

```
check:ok:<name>
check:missing:<name>:<first missing file>
check:unreadable:<name>:<code>        e.g. check:unreadable:package_scripts:path_refused
check:timeout:<name>
```

A finding is **evidence and a decision**, never a blocker. A report that finds something wrong is a
successful report; `blockers` is reserved for invalid input, an unreadable root and an aborted run.
The summary is `Repository health: <passed>/<total> checks passed (read-only report, no external action).`

## Submitting it

The task body is exactly what `POST /ax/command/tasks` accepts:

```json
{
  "objective": "Produce a deterministic read-only repository health report with verifiable evidence.",
  "role": "ax",
  "adapter": "workload.repo_health",
  "input": {},
  "idempotencyKey": "workload.repo_health:v1",
  "priority": 0
}
```

`repoHealthTask()` in `ax-workload-readonly.mjs` returns this body. The deterministic idempotency key
means a duplicate submission **replays** the existing task instead of creating a second one. Build one
with `repoHealthTask({ idempotencyKey: "workload.repo_health:<scope>" })` when a distinct run is
intended.

- **Risk class:** `read_only` — it needs no owner approval.
- **Execution:** through the ordinary fenced worker path, so lease, checkpoint, retry and the control
  plane's pause/stop/limits all apply unchanged.
- **Where it runs:** it is registered in `nexus-adapter-registration.mjs` alongside `repo.inspect`,
  `task.inspect` and `runtime.health`, and passes `assertReadOnlyAdapters`.

## Workload definition

`repoHealthWorkload()` returns a definition that validates with the existing contract
(`ax-workloads.validateWorkload`): kind `workflow_tracking`, `riskClass: "read_only"`, no external
actions, `requiredEvidence` naming the evidence prefixes, and estimate-only economics with zero
expected revenue and zero expected cost.

## Deliberately not done

- No customer outreach, publishing, listing change, purchase or account change.
- No website fetch, no external API, no shell command.
- No claim of business revenue: economics are `estimate: true` with zero cost and zero revenue.
- Not yet executed against live staging: that requires owner approval (persistent runtime + a D1
  write). The code path it would use is the same one the existing `runtime.health` task already
  proves.

## Verifying locally

```bash
PATH=/tmp/node22/bin:$PATH node --test tests/ax-workload-readonly.test.mjs
```

The tests cover: real-repository report, deterministic evidence, no network, refusal of unknown and
path-like inputs, prefix confinement, evidence ceiling, registration/policy acceptance, workload
validation, command-API body shape, and pre-aborted signals.
