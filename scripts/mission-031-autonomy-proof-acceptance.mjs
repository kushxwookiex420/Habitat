#!/usr/bin/env node
/**
 * Mission 031 owner-approved, one-shot acceptance for the read-only autonomy proof.
 *
 * Modes:
 *   --preflight      read staging identity and task queue; write nothing to staging
 *   --submit         post ONE idempotent autonomy.proof mission; prove one queued task/plan
 *   --verify-queued  confirm the same single queued task immediately before worker execution
 *   --verify         read the terminal task/mission back and independently verify the durable
 *                    proof artifact and recorded verification verdict from staging D1 (read-only)
 *
 * The task reads /system/status only. It never deploys, migrates, enables a provider/scheduler,
 * writes staging business data, or touches production. Tokens are read from env and never printed.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createD1ArtifactBackendFromEnv } from "../d1-artifact-store.mjs";
import { createArtifactStore } from "../ax-artifact-store.mjs";
import { verifyAutonomyProofReadOnly, AUTONOMY_PROOF_KIND } from "../ax-autonomy-proof.mjs";

export const STAGING_BASE = "https://habitat-staging-e3ie.onrender.com";
export const PRODUCTION_D1_DATABASE_ID = "3a906029-bc64-4e2a-b648-163e34a2d502";
export const STAGING_D1_DATABASE_ID = "0fdf1ac9-65a3-4e83-8042-f3fa52282068";
export const REPOSITORY = "kushxwookiex420/Habitat";
export const REPORT_DIR = ".scratch/mission-031";
export const PREFLIGHT_PATH = REPORT_DIR + "/preflight.json";
export const SUBMISSION_PATH = REPORT_DIR + "/submission.json";
export const LIFECYCLE_PATH = REPORT_DIR + "/lifecycle.json";
export const WORKER_RESULT_PATH = REPORT_DIR + "/worker-result.json";
export const TERMINAL_TASK_STATES = Object.freeze(["completed", "failed", "timed_out", "cancelled"]);
// A parked `blocked` task is not selected by claimNextTask; it needs an explicit claim by id.
// The acceptance worker only takes the next queued task, so a pre-existing blocked row cannot
// race this bounded run. Other active states still block the isolated queue.
export const NON_CLAIMABLE_TASK_STATES = Object.freeze([...TERMINAL_TASK_STATES, "blocked"]);
export const ACCEPTANCE_KEY_PREFIX = "mission-031-autonomy-proof-";
export const DELIVERY_PLAN_TASK_ID = "delivery";
export const COMPETING_WORKER_WORKFLOW = "habitat-task-worker.yml";
export const MISSION_TOKEN_PATTERN = /^axg_[a-z0-9][a-z0-9-]{2,31}_([A-Za-z0-9_-]{32,120})$/;
export const MAX_ACCEPTANCE_HISTORY = 100;
export const MISSION_STATUSES = Object.freeze([
  "planned", "running", "blocked", "verification_failed", "approval_required", "completed", "rejected", "failed"
]);

function text(value) {
  return String(value ?? "").trim();
}

function failed(code, extra = {}) {
  return { ok: false, code, ...extra };
}

export function acceptanceKeyFor(commit) {
  const sha = text(commit).toLowerCase();
  return /^[0-9a-f]{40}$/.test(sha) ? ACCEPTANCE_KEY_PREFIX + sha : null;
}

export function acceptancePayload({ commit, idempotencyKey }) {
  return {
    idempotencyKey,
    spec: {
      objective: "Produce and independently verify one read-only autonomy proof diagnosis for the exact deployed staging commit",
      acceptanceCriteria: [
        "The linked autonomy.proof task records an independently verified durable proof artifact for the exact task and commit",
        "The stored diagnosis names observed staging health, failures, recovery and provider blockers without changing staging"
      ],
      project: "staging-autonomy-proof",
      constraints: ["read-only", "no deploy", "no provider", "no spend"]
    },
    delivery: { kind: AUTONOMY_PROOF_KIND, commit }
  };
}

export function validateConfig(env = {}, { requireWorker = true } = {}) {
  const base = text(env.STAGING_BASE_URL).replace(/\/$/, "");
  if (base !== STAGING_BASE) return failed("staging_target_not_pinned");
  const missionToken = text(env.HABITAT_STAGING_MISSIONS_TOKEN);
  const tasksToken = text(env.HABITAT_STAGING_TASKS_TOKEN);
  if (!missionToken) return failed("mission_token_missing");
  if (!MISSION_TOKEN_PATTERN.test(missionToken)) return failed("mission_token_invalid_format");
  if (!tasksToken) return failed("tasks_token_missing");
  if (missionToken === tasksToken) return failed("tokens_must_be_separate");
  const commit = text(env.HABITAT_EXPECTED_STAGING_COMMIT).toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(commit)) return failed("expected_commit_must_be_full_sha");
  const stagingDb = text(env.HABITAT_STAGING_D1_DATABASE_ID).toLowerCase();
  const productionDb = text(env.HABITAT_D1_DATABASE_ID).toLowerCase();
  if (!stagingDb) return failed("staging_database_id_missing");
  if (!productionDb) return failed("production_database_id_missing");
  if (stagingDb === productionDb || stagingDb === PRODUCTION_D1_DATABASE_ID) {
    return failed("staging_database_is_production");
  }
  if (stagingDb !== STAGING_D1_DATABASE_ID) return failed("staging_database_id_not_pinned");
  const idempotencyKey = acceptanceKeyFor(commit);
  const suppliedKey = text(env.HABITAT_ACCEPTANCE_IDEMPOTENCY_KEY);
  if (suppliedKey && suppliedKey !== idempotencyKey) return failed("idempotency_key_not_durable");
  const workerId = text(env.WORKER_ID);
  if (requireWorker && !/^[A-Za-z0-9_.-]{3,80}$/.test(workerId)) return failed("worker_id_invalid");
  return { ok: true, base, missionToken, tasksToken, commit, idempotencyKey, workerId, stagingDb, productionDb };
}

export function validateStagingIdentity(status, expectedCommit) {
  if (!status || typeof status !== "object") return failed("system_status_body_missing");
  const commit = text(status.commit).toLowerCase();
  if (commit !== text(expectedCommit).toLowerCase()) return failed("deployed_commit_mismatch", { commit: commit || null });
  const env = status.components?.environment;
  if (!env || env.name !== "staging" || env.marked !== true || env.databaseGuardActive !== true || env.productionDatabaseRefused === true) {
    return failed("staging_identity_not_proven");
  }
  return {
    ok: true,
    commit,
    environment: { name: env.name, marked: env.marked, databaseGuardActive: env.databaseGuardActive }
  };
}

export function activeTasks(tasks) {
  return (Array.isArray(tasks) ? tasks : []).filter((task) => !NON_CLAIMABLE_TASK_STATES.includes(String(task?.state || "")));
}

export function parkedBlockedTasks(tasks) {
  return (Array.isArray(tasks) ? tasks : []).filter((task) => String(task?.state || "") === "blocked");
}

export function taskDifference(before, after) {
  const taskId = (task) => typeof task === "string" ? task : String(task?.delivery_id || "");
  const seen = new Set((Array.isArray(before) ? before : []).map(taskId));
  return (Array.isArray(after) ? after : []).filter((task) => !seen.has(taskId(task)));
}

function directiveFor(commit) {
  return "/habitat-task " + AUTONOMY_PROOF_KIND + " " + commit;
}

async function call(base, pathname, { method = "GET", token, body = null, fetchImpl = globalThis.fetch } = {}) {
  const headers = { accept: "application/json", "cache-control": "no-store" };
  if (token) headers.authorization = "Bearer " + token;
  if (body !== null) headers["content-type"] = "application/json";
  try {
    const response = await fetchImpl(base + pathname, {
      method,
      headers,
      body: body === null ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(90_000)
    });
    const raw = await response.text();
    let json = null;
    try { json = raw ? JSON.parse(raw) : null; } catch { json = null; }
    return { ok: response.status >= 200 && response.status < 300, status: response.status, json };
  } catch (error) {
    return { ok: false, status: 0, json: null, error: String(error?.message || error).slice(0, 160) };
  }
}

async function listAllTasks(base, token, fetchImpl = globalThis.fetch) {
  const tasks = [];
  for (let page = 0; page < 20; page += 1) {
    const response = await call(base, "/ax/v1/tasks?limit=100&offset=" + (page * 100), { token, fetchImpl });
    if (!response.ok || !Array.isArray(response.json?.tasks)) {
      return failed(response.json?.code || response.error || "http_" + response.status);
    }
    tasks.push(...response.json.tasks);
    if (response.json.tasks.length < 100) return { ok: true, tasks };
  }
  return failed("task_queue_too_large");
}

async function readJson(file) {
  return JSON.parse(await readFile(path.join(process.cwd(), file), "utf8"));
}

async function writeJson(file, value) {
  const target = path.join(process.cwd(), file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify(value, null, 2) + "\n", "utf8");
}

async function writeFailureLifecycle(config, submission, code, extra = {}) {
  const lifecycle = {
    schemaVersion: 1,
    at: new Date().toISOString(),
    target: config?.base || null,
    commit: config?.commit || null,
    production: { touched: false, requestsToProductionHosts: 0 },
    submission: submission ? {
      missionId: text(submission.missionId) || null,
      taskId: text(submission.taskId) || null,
      idempotencyKey: text(submission.idempotencyKey) || null
    } : null,
    outcome: { state: "FAIL", code: text(code) || "unknown_failure" },
    detail: extra && typeof extra === "object" ? extra : {}
  };
  try {
    await writeJson(LIFECYCLE_PATH, lifecycle);
  } catch { /* keep the original verification failure */ }
  return failed(code, extra);
}

async function findExistingAcceptance(base, token, tasks, commit, fetchImpl) {
  const directive = directiveFor(commit);
  const candidates = (Array.isArray(tasks) ? tasks : [])
    .filter((task) => String(task?.kind || "") === AUTONOMY_PROOF_KIND);
  if (candidates.length > MAX_ACCEPTANCE_HISTORY) return failed("acceptance_history_too_large");
  for (const row of candidates) {
    const read = await call(base, "/ax/v1/tasks/" + encodeURIComponent(row.delivery_id), { token, fetchImpl });
    if (!read.ok || !read.json?.task) return failed(read.json?.code || "acceptance_history_read_failed");
    if (text(read.json.task.directive) === directive && text(read.json.task.mission_id)) {
      return { ok: true, task: read.json.task };
    }
  }
  return { ok: true, task: null };
}

export async function checkCompetingWorker({
  token, workflow = COMPETING_WORKER_WORKFLOW, repo = REPOSITORY, fetchImpl = globalThis.fetch
} = {}) {
  if (!text(token)) return failed("competing_worker_check_unavailable", { reason: "github_token_missing" });
  if (typeof fetchImpl !== "function") return failed("competing_worker_check_unavailable", { reason: "fetch_unavailable" });
  const headers = { accept: "application/vnd.github+json", authorization: "Bearer " + token };
  const api = async (pathname) => {
    try {
      const response = await fetchImpl("https://api.github.com/repos/" + repo + pathname, {
        headers, redirect: "error", signal: AbortSignal.timeout(30_000)
      });
      let json = null;
      try { json = await response.json(); } catch { json = null; }
      return { ok: response.ok, status: response.status, json };
    } catch {
      return { ok: false, status: 0, json: null };
    }
  };
  const definition = await api("/actions/workflows/" + encodeURIComponent(workflow));
  if (!definition.ok) return failed("competing_worker_check_failed", { workflow, status: definition.status || null });
  const state = text(definition.json?.state);
  if (!state.startsWith("disabled")) return failed("competing_worker_not_disabled", { workflow, state: state || null });
  let activeRuns = 0;
  for (const status of ["queued", "in_progress"]) {
    const runs = await api("/actions/workflows/" + encodeURIComponent(workflow) + "/runs?status=" + status + "&per_page=1");
    if (!runs.ok) return failed("competing_worker_check_failed", { workflow, status: runs.status || null });
    activeRuns += Number(runs.json?.total_count || 0);
  }
  if (activeRuns > 0) return failed("competing_worker_run_active", { workflow, activeRuns });
  return { ok: true, workflow, state, activeRuns: 0 };
}

export async function preflight(env = process.env, {
  fetchImpl = globalThis.fetch, checkWorker = checkCompetingWorker
} = {}) {
  const config = validateConfig(env);
  if (!config.ok) return config;
  const status = await call(config.base, "/system/status", { fetchImpl });
  if (!status.ok) return failed(status.json?.code || status.error || "system_status_http_" + status.status);
  const identity = validateStagingIdentity(status.json, config.commit);
  if (!identity.ok) return identity;
  const queue = await listAllTasks(config.base, config.tasksToken, fetchImpl);
  if (!queue.ok) return queue;
  const blocked = parkedBlockedTasks(queue.tasks);
  const active = activeTasks(queue.tasks);
  if (active.length) {
    return failed("queue_not_isolated", { activeTasks: active.map((task) => ({ id: task.delivery_id, state: task.state })) });
  }
  const existing = await findExistingAcceptance(config.base, config.tasksToken, queue.tasks, config.commit, fetchImpl);
  if (!existing.ok) return existing;
  if (existing.task) {
    return failed("existing_acceptance_found", {
      missionId: text(existing.task.mission_id) || null,
      taskId: text(existing.task.delivery_id) || null,
      state: existing.task.state ?? null,
      source: "preflight"
    });
  }
  const competing = await checkWorker({ token: text(env.GITHUB_TOKEN), workflow: COMPETING_WORKER_WORKFLOW, fetchImpl });
  if (!competing.ok) return competing;
  const probe = await call(config.base, "/ax/v1/missions/msn_scope_probe_031", { token: config.missionToken, fetchImpl });
  if (probe.status !== 404 && probe.status !== 200) {
    return failed("mission_read_scope_unproven", { status: probe.status });
  }
  const report = {
    schemaVersion: 1,
    at: new Date().toISOString(),
    target: config.base,
    production: { touched: false, requestsToProductionHosts: 0 },
    staging: { commit: identity.commit, environment: identity.environment },
    acceptance: { idempotencyKey: config.idempotencyKey, durable: true },
    database: { stagingConfigured: true, productionConfigured: true, distinct: true },
    queue: {
      count: queue.tasks.length,
      taskIds: queue.tasks.map((task) => task.delivery_id),
      active: [],
      blockedParked: blocked.map((task) => ({ id: task.delivery_id, state: task.state, attempts: task.attempts ?? null }))
    },
    competingWorker: { workflow: COMPETING_WORKER_WORKFLOW, state: competing.state, activeRuns: competing.activeRuns },
    missionReadScope: { proven: true, status: probe.status }
  };
  await writeJson(PREFLIGHT_PATH, report);
  return { ok: true, report };
}

export function validateSubmission(body, expected) {
  if (!body || typeof body !== "object") return failed("submission_body_missing");
  if (body.duplicate === true) return failed("submission_replayed");
  const missionId = text(body.missionId);
  const taskId = text(body.taskId);
  if (!missionId) return failed("mission_id_missing");
  if (!taskId) return failed("task_id_missing");
  if (text(body.delivery?.taskId) !== taskId) return failed("delivery_task_mismatch");
  if (body.delivery?.state !== "queued") return failed("delivery_not_queued", { state: body.delivery?.state ?? null });
  if (body.delivery?.received !== true || body.delivery?.executed !== false || body.delivery?.verified !== false) {
    return failed("delivery_state_unexpected");
  }
  const approvals = Array.isArray(body.approvals) ? body.approvals : [];
  if (approvals.some((item) => item?.status !== "approved")) return failed("approval_required");
  return { ok: true, missionId, taskId, commit: expected.commit };
}

export function validateQueuedTask(task, expected, missionId) {
  if (!task || typeof task !== "object") return failed("task_missing");
  if (text(task.delivery_id) !== expected.taskId) return failed("task_identity_mismatch");
  if (task.state !== "queued") return failed("task_not_queued", { state: task.state ?? null });
  if (task.kind !== AUTONOMY_PROOF_KIND) return failed("task_kind_mismatch");
  if (text(task.directive) !== directiveFor(expected.commit)) return failed("task_commit_mismatch");
  if (text(task.mission_id) !== missionId) return failed("task_mission_mismatch");
  if (Number(task.attempts) !== 0) return failed("task_already_attempted");
  if (task.lease_owner) return failed("task_already_leased");
  return { ok: true };
}

export function validateMissionPlan(body, { missionId, requireCompleted = false }) {
  const mission = body?.mission;
  if (!mission || typeof mission !== "object") return failed("mission_read_body_missing");
  const found = text(mission.missionId || mission.id);
  if (!found) return failed("mission_identity_missing");
  if (found !== text(missionId)) return failed("mission_identity_mismatch");
  const plan = mission.tasks;
  if (!Array.isArray(plan)) return failed("mission_task_plan_missing");
  if (plan.length !== 1) return failed("mission_task_count_invalid", { count: plan.length });
  const task = plan[0];
  if (!task || text(task.id) !== DELIVERY_PLAN_TASK_ID) return failed("mission_task_not_the_delivery_task");
  if (task.external !== true) return failed("mission_task_not_external");
  if (requireCompleted && text(task.status) !== "completed") return failed("mission_task_not_completed", { status: task.status ?? null });
  return { ok: true, missionId: found, planTaskId: DELIVERY_PLAN_TASK_ID, taskCount: 1, taskStatus: text(task.status) || null };
}

export function validateMissionStatus(body) {
  const mission = body?.mission;
  if (!mission || typeof mission !== "object") return failed("mission_read_body_missing");
  const status = text(mission.status).toLowerCase();
  if (!MISSION_STATUSES.includes(status)) return failed("mission_status_unknown", { status });
  if (["failed", "verification_failed", "rejected"].includes(status)) return failed("mission_status_failed", { status });
  if (status !== "completed") return failed("mission_status_not_terminal", { status });
  if (body?.delivery?.verified !== true) return failed("mission_delivery_not_verified", { status });
  return { ok: true, status };
}

export function validateTerminalTask(task, expected, { requireLeaseOwner = true } = {}) {
  if (!task || typeof task !== "object") return failed("task_missing");
  if (text(task.delivery_id) !== expected.taskId) return failed("task_identity_mismatch");
  if (task.state !== "completed") return failed("task_not_completed", { state: task.state ?? null });
  if (Number(task.attempts) !== 1) return failed("task_attempts_not_one", { attempts: task.attempts ?? null });
  if (requireLeaseOwner) {
    if (!text(expected.leaseOwner)) return failed("expected_lease_owner_missing");
    if (text(task.lease_owner) !== text(expected.leaseOwner)) return failed("task_owner_mismatch");
  } else if (!text(task.lease_owner)) {
    return failed("task_lease_owner_missing");
  }
  if (task.kind !== AUTONOMY_PROOF_KIND) return failed("task_kind_mismatch");
  if (text(task.directive) !== directiveFor(expected.commit)) return failed("task_commit_mismatch");
  if (text(task.mission_id) !== expected.missionId) return failed("task_mission_mismatch");
  const evidence = task.evidence;
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return failed("task_evidence_missing");
  if (evidence.kind !== AUTONOMY_PROOF_KIND) return failed("proof_evidence_kind_mismatch");
  if (text(evidence.taskId) !== expected.taskId) return failed("proof_evidence_task_mismatch");
  if (text(evidence.commitSha).toLowerCase() !== expected.commit) return failed("proof_evidence_commit_mismatch");
  if (!/^[a-f0-9]{64}$/.test(text(evidence.artifact?.sha256))) return failed("proof_artifact_id_missing");
  if (evidence.artifact?.durable !== true) return failed("proof_artifact_not_durable");
  if (evidence.verification?.state !== "verified" || evidence.verification?.persisted !== true || evidence.verification?.durable !== true) {
    return failed("proof_verification_missing");
  }
  if (typeof evidence.diagnosis?.healthy !== "boolean" || !Array.isArray(evidence.diagnosis?.blockers)) {
    return failed("proof_diagnosis_missing");
  }
  return { ok: true, evidence };
}

export async function submit(env = process.env, {
  fetchImpl = globalThis.fetch, checkWorker = checkCompetingWorker
} = {}) {
  const config = validateConfig(env);
  if (!config.ok) return config;
  let before;
  try { before = await readJson(PREFLIGHT_PATH); } catch { return failed("preflight_required"); }
  if (before.staging?.commit !== config.commit) return failed("preflight_commit_mismatch");

  const status = await call(config.base, "/system/status", { fetchImpl });
  if (!status.ok) return failed(status.json?.code || status.error || "system_status_http_" + status.status);
  const identity = validateStagingIdentity(status.json, config.commit);
  if (!identity.ok) return identity;
  const fenceQueue = await listAllTasks(config.base, config.tasksToken, fetchImpl);
  if (!fenceQueue.ok) return fenceQueue;
  const fenceActive = activeTasks(fenceQueue.tasks);
  if (fenceActive.length) {
    return failed("queue_not_isolated_before_write", { activeTasks: fenceActive.map((task) => ({ id: task.delivery_id, state: task.state })) });
  }
  const existing = await findExistingAcceptance(config.base, config.tasksToken, fenceQueue.tasks, config.commit, fetchImpl);
  if (!existing.ok) return existing;
  if (existing.task) {
    return failed("existing_acceptance_found", {
      missionId: text(existing.task.mission_id) || null,
      taskId: text(existing.task.delivery_id) || null,
      state: existing.task.state ?? null,
      source: "submit_fence"
    });
  }
  const competing = await checkWorker({ token: text(env.GITHUB_TOKEN), workflow: COMPETING_WORKER_WORKFLOW, fetchImpl });
  if (!competing.ok) return competing;

  const payload = acceptancePayload({ commit: config.commit, idempotencyKey: config.idempotencyKey });
  let previous = null;
  try { previous = await readJson(SUBMISSION_PATH); } catch { previous = null; }
  const posted = await call(config.base, "/ax/v1/chatgpt/missions", {
    method: "POST", token: config.missionToken, body: payload, fetchImpl
  });
  const raw = { status: posted.status, at: new Date().toISOString(), body: posted.json };
  if (!posted.ok) {
    await writeJson(SUBMISSION_PATH, { ...raw, original: previous || null, attempt: { failed: true } });
    return failed(posted.json?.code || posted.error || "mission_submit_http_" + posted.status, { submit: raw });
  }
  if (posted.json?.duplicate === true) {
    const submission = {
      ...raw,
      missionId: text(posted.json.missionId) || null,
      taskId: text(posted.json.taskId) || null,
      commit: config.commit,
      idempotencyKey: config.idempotencyKey,
      duplicate: true,
      original: previous || null
    };
    await writeJson(SUBMISSION_PATH, submission);
    return failed("existing_acceptance_found", { missionId: submission.missionId, taskId: submission.taskId, source: "gateway_replay" });
  }
  const submission = validateSubmission(posted.json, { commit: config.commit });
  if (!submission.ok) return { ...submission, submit: raw };

  const after = await listAllTasks(config.base, config.tasksToken, fetchImpl);
  if (!after.ok) return after;
  const added = taskDifference(before.queue?.taskIds || [], after.tasks);
  if (added.length !== 1 || String(added[0].delivery_id) !== submission.taskId) {
    return failed("new_task_count_invalid", { added: added.map((task) => ({ id: task.delivery_id, state: task.state })) });
  }
  if (added[0].state !== "queued") return failed("new_task_not_queued", { state: added[0].state });

  const taskRead = await call(config.base, "/ax/v1/tasks/" + encodeURIComponent(submission.taskId), { token: config.tasksToken, fetchImpl });
  if (!taskRead.ok || !taskRead.json?.task) return failed(taskRead.json?.code || "queued_task_read_failed");
  const queued = validateQueuedTask(taskRead.json.task, { taskId: submission.taskId, commit: config.commit }, submission.missionId);
  if (!queued.ok) return queued;

  const missionRead = await call(config.base, "/ax/v1/missions/" + encodeURIComponent(submission.missionId), {
    token: config.missionToken, fetchImpl
  });
  if (!missionRead.ok || !missionRead.json?.mission) return failed(missionRead.json?.code || "mission_read_failed");
  const plan = validateMissionPlan(missionRead.json, { missionId: submission.missionId });
  if (!plan.ok) return plan;

  const report = {
    ...raw,
    missionId: submission.missionId,
    taskId: submission.taskId,
    idempotencyKey: config.idempotencyKey,
    commit: config.commit,
    staging: identity.environment,
    preflightTaskIds: before.queue?.taskIds || [],
    newTaskCount: added.length,
    queuedTask: taskRead.json.task,
    missionPlan: plan
  };
  await writeJson(SUBMISSION_PATH, report);
  await writeJson(REPORT_DIR + "/submission-response.json", raw);
  return { ok: true, report };
}

export async function verifyQueued(env = process.env, { fetchImpl = globalThis.fetch } = {}) {
  const config = validateConfig(env);
  if (!config.ok) return config;
  let submission;
  try { submission = await readJson(SUBMISSION_PATH); } catch { return failed("submission_required"); }
  if (submission.commit !== config.commit) return failed("submission_commit_mismatch");
  const queue = await listAllTasks(config.base, config.tasksToken, fetchImpl);
  if (!queue.ok) return queue;
  const added = taskDifference(submission.preflightTaskIds || [], queue.tasks);
  if (added.length !== 1 || String(added[0].delivery_id) !== submission.taskId || added[0].state !== "queued") {
    return failed("new_task_count_invalid", { added: added.map((task) => ({ id: task.delivery_id, state: task.state })) });
  }
  const taskRead = await call(config.base, "/ax/v1/tasks/" + encodeURIComponent(submission.taskId), { token: config.tasksToken, fetchImpl });
  if (!taskRead.ok || !taskRead.json?.task) return failed(taskRead.json?.code || "queued_task_read_failed");
  const queued = validateQueuedTask(taskRead.json.task, { taskId: submission.taskId, commit: config.commit }, submission.missionId);
  if (!queued.ok) return queued;
  return { ok: true, taskId: submission.taskId, missionId: submission.missionId, state: "queued" };
}

export async function verify(env = process.env, {
  fetchImpl = globalThis.fetch, workerResultPath = WORKER_RESULT_PATH, verificationStore = null
} = {}) {
  const config = validateConfig(env);
  if (!config.ok) {
    return writeFailureLifecycle(config, null, config.code || "verify_config_invalid", { stage: "verify_config_invalid" });
  }
  let submission;
  try { submission = await readJson(SUBMISSION_PATH); } catch { return writeFailureLifecycle(config, null, "submission_required"); }
  if (submission.commit !== config.commit) return writeFailureLifecycle(config, submission, "submission_commit_mismatch");
  const fail = (code, extra = {}) => writeFailureLifecycle(config, submission, code, extra);
  let worker;
  try { worker = await readJson(workerResultPath); } catch { return fail("worker_result_required"); }
  if (worker.taskId !== submission.taskId) return fail("worker_task_mismatch");
  if (worker.status !== "completed" || worker.ok !== true) return fail("worker_not_completed", { workerStatus: worker.status ?? null, workerCode: worker.code ?? null });
  const leaseOwner = text(worker.leaseOwner);
  if (!leaseOwner) return fail("worker_lease_owner_missing");

  const taskRead = await call(config.base, "/ax/v1/tasks/" + encodeURIComponent(submission.taskId), { token: config.tasksToken, fetchImpl });
  if (!taskRead.ok || !taskRead.json?.task) return fail(taskRead.json?.code || "task_read_failed");
  const terminal = validateTerminalTask(taskRead.json.task, {
    taskId: submission.taskId, missionId: submission.missionId, commit: config.commit, leaseOwner
  });
  if (!terminal.ok) return fail(terminal.code, terminal);

  const missionRead = await call(config.base, "/ax/v1/missions/" + encodeURIComponent(submission.missionId), {
    token: config.missionToken, fetchImpl
  });
  if (!missionRead.ok || !missionRead.json?.mission) return fail(missionRead.json?.code || "mission_read_failed");
  const missionStatus = validateMissionStatus(missionRead.json);
  if (!missionStatus.ok) return fail(missionStatus.code, missionStatus);
  const plan = validateMissionPlan(missionRead.json, { missionId: submission.missionId, requireCompleted: true });
  if (!plan.ok) return fail(plan.code, plan);

  const queue = await listAllTasks(config.base, config.tasksToken, fetchImpl);
  if (!queue.ok) return fail(queue.code || "task_queue_read_failed", queue);
  const added = taskDifference(submission.preflightTaskIds || [], queue.tasks);
  if (added.length !== 1 || String(added[0].delivery_id) !== submission.taskId || added[0].state !== "completed") {
    return fail("new_task_count_invalid", { added: added.map((task) => ({ id: task.delivery_id, state: task.state })) });
  }
  const otherActive = activeTasks(queue.tasks);
  if (otherActive.length) return fail("queue_not_isolated_after_run", { activeTasks: otherActive.map((task) => ({ id: task.delivery_id, state: task.state })) });
  const blockedParked = parkedBlockedTasks(queue.tasks).filter((task) => String(task.delivery_id) !== submission.taskId);

  let store = verificationStore;
  if (!store) {
    let backend;
    try {
      backend = createD1ArtifactBackendFromEnv({
        CLOUDFLARE_ACCOUNT_ID: text(env.CLOUDFLARE_ACCOUNT_ID),
        HABITAT_D1_API_TOKEN: text(env.HABITAT_D1_API_TOKEN),
        HABITAT_D1_DATABASE_ID: config.stagingDb,
        HABITAT_PRODUCTION_D1_DATABASE_ID: config.productionDb
      }, { fetchImpl, maxBytes: 262144 });
    } catch {
      return fail("d1_artifact_backend_unavailable");
    }
    store = createArtifactStore({ backend, maxBytes: 262144 });
  }
  const independent = await verifyAutonomyProofReadOnly({
    task: { id: submission.taskId },
    commit: config.commit,
    evidence: terminal.evidence,
    store
  });
  if (!independent.ok) return fail(independent.code || "proof_independent_verification_failed", { checks: independent.checks || [] });

  const lifecycle = {
    schemaVersion: 1,
    at: new Date().toISOString(),
    target: config.base,
    production: { touched: false, requestsToProductionHosts: 0 },
    staging: submission.staging || null,
    submission: {
      at: submission.at,
      http: submission.status,
      missionId: submission.missionId,
      taskId: submission.taskId,
      idempotencyKey: submission.idempotencyKey,
      newTaskCount: submission.newTaskCount,
      duplicate: false
    },
    task: {
      queued: submission.queuedTask,
      terminal: taskRead.json.task,
      evidence: terminal.evidence
    },
    worker: {
      id: worker.workerId || null,
      owner: leaseOwner,
      ok: worker.ok,
      status: worker.status,
      readBack: worker.readBack === true,
      lifecycle: worker.lifecycle || []
    },
    proof: {
      artifact: terminal.evidence.artifact,
      verification: terminal.evidence.verification,
      diagnosis: terminal.evidence.diagnosis,
      recovered: terminal.evidence.recovered === true
    },
    independentVerification: {
      readOnly: independent.readOnly === true,
      artifactId: independent.artifactId,
      checks: independent.checks
    },
    missionPlan: plan,
    readback: {
      taskState: taskRead.json.task.state,
      missionId: missionRead.json.mission.missionId || missionRead.json.mission.id,
      missionStatus: missionStatus.status,
      missionVerified: missionRead.json.delivery.verified === true
    },
    queueAfter: {
      count: queue.tasks.length,
      newTasks: added.length,
      newTaskId: added[0].delivery_id,
      activeOther: 0,
      blockedParked: blockedParked.map((task) => ({ id: task.delivery_id, state: task.state }))
    },
    outcome: { state: "PASS", code: null }
  };
  await writeJson(LIFECYCLE_PATH, lifecycle);
  return { ok: true, lifecycle };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  let result;
  if (args.has("--preflight")) result = await preflight();
  else if (args.has("--submit")) result = await submit();
  else if (args.has("--verify-queued")) result = await verifyQueued();
  else if (args.has("--verify")) result = await verify();
  else result = failed("mode_required");
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ok === true ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
