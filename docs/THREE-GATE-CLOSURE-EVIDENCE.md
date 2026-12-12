# Three-gate closure: evidence and scorecard

This document now covers five different evidence layers. They must not be read as one:

| layer | what it is |
| --- | --- |
| **pre-merge branch evidence** | branch `final/three-gate-closure`, head `5ff318f9738f63e7642dfc6620fb7e4b0ce779a3`, based on `3b6ef4015b9e160315fa692ea0aae04a2ded4659`. The tests and reviews below were run on that branch. |
| **post-merge repository state** | merge commit `c9c786ece8a4545645442dffe6a9912507d225ba` on `staging/integration` (PR #278, merged). The code and the 0033 workflow are in that branch. |
| **actual staging deployment evidence** | a read-only `GET /system/status` on `https://habitat-staging-e3ie.onrender.com` at `2026-12-10T03:46:08Z` reported commit `3b6ef4015b9e160315fa692ea0aae04a2ded4659`. **The merged commit is not deployed.** |
| **migration 0033 application evidence** | none. A read-only `sqlite_master` query against the staging D1 database returned **0 rows** for `habitat_ax_scheduler_locks`: the table does not exist there. The owner-dispatch workflow has never been dispatched. |
| **live scheduler tick evidence** | none. No tick has run on the merged code, and none was requested. |

Each gate is reported at the strongest level that was actually demonstrated. A passing unit test is
never reported as staging or live evidence. No production access, D1 write or migration, deployment,
provider activation, recurring schedule, live tick or environment change was performed while
preparing this document.

---

## Gate 1 — credential rollout

### What exists now

- `scripts/staging-credential-inventory.mjs` — a read-only verifier. It prints the consumer →
  credential map computed from the source tree, presence only (never a value), and runs the checks
  below. `--dry-run` performs no network call.
- `.github/workflows/staging-credential-inventory.yml` — manual dispatch only, `contents: read`, no
  schedule, uploads only the redacted JSON/markdown report.
- `docs/CREDENTIAL-INVENTORY.md` — the map, the proof each check gives, and the run procedure.
- `GET /ax/command/scheduler/status` now accepts the scheduler token (`x-scheduler-token`) as well as
  the Ax command bearer credential. The scheduler credential previously had no read-only route, so it
  could not be verified without running a tick. A tick is strictly more authority than this read.

### Live results (2026-12-10, staging only)

Direct run against `https://habitat-staging-e3ie.onrender.com` with the D1 credential that was
already present in the sandbox environment, `HABITAT_STAGING_D1_DATABASE_ID=0fdf1ac9-…` and
`HABITAT_EXPECTED_STAGING_COMMIT=3b6ef401…`:

| check | result |
| --- | --- |
| `staging_host_exact` | PASS |
| `staging_database_identity` | PASS |
| `staging_database_is_not_production` | PASS |
| `staging_identity` (`/system/status`: staging, marked, guard active) | PASS |
| `staging_commit_matches_expected` (live `3b6ef401…`) | PASS |
| `anonymous_request_rejected` (`/ax/v1/tasks`, no credential) | PASS (401) |
| `invalid_token_rejected` (unknown token) | PASS (401) |
| `d1_select_read` (one `SELECT COUNT(*)` on staging D1) | PASS |
| `tasks_token_read`, `command_token_read`, `scheduler_status_read`, `scheduler_token_read` | FAIL: credential not present in this environment |
| `config_HABITAT_STAGING_TASKS_TOKEN`, `config_HABITAT_AX_COMMAND_TOKEN` | FAIL: missing |
| totals | 13 PASS, 5 FAIL (all missing credentials), 2 SKIP (runtime database id not set) |
| script exit code | 1 (a missing credential is a failure, not a pass) |

Authenticated task credential, from the merged manual workflow on `main`:

- Run: https://github.com/kushxwookiex420/Habitat/actions/runs/48457742657 — `success`.
- Steps: configuration gate, staging identity and deployed commit, task read, anonymous 401, invalid
  token 401 — all `success`.

### Defects found in the existing wiring

1. **The GitHub repository variable `HABITAT_D1_DATABASE_ID` holds the production database id**
   (`3a906029-bc64-4e2a-b648-163e34a2d502`), not the staging one. Any workflow that passes that
   variable to a staging job aims at production. The verifier refuses it
   (`production_database_target`). Changing the variable is an environment change and needs owner
   approval.
2. **`HABITAT_EXPECTED_STAGING_COMMIT` is stale** (`1e5fb4cc…`); staging now runs `3b6ef401…`.
   A workflow that asserts it fails for the wrong reason. Changing it is an environment change.
3. `AX_SCHEDULER_TOKEN` had no read-only consumer until this branch. The route change closes that,
   but only after deployment.
4. `.github/workflows/staging-tasks-read-verify.yml` exists on `main` only, not on
   `staging/integration`.

### Credential workflow: present, not dispatched

The workflow is now in `staging/integration` (merge `c9c786ec`). It has **never been dispatched**.
GitHub dispatches a workflow by name only when the file exists on the default branch, so a
`workflow_dispatch` call still needs the file on `main`. That is an owner step, not a script gap:

```
gh workflow run staging-credential-inventory.yml --repo kushxwookiex420/Habitat --ref main
```

No run exists, so the command and scheduler credentials remain unverified. The 13 PASS / 5 FAIL / 2
SKIP result above is the only live credential run on record, and it stays as measured: a missing
credential is a failure, never a pass.

### Gate 1 level

| level | reached |
| --- | --- |
| IMPLEMENTED | yes |
| UNIT TESTED | yes (15 tests, mocked transport) |
| INTEGRATION TESTED | partly (real HTTP + real D1 SELECT against staging; 13 PASS / 5 FAIL / 2 SKIP, exit 1) |
| STAGING VERIFIED | **partly** — task credential yes (run 48457742657); command and scheduler credentials not yet, they need a deployed build and a workflow run |
| LIVE EXECUTION VERIFIED | not applicable |
| INDEPENDENTLY VERIFIED | no |

---

## Gate 2 — free-first provider

### What exists now

`ax-provider-free-model.mjs` (`createFreeModelProvider`) is the execution adapter, separate from the
planner in `ax-providers.mjs`:

- configured only with a non-empty `OPENROUTER_API_KEY` **and** a model on the existing
  `FREE_OPENROUTER_MODELS` allowlist; a paid or unknown identifier leaves it unconfigured with
  "No request was sent";
- one POST `/chat/completions`, body exactly
  `{model, messages:[{role:"user",content}], max_tokens, temperature:0, stream:false}` — no `models`
  fallback array, no route override;
- bounded: `maxTokens` 16–4096 (default 512), prompt ≤ 4000 characters, 1 s–5 min timeout (default
  60 s), `maxTasks: 1`, no internal retry;
- capabilities `["research"]` only; it cannot edit a workspace, run tests or open a PR;
- typed failures: `prompt_invalid`, `not_configured`, `rate_limited` (recoverable), `provider_unauthorized`,
  `provider_http_error` (5xx recoverable), `provider_unreachable`, `provider_response_invalid`;
- the key is closed over, never a property of the object, never in a body, error, log or summary.

`ax-provider-runtime.mjs` registers it from the environment when a key exists
(`HABITAT_FREE_MODEL_PROVIDER=off` removes it). Registration is not activation: the gateway still
refuses every dispatch unless `HABITAT_PROVIDER_EXECUTION_ENABLED` is exactly `"true"`, and that
default was not changed.

### Tests

`tests/ax-provider-free-model.test.mjs` — 22 tests, mocked transport: configuration refusal, free
default, paid-model refusal, exact request construction, timeout and a 429 with exactly one call,
gateway submission, status and cancellation, restart adoption over the same durable store with zero
new provider calls, an ambiguous `dispatching` row that is never resent, durable artifact + refusing
verifier, independent verification only with a matching durable verdict, idempotency replay/conflict,
and `executionEnabled:false` → `provider_execution_disabled` with zero fetches. A running request reports `running` and `cancel()` aborts it; the late answer never overwrites the cancellation.

Restart is tested on both sides of completion:

- **during an in-flight request**: the durable row says `dispatching`; a replacement gateway answers
  `dispatch_indeterminate`, a repeated submit replays as `ambiguous` with `adopted:false`, and the
  replacement makes **zero** provider calls. The first request is still exactly one upstream call.
- **after completion**: a replacement gateway reports `succeeded` and serves the recorded summary and
  verdict from the ledger, with zero provider calls.

The adapter declares `kind: "research.completion"`, `restartResilient: false` and
`missionExecution: false`, in both the object and its health report, and a test asserts it.

### Honest limits

- This adapter is a **research completion adapter, not a mission execution adapter**. It has no
  durable state of its own and cannot resume a request after its process exits. A restart can report
  the recorded state and adopt a finished answer; it cannot continue an unfinished one. Nothing here
  claims restart recovery for mission work, and nothing claims coding-agent capability.
- A chat completion is not a persistent execution engine. One call returns or fails. The durable
  identity is the gateway's execution row; a crash after dispatch leaves it `dispatching`, and the
  gateway answers `dispatch_indeterminate` rather than resending. That is tested.
- The adapter returns text (`artifacts: []`). Byte-level artifact persistence stays on the existing
  `agent.provider` + `ax-durable-artifact-verifier` path.
- No real provider call was made: that needs an `OPENROUTER_API_KEY` and is an activation decision.

### Gate 2 level

| level | reached |
| --- | --- |
| IMPLEMENTED | yes |
| UNIT TESTED | yes (22) |
| INTEGRATION TESTED | yes, in-process: real gateway + durable store + verifier, mocked transport |
| STAGING VERIFIED | no — the merged code is not deployed (staging still reports `3b6ef401…`) and execution is off |
| LIVE EXECUTION VERIFIED | no |
| INDEPENDENTLY VERIFIED | no |

---

## Gate 3 — scheduler timing and lock safety

### What changed

- `ax-bounded-scheduler.mjs`
  - ownership lives in the additive `habitat_ax_scheduler_locks` row (`owner`, `fence`,
    `expires_at`). The table is provisioned **only** by the replay-safe migration
    `migrations/0033_ax_scheduler_fencing.sql` (`CREATE TABLE IF NOT EXISTS` only; no `ALTER TABLE`,
    no `DROP`, no seed). Runtime code never creates or alters it: it runs a read-only capability probe
    and refuses to tick with `fencing_unavailable` when the migration is absent. The reviewed runner
    `scripts/staging-migrate.mjs` verifies the target identity and refuses production before any
    schema statement. The owner-dispatch workflow
    `.github/workflows/staging-d1-0033-scheduler-fencing.yml` (with
    `scripts/staging-d1-0033-gate.mjs`) applies exactly this one file, matching the 0029–0032
    convention, and reads the table back without writing a row;
  - `acquire()` is one conditional UPSERT that increments `fence`; `renew()` and `release()` require
    both owner and fence, so a superseded worker cannot renew or release;
  - `renew()` is accepted **only while the lease is still unexpired** (`expires_at > now` in the same
    UPDATE). An expired lease cannot be revived by its holder; it answers `lease_expired`;
  - `assertOwned({owner, fence, nowMs})` answers for all three conditions at once, and the last
    ownership check before the close uses it;
  - a renewal heartbeat (every `min(hold/3, 5 s)`, at least 250 ms) extends the lease while the tick
    runs; a refused renewal aborts the work signal and records `lock_lost`;
  - a last ownership check runs immediately before the ledger close, and the close itself is fenced;
  - a lost lock is never reported as `ok`, the lock is retained when work is unsettled, and the tick
    refuses with `fencing_unavailable` if either store cannot fence;
  - monotonic (`process.hrtime.bigint`) phase timings: preflight, maintenance, run, mission, settle,
    total. They are returned to the caller and written to the ledger detail when the tick records
    anything other than a pristine `ok`.
- `ax-tick-run-repository.mjs` — `begin({owner, fence})` records the token, and
  `finish({owner, fence})` closes only while that row still holds the same owner, the same fence and
  an **unexpired lease** (`EXISTS … owner=? AND fence=? AND expires_at > ?`), otherwise
  `fence_mismatch`; `reapStale({isOwnerLive})` never reaps a run whose owner still holds an
  unexpired lease.
- `device-command-bridge.mjs` wiring is unchanged: the same store, the same ledger, the same single
  entry point.

### Adversarial tests

`tests/scheduler-lock-fencing.test.mjs` — 21 tests over three layers: a shared-contract fake with the
production methods, the real memory stores, and real SQLite with the production query store,
`createQueryTickRuns` and the reviewed migration.

The four cases the second review asked for:

| case | proof |
| --- | --- |
| expiry without takeover | clock jumps past the lease; `assertOwned` → `lease_expired`, `renew` → `lease_expired`, tick is not `ok`, ledger is not closed `ok` |
| late renewal | renewal at the exact expiry instant is refused (`lease_expired`) and changes nothing; one millisecond earlier is accepted; after a takeover it is `lock_lost` |
| takeover during task writes | `runOnce` receives `ownership`; a guarded task write after the takeover is refused (`lock_lost`) and the write counter stays 0; the tick is not `ok` |
| stale completion | real SQLite ledger: lease lapses with no takeover; `finish({owner, fence})` returns `fence_mismatch` and the row stays `running` |

Also covered: two simultaneous ticks, competing acquire, renewal during a long tick, refused renewal
that aborts and is not `ok`, owner/fence mismatch on release, expired-lease takeover, stale close
after takeover, an executor that ignores `AbortSignal` (lock retained, next tick refused), settlement
past the grace, process death + reap + no duplicate mission pass, restart over a live unsettled tick,
both `fencing_unavailable` refusals, the migration replaying twice on a fresh database, a test that the
migration is the only definition of the ownership table, and the production path where a takeover
mid-tick makes the superseded close return `fence_mismatch` while the row stays open.

### 0033 provisioning: workflow guards, verified in the merged tree

`.github/workflows/staging-d1-0033-scheduler-fencing.yml` is present in `c9c786ec` and is
owner-dispatch only. Checked in the source, not assumed:

| guard | how it is enforced |
| --- | --- |
| owner only | `scripts/staging-d1-0033-gate.mjs` compares `github.actor` with `github.repository_owner`; a non-owner gets `owner_dispatch_required`, `execute=false`, exit 1 |
| exact phrase | `String(env.CONFIRM)` must equal `apply-0033-staging` byte for byte: no trim, no case folding, no prefix match |
| staging ≠ production | `TARGET` and `PRODUCTION` must both be D1 UUIDs and must differ; a malformed id, a missing token or an equal target fails closed before any network call |
| exact-file scope | `STAGING_MIGRATE_FROM: "0033"`, `STAGING_MIGRATE_EXPECT: "0033_ax_scheduler_fencing.sql"`, and the evidence assertion requires `applied == ["0033_ax_scheduler_fencing.sql"]` |
| no writes beyond the migration | after the schema check the workflow runs one `SELECT COUNT(*)`; it never inserts, updates or deletes |
| no other trigger | only `workflow_dispatch`; `permissions: contents: read`; the job only runs on `refs/heads/staging/integration`; `concurrency` prevents two runs |

Weaknesses that remain, stated rather than hidden:

1. **It cannot be dispatched yet.** The file is on `staging/integration`, not on the default branch,
   so GitHub still returns 404 for `workflow_dispatch`. This is an owner step, not a code defect.
2. **No environment-level approval.** The phrase and the owner check are the only gates; there is no
   GitHub Environment protection rule requiring a second approval.
3. **The staging variable can still point at production.** The gate refuses it, but the refusal is
   the only thing standing between a mistyped variable and production. `HABITAT_D1_DATABASE_ID`
   currently holds the production id, which makes the guard do real work rather than pass trivially.
4. **Token validity is not checked by the gate**, only its presence; an invalid token fails closed in
   the migration runner instead.

### Task-level fencing: exact limitation

The tick token is now available to task writers as `ownership` (`owner`, `fence`,
`assertOwned(nowMs)`) on both `runOnce` and `missions.advance`. That is a **guard the writer must
call**. The existing command engine still issues its own per-task lease and does not consult the tick
token, so this branch does **not** claim universal no-overlap for task-level side effects.

What is proven: the token is correct and a writer that checks it before committing is refused after
a takeover or expiry, before the write lands. What is not proven: that every existing task write path
checks it. Closing that gap means threading the ownership guard through every mutating task writer,
which is a separate change with its own review.

### Measured timings

| measurement | value |
| --- | --- |
| previous staging tick (Gate 2) | 71.572 s of work, 60.658 s of ledger time, bound 60 s |
| synthetic 5-tick run in this branch | p50 20 ms, p95 20 ms, max 21 ms, n=5 |
| live staging p50/p95 | **not measured** — a live tick is not authorized |

The synthetic numbers prove the measurement path and the bound, not production behaviour. The only
honest statement about staging duration remains the Gate 2 measurement above.

### Gate 3 level

| level | reached |
| --- | --- |
| IMPLEMENTED | yes |
| UNIT TESTED | yes (21 new + 30 existing bounded-scheduler tests) |
| INTEGRATION TESTED | partly: two schedulers over one shared store, and the real D1 SQL path on SQLite; not two OS processes for this lock |
| STAGING VERIFIED | no — the merged code is not deployed, no tick has run, and the ownership table is absent from staging D1 |
| LIVE EXECUTION VERIFIED | no |
| INDEPENDENTLY VERIFIED | no |

---

## Checks run on the pre-merge branch

These were run at head `5ff318f9…`, before the merge. They are branch evidence, not staging evidence.
The same suite is re-run by this follow-up branch; its result is reported in the follow-up PR body.

| command | result |
| --- | --- |
| `npm run check` | exit 0 |
| `npm test` (full suite) | 2816 tests, 2816 pass, 0 fail |
| `node --test tests/ax-provider-free-model.test.mjs` | 22 pass |
| `node --test tests/scheduler-lock-fencing.test.mjs` | 21 pass |
| `node --test tests/staging-credential-inventory.test.mjs` | 15 pass |
| `node --test tests/command-routes.test.mjs` | 21 pass |
| `node --test tests/staging-migrate.test.mjs` | 14 pass |
| `node --test tests/staging-d1-0033-gate.test.mjs` | 7 pass |
| `node --test tests/ax-nexus-e2e.test.mjs` | 4 pass (fixture applies the reviewed migration) |
| `node --test tests/migration-rollback.test.mjs` | 2 pass (0033 drops and recreates cleanly) |
| `node scripts/migration-check.mjs` | 98 checks, 98 pass, including `0033_ax_scheduler_fencing.sql` |
| `node scripts/staging-credential-inventory.mjs` (live, partial credentials) | exit 1, 13 PASS / 5 FAIL / 2 SKIP (the only live run on record; all five failures are missing credentials) |

## Independent review

An independent review of this branch found four issues that were fixed before the final commit:

1. the verifier could PASS with `AX_SCHEDULER_TOKEN` absent (it was a SKIP); it is now a FAIL;
2. a 200 with an unreadable body could PASS the command read; it now needs a parsed object;
3. the free-model adapter had no in-flight status or cancellation (it only wrote an entry on
   success); a running entry now exists and `cancel()` aborts the request;
4. the ledger-level fencing proof used a fake ledger only; a real SQLite regression test now proves
   the superseded close is refused while the row stays open.

Also corrected: `settle` and `total` timings were written before they were measured, so the ledger
detail always said `settle:0ms`. They are now measured before the detail is rendered.

## Remaining blockers, after the merge

1. Owner must decide on the stale/invalid repository variables: `HABITAT_D1_DATABASE_ID` points at
   production, `HABITAT_EXPECTED_STAGING_COMMIT` is stale.
2. The credential workflow is in `staging/integration` but never dispatched; it still needs the file
   on the default branch before `workflow_dispatch` accepts it. No run exists.
3. Command and scheduler credentials stay unverified until that run exists.
4. The merge is not deployed. Staging still reports `3b6ef401…`, the pre-merge commit.
5. The 0033 workflow exists and is owner-dispatch only, but it has never run, and a read-only query
   confirms `habitat_ax_scheduler_locks` is absent from staging D1. **Order matters:** apply 0033
   before or with the deploy, because ticks fail closed with `fencing_unavailable` until it exists.
   That is safe, but it must not be mistaken for a broken scheduler.
6. No provider activation, no recurring schedule, no limit change was requested or performed.

## Rollback

- Credential inventory: delete `scripts/staging-credential-inventory.mjs`, its test, its workflow and
  `docs/CREDENTIAL-INVENTORY.md`. Nothing else depends on them.
- Scheduler route: revert the one-line middleware change on
  `GET /ax/command/scheduler/status`; the scheduler token then returns 401 on that route again.
- Provider: set `HABITAT_FREE_MODEL_PROVIDER=off` (or remove `OPENROUTER_API_KEY`). Execution was
  never enabled, so no execution state exists to unwind.
- Scheduler: the prior finite-TTL build ignores `habitat_ax_scheduler_locks`. Reverting the module
  leaves the table untouched and harmless; drop it only with owner approval.
