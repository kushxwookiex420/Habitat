# Staging Autonomy Acceptance Runbook

Status: **prepared, not executed**. This document authorizes nothing. Stop and request explicit owner approval before any live operation.

This runbook proves the first real staging autonomy acceptance path with **one successful bounded mission**, **one controlled safe failure**, **one observe-mode supervisor pass**, and **read-only durable readback**. It does not enable recurring scheduling, raise autonomy above level 0, deploy, restart Render, migrate D1, send notifications, contact customers, or touch production.

## Safety contract

- Target only `https://habitat-staging-e3ie.onrender.com`. Any other host is a stop condition.
- Production hosts are `habitat-1-szzd.onrender.com` and `habitat-1.onrender.com`. Never send a request to them.
- Keep `HABITAT_AX_COMMAND_TOKEN`, `AX_SCHEDULER_TOKEN`, `CF_TOKEN`, and database identifiers in the owner's environment. Never paste them into this document, a command argument, logs, an artifact, or a report.
- D1 access in this runbook is **read-only**. Do not run `INSERT`, `UPDATE`, `DELETE`, migrations, or schema changes.
- Autonomy must remain **level 0 / OBSERVE** for the whole run. Do not call `/ax/command/supervisor/autonomy`.
- Exactly one scheduler tick per submitted mission. Do not retry a tick automatically.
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

STAGING_BASE="https://habitat-staging-e3ie.onrender.com"
EVIDENCE_DIR=".scratch/mission-072"
mkdir -p "$EVIDENCE_DIR"
AUTH=(-H "authorization: Bearer ${HABITAT_AX_COMMAND_TOKEN}")
```

Read-only D1 helper. It never executes a write because every caller below supplies a `SELECT`.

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

## Step 4 — Submit exactly one bounded, idempotent engineering mission

Use the existing staging mission script, which submits one read-only repository-analysis task with an independent recompute verifier. Generate one idempotency key for this run and keep it for readback.

```bash
MISSION_KEY="staging-autonomy-acceptance-$(date -u +%Y%m%dT%H%M%SZ)"
export HABITAT_MISSION_IDEMPOTENCY_KEY="$MISSION_KEY"
export HABITAT_EXPECTED_STAGING_COMMIT="$EXPECTED_COMMIT"
export STAGING_BASE_URL="$STAGING_BASE"

node scripts/staging-first-mission.mjs --submit --out "$EVIDENCE_DIR/mission.json" \
  | tee "$EVIDENCE_DIR/submit.log"

MISSION_ID="$(jq -r '.missionId // empty' "$EVIDENCE_DIR/mission.json")"
test -n "$MISSION_ID"
jq -e --arg key "$MISSION_KEY" '
  .outcome.state == "SUBMITTED" and
  .missionId != null and
  .mission.idempotencyKey == $key
' "$EVIDENCE_DIR/mission.json" >/dev/null
```

Expected evidence:

- Submission HTTP 2xx and exactly one `missionId`.
- The mission is durably queued, not executed.
- The idempotency key is present in the mission record.

Failure conditions: replay with a different mission identity, more than one mission, missing mission id, rejection, or a submission that claims execution before a tick.

Stop condition: stop before the tick. Do not resubmit with a new key to paper over a failure.

## Step 5 — Execute one bounded tick

Submit-then-tick is a separate owner decision. Run exactly one tick, with no automatic retry.

```bash
if [ -n "${AX_SCHEDULER_TOKEN:-}" ]; then
  TICK_AUTH=(-H "X-Scheduler-Token: ${AX_SCHEDULER_TOKEN}")
else
  TICK_AUTH=("${AUTH[@]}")
fi

curl -fsS --max-time 180 -X POST "$STAGING_BASE/ax/command/scheduler/tick" \
  "${TICK_AUTH[@]}" \
  -H "content-type: application/json" \
  --data '{"trigger":"mission-072-acceptance-once"}' \
  -o "$EVIDENCE_DIR/tick.json"

jq -e '.ok == true' "$EVIDENCE_DIR/tick.json" >/dev/null
jq . "$EVIDENCE_DIR/tick.json"
```

Expected evidence:

- HTTP 200 and `ok === true`.
- One tick, with a durable tick/run identity in the response or D1.
- No second tick is sent from this runbook.

Failure conditions: HTTP 409 `tick_overlap`, HTTP 5xx, `ok !== true`, or a response that shows no durable tick record.

Stop condition: stop and inspect the overlap/error. Never retry a tick automatically. A tick may claim work; a retry can execute it twice.

## Step 6 — Confirm task execution

Poll the submitted mission to a terminal state.

```bash
node scripts/staging-first-mission.mjs --poll \
  --mission "$MISSION_ID" \
  --timeout 180000 \
  --out "$EVIDENCE_DIR/mission.json"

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

## Step 10 — Exercise a controlled safe failure

This submits a **second** bounded mission whose second task deliberately runs the existing failing fixture `tests/fixtures/mission-failing-probe.test.mjs`. The failure is local, deterministic, read-only, and has no external side effect. Do not run this step until the successful mission is terminal.

```bash
FAILURE_KEY="staging-autonomy-safe-failure-$(date -u +%Y%m%dT%H%M%SZ)"
FAILURE_BODY="$(jq -nc --arg key "$FAILURE_KEY" '{
  objective: "Prove the staging mission pipeline detects a controlled failing test without reporting success",
  acceptanceCriteria: ["The failing fixture is detected and never reported as a verified mission"],
  tasks: [
    {id: "f1", title: "Analyse the repository tests tree", requires: ["engineering"], dependsOn: [], criteria: [0]},
    {id: "f2", title: "Run tests/fixtures/mission-failing-probe.test.mjs and report its counts", requires: ["testing"], dependsOn: ["f1"], criteria: [0]}
  ],
  constraints: ["read-only", "no external action", "no deploy", "no spend"],
  project: "staging-acceptance",
  idempotencyKey: $key
}')"

curl -fsS --max-time 120 -X POST "$STAGING_BASE/ax/missions" "${AUTH[@]}" \
  -H "content-type: application/json" \
  --data "$FAILURE_BODY" \
  -o "$EVIDENCE_DIR/failure-submit.json"

FAILURE_MISSION_ID="$(jq -r '.mission.missionId // empty' "$EVIDENCE_DIR/failure-submit.json")"
test -n "$FAILURE_MISSION_ID"
```

Then one separate tick. This is the only tick for the failure mission.

```bash
curl -fsS --max-time 180 -X POST "$STAGING_BASE/ax/command/scheduler/tick" \
  "${TICK_AUTH[@]}" \
  -H "content-type: application/json" \
  --data '{"trigger":"mission-072-safe-failure-once"}' \
  -o "$EVIDENCE_DIR/failure-tick.json"
jq -e '.ok == true' "$EVIDENCE_DIR/failure-tick.json" >/dev/null
```

Read the terminal failure:

```bash
# Poll read-only until terminal; do not tick again.
for _ in $(seq 1 24); do
  curl -fsS --max-time 60 "$STAGING_BASE/ax/missions/${FAILURE_MISSION_ID}" "${AUTH[@]}" \
    -o "$EVIDENCE_DIR/failure-mission.json"
  status="$(jq -r '.mission.status // ""' "$EVIDENCE_DIR/failure-mission.json")"
  case "$status" in completed|failed|blocked|cancelled) break ;; esac
  sleep 5
done
jq -e '
  .mission.status != "completed" and
  ([.mission.tasks[]? | select(.status == "failed" or .status == "blocked")] | length) >= 1
' "$EVIDENCE_DIR/failure-mission.json" >/dev/null
jq '{id: .mission.missionId, status: .mission.status, tasks: [.mission.tasks[] | {id, status, error, tests}]}' "$EVIDENCE_DIR/failure-mission.json"
```

Expected evidence:

- The failure mission reaches `failed` or `blocked`, never `completed`.
- At least one task is `failed`/`blocked` with an explicit error or nonzero failed-test counters.
- No `VERIFIED_INDEPENDENT_RESULT` classification.
- No retry loop beyond the bounded policy, no external action, and no lease left active.

Failure conditions: the failing fixture is reported as success, the mission completes, no failure evidence is recorded, or the task is retried indefinitely.

Stop condition: stop. Do not resubmit the failure mission or reinterpret the failure as an infrastructure problem without evidence.

## Step 11 — Confirm supervisor evidence and only allowlisted recovery

No autonomy change. The supervisor stays at level 0 / OBSERVE.

```bash
curl -fsS --max-time 90 "$STAGING_BASE/ax/command/supervisor" "${AUTH[@]}" \
  -o "$EVIDENCE_DIR/supervisor-before.json"
jq -e '.autonomy.level == 0' "$EVIDENCE_DIR/supervisor-before.json" >/dev/null

curl -fsS --max-time 180 -X POST "$STAGING_BASE/ax/command/supervisor/cycle" \
  "${AUTH[@]}" -H "content-type: application/json" \
  --data '{"trigger":"mission-072-observe-once"}' \
  -o "$EVIDENCE_DIR/supervisor-cycle.json"
jq -e '
  .ok == true and
  .autonomyLevel == 0 and
  .counters.tasksRecovered == 0 and
  .counters.leasesRecovered == 0 and
  ([.events[]? | select(.kind == "recovery.verified" or .kind == "recovery.initiated")] | length) == 0
' "$EVIDENCE_DIR/supervisor-cycle.json" >/dev/null
jq '{autonomyLevel, counters, overall, operational, events: [.events[] | {kind, reason, taskId}]}' "$EVIDENCE_DIR/supervisor-cycle.json"
```

Then read the ledger back:

```bash
curl -fsS --max-time 90 "$STAGING_BASE/ax/command/supervisor" "${AUTH[@]}" \
  -o "$EVIDENCE_DIR/supervisor-after.json"
jq -e '
  .autonomy.level == 0 and
  ([.decisions[]? | select(.applied == true)] | length) == 0 and
  ([.events[]? | select(.kind == "notification.raised")] | length) >= 1
' "$EVIDENCE_DIR/supervisor-after.json" >/dev/null
jq '{autonomy, decisions: [.decisions[]? | {taskId, decision, applied, requiresOwner, reason}], eventKinds: ([.events[].kind] | group_by(.) | map({kind: .[0], count: length}))}' "$EVIDENCE_DIR/supervisor-after.json"
```

Expected evidence:

- Autonomy level remains `0`.
- No recovery decision has `applied === true`.
- No `recovery.verified` or `recovery.initiated` event exists.
- The controlled failure is represented by durable supervisor events/decisions.
- Any intended recovery action is allowlisted by the service, but at level 0 it is recorded and not applied.

Failure conditions: autonomy above 0, any applied recovery, a non-allowlisted recovery action, missing durable evidence, or a second cycle that claims the same recovery.

Stop condition: stop. This runbook does not raise autonomy. Actual level-1 recovery requires a separate owner-approved acceptance run.

## Step 12 — Confirm restart resilience and durable readback

This step requires a **manual owner restart in Render**. The runbook does not restart the service and must not be used to trigger one.

Before restart, capture the durable baseline:

```bash
jq '{cycles: (.cycles | length), events: (.events | length), decisions: (.decisions | length)}' \
  "$EVIDENCE_DIR/supervisor-after.json" | tee "$EVIDENCE_DIR/pre-restart-counts.json"
cp "$EVIDENCE_DIR/mission-readback.json" "$EVIDENCE_DIR/mission-pre-restart.json"
```

After the owner has restarted Render and the service is healthy:

```bash
curl -fsS --max-time 90 "$STAGING_BASE/health" -o "$EVIDENCE_DIR/health-after-restart.json"
jq -e --arg expected "$EXPECTED_COMMIT" \
  '.habitat == "online" and .backend == "ready" and .commit == $expected' \
  "$EVIDENCE_DIR/health-after-restart.json" >/dev/null

curl -fsS --max-time 90 "$STAGING_BASE/ax/command/supervisor" "${AUTH[@]}" \
  -o "$EVIDENCE_DIR/supervisor-restart.json"
jq -e --slurpfile before "$EVIDENCE_DIR/pre-restart-counts.json" '
  .autonomy.level == 0 and
  (.cycles | length) >= $before[0].cycles and
  (.events | length) >= $before[0].events and
  (.decisions | length) >= $before[0].decisions
' "$EVIDENCE_DIR/supervisor-restart.json" >/dev/null

curl -fsS --max-time 90 "$STAGING_BASE/ax/missions/${MISSION_ID}" "${AUTH[@]}" \
  -o "$EVIDENCE_DIR/mission-after-restart.json"
jq -e --slurpfile before "$EVIDENCE_DIR/mission-pre-restart.json" '
  .mission.status == $before[0].mission.status and
  ([.events[].type] == ([$before[0].events[].type]))
' "$EVIDENCE_DIR/mission-after-restart.json" >/dev/null
```

Expected evidence:

- The restarted process serves the same commit and is healthy.
- Autonomy remains level 0.
- Cycle, event, and decision counts are at least their pre-restart values.
- The successful mission and its event order are unchanged.
- No task, lease, or recovery is duplicated by restart.

Failure conditions: commit drift, health failure, level change, lost history, changed mission state, a new recovery attempt, or a duplicated execution.

Stop condition: stop. Do not repair D1, replay a tick, or manually recreate supervisor rows.

## Step 13 — Confirm uncertain external execution is never automatically replayed

Read the durable execution and event evidence:

```bash
d1_json "SELECT idempotency_key, mission_id, task_id, worker_id, lease_id, state, updated_at FROM habitat_ax_workforce_executions WHERE mission_id IN ('${MISSION_ID}','${FAILURE_MISSION_ID}') ORDER BY updated_at" \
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
| 4. One mission submitted | | `mission.json`, `submit.log` | |
| 5. One tick | | `tick.json` | |
| 6. Task executed | | `mission.json` | |
| 7. Independent verification | | `mission.json` | |
| 8. Durable finalization | | `mission-readback.json` | |
| 9. Lease and assignment release | | `leases.json`, `assignments.json` | |
| 10. Controlled safe failure | | `failure-mission.json` | |
| 11. Supervisor evidence, no recovery | | `supervisor-cycle.json`, `supervisor-after.json` | |
| 12. Restart durability | | `supervisor-restart.json`, `mission-after-restart.json` | |
| 13. Uncertain execution not replayed | | `executions.json`, `uncertain-events.json` | |

The acceptance run passes only when all 13 steps are PASS, autonomy remained 0, no recovery was applied, no uncertain execution was replayed, and no production host, deployment, migration, recurring schedule, or external notification was touched.
