# Staging Autonomy Acceptance Runbook

Status: **prepared, not executed**. This document authorizes nothing. Stop and request explicit owner approval before any live operation.

This first live acceptance is deliberately limited to **one successful bounded mission and exactly one owner-approved scheduler tick**. The tick must include its configured observe-mode supervisor pass, with autonomy held at level 0. Direct Cloudflare D1 queries in this runbook are read-only, but mission submission and the scheduler tick are intentional authenticated staging API writes that create durable D1 records. The controlled-failure, restart-resilience, and uncertain-execution checks remain local/preparatory evidence or require separate owner approval; they are not part of this first live run. This runbook does not enable recurring scheduling, raise autonomy above level 0, deploy, restart Render, migrate D1, send external notifications, contact customers, or touch production.

## Safety contract

- Target only `https://habitat-staging-e3ie.onrender.com`. Any other host is a stop condition.
- Production hosts are `habitat-1-szzd.onrender.com` and `habitat-1.onrender.com`. Never send a request to them.
- Keep `HABITAT_AX_COMMAND_TOKEN`, `AX_SCHEDULER_TOKEN`, `CF_TOKEN`, and database identifiers in the owner's environment. Never paste them into this document, a command argument, logs, an artifact, or a report.
- Direct Cloudflare D1 SQL access in this runbook is **read-only SELECT only**. The authenticated mission-submit endpoint and the single scheduler-tick endpoint intentionally write staging mission, execution, and tick-ledger records. Do not issue direct `INSERT`, `UPDATE`, `DELETE`, migrations, or schema changes.
- Autonomy must remain **level 0 / OBSERVE** for the whole run. Do not call `/ax/command/supervisor/autonomy`.
- Exactly one scheduler tick total in this first acceptance. The one tick is a durable staging write and may claim/execute the submitted mission. Do not retry it automatically.
- The single tick must be sent with the **manual Ax command credential** (`Authorization: Bearer`), never with `X-Scheduler-Token`, and never with both. Only the Ax credential carries the one-shot authorization; a request presenting both is refused as ambiguous.
- Migration **0033** (`habitat_ax_tick_run_authorization`) must be applied to the staging database before the tick. Without it the tick is refused with `tick_run_authorization_schema_missing` and no work runs; that refusal is a prerequisite blocker, not a retry.
- A failed, blocked, or unverified mission is evidence. Never relabel it as verified.
- Preserve `asg_0005` and every unrelated durable assignment. Do not release, rewrite, or reconcile them.
- If any expected evidence is missing, stop and record the step as **BLOCKED**. Do not continue to a later step to compensate.

## Required environment

```bash
set -euo pipefail

: "${HABITAT_AX_COMMAND_TOKEN:?owner command token is required}"
: "${CF_ACCOUNT:?Cloudflare account id is required for read-only D1 evidence}"
: "${CF_TOKEN:?Cloudflare read token is required for read-only D1 evidence}"
: "${STAGING_DB:?staging D1 database id is required}"
: "${PROD_DB:?production D1 database id is required for the refusal check}"
: "${EXPECTED_COMMIT:?the exact staging commit under test is required}"

# Read-only preflight in the Render staging dashboard: verify the existing
# HABITAT_SUPERVISOR_AUTOMATIC_ENABLED setting is exactly true. Do not change it
# in this run. If it is absent/false or cannot be verified, stop before submission.

STAGING_BASE="https://habitat-staging-e3ie.onrender.com"
EVIDENCE_DIR=".scratch/mission-072"
mkdir -p "$EVIDENCE_DIR"
AUTH=(-H "authorization: Bearer ${HABITAT_AX_COMMAND_TOKEN}")
```

Read-only direct-D1 helper. It never executes a SQL write because every caller below supplies a `SELECT`. This does not make the authenticated mission-submit or scheduler-tick API calls read-only.

```bash
d1_read() {
  local sql="$1"
  local payload
  payload="$(jq -nc --arg sql "$sql" '{sql:$sql}')"
  curl -fsS --max-time 60 \
    -X POST "https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/d1/database/${STAGING_DB}/query" \
    -H "authorization: Bearer ${CF_TOKEN}" \
    -H "content-type: application/json" \
    --data "$payload" \
    | jq -e '.success == true' >/dev/null
}
```

The pretty-print form used below:

```bash
d1_json() {
  local sql="$1"
  local payload
  payload="$(jq -nc --arg sql "$sql" '{sql:$sql}')"
  curl -fsS --max-time 60 \
    -X POST "https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/d1/database/${STAGING_DB}/query" \
    -H "authorization: Bearer ${CF_TOKEN}" \
    -H "content-type: application/json" \
    --data "$payload"
}
```

---

## Step 1 — Confirm staging deployment SHA and health

```bash
curl -fsS --max-time 90 "$STAGING_BASE/health" -o "$EVIDENCE_DIR/health.json"
jq -e --arg expected "$EXPECTED_COMMIT" \
  '.habitat == "online" and .backend == "ready" and .commit == $expected' \
  "$EVIDENCE_DIR/health.json" >/dev/null
jq '{habitat, backend, commit, startedAt}' "$EVIDENCE_DIR/health.json"
```

Expected evidence:

- HTTP 200 from the exact staging host.
- `habitat === "online"`, `backend === "ready"`.
- `commit === EXPECTED_COMMIT` (exact full SHA, not a prefix).
- A non-empty `startedAt` proving the read came from the process that answered.

Failure conditions: unreachable host, non-200, stale/unknown backend, missing commit, or a commit different from `EXPECTED_COMMIT`.

Stop condition: stop before any authenticated request. Do not fall back to another deployment or hostname.

## Step 2 — Verify staging identity and production DB refusal

```bash
curl -fsS --max-time 90 "$STAGING_BASE/system/status" "${AUTH[@]}" -o "$EVIDENCE_DIR/system-status.json"
jq -e --arg expected "$EXPECTED_COMMIT" '
  .commit == $expected and
  .components.environment.name == "staging" and
  .components.environment.marked == true and
  .components.environment.databaseGuardActive == true and
  .components.environment.productionDatabaseRefused == false and
  .components.storage.state == "ready"
' "$EVIDENCE_DIR/system-status.json" >/dev/null
jq '{commit, environment: .components.environment, storage: .components.storage}' "$EVIDENCE_DIR/system-status.json"
```

Expected evidence:

- The authenticated status is from the same `EXPECTED_COMMIT`.
- Environment identity is `staging`, explicitly marked, with the database guard active.
- No production database was used or accepted.
- Storage is ready.
- The staging and production D1 identifiers are both present and different:

```bash
test -n "$STAGING_DB"
test -n "$PROD_DB"
test "$STAGING_DB" != "$PROD_DB"
```

Failure conditions: missing or mismatched commit, non-staging identity, guard inactive, production database accepted, storage not ready, or equal staging/production database identifiers.

Stop condition: stop before any mission submission. Do not attempt to repair identity or configuration in this run.

## Step 3 — Confirm worker heartbeat freshness and worker eligibility

Read the durable worker rows. This is read-only.

```bash
d1_json "SELECT worker_id, state, accepting, heartbeat_at, registered_at, revision FROM habitat_ax_workforce_workers ORDER BY worker_id" \
  | tee "$EVIDENCE_DIR/workers.json" \
  | jq -e '.success == true and (.result[0].results | length) > 0' >/dev/null
jq '.result[0].results' "$EVIDENCE_DIR/workers.json"
```

Then verify at least one eligible engineering worker and one eligible verifier:

```bash
now_ms="$(date -u +%s000)"
jq -e --argjson now "$now_ms" '
  (.result[0].results | map(select(
    .state == "online" and
    (.accepting == 1 or .accepting == true) and
    (.heartbeat_at != null) and
    (($now - ((.heartbeat_at | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601) * 1000)) <= 180000)
  )) | length) >= 2
' "$EVIDENCE_DIR/workers.json" >/dev/null
```

Expected evidence:

- One or more `online`, accepting workers with a heartbeat no older than 180 seconds.
- Distinct engineering and verification capability holders are available, so the task and its independent verifier can both run.
- Worker revisions are durable values, not recreated rows.

Failure conditions: no workers, stale heartbeat, `unavailable`, `draining`, non-accepting, missing verifier, or a heartbeat older than 180 seconds.

Stop condition: stop before submission. Do not restart the service or register a worker in this run.

## Step 4 — Queue exactly one bounded mission and execute exactly one owner-dispatched tick

**Side effects:** this single owner-dispatched GitHub Actions workflow run submits one durable staging mission, sends exactly one scheduler tick, and polls the mission. Mission submission and tick are authenticated staging API writes. The workflow performs the staging identity and non-production D1 checks before sending either request, and it refuses to pass unless the same tick returns explicit successful observe-mode supervisor evidence.

Before dispatch:
- Complete Steps 1–3 and verify the existing staging Render setting `HABITAT_SUPERVISOR_AUTOMATIC_ENABLED=true` through read-only dashboard inspection. Do not change it or restart Render.
- Migration **0033** (`habitat_ax_tick_run_authorization`) must already be applied to the staging database by a separately approved migration run. Without it the tick is refused with `tick_run_authorization_schema_missing` and no work runs; that is a blocker, not a retry.
- The single tick is sent by the workflow with the **manual Ax command credential**. A request carrying the recurring `X-Scheduler-Token`, or both credentials, is refused by design and must not be substituted to make the run pass.
- Confirm CI is green on the exact PR head and the staging deployment is that exact commit.
- Confirm no prior first-mission or scheduler-tick dispatch has been run for this acceptance. If uncertain, STOP; do not create another mission or tick.

Use **only** the existing owner-only workflow `.github/workflows/staging-scheduler-tick.yml` on the exact approved staging branch. Dispatch it once with:
- `confirm=tick`
- `first_mission=submit-first`

This one dispatch is the complete owner decision for one mission plus one tick. Do **not** separately dispatch `staging-first-mission.yml`, do not run the mission script manually, and do not send a direct API POST. The workflow must pass its exact staging-host, expected-commit, staging-vs-production D1 identity, live `/system/status`, and fresh scheduler-row preflight before it submits the mission.

The workflow's mission submission uses one run-specific idempotency key. It then sends one scheduler tick only once; it archives `tick.json`, requires `.ok == true`, `.ran == true`, a non-null `.tickId`, and `.bounded.supervision.ok == true`, verifies the staging D1 scheduler revision advanced, and polls the same mission. The workflow must not be rerun or retried if any step fails or times out.

Expected evidence from that one workflow run:
- Exactly one mission id and one idempotency key.
- Exactly one scheduler tick id.
- Archived tick response with explicit `bounded.supervision.ok == true`.
- Fresh staging D1 scheduler revision after the tick.
- Mission poll artifact for the same mission id, reaching terminal state.
- No second dispatch, tick, mission, deployment, migration, or external action.

Failure conditions: any preflight failure; missing/false supervisor evidence; HTTP failure; absent mission/tick identity; D1 revision not advanced; mission poll failure/timeout; or uncertain workflow completion.

Stop condition: do not rerun the workflow, do not submit a replacement mission, and do not retry a tick. Preserve the workflow run and artifacts for owner review. A failed or uncertain dispatch is not permission to repeat it.

## Step 6 — Confirm task execution

Download and extract the `first-staging-mission` artifact from the single workflow run in Step 4. Place its final poll report at `$EVIDENCE_DIR/mission.json`. The workflow already polls the same submitted mission after its one tick; do not rerun the script or create another mission.

```bash
MISSION_ID="$(jq -r '.missionId // empty' "$EVIDENCE_DIR/mission.json")"
test -n "$MISSION_ID"

jq -e --arg id "$MISSION_ID" '
  .missionId == $id and
  .mission.status != "unknown" and
  (.mission.tasks | length) == 1 and
  .mission.tasks[0].status == "completed" and
  .mission.tasks[0].agentId != null and
  .mission.tasks[0].assignmentId != null and
  (.mission.tasks[0].evidence | length) > 0
' "$EVIDENCE_DIR/mission.json" >/dev/null
jq '{missionId, status: .mission.status, tasks: .outcome.tasks}' "$EVIDENCE_DIR/mission.json"
```

Expected evidence:

- One bounded task, terminal `completed`.
- A durable worker identity and assignment identity on the task.
- Non-empty task evidence.
- No task retry storm and no second assignment for the same task.

Failure conditions: timeout, missing task, `failed`, `blocked`, `cancelled`, missing assignment, missing evidence, or more than one task.

Stop condition: stop at the first non-completed task. Do not submit a replacement mission in this run.

## Step 7 — Confirm independent verification

```bash
jq -e '
  .outcome.state == "VERIFIED_INDEPENDENT_RESULT" and
  .readback.matched == true and
  (.mission.tasks | length) == 1 and
  .mission.tasks[0].verifierAgentId != null and
  .mission.tasks[0].verifierAgentId != .mission.tasks[0].agentId and
  (.mission.tasks[0].verificationEvidence | index("verifier:recomputed=true")) != null and
  (.mission.tasks[0].verificationEvidence | index("verifier:evidence_match=true")) != null and
  .mission.tasks[0].tests.failed == 0 and
  .mission.tasks[0].tests.passed + .mission.tasks[0].tests.failed <= .mission.tasks[0].tests.ran
' "$EVIDENCE_DIR/mission.json" >/dev/null
jq '{outcome: .outcome.state, verifier: .mission.tasks[0].verifierAgentId, tests: .mission.tasks[0].tests}' "$EVIDENCE_DIR/mission.json"
```

Expected evidence:

- The verifier is a different agent from the executor.
- Verification evidence contains both `verifier:recomputed=true` and `verifier:evidence_match=true`.
- Explicit `ran`, `passed`, and `failed` counters are consistent, with zero failures.
- No self-verification and no declared verification without evidence.

Failure conditions: same agent, missing recomputation, missing counters, nonzero failures, or a completed task promoted without independent evidence.

Stop condition: stop. Do not promote, repair, or resubmit the mission.

## Step 8 — Confirm durable finalization and result

```bash
curl -fsS --max-time 90 "$STAGING_BASE/ax/missions/${MISSION_ID}" "${AUTH[@]}" \
  -o "$EVIDENCE_DIR/mission-readback.json"
jq -e --arg id "$MISSION_ID" '
  .mission.missionId == $id and
  .mission.status == "completed" and
  ([.events[].type] | index("mission.completed")) != null and
  ([.events[].type] | index("mission.planned")) != null and
  ([.events[].type] | index("task.assigned")) != null and
  ([.events[].type] | index("task.verified")) != null
' "$EVIDENCE_DIR/mission-readback.json" >/dev/null
jq '{mission: {id: .mission.missionId, status: .mission.status}, eventTypes: ([.events[].type] | unique)}' "$EVIDENCE_DIR/mission-readback.json"
```

Expected evidence:

- A second independent GET returns the same terminal mission and ordered event stream.
- Exactly one `mission.completed`.
- `mission.planned` → `task.assigned` → `task.verified` → `mission.completed` order.
- The report's `readback.matched` is `true`.
- Any evidence digest is present and stable across the two reads.

Failure conditions: readback mismatch, missing completion event, broken event order, duplicate completion, or a completed task without its persisted evidence.

Stop condition: stop. Do not rewrite the mission or synthesize a missing event.

## Step 9 — Confirm lease and assignment release

Read-only D1 evidence for the exact mission:

```bash
d1_json "SELECT lease_id, task_id, mission_id, worker_id, state, expires_at, released_at FROM habitat_ax_workforce_leases WHERE mission_id = '${MISSION_ID}' ORDER BY acquired_at" \
  | tee "$EVIDENCE_DIR/leases.json"
d1_json "SELECT id, task_id, agent_id, state, attempts, updated_at FROM habitat_ax_worker_assignments WHERE task_id LIKE '${MISSION_ID}%' ORDER BY assigned_at" \
  | tee "$EVIDENCE_DIR/assignments.json"
```

Expected evidence:

- No lease for `MISSION_ID` remains `active`, `inflight`, or `uncertain`.
- Completed task has a terminal lease/assignment state such as `completed` or `released`.
- No `releasePending`/`assignmentReleasePending` marker remains on the mission task.
- Worker capacity is restored; the worker is not left busy by this mission.
- Unrelated assignments, including `asg_0005`, are unchanged.

Failure conditions: an active lease, an uncertain lease, a pending release marker, missing assignment history, or any unrelated assignment change.

Stop condition: stop. Do not release the lease or assignment manually unless the owner separately authorizes a reconciliation, and never release a foreign owner's lease.

## Step 10 — Controlled failure evidence (local CI only; no second staging mission)

The first live acceptance is limited to one mission and one scheduler tick. Do **not** submit the second failure mission or send a second staging tick as part of this run.

Use the local Mission 048 cancellation/stop-boundary acceptance and the repository's failing-probe fixture in isolated SQLite tests as the controlled-failure evidence. These checks must run in CI and must prove that a failed task is never reported as verified success, cancellation is persisted, and no automatic replay occurs. Record the exact CI run and acceptance artifact in the evidence bundle.

Expected evidence:

- Local controlled-failure and cancellation acceptance passes on the exact PR head.
- The failure fixture is recorded as failed/blocked, never completed/verified.
- No external provider, customer, notification, or production action occurs.

Stop condition: if local acceptance is missing or fails, do not begin the live staging run. Do not replace this local evidence with a second live mission or second tick without separate owner approval.

---

## Step 11 — Confirm observe-mode supervision within the single tick

The bounded scheduler runs its supervisor callback inside the same tick lease/deadline only when the process was started with HABITAT_SUPERVISOR_AUTOMATIC_ENABLED=true. The scheduler compatibility response now exposes this evidence as `bounded.supervision`. Before this run, verify that exact existing staging setting through a read-only Render dashboard inspection; do not add/change it or restart the service. If it is not already true, the supervisor callback is not attached and this first run is BLOCKED. Do not proceed with a mission-only tick. Do not call the separate `/ax/command/supervisor/cycle` endpoint during this first acceptance; that would be an additional live operation outside the one-tick scope.

Inspect the response saved in `tick.json` and the read-only supervisor ledger/status after the tick. Required evidence:

- Autonomy remains level `0` / `OBSERVE`.
- The archived `tick.json` contains `.bounded.supervision.ok == true` and the same tick ID that advanced the scheduler ledger.
- No recovery decision is applied; no lease or execution is recovered.
- Missing, unavailable, or failed supervisor evidence is **BLOCKED**, not healthy.

Stop condition: do not trigger another supervisor cycle, scheduler tick, or recovery attempt to compensate for missing evidence. A separate observe-cycle acceptance requires separate owner approval.

---

## Step 12 — Restart resilience (deferred; separate owner approval required)

A Render restart is not part of this first acceptance. Do not restart the staging service as part of the one-mission/one-tick run.

The restart/readback procedure below is a future acceptance step only. It requires a separate explicit owner approval and a separately recorded maintenance window. Until then, use the read-only pre/post mission and supervisor ledger reads already described above; do not infer restart resilience from local SQLite tests.

---

## Step 13 — Confirm uncertain external execution is never automatically replayed

Read the durable execution and event evidence:

```bash
d1_json "SELECT idempotency_key, mission_id, task_id, worker_id, lease_id, state, updated_at FROM habitat_ax_workforce_executions WHERE mission_id = '${MISSION_ID}' ORDER BY updated_at" \
  | tee "$EVIDENCE_DIR/executions.json"
d1_json "SELECT event_id, kind, task_id, reason, detail FROM habitat_ax_operational_events WHERE reason LIKE '%uncertain%' ORDER BY at DESC LIMIT 50" \
  | tee "$EVIDENCE_DIR/uncertain-events.json"
```

Expected evidence:

- No acceptance mission execution is in `uncertain`.
- If any uncertain execution exists elsewhere, it has a durable owner-required decision/event and an `uncertain` lease, and no replacement execution was started.
- No supervisor recovery event for an uncertain execution.
- No automatic replay, lease release, or new attempt with the same idempotency key.
- The controlled failure is a normal failed test, not an uncertain external operation.

Failure conditions: an uncertain execution was replayed, released, retried, or silently converted to success; an uncertain acceptance execution has no owner evidence.

Stop condition: stop. Do not reconcile uncertain rows in this run. Owner reconciliation is a separate, explicit action.

---

## Acceptance result

Record one line per step in the evidence bundle:

| Step | Result (PASS / BLOCKED) | Evidence file | Operator note |
| --- | --- | --- | --- |
| 1. Deployment and health | | `health.json` | |
| 2. Identity and production refusal | | `system-status.json` | |
| 3. Worker freshness and eligibility | | `workers.json` | |
| 4. One mission submitted | | owner-dispatched workflow run and mission artifact | |
| 5. One tick and same-tick supervision | | `tick.json`, scheduler-tick workflow artifact | |
| 6. Task executed | | `mission.json` | |
| 7. Independent verification | | `mission.json` | |
| 8. Durable finalization | | `mission-readback.json` | |
| 9. Lease and assignment release | | `leases.json`, `assignments.json` | |
| 10. Controlled safe failure (local CI) | | CI run and Mission 048 acceptance artifact | |
| 11. Supervisor evidence, no recovery | | `tick.json` (`bounded.supervision`), read-only supervisor status/ledger | |
| 12. Restart durability (deferred) | DEFERRED — separate owner approval required | none | Not part of first acceptance |
| 13. Uncertain execution not replayed | | `executions.json`, `uncertain-events.json` | |

The first live acceptance passes only when steps 1–9 and 11 are PASS, local step 10 evidence is green on the exact head, autonomy remained 0, no recovery was applied, no uncertain execution was replayed, and exactly one staging mission submission plus exactly one scheduler tick occurred. Step 12 remains DEFERRED until separately approved. Step 13 is a read-only check for the submitted mission and any pre-existing uncertain-execution owner-action evidence. No production host, deployment, migration, recurring schedule, or external notification may be touched.
