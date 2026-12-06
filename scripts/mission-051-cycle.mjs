#!/usr/bin/env node
/**
 * Mission 051 — real interruption and autonomous recovery, staging only.
 *
 * Temporary harness. It adds no recovery pathway: admission is the authenticated Ax command surface,
 * execution is the ordinary one-shot NEXUS tick (`runTick` from scripts/nexus-tick.mjs), recovery is
 * the worker's own `recoverExpired()` -> requeue -> claim -> checkpoint-resume path, and every check
 * reads the durable rows the runtime wrote.
 *
 * The interruption is a real SIGKILL of the one-shot tick process. The process is killed at the
 * transport boundary immediately after its checkpoint INSERT has committed and immediately before it
 * would send the completion UPDATE, so the crash lands exactly in the window this mission must prove
 * recoverable. No task or checkpoint row is ever edited by hand.
 *
 * Subcommands
 *   preflight          read-only baseline; refuses on identity ambiguity, foreign claimable work,
 *                      missing 0026/0028 tables, an enabled executor or lost Mission 050 evidence.
 *   admit              admit exactly one Mission 051 `runtime.health` task; prove idempotency.
 *   interrupt-tick     runs one real tick and SIGKILLs itself before the completion write.
 *   verify-interrupted read the interrupted task, checkpoint and tick run; compute the recovery window.
 *   verify-recovered   read the recovered task, both tick runs, idempotency and live status.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { createD1Query, readQueueHealth } from "../nexus-runtime.mjs";
import { taskIdForKey } from "../universal-command-engine.mjs";
import { runTick } from "./nexus-tick.mjs";

const STAGING_HOST = "habitat-staging-e3ie.onrender.com";
const PRODUCTION_HOST = "habitat-1-szzd.onrender.com";
const ADAPTER = "runtime.health";
const ROLE = "ax";
const MISSION_050_KEY = "mission-050-staging-cycle-20261206";
const IDEMPOTENCY_KEY = "mission-051-recovery-cycle-20261206";
const OBJECTIVE = "Mission 051 recovery test: read the staging NEXUS worker registry and report counts only.";
const MAX_ATTEMPTS = 3;

function env(name) {
  return String(process.env[name] || "").trim();
}

function stop(code, detail) {
  console.log(JSON.stringify({ ok: false, code, detail }, null, 2));
  process.exit(1);
}

function stagingTarget() {
  const raw = env("HABITAT_BASE_URL") || "https://" + STAGING_HOST;
  let url;
  try {
    url = new URL(raw);
  } catch {
    stop("invalid_base_url", "HABITAT_BASE_URL is not a URL.");
  }
  if (url.protocol !== "https:") stop("https_required", "The staging target must be https.");
  if (url.hostname === PRODUCTION_HOST) stop("refuses_production", "The target host is production.");
  if (url.hostname !== STAGING_HOST) stop("not_the_staging_host", "The target host is not staging.");
  return url.origin;
}

function stagingDatabase() {
  const accountId = env("CLOUDFLARE_ACCOUNT_ID");
  const databaseId = env("STAGING_D1_DATABASE_ID");
  const productionId = env("PRODUCTION_D1_DATABASE_ID");
  const apiToken = env("HABITAT_D1_API_TOKEN");
  const uuid = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
  if (!uuid.test(databaseId)) stop("staging_database_id_missing", "STAGING_D1_DATABASE_ID is missing or malformed.");
  if (!uuid.test(productionId)) stop("production_database_id_missing", "PRODUCTION_D1_DATABASE_ID is missing or malformed.");
  if (databaseId.toLowerCase() === productionId.toLowerCase()) stop("staging_equals_production", "The staging database id equals the production id.");
  if (!apiToken) stop("d1_token_missing", "HABITAT_D1_API_TOKEN is not available to this job.");
  if (!accountId) stop("cloudflare_account_missing", "CLOUDFLARE_ACCOUNT_ID is not available to this job.");
  return createD1Query({ accountId, databaseId, apiToken });
}

async function rows(query, sql, params = []) {
  const result = await query(sql, params);
  return (Array.isArray(result) ? result : []).flatMap(item => (Array.isArray(item?.results) ? item.results : []));
}

async function axCall(origin, path, { method = "GET", body = null, timeoutMs = 60_000 } = {}) {
  const token = env("HABITAT_AX_COMMAND_TOKEN");
  if (!token) stop("ax_token_missing", "HABITAT_AX_COMMAND_TOKEN is not available to this job.");
  const response = await fetch(origin + path, {
    method,
    headers: {
      accept: "application/json",
      authorization: "Bearer " + token,
      ...(body ? { "content-type": "application/json" } : {})
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, ok: response.ok, json, text: json ? null : text.slice(0, 300) };
}

const SUBMISSION = Object.freeze({ objective: OBJECTIVE, role: ROLE, adapter: ADAPTER, idempotencyKey: IDEMPOTENCY_KEY });

async function queueSnapshot(query) {
  let health;
  let counted;
  try {
    health = await readQueueHealth(query, { staleAfterMs: 600_000 });
    counted = await rows(
      query,
      "SELECT SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued, " +
        "SUM(CASE WHEN status = 'working' THEN 1 ELSE 0 END) AS working, " +
        "COUNT(*) AS total FROM habitat_command_tasks"
    );
  } catch (error) {
    stop("queue_unreadable", "The staging command queue could not be read: " + String(error?.message || error).slice(0, 160));
  }
  const row = counted[0] || {};
  return {
    ...health,
    queuedRows: Number(row.queued || 0),
    workingRows: Number(row.working || 0),
    totalRows: Number(row.total || 0)
  };
}

async function blockedRow(query) {
  const found = await rows(
    query,
    "SELECT id, status, updated_at FROM habitat_command_tasks " +
      "WHERE status = 'queued' AND (json_extract(record_json, '$.adapter') IS NULL OR json_extract(record_json, '$.adapter') = '')"
  );
  return found;
}

async function missionEvidence(query, key) {
  const found = await rows(
    query,
    "SELECT id, status, updated_at, record_json FROM habitat_command_tasks WHERE json_extract(record_json, '$.idempotencyKey') = ?",
    [key]
  );
  if (found.length !== 1) return { id: null, status: null, updatedAt: null, completedAt: null, count: found.length };
  let record = null;
  try { record = JSON.parse(found[0].record_json); } catch { record = null; }
  return {
    id: found[0].id,
    status: found[0].status,
    updatedAt: found[0].updated_at,
    completedAt: record?.result?.completedAt ?? null,
    count: found.length
  };
}

async function liveFacts(origin) {
  const health = await axCall(origin, "/health", { timeoutMs: 120_000 });
  const status = await axCall(origin, "/system/status", { timeoutMs: 120_000 });
  const h = health.json || {};
  const s = status.json || {};
  return {
    habitat: h.habitat ?? null,
    commit: h.commit ?? null,
    startedAt: h.startedAt ?? null,
    nexusConfigured: h.nexus?.configured ?? null,
    environment: s.components?.environment?.name ?? null,
    databaseGuardActive: s.components?.environment?.databaseGuardActive ?? null,
    executorCanExecute: s.components?.workers?.execution?.canExecute ?? null,
    recoveryState: s.components?.recovery?.state ?? null,
    recoveryRunId: s.components?.recovery?.lastRun?.runId ?? null,
    recoveryOutcome: s.components?.recovery?.lastRun?.outcome ?? null,
    recoveryClaimed: s.components?.recovery?.lastRun?.counters?.tasksClaimed ?? null,
    recoveryCompleted: s.components?.recovery?.lastRun?.counters?.tasksCompleted ?? null,
    recoveryCheckpointsSaved: s.components?.recovery?.lastRun?.counters?.checkpointsSaved ?? null
  };
}

async function preflight() {
  const origin = stagingTarget();
  const query = stagingDatabase();
  const facts = await liveFacts(origin);
  const queue = await queueSnapshot(query);
  const blocked = await blockedRow(query);
  const evidence = await missionEvidence(query, MISSION_050_KEY);
  const checkpoints = await rows(query, "SELECT COUNT(*) AS n FROM habitat_ax_run_checkpoints");
  const runs = await rows(query, "SELECT COUNT(*) AS n FROM habitat_ax_tick_runs");
  const tickRunRows = await rows(query, "SELECT run_id, outcome, started_at FROM habitat_ax_tick_runs WHERE outcome = 'running'");

  const problems = [];
  if (facts.habitat !== "online") problems.push("the staging service is not online");
  if (facts.environment !== "staging") problems.push("the service does not report the staging environment");
  if (facts.databaseGuardActive !== true) problems.push("the staging database guard is not active");
  if (facts.nexusConfigured !== false) problems.push("the persistent NEXUS runtime is not disabled");
  if (facts.executorCanExecute !== false) problems.push("the persistent executor can execute");
  if (queue.eligible > 0) problems.push("another task is claimable (" + queue.eligible + ")");
  if (queue.workingRows > 0) problems.push("a task is already in the working state");
  if (tickRunRows.length > 0) problems.push("a tick run is already open (" + tickRunRows.map(r => r.run_id).join(",") + ")");
  if (blocked.length !== 1) problems.push("expected exactly one pre-existing blocked row, found " + blocked.length);
  if (evidence.count !== 1) problems.push("Mission 050 evidence rows: " + evidence.count);
  if (evidence.status !== "done") problems.push("Mission 050 task is not done");
  if (Number(checkpoints[0]?.n || 0) < 1) problems.push("no checkpoint table content");
  if (Number(runs[0]?.n || 0) < 1) problems.push("no tick run table content");

  const output = {
    ok: problems.length === 0,
    mission: "051",
    stage: "preflight",
    target: "staging",
    live: facts,
    queue,
    blockedRow: blocked[0] || null,
    mission050: evidence,
    tables: {
      checkpoints: Number(checkpoints[0]?.n || 0),
      tickRuns: Number(runs[0]?.n || 0),
      openTickRuns: tickRunRows.length
    },
    problems
  };
  console.log(JSON.stringify(output, null, 2));
  if (problems.length) process.exit(1);
}

async function admit() {
  const origin = stagingTarget();
  const query = stagingDatabase();
  const before = await queueSnapshot(query);
  if (before.eligible > 0) stop("queue_not_clean", "Another task is claimable (" + before.eligible + "); refusing to admit.");
  if (before.workingRows > 0) stop("queue_busy", "A task is already in the working state; refusing to admit.");

  const expectedTaskId = taskIdForKey(IDEMPOTENCY_KEY);
  const first = await axCall(origin, "/ax/command/tasks", { method: "POST", body: SUBMISSION });
  if (!first.ok || first.json?.ok !== true) {
    stop("admission_failed", "POST /ax/command/tasks returned HTTP " + first.status + " " + JSON.stringify(first.json || first.text));
  }
  if (first.json.replayed === true) stop("task_already_admitted", "This Mission 051 key already has a task; no second task was created.");
  const task = first.json.task || {};
  const taskId = task.id;
  if (taskId !== expectedTaskId) stop("task_id_mismatch", "The admitted task id does not match the deterministic id for this key.");

  const second = await axCall(origin, "/ax/command/tasks", { method: "POST", body: SUBMISSION });

  const stored = await rows(query, "SELECT id, status, updated_at, record_json FROM habitat_command_tasks WHERE id = ?", [taskId]);
  const byKey = await rows(
    query,
    "SELECT COUNT(*) AS n FROM habitat_command_tasks WHERE json_extract(record_json, '$.idempotencyKey') = ?",
    [IDEMPOTENCY_KEY]
  );
  let record = null;
  try { record = stored[0] ? JSON.parse(stored[0].record_json) : null; } catch { record = null; }

  const identity = {
    taskId,
    expectedTaskId,
    adapter: record?.adapter ?? null,
    role: record?.role ?? null,
    objective: record?.objective ?? null,
    status: stored[0]?.status ?? null,
    attempts: Number(record?.attempts ?? -1),
    idempotencyKey: record?.idempotencyKey ?? null
  };
  const generation = {
    createdFresh: true,
    replay: {
      replayed: second.json?.replayed === true,
      sameTaskId: (second.json?.task?.id || null) === taskId
    },
    rowsForKey: Number(byKey[0]?.n || 0),
    rowsWithTaskId: stored.length
  };

  const problems = [];
  if (identity.adapter !== ADAPTER) problems.push("adapter is not " + ADAPTER);
  if (identity.role !== ROLE) problems.push("role is not " + ROLE);
  if (identity.objective !== OBJECTIVE) problems.push("objective is not the Mission 051 objective");
  if (identity.idempotencyKey !== IDEMPOTENCY_KEY) problems.push("stored idempotency key differs");
  if (identity.status !== "queued") problems.push("stored status is not queued");
  if (identity.attempts !== 0) problems.push("attempts is not 0");
  if (generation.rowsForKey !== 1 || generation.rowsWithTaskId !== 1) problems.push("duplicate admission rows");
  if (!generation.replay.replayed || !generation.replay.sameTaskId) problems.push("resubmission did not replay the same task");

  console.log(JSON.stringify({
    ok: problems.length === 0,
    mission: "051",
    stage: "admit",
    target: "staging",
    submission: SUBMISSION,
    identity,
    generation,
    queueBefore: before,
    queueAfter: await queueSnapshot(query),
    problems
  }, null, 2));
  if (problems.length) process.exit(1);
}

/**
 * The interruption. Runs one real tick against staging D1 and kills this process immediately before
 * the completion UPDATE is sent, which is strictly after the checkpoint INSERT returned success.
 */
async function interruptTick() {
  // Identity and database guards run before any tick code, exactly as in the other subcommands.
  stagingTarget();
  const query = stagingDatabase();
  if (String(env("NEXUS_RUNTIME_ENABLED")).trim().toLowerCase() !== "true") {
    stop("runtime_gate_off", "NEXUS_RUNTIME_ENABLED must be true for this process only.");
  }
  const markerPath = env("MISSION051_MARKER");
  if (!markerPath) stop("marker_path_missing", "MISSION051_MARKER is required.");

  const taskId = env("TASK_ID");
  if (!taskId) stop("task_id_missing", "TASK_ID is required.");

  const taskRow = await rows(query, "SELECT status, record_json FROM habitat_command_tasks WHERE id = ?", [taskId]);
  if (taskRow.length !== 1) stop("task_row_missing", "The Mission 051 task row was not found.");
  if (taskRow[0].status !== "queued") stop("task_not_queued", "The Mission 051 task is not queued (" + taskRow[0].status + ").");

  const realFetch = globalThis.fetch;
  let armed = false;
  let armedAt = null;

  function statementOf(init) {
    try {
      const parsed = JSON.parse(init?.body ? String(init.body) : "{}");
      return typeof parsed.sql === "string" ? parsed.sql : "";
    } catch {
      return "";
    }
  }

  const guardedFetch = async (url, init) => {
    const sql = statementOf(init);
    // Armed after the checkpoint commit: nothing after this statement may reach D1 unchanged.
    if (armed && /^UPDATE habitat_command_tasks/.test(sql)) {
      writeFileSync(markerPath, JSON.stringify({
        armed: true,
        armedAt,
        killedAt: new Date().toISOString(),
        killedBefore: sql.slice(0, 160),
        taskId
      }, null, 2));
      process.kill(process.pid, "SIGKILL");
      await new Promise(() => {});
    }
    const response = await realFetch(url, init);
    if (!armed && /INSERT INTO habitat_ax_run_checkpoints/.test(sql)) {
      let committed = false;
      try {
        const payload = await response.clone().json();
        committed = payload?.success === true;
      } catch { committed = false; }
      if (committed) {
        armed = true;
        armedAt = new Date().toISOString();
      }
    }
    return response;
  };

  const { report } = await runTick({ fetchImpl: guardedFetch });
  // Reaching here means the completion write was never attempted: the experiment did not arm.
  console.log(JSON.stringify({ ok: false, code: "not_interrupted", armed, report }, null, 2));
  process.exit(3);
}

async function verifyInterrupted() {
  const taskId = env("TASK_ID") || arg("task");
  const origin = stagingTarget();
  const query = stagingDatabase();

  const taskRows = await rows(query, "SELECT id, status, updated_at, record_json FROM habitat_command_tasks WHERE id = ?", [taskId]);
  if (taskRows.length !== 1) stop("task_row_missing", "Expected exactly one task row, found " + taskRows.length + ".");
  let record = null;
  try { record = JSON.parse(taskRows[0].record_json); } catch { stop("task_record_unreadable", "The stored record_json did not parse."); }

  const checkpoints = await rows(
    query,
    "SELECT checkpoint_id, thread_id, owner, thread_state, step, payload, created_at FROM habitat_ax_run_checkpoints WHERE thread_id = ? ORDER BY created_at DESC",
    [taskId]
  );
  const openRuns = await rows(
    query,
    "SELECT run_id, lane, outcome, stage, started_at, finished_at, tasks_claimed, tasks_completed, checkpoints_saved FROM habitat_ax_tick_runs WHERE outcome = 'running' ORDER BY started_at DESC"
  );
  if (openRuns.length !== 1) stop("open_run_count", "Expected exactly one open tick run, found " + openRuns.length + ".");
  const run = openRuns[0];

  const byKey = await rows(
    query,
    "SELECT COUNT(*) AS n FROM habitat_command_tasks WHERE json_extract(record_json, '$.idempotencyKey') = ?",
    [IDEMPOTENCY_KEY]
  );
  const queue = await queueSnapshot(query);
  const facts = await liveFacts(origin);
  const blocked = await blockedRow(query);

  let checkpointPayload = null;
  try { checkpointPayload = checkpoints[0] ? JSON.parse(checkpoints[0].payload) : null; } catch { checkpointPayload = null; }

  const leaseUntil = record?.leaseUntil ?? null;
  const leaseMs = Date.parse(leaseUntil || "");
  const runStartMs = Date.parse(run.started_at || "");
  // The lease must expire for recoverExpired(), and the open run must age past the 2x lease reap
  // window for the same tick to close it as interrupted. Both are default timings; nothing is tuned.
  const notBeforeMs = Math.max(Number.isFinite(leaseMs) ? leaseMs + 5_000 : 0, Number.isFinite(runStartMs) ? runStartMs + 615_000 : 0);

  const observed = {
    taskId,
    taskStatus: taskRows[0].status,
    updatedAt: taskRows[0].updated_at,
    attempts: Number(record?.attempts ?? -1),
    claimedBy: record?.claimedBy ?? null,
    fencePresent: typeof record?.fence === "string" && record.fence.length > 0,
    leaseUntil,
    leaseExpired: Number.isFinite(leaseMs) ? leaseMs <= Date.now() : null,
    resultPresent: Boolean(record?.result),
    completionTransitions: (Array.isArray(record?.statusHistory) ? record.statusHistory : []).filter(entry => entry?.to === "done").length,
    checkpoint: checkpoints[0]
      ? {
          checkpointId: checkpoints[0].checkpoint_id,
          threadId: checkpoints[0].thread_id,
          owner: checkpoints[0].owner,
          step: checkpoints[0].step,
          createdAt: checkpoints[0].created_at,
          payloadAdapter: checkpointPayload?.adapter ?? null,
          payloadSummary: checkpointPayload?.result?.summary ?? null,
          payloadEvidence: Array.isArray(checkpointPayload?.result?.evidence) ? checkpointPayload.result.evidence.slice(0, 3) : []
        }
      : null,
    checkpointCount: checkpoints.length,
    interruptedRun: {
      runId: run.run_id,
      outcome: run.outcome,
      stage: run.stage,
      startedAt: run.started_at,
      finishedAt: run.finished_at,
      tasksClaimed: Number(run.tasks_claimed),
      tasksCompleted: Number(run.tasks_completed),
      checkpointsSaved: Number(run.checkpoints_saved)
    },
    idempotency: { rowsForKey: Number(byKey[0]?.n || 0) },
    queueAfterInterrupt: queue,
    liveStatus: facts,
    recoveryNotBefore: Number.isFinite(notBeforeMs) ? new Date(notBeforeMs).toISOString() : null
  };

  const problems = [];
  if (observed.taskStatus !== "working") problems.push("task status is not working");
  if (!observed.fencePresent) problems.push("the claim fence is missing");
  if (!observed.claimedBy) problems.push("claimedBy is missing");
  if (!observed.leaseUntil) problems.push("the lease deadline is missing");
  if (observed.leaseExpired !== false) problems.push("the lease had already expired at verification time");
  if (observed.attempts !== 0) problems.push("attempts was already incremented before recovery");
  if (observed.resultPresent) problems.push("a result exists before recovery");
  if (observed.completionTransitions !== 0) problems.push("a completion transition was recorded prematurely");
  if (observed.checkpointCount < 1) problems.push("no durable checkpoint before the interruption");
  if (observed.checkpoint?.step !== "verified") problems.push("checkpoint step is not verified");
  if (observed.checkpoint?.threadId !== taskId) problems.push("checkpoint thread does not match the task");
  if (observed.checkpoint?.payloadAdapter !== ADAPTER) problems.push("checkpoint payload adapter differs");
  if (!observed.checkpoint?.payloadSummary) problems.push("checkpoint payload has no summary");
  if (observed.idempotency.rowsForKey !== 1) problems.push("idempotency key matched " + observed.idempotency.rowsForKey + " rows");
  if (observed.queueAfterInterrupt.workingRows !== 1) problems.push("expected exactly one working row");
  if (observed.liveStatus.recoveryRunId !== run.run_id) problems.push("live status does not report the interrupted run");
  if (observed.liveStatus.recoveryOutcome !== "running") problems.push("live status does not report the interrupted run as running");
  if (observed.liveStatus.executorCanExecute !== false) problems.push("the live executor is not reported disabled");
  if (Number(byKey[0]?.n || 0) !== 1) problems.push("duplicate task rows");
  if (blocked.length !== 1) problems.push("the pre-existing blocked row changed count: " + blocked.length);

  console.log(JSON.stringify({
    ok: problems.length === 0,
    mission: "051",
    stage: "interrupted",
    target: "staging",
    observed,
    blockedRow: blocked[0] || null,
    problems
  }, null, 2));
  if (problems.length) process.exit(1);
}

function arg(name) {
  const index = process.argv.indexOf("--" + name);
  return index > -1 ? String(process.argv[index + 1] || "").trim() : "";
}

async function verifyRecovered() {
  const taskId = env("TASK_ID") || arg("task");
  const interruptedRunId = arg("interrupted-run");
  const recoveryRunId = arg("recovery-run");
  const m050UpdatedAt = env("M050_UPDATED_AT");
  const blockedId = env("BLOCKED_ID");
  const blockedUpdatedAt = env("BLOCKED_UPDATED_AT");
  const expectedCommit = env("EXPECTED_COMMIT");

  if (!taskId || !interruptedRunId || !recoveryRunId) stop("arguments_missing", "Pass --interrupted-run and --recovery-run with TASK_ID.");
  if (taskId !== taskIdForKey(IDEMPOTENCY_KEY)) stop("unexpected_task_id", "The task id is not the Mission 051 task.");

  const origin = stagingTarget();
  const query = stagingDatabase();

  const taskRows = await rows(query, "SELECT id, status, updated_at, record_json FROM habitat_command_tasks WHERE id = ?", [taskId]);
  if (taskRows.length !== 1) stop("task_row_missing", "Expected exactly one task row, found " + taskRows.length + ".");
  let record = null;
  try { record = JSON.parse(taskRows[0].record_json); } catch { stop("task_record_unreadable", "The stored record_json did not parse."); }

  const checkpoints = await rows(
    query,
    "SELECT checkpoint_id, thread_id, owner, step, payload, created_at FROM habitat_ax_run_checkpoints WHERE thread_id = ? ORDER BY created_at ASC",
    [taskId]
  );
  const interrupted = await rows(query, "SELECT * FROM habitat_ax_tick_runs WHERE run_id = ?", [interruptedRunId]);
  const recovery = await rows(query, "SELECT * FROM habitat_ax_tick_runs WHERE run_id = ?", [recoveryRunId]);
  if (interrupted.length !== 1) stop("interrupted_run_missing", "The interrupted tick run row was not found.");
  if (recovery.length !== 1) stop("recovery_run_missing", "The recovery tick run row was not found.");

  const byKey = await rows(
    query,
    "SELECT COUNT(*) AS n FROM habitat_command_tasks WHERE json_extract(record_json, '$.idempotencyKey') = ?",
    [IDEMPOTENCY_KEY]
  );
  const replay = await axCall(origin, "/ax/command/tasks", { method: "POST", body: SUBMISSION });
  const byKeyAfter = await rows(
    query,
    "SELECT COUNT(*) AS n FROM habitat_command_tasks WHERE json_extract(record_json, '$.idempotencyKey') = ?",
    [IDEMPOTENCY_KEY]
  );

  const queue = await queueSnapshot(query);
  const facts = await liveFacts(origin);
  const blocked = await blockedRow(query);
  const m050 = await missionEvidence(query, MISSION_050_KEY);

  let payload = null;
  try { payload = checkpoints[0] ? JSON.parse(checkpoints[0].payload) : null; } catch { payload = null; }
  const evidence = Array.isArray(record?.result?.evidence) ? record.result.evidence : [];
  const observedAt = (() => {
    const match = String(evidence[0] || "").match(/@observed=([0-9T:.\-Z]+)/);
    return match ? match[1] : null;
  })();
  const runRow = recovery[0];
  const interruptedRow = interrupted[0];

  const observed = {
    taskId,
    taskStatus: taskRows[0].status,
    attempts: Number(record?.attempts ?? -1),
    lastTransition: (Array.isArray(record?.statusHistory) ? record.statusHistory.at(-1)?.to : null) ?? null,
    resultSummary: record?.result?.summary ?? null,
    resultEvidence: evidence.slice(0, 3),
    evidenceObservedAt: observedAt,
    checkpointCount: checkpoints.length,
    checkpoint: checkpoints[0]
      ? {
          checkpointId: checkpoints[0].checkpoint_id,
          step: checkpoints[0].step,
          createdAt: checkpoints[0].created_at,
          payloadAdapter: payload?.adapter ?? null,
          payloadSummary: payload?.result?.summary ?? null
        }
      : null,
    interruptedRun: {
      runId: interruptedRow.run_id,
      outcome: interruptedRow.outcome,
      stage: interruptedRow.stage,
      code: interruptedRow.code,
      startedAt: interruptedRow.started_at,
      finishedAt: interruptedRow.finished_at
    },
    recoveryRun: {
      runId: runRow.run_id,
      outcome: runRow.outcome,
      stage: runRow.stage,
      startedAt: runRow.started_at,
      finishedAt: runRow.finished_at,
      tasksClaimed: Number(runRow.tasks_claimed),
      tasksCompleted: Number(runRow.tasks_completed),
      tasksFailed: Number(runRow.tasks_failed),
      checkpointsSaved: Number(runRow.checkpoints_saved),
      checkpointsFailed: Number(runRow.checkpoints_failed),
      checkpointStore: runRow.checkpoint_store
    },
    idempotency: {
      rowsForKeyBeforeReplay: Number(byKey[0]?.n || 0),
      rowsForKeyAfterReplay: Number(byKeyAfter[0]?.n || 0),
      replayHttpStatus: replay.status,
      replayReported: replay.json?.replayed === true,
      replaySameTaskId: (replay.json?.task?.id || null) === taskId,
      replayStatus: replay.json?.task?.status ?? null
    },
    queueAfterRecovery: queue,
    liveStatus: facts,
    mission050: m050,
    blockedRow: blocked[0] || null
  };

  const problems = [];
  if (observed.taskStatus !== "done") problems.push("task status is not done");
  if (observed.lastTransition !== "done") problems.push("last status transition is not done");
  if (observed.attempts !== 1) problems.push("expected exactly one recovery attempt, saw " + observed.attempts);
  if (!observed.resultSummary) problems.push("no result summary after recovery");
  if (observed.checkpointCount !== 1) problems.push("expected exactly one checkpoint, found " + observed.checkpointCount);
  if (observed.checkpoint?.step !== "verified") problems.push("checkpoint step is not verified");
  if (observed.interruptedRun.outcome !== "interrupted") problems.push("the interrupted run was not reaped as interrupted");
  if (observed.interruptedRun.code !== "tick_interrupted") problems.push("the interrupted run has no interruption code");
  if (observed.recoveryRun.outcome !== "ok") problems.push("the recovery run outcome is not ok");
  if (observed.recoveryRun.tasksClaimed !== 1) problems.push("the recovery run claimed " + observed.recoveryRun.tasksClaimed + " tasks");
  if (observed.recoveryRun.tasksCompleted !== 1) problems.push("the recovery run completed " + observed.recoveryRun.tasksCompleted + " tasks");
  if (observed.recoveryRun.checkpointsSaved !== 0) problems.push("the recovery run saved " + observed.recoveryRun.checkpointsSaved + " checkpoints (it did not resume)");
  if (!observed.evidenceObservedAt) problems.push("the completion evidence carries no observation timestamp");
  if (observed.evidenceObservedAt && observed.interruptedRun.startedAt && !(Date.parse(observed.evidenceObservedAt) <= Date.parse(observed.interruptedRun.startedAt) + 60_000)) {
    problems.push("the completion evidence was produced after the interruption, so the adapter ran again");
  }
  if (observed.idempotency.rowsForKeyBeforeReplay !== 1 || observed.idempotency.rowsForKeyAfterReplay !== 1) problems.push("duplicate task rows around replay");
  if (!observed.idempotency.replayReported || !observed.idempotency.replaySameTaskId) problems.push("the admission replay did not return the same task");
  if (observed.idempotency.replayStatus !== "done") problems.push("the admission replay did not return the completed task");
  if (observed.queueAfterRecovery.workingRows !== 0) problems.push("a task is still working");
  if (observed.queueAfterRecovery.eligible > 0) problems.push("claimable work remains");
  if (observed.liveStatus.recoveryRunId !== recoveryRunId) problems.push("live status does not report the recovery run");
  if (observed.liveStatus.recoveryCompleted !== 1) problems.push("live status does not report one completed task");
  if (observed.liveStatus.recoveryCheckpointsSaved !== 0) problems.push("live status does not report a checkpoint-free recovery run");
  if (observed.liveStatus.executorCanExecute !== false) problems.push("the live executor is not reported disabled");
  if (observed.liveStatus.environment !== "staging") problems.push("live status does not report the staging environment");
  if (observed.liveStatus.nexusConfigured !== false) problems.push("the persistent NEXUS runtime is not disabled");
  if (observed.mission050.count !== 1 || observed.mission050.status !== "done") problems.push("Mission 050 evidence is missing");
  if (m050UpdatedAt && observed.mission050.updatedAt !== m050UpdatedAt) problems.push("Mission 050 evidence changed");
  if (blockedId && (observed.blockedRow?.id !== blockedId || observed.blockedRow?.updated_at !== blockedUpdatedAt)) problems.push("the pre-existing blocked row changed");
  if (expectedCommit && observed.liveStatus.commit !== expectedCommit) problems.push("the staging service is not serving the expected commit");

  console.log(JSON.stringify({
    ok: problems.length === 0,
    mission: "051",
    stage: "recovered",
    target: "staging",
    observed,
    problems
  }, null, 2));
  if (problems.length) process.exit(1);
}

const command = String(process.argv[2] || "").trim();
const handlers = {
  preflight,
  admit,
  "interrupt-tick": interruptTick,
  "verify-interrupted": verifyInterrupted,
  "verify-recovered": verifyRecovered
};
if (!handlers[command]) stop("unknown_command", "Use one of: " + Object.keys(handlers).join(", ") + ".");
await handlers[command]();
