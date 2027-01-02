# Mission 020 — finish line

This document states what is verified, what this branch adds, and the exact owner gates that remain
between the green worker implementation and a headless agent that runs in staging without the owner
opening Nexus.

It does not claim a live provider run. No provider execution, deployment, migration, D1 write,
secret change or merge was performed while preparing it.

## 1. Reconciled state (2026-12-09)

| Item | Verified value |
| --- | --- |
| Issue | #149, open, "Milestone 020 — ChatGPT ↔ Habitat connection operational" |
| PR | #262, open, draft, `mission/020-worker-transport-verified` → `staging/integration` |
| Reconciled start | `2ac012c25585774b0863ba30c589330b3edc82c2` (4 commits above the old base) |
| Base | `staging/integration` at `e5032aec5b6e06fc03a00c3cbb4701e7f9772a27` (PR #263, task acknowledgment split from start) |
| Earlier base | `167ccbca26cacf19637678770fd7b3e77d17422b` (the base the PR opened against) |
| Mergeability | `mergeable: true`, `mergeable_state: clean` after merging #263 |
| AX PR checks (pre-merge) | run [48367256379](https://github.com/kushxwookiex420/Habitat/actions/runs/48367256379) — success at `2ac012c2` |
| Habitat Build Test (pre-merge) | run [48367256360](https://github.com/kushxwookiex420/Habitat/actions/runs/48367256360) — success at `2ac012c2` |
| AX PR checks (post-merge) | run [48374812202](https://github.com/kushxwookiex420/Habitat/actions/runs/48374812202) — success at `3c4c5969` |
| Habitat Build Test (post-merge) | run [48374812223](https://github.com/kushxwookiex420/Habitat/actions/runs/48374812223) — success at `3c4c5969` |
| Deployed staging | `167ccbca26cacf19637678770fd7b3e77d17422b`, environment `staging`, healthy (read 2026-12-09T18:18:51Z) |
| Staging autonomy | `overall: STALE`; `scheduler: STALE`; `provider_gateway: MOUNTED, execution_disabled_by_owner` |
| Default branch | `main` at `ed3c5a41` (PR #249), public repository |
| Repository secrets | `HABITAT_AUTONOMOUS_SCHEDULER_TOKEN`, `HABITAT_AX_COMMAND_TOKEN`, `HABITAT_BASE_URL`, `HABITAT_D1_API_TOKEN` |
| Repository variables | `CLOUDFLARE_ACCOUNT_ID`, `HABITAT_BASE_URL`, `HABITAT_CONTENT_BASE_URL`, `HABITAT_D1_DATABASE_ID`, `HABITAT_EXPECTED_STAGING_COMMIT`, `HABITAT_STAGING_D1_DATABASE_ID`, `NEXUS_D1_TEST_DATABASE_ID` |
| Scheduled staging rail | `habitat-staging-nexus-worker.yml` is on `main`; its last scheduled run (48312908122, 2026-12-09T13:29Z) is `skipped`; the gate variable `HABITAT_STAGING_AUTONOMY_ENABLED` is not set |
| Task worker workflow | `habitat-task-worker.yml` is not on `main`, so GitHub never registers or schedules it |

Three facts follow directly from this state and are the reason the mission is not finished:

1. **Automatic delivery exists, but it is switched off and read-only.** `main` schedules
   `habitat-staging-nexus-worker.yml` every 15 minutes; it checks out `staging/integration` and runs
   `scripts/nexus-tick.mjs`. Every scheduled run is `skipped` because `HABITAT_STAGING_AUTONOMY_ENABLED`
   is not set. When it is on, the job is still read-only and has no provider adapter, so it cannot run
   an agent.
2. **The delivery task worker and the recurring scheduler are not on `main`.** `habitat-task-worker.yml`,
   `habitat-agent-worker.yml` and `staging-scheduler-recurring.yml` are absent from the default branch.
   The staging autonomy report agrees: the scheduler is `STALE`.
3. **No provider execution is possible on staging.** The gateway is mounted but reports
   `execution_disabled_by_owner`. The existing deterministic worker also has no provider adapter.

## 2. Documented external trigger for Freebuff Cloud

Checked against the published documentation, not against the product UI or internal endpoints:

- Freebuff Docs describe Cloud workspaces, chats and Sites, but publish **no public API or webhook to
  start an agent run from another service**. The Browser page states the browser is "not a public
  API"; the docs also state that their documentation JSON "is not a promised public API".
  <https://docs.freebuff.page/cloud/>, <https://docs.freebuff.page/api-keys/>
- The only documented programmatic surface is the **Freebuff API**, an OpenAI-compatible chat
  endpoint whose key is created and **funded** in the account; keys are billed to their owner.
  <https://docs.freebuff.page/api-keys/>
- The official **Codebuff SDK** (`@codebuff/sdk`, currently 0.10.7, published) can start an agent run
  from Node. It requires an API key and, per its own README, runs are billed through the API-key path.
- There is no documented free, headless, external trigger. The free session flow is a CLI/UI session,
  not a service trigger.

Therefore this mission does **not** use Freebuff Cloud as the provider. Using it would require a
funded credential (owner action) and would spend money (forbidden here). The provider-neutral path in
this repository — the agent provider gateway plus a self-hosted OpenHands adapter over its documented
REST shape — is the route that can stay at `$0`.

## 3. What this branch adds

PR #262 previously hardened the deterministic worker (`ci.status` only). That worker is honest, but it
is not an agent: it cannot receive a prompt, run a model and return verified work.

This branch adds the missing transport, without giving it new authority:

### `ax-agent-task-worker.mjs`

One bounded tick over the durable task-delivery contract:

1. **Acknowledge** — `POST /ax/v1/tasks/claim-next` records a durable acknowledgment and returns the
   task id. The row is left in `acknowledged`. Until that call succeeds the worker reports `idle`; it
   never claims to have received a delivery it did not claim.
2. **Start** — `POST /ax/v1/tasks/:id/start` is a second authenticated transition by the same lease
   owner. The worker reads the task back and requires `running` before it interprets the directive.
   This is the contract PR #263 established: an acknowledgment is not permission to execute.
3. **Read and parse** — the started row is read. Only the explicit directive
   `/habitat-task agent.run {json}` is executable. The JSON body carries `prompt`, an optional
   `scope` from the fixed capability ladder, an optional `provider` and an optional `artifactName`.
   Every other kind, malformed JSON, an empty prompt and an unknown scope are parked as `blocked`;
   task text never becomes a shell command.
4. **Dispatch through the approved provider** — `createAgentProviderGateway` enforces the granted
   capability ladder, the configured flag, the kill switch, concurrency, resource limits and the
   execution gate. An unconfigured provider fails the task; it is never treated as a success.
5. **Idempotency per delivery, not per attempt** — the key is `delivery:<taskId>`. A reclaimed lease
   re-sends the same key, so a restarted worker adopts the recorded execution instead of starting a
   second one. Attempt numbers are deliberately excluded: they change on reclaim, and a key that
   changes with them would duplicate real external work after a crash.
6. **Progress and renewal** — the worker writes progress notes through the authenticated route and
   renews its lease while the provider runs. A renewal refused with `409` means the lease is gone;
   the worker stops without writing a terminal state.
7. **Verification before completion** — a provider's `succeeded` is not a result. The worker fetches
   the result and calls the independent verifier. Only `verified === true` produces `completed`.
   Anything else is persisted as `failed` with `verification_refused` and the verifier's reason.
8. **Read-back** — after completion the worker re-reads the task and reports `completed` only if the
   durable state agrees. A mismatch is reported as `task_readback_mismatch`, not smoothed over.
9. **Uncertain outcomes stay open** — an indeterminate dispatch, an unreachable provider, a
   concurrency limit or a timeout leaves the ledger running. The lease sweep recovers it; nothing is
   marked complete to make a run look clean.

### `scripts/habitat-agent-worker.mjs`

The deployable entry point. It refuses before claiming when any of these is absent:

- `HABITAT_BASE_URL` (https; production hosts are refused by the workflow gate)
- `HABITAT_WORKER_TOKEN` (a `tasks:write` gateway client token)
- `WORKER_ID`
- `HABITAT_PROVIDER_EXECUTION_ENABLED=true` (owner activation gate)
- `HABITAT_AGENT_PROVIDER=openhands` and the self-hosted provider URL and key
- `HABITAT_AGENT_ARTIFACTS_DIR` (where the provider materializes output for verification)
- `CLOUDFLARE_ACCOUNT_ID`, `HABITAT_STAGING_D1_DATABASE_ID`, `HABITAT_D1_API_TOKEN`
- the staging database id must differ from `HABITAT_D1_DATABASE_ID` (production)

The durable execution store is required, not optional. Without it a restarted worker cannot adopt the
execution it already dispatched, and a second process would start duplicate external work.

### `.github/workflows/habitat-agent-worker.yml`

A schedule (`*/15 * * * *`) plus manual dispatch, pinned to `staging/integration`, with a gate that
requires the exact staging host `https://habitat-staging-e3ie.onrender.com` (so a production or
arbitrary host is refused), a present staging database id that differs from production, and a
configured Cloudflare account. It passes the provider key and the task token as
secrets and redacts token-shaped output.

This file is on the staging branch only. **It has no automatic trigger until the same file exists on
`main`.**

## 4. What is proven, and by what

Local, on this branch:

- `node --test tests/agent-task-worker.test.mjs` — **12/12 pass** against the real Express gateway
  routes, the real nonce/scope/rate-limit middleware, a real sqlite copy of the 0025 task ledger and
  the 0031 provider-execution table. The external agent is a fixture; no host, account or key is used.
  Covered:
     - authenticated acknowledgment → separate authenticated start → progress → dispatch →
    verification → durable completion, with the authenticated client recorded as lease owner and the
    evidence carrying the execution id, provider id and verifier id;
  - a failed provider execution persisted as `failed`, never `completed`;
  - a verifier refusal persisted as `failed`;
  - an ungranted scope refused before any external call;
  - an unconfigured provider failing closed with no dispatch;
  - an unsupported directive parked as `blocked` and never executed;
  - a reclaimed lease after a sweep adopting the same execution, with exactly one provider submit
    across the restart;
  - a lost lease stopping the worker before any terminal write;
  - invalid configuration making no network call;
  - the CLI refusing on a missing activation gate, a staging/production database collision, a missing
    provider key, an unknown provider and a cloud OpenHands host;
  - the file-artifact verifier re-reading bytes, hashing them, and refusing missing or empty output.
- `node --check` passes on both new modules.

Not proven anywhere yet:

- A live staging provider execution, because provider execution is disabled by owner on staging and
  no self-hosted provider is configured.
- That GitHub schedules the worker, because the workflow is not on `main`.
- A real agent's output passing the file-artifact verifier end to end, because no provider has run.

## 5. Owner gates

Each gate is separate. Approval of one does not approve another.

### Gate 1 — Workflow on the default branch (required for any automatic trigger)

GitHub ignores `schedule` on a non-default branch. There are two ways to turn on automatic agent
delivery. This branch proposes the first, and records the second so the owner can choose.

**Option A (proposed): add one self-contained file to `main`.**

- `.github/workflows/habitat-agent-worker.yml` (identical content to this branch)

It reuses the proven pattern of the existing staging rail: a 15-minute cron, an explicit checkout of
`staging/integration`, an exact staging-host pin, a distinct staging database check, a separate
concurrency group and a 15-minute timeout. It leaves the existing read-only workflow untouched, so
turning the agent on cannot change the read-only tick's behavior.

**Option B: add one job to the existing `habitat-staging-nexus-worker.yml`.** Reuses its verified
preflight and its `HABITAT_STAGING_AUTONOMY_ENABLED` gate, but edits a default-branch workflow that is
currently deployed and read-only, which is a larger change to review. Not proposed by this branch.

Why the file checks out `staging/integration` explicitly: `main` is at `ed3c5a41` and does not contain
the worker transport, the gateway task routes or the provider adapters. Checking out the staging
branch is what makes the scheduled job run the code that is actually deployed to staging. It does not
deploy, merge or promote anything.

Suggested owner review: read the file, confirm the cron, the production-host refusal, the checkout
ref and the secret names. No value is in the file.

Either option can be tested first with a manual `workflow_dispatch`, which needs no schedule and no
default-branch gate beyond the file existing on `main`.

### Gate 2 — Task credential

Create a gateway client token with **only** `tasks:write`, scoped to staging, and save it as the
repository secret `HABITAT_STAGING_TASKS_TOKEN`. No other scope is needed. Do not reuse the owner or
`HABITAT_AX_COMMAND_TOKEN` credential.

`tasks:write` already includes task read-back (`GET /ax/v1/tasks/:id`), which the worker uses.

### Gate 3 — Provider

Start a self-hosted OpenHands service reachable over https from GitHub Actions, then save:

- `HABITAT_OPENHANDS_BASE_URL` (secret)
- `HABITAT_OPENHANDS_API_KEY` (secret)

The adapter refuses cloud vendor hosts (`openhands.ai`, `openhands.dev`, `all-hands.dev`) on purpose;
it is built for a self-hosted deployment. The provider must write its declared artifacts into the
directory passed as `HABITAT_AGENT_ARTIFACTS_DIR`. If it does not, the verifier refuses and the task
fails — that is the intended behavior.

### Gate 4 — Provider-execution schema

The durable store uses `habitat_ax_provider_executions` (migration 0031). If staging does not have it,
the worker refuses at the first dispatch with `execution_store_unavailable`; it does not fall back to
an in-memory store. Apply 0031 through its existing owner-gated workflow
`staging-d1-0031-provider-executions.yml`. Do not touch 0032.

### Gate 5 — Activation flag

Set `HABITAT_PROVIDER_EXECUTION_ENABLED=true` on the staging service environment. This is the same
flag the autonomy report currently shows as `execution_disabled_by_owner`. Without it the gateway
refuses every dispatch with `provider_execution_disabled`.

## 6. Staging acceptance protocol (after the gates)

Record for every step: UTC timestamp, task id, exact commit SHA, workflow run ids and the staging
`/system/status` commit.

1. **Identity** — `GET /system/status` on staging. Require `environment.name = staging`,
   `marked = true`, `databaseGuardActive = true` and the expected commit. No request otherwise.
2. **Submit one mission** — ChatGPT-compatible submission with a fixed `idempotencyKey`. Record the
   mission id. Submit the same body again: same mission id, no second row. Submit a changed body with
   the same key: `409 idempotency_conflict`.
3. **Read-back** — `GET` the mission with the same credential. Record the terminal or running state.
4. **Deliver one task** — a directive comment `/habitat-task agent.run {"prompt":"...","scope":["research"]}`
   through the signed GitHub intake. Record the `taskId` and `state=queued`. The intake receipt is not
   execution; say so.
5. **Let the schedule claim and start it** — do not dispatch the worker by hand. Wait for the
   scheduled run of `habitat-agent-worker.yml`. Record the workflow run id, the worker's JSON line and
   the two transitions: `acknowledged` at claim time, then `running` only after the authenticated
   start. Record the lease owner and the attempt count. (The existing
   `habitat-staging-nexus-worker.yml` is read-only and is not this step.)
6. **Provider execution** — record the `executionId`, the provider id and the provider's own
   execution id. Confirm the progress note exists on the task.
7. **Verification and completion** — record `verified=true`, the verifier id and the evidence object
   on the task. A provider `succeeded` without a verifier verdict is not completion.
8. **Independent read-back** — a second `GET` must return the same terminal state, evidence and
   provider execution id.
9. **Recovery** — submit a second task, let the worker claim it, then interrupt the worker (cancel the
   workflow run) while the provider is running. Wait for lease expiry, let the next scheduled run
   recover it, and prove exactly one provider submission across both runs by comparing the durable
   `habitat_ax_provider_executions` row count for that task.
10. **No-Nexus proof** — the only actor actions are the mission submission and the directive comment.
    No scheduler tick, no worker dispatch, no approval and no Nexus prompt are issued by the owner.
    The workflow run ids and timestamps are the evidence.

Mission 020 is complete only when steps 1–10 pass in staging. Local tests do not satisfy them.

## 7. Residual risks

- **At-most-once, not exactly-once.** A crash between the provider accepting work and the durable
  bind leaves a `dispatching` row. The gateway will ask the provider about the deterministic execution
  id; if the provider cannot answer, the dispatch is `indeterminate` and is never resent. Work may be
  lost in that window; it is not duplicated. This is deliberate.
- **Provider artifact materialization.** Verification depends on artifacts being readable in
  `HABITAT_AGENT_ARTIFACTS_DIR`. A provider that keeps output only in its own store will fail
  verification. That is a real integration task, not a bug to bypass.
- **OpenHands REST paths are caller-configurable and not verified against a live service here.** The
  adapter takes path overrides; a mismatch shows up as `provider_http_error` and a failed task.
- **Blocked tasks are not picked up by `claim-next`.** An unsupported directive or a
  `provider_selection_required` result stays blocked until an operator claims it by id. This mirrors
  the existing deterministic worker.
- **The scheduled worker is one tick per run.** A provider that runs longer than the job timeout
  (`15` minutes) is cut off; the lease sweep recovers the task on a later tick, adopting the same
  execution.
- **`main` is far behind staging.** The workflow gate depends on `main` gaining the workflow file only;
  merging the staging runtime into `main` is a separate decision and was not made here.
- **The Freebuff SDK is a paid path.** It remains available for a future owner-approved provider, but
  it needs a funded key and would spend money, so it is out of scope for this mission.

## 8. Non-claims

- No deployment, merge, migration, D1 write, restore, secret change, permission change, scheduler
  activation or provider execution occurred while producing this document.
- The local tests prove the transport, authorization, idempotency and verification behavior. They do
  not prove that a real agent ran, and this document does not say one did.
