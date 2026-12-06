#!/usr/bin/env node
/**
 * Mission 050 — one supervised staging task cycle.
 *
 * Temporary harness for a single, explicitly scoped, read-only task on the staging service and the
 * staging D1 database. It does not invent a new execution path: admission goes through the
 * authenticated Ax command surface (`POST /ax/command/tasks`), execution goes through the ordinary
 * one-shot NEXUS tick (`scripts/nexus-tick.mjs`), and every check reads the same durable rows the
 * runtime wrote.
 *
 * Subcommands
 *   admit   refuse while any other claimable task exists, admit exactly one `runtime.health` task,
 *           prove idempotency by resubmitting the same key, and read the row back from D1.
 *   verify  read the completed task, its verified checkpoint and its tick run; replay the same
 *           idempotency key after completion; and require the live staging status to report the run.
 *
 * Safety: staging host only, staging database id only, read-only adapter only, no credentials or
 * database identifiers in the output.
 */

import { createD1Query, readQueueHealth } from "../nexus-runtime.mjs";
import { taskIdForKey } from "../universal-command-engine.mjs";

const STAGING_HOST = "habitat-staging-e3ie.onrender.com";
const PRODUCTION_HOST = "habitat-1-szzd.onrender.com";
const ADAPTER = "runtime.health";
const ROLE = "ax";
const IDEMPOTENCY_KEY = "mission-050-staging-cycle-20261206";
const OBJECTIVE = "Mission 050 test task: read the staging NEXUS worker registry and report counts only.";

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
  if (databaseId.toLowerCase() === productionId.toLowerCase()) {
    stop("staging_equals_production", "The staging database id equals the production id.");
  }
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
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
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
      "SELECT " +
        "SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued, " +
        "SUM(CASE WHEN status = 'working' THEN 1 ELSE 0 END) AS working, " +
        "COUNT(*) AS total FROM habitat_command_tasks"
    );
  } catch (error) {
    // Fail closed: an unreadable queue cannot prove the tick would claim only this mission's task.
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

async function admit() {
  const origin = stagingTarget();
  const query = stagingDatabase();

  // Refuse before writing anything when another claimable task exists: the tick claims any queued
  // row that names an adapter, so a foreign row could be executed instead of the Mission 050 task.
  const before = await queueSnapshot(query);
  if (before.eligible > 0) {
    stop("queue_not_clean", "Another task is claimable (eligible=" + before.eligible + "); refusing to admit.");
  }
  if (before.workingRows > 0) {
    stop("queue_busy", "A task is already in the working state; refusing to admit.");
  }

  const expectedTaskId = taskIdForKey(IDEMPOTENCY_KEY);
  const first = await axCall(origin, "/ax/command/tasks", { method: "POST", body: SUBMISSION });
  if (!first.ok || first.json?.ok !== true) {
    stop("admission_failed", "POST /ax/command/tasks returned HTTP " + first.status + " " + JSON.stringify(first.json || first.text));
  }
  if (first.json.replayed === true) {
    stop("task_already_admitted", "The Mission 050 idempotency key already has a task; no second task was created.");
  }
  const task = first.json.task || {};
  const taskId = task.id;
  if (!taskId) stop("no_task_id", "Admission returned no task id.");

  // The engine derives the task id from the idempotency key, so a different id means a different key.
  if (taskId !== expectedTaskId) {
    stop("task_id_mismatch", "The admitted task id does not match the deterministic id for this key.");
  }

  // Idempotency: the same submission must replay, not duplicate.
  const second = await axCall(origin, "/ax/command/tasks", { method: "POST", body: SUBMISSION });
  const replayed = second.json?.replayed === true && (second.json?.task?.id || null) === taskId;

  const stored = await rows(
    query,
    "SELECT id, status, updated_at, record_json FROM habitat_command_tasks WHERE id = ?",
    [taskId]
  );
  const byKey = await rows(
    query,
    "SELECT COUNT(*) AS n FROM habitat_command_tasks WHERE json_extract(record_json, '$.idempotencyKey') = ?",
    [IDEMPOTENCY_KEY]
  );

  // Read the task back through the authenticated surface, which is what an operator sees.
  const readBack = await axCall(origin, "/ax/command/tasks/" + encodeURIComponent(taskId));
  const served = readBack.json?.task || readBack.json?.commandTask || null;

  let record = null;
  try {
    record = stored[0] ? JSON.parse(stored[0].record_json) : null;
  } catch {
    record = null;
  }

  const identity = {
    taskId,
    expectedTaskId,
    adapter: record?.adapter ?? task.adapter ?? null,
    role: record?.role ?? task.role ?? null,
    objective: record?.objective ?? task.objective ?? null,
    status: stored[0]?.status ?? task.status ?? null,
    attempts: Number(record?.attempts ?? task.attempts ?? -1),
    idempotencyKey: record?.idempotencyKey ?? null,
    persistedStatus: stored[0]?.status ?? null,
    servedStatus: served?.status ?? null
  };

  const generation = {
    createdFresh: true,
    replay: {
      httpStatus: second.status,
      replayed: second.json?.replayed === true,
      sameTaskId: (second.json?.task?.id || null) === taskId,
      acceptedForMission: replayed
    },
    rowsForKey: Number(byKey[0]?.n || 0),
    rowsWithTaskId: stored.length
  };

  const problems = [];
  if (identity.adapter !== ADAPTER) problems.push("adapter is not " + ADAPTER);
  if (identity.role !== ROLE) problems.push("role is not " + ROLE);
  if (identity.objective !== OBJECTIVE) problems.push("objective is not the Mission 050 objective");
  if (identity.idempotencyKey !== IDEMPOTENCY_KEY) problems.push("stored idempotency key differs");
  if (identity.status !== "queued") problems.push("stored status is not queued");
  if (identity.servedStatus !== "queued") problems.push("served status is not queued");
  if (identity.attempts !== 0) problems.push("attempts is not 0");
  if (generation.rowsForKey !== 1) problems.push("idempotency key matched " + generation.rowsForKey + " rows");
  if (generation.rowsWithTaskId !== 1) problems.push("task id matched " + generation.rowsWithTaskId + " rows");
  if (!generation.replay.acceptedForMission) problems.push("resubmission did not replay the same task");

  console.log(JSON.stringify({
    ok: problems.length === 0,
    mission: "050",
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

function arg(name) {
  const index = process.argv.indexOf("--" + name);
  return index > -1 ? String(process.argv[index + 1] || "").trim() : "";
}

async function verify() {
  const taskId = arg("task");
  const runId = arg("run");
  if (!taskId) stop("task_argument_missing", "Pass --task <id>.");
  if (!runId) stop("run_argument_missing", "Pass --run <tick run id>.");
  if (taskId !== taskIdForKey(IDEMPOTENCY_KEY)) stop("unexpected_task_id", "The task id is not the Mission 050 task.");

  const origin = stagingTarget();
  const query = stagingDatabase();

  const taskRows = await rows(query, "SELECT id, status, updated_at, record_json FROM habitat_command_tasks WHERE id = ?", [taskId]);
  if (taskRows.length !== 1) stop("task_row_missing", "Expected exactly one task row, found " + taskRows.length + ".");
  let record = null;
  try {
    record = JSON.parse(taskRows[0].record_json);
  } catch {
    stop("task_record_unreadable", "The stored record_json did not parse.");
  }

  const checkpointRows = await rows(
    query,
    "SELECT checkpoint_id, thread_id, owner, thread_state, step, payload, created_at FROM habitat_ax_run_checkpoints WHERE thread_id = ? ORDER BY created_at DESC LIMIT 5",
    [taskId]
  );

  const runRows = await rows(query, "SELECT * FROM habitat_ax_tick_runs WHERE run_id = ?", [runId]);
  if (runRows.length !== 1) stop("tick_run_row_missing", "Expected exactly one tick run row, found " + runRows.length + ".");
  const run = runRows[0];

  const byKey = await rows(
    query,
    "SELECT COUNT(*) AS n FROM habitat_command_tasks WHERE json_extract(record_json, '$.idempotencyKey') = ?",
    [IDEMPOTENCY_KEY]
  );
  const keyRows = Number(byKey[0]?.n || 0);

  // Idempotency after completion: the same submission must replay the completed task and write nothing.
  const replay = await axCall(origin, "/ax/command/tasks", { method: "POST", body: SUBMISSION });
  const byKeyAfterReplay = await rows(
    query,
    "SELECT COUNT(*) AS n FROM habitat_command_tasks WHERE json_extract(record_json, '$.idempotencyKey') = ?",
    [IDEMPOTENCY_KEY]
  );

  const live = await axCall(origin, "/system/status", { timeoutMs: 120_000 });
  const status = live.json || {};
  const recovery = status.components?.recovery || {};

  const result = record?.result || null;
  const evidence = Array.isArray(result?.evidence) ? result.evidence : [];

  const observed = {
    taskId,
    taskStatus: taskRows[0].status,
    adapter: record?.adapter ?? null,
    role: record?.role ?? null,
    objective: record?.objective ?? null,
    attempts: Number(record?.attempts ?? -1),
    lastTransition: (Array.isArray(record?.statusHistory) ? record.statusHistory.at(-1)?.to : null) ?? null,
    resultSummary: typeof result?.summary === "string" ? result.summary : null,
    resultEvidence: evidence.slice(0, 5),
    checkpoint: checkpointRows[0]
      ? {
          checkpointId: checkpointRows[0].checkpoint_id,
          threadId: checkpointRows[0].thread_id,
          step: checkpointRows[0].step,
          createdAt: checkpointRows[0].created_at
        }
      : null,
    checkpointCount: checkpointRows.length,
    tickRun: {
      runId: run.run_id,
      lane: run.lane,
      outcome: run.outcome,
      stage: run.stage,
      startedAt: run.started_at,
      finishedAt: run.finished_at,
      tasksClaimed: Number(run.tasks_claimed),
      tasksCompleted: Number(run.tasks_completed),
      tasksFailed: Number(run.tasks_failed),
      checkpointsSaved: Number(run.checkpoints_saved),
      checkpointsFailed: Number(run.checkpoints_failed),
      checkpointStore: run.checkpoint_store
    },
    idempotency: {
      rowsForKeyBeforeReplay: keyRows,
      rowsForKeyAfterReplay: Number(byKeyAfterReplay[0]?.n || 0),
      replayHttpStatus: replay.status,
      replayReported: replay.json?.replayed === true,
      replaySameTaskId: (replay.json?.task?.id || null) === taskId,
      replayStatus: replay.json?.task?.status ?? null
    },
    liveStatus: {
      commit: status.commit ?? null,
      environment: status.components?.environment?.name ?? null,
      databaseGuardActive: status.components?.environment?.databaseGuardActive ?? null,
      recoveryState: recovery.state ?? null,
      recoveryRunId: recovery.lastRun?.runId ?? null,
      recoveryClaimed: recovery.lastRun?.counters?.tasksClaimed ?? null,
      recoveryCompleted: recovery.lastRun?.counters?.tasksCompleted ?? null,
      recoveryCheckpoints: recovery.lastRun?.counters?.checkpointsSaved ?? null,
      executorCanExecute: status.components?.workers?.execution?.canExecute ?? null,
      executorEnabled: status.components?.workers?.execution?.activation?.enabled ?? null
    },
    queueAfter: await queueSnapshot(query)
  };

  // The command engine's terminal success word is "done" (TERMINAL_STATES = done|failed|cancelled).
  const problems = [];
  if (observed.taskStatus !== "done") problems.push("task status is not done");
  if (observed.lastTransition !== "done") problems.push("last status transition is not done");
  if (observed.adapter !== ADAPTER) problems.push("adapter is not " + ADAPTER);
  if (!observed.resultSummary) problems.push("completed task has no result summary");
  if (observed.checkpointCount < 1) problems.push("no durable checkpoint for the task");
  if (observed.checkpoint?.step !== "verified") problems.push("checkpoint step is not verified");
  if (observed.checkpoint?.threadId !== taskId) problems.push("checkpoint thread does not match the task");
  if (observed.tickRun.outcome !== "ok") problems.push("tick run outcome is not ok");
  if (observed.tickRun.tasksClaimed !== 1) problems.push("tick run claimed " + observed.tickRun.tasksClaimed + " tasks");
  if (observed.tickRun.tasksCompleted !== 1) problems.push("tick run completed " + observed.tickRun.tasksCompleted + " tasks");
  if (observed.tickRun.checkpointsSaved < 1) problems.push("tick run saved no checkpoint");
  if (observed.idempotency.rowsForKeyBeforeReplay !== 1) problems.push("idempotency key matched " + observed.idempotency.rowsForKeyBeforeReplay + " rows before replay");
  if (observed.idempotency.rowsForKeyAfterReplay !== 1) problems.push("idempotency key matched " + observed.idempotency.rowsForKeyAfterReplay + " rows after replay");
  if (!observed.idempotency.replayReported) problems.push("post-completion resubmission did not replay");
  if (!observed.idempotency.replaySameTaskId) problems.push("post-completion replay returned a different task");
  if (observed.idempotency.replayStatus !== "done") problems.push("post-completion replay did not return the completed task");
  if (observed.liveStatus.environment !== "staging") problems.push("live status does not report the staging environment");
  if (observed.liveStatus.databaseGuardActive !== true) problems.push("live status does not report the staging database guard");
  if (observed.liveStatus.recoveryRunId !== runId) problems.push("live status does not report this tick run");
  if (observed.liveStatus.recoveryClaimed !== 1) problems.push("live status does not report one claimed task");
  if (observed.liveStatus.recoveryCompleted !== 1) problems.push("live status does not report one completed task");
  if (observed.liveStatus.executorCanExecute !== false) problems.push("the live executor is not reported disabled");
  if (observed.queueAfter.workingRows !== 0) problems.push("a task is still in the working state");
  if (observed.queueAfter.eligible > 0) problems.push("claimable work remains after the tick");

  console.log(JSON.stringify({
    ok: problems.length === 0,
    mission: "050",
    stage: "verify",
    target: "staging",
    observed,
    problems
  }, null, 2));

  if (problems.length) process.exit(1);
}

const command = String(process.argv[2] || "").trim();
if (command === "admit") {
  await admit();
} else if (command === "verify") {
  await verify();
} else {
  stop("unknown_command", "Use `admit` or `verify --task <id> --run <tick run id>`.");
}
