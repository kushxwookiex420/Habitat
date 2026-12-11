#!/usr/bin/env node
/**
 * One-task staging acceptance for Mission 020.
 *
 * Modes, so each boundary is visible in the workflow:
 *   --preflight  read staging identity and the task queue; write nothing to the service
 *   --submit     post ONE idempotent ci.status mission; prove the mission plan, the linked task
 *                and exactly one new queued task
 *   --verify     read the same task back, verify terminal evidence and queue isolation
 *   --reconcile  explicit owner action for a previous run; reads only, never submits or executes
 *
 * The acceptance idempotency key is derived from the deployed commit, so a retry of the same
 * acceptance with the same credential claims the same mission. The gateway scopes its key to the
 * client, so preflight and the write-path fence both scan the ci.status task rows for this exact
 * commit and refuse when a prior acceptance task exists, even under a rotated token. A replay fails closed with
 * `existing_acceptance_found` instead of creating a second mission; the owner must reconcile the
 * previous run.
 *
 * It never retries, deploys, migrates, changes a variable, enables a scheduler or provider, or
 * touches production. Tokens come from the environment and are never written or printed.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createGithubCiVerifier } from "../ax-ci-verifier.mjs";

export const STAGING_BASE = "https://habitat-staging-e3ie.onrender.com";
export const PRODUCTION_D1_DATABASE_ID = "3a906029-bc64-4e2a-b648-163e34a2d502";
export const REPOSITORY = "kushxwookiex420/Habitat";
export const REPORT_DIR = ".scratch/mission-020";
export const PREFLIGHT_PATH = REPORT_DIR + "/preflight.json";
export const SUBMISSION_PATH = REPORT_DIR + "/submission.json";
export const LIFECYCLE_PATH = REPORT_DIR + "/lifecycle.json";
export const TERMINAL_TASK_STATES = Object.freeze(["completed", "failed", "timed_out"]);
export const ACCEPTANCE_KEY_PREFIX = "mission-020-acceptance-";
// The gateway's ChatGPT route replaces every plan with one external task and this exact id.
export const DELIVERY_PLAN_TASK_ID = "delivery";

/** One durable acceptance per deployed commit: every retry of this commit claims the same mission. */
export function acceptanceKeyFor(commit) {
  const sha = text(commit).toLowerCase();
  return /^[0-9a-f]{40}$/.test(sha) ? ACCEPTANCE_KEY_PREFIX + sha : null;
}
// The full mission lifecycle, copied from ax-mission-engine.mjs MISSION_STATUSES. A status outside
// this list is a contract change, not a state to guess about: it must fail the run.
export const MISSION_STATUSES = Object.freeze([
  "planned", "running", "blocked", "verification_failed", "approval_required", "completed", "rejected", "failed"
]);
// The gateway reports delivery.verified only for `completed`, so that is the only accepted state.
export const MISSION_VERIFIED_STATUSES = Object.freeze(["completed"]);
export const MISSION_FAILED_STATUSES = Object.freeze(["failed", "verification_failed", "rejected"]);
export const COMPETING_WORKER_WORKFLOW = "habitat-task-worker.yml";
export const MISSION_TOKEN_PATTERN = /^axg_[a-z0-9][a-z0-9-]{2,31}_[A-Za-z0-9_-]{32,120}$/;
export const ALLOWED_WORKFLOWS = Object.freeze([
  ".github/workflows/ax-pr-checks.yml",
  ".github/workflows/build.yml",
  ".github/workflows/test_runner.yml"
]);

function text(value) {
  return String(value || "").trim();
}

export function acceptancePayload({ commit, idempotencyKey }) {
  return {
    idempotencyKey,
    spec: {
      objective: "Verify the deployed staging commit's completed CI runs for one bounded acceptance task",
      acceptanceCriteria: [
        "The exact deployed staging commit has at least one completed successful workflow run",
        "The linked task records independent CI verification evidence and a completed read-back"
      ],
      project: "staging-acceptance",
      constraints: ["read-only", "no deploy", "no provider", "no spend"]
    },
    delivery: { kind: "ci.status", commit }
  };
}

export function validateConfig(env = {}, { requireWorker = true } = {}) {
  const base = text(env.STAGING_BASE_URL).replace(/\/$/, "");
  if (base !== STAGING_BASE) return { ok: false, code: "staging_target_not_pinned" };
  const missionToken = text(env.HABITAT_STAGING_MISSIONS_TOKEN);
  const tasksToken = text(env.HABITAT_STAGING_TASKS_TOKEN);
  if (!missionToken) return { ok: false, code: "mission_token_missing" };
  if (!MISSION_TOKEN_PATTERN.test(missionToken)) return { ok: false, code: "mission_token_invalid_format" };
  if (!tasksToken) return { ok: false, code: "tasks_token_missing" };
  if (missionToken === tasksToken) return { ok: false, code: "tokens_must_be_separate" };
  const commit = text(env.HABITAT_EXPECTED_STAGING_COMMIT).toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(commit)) return { ok: false, code: "expected_commit_must_be_full_sha" };
  const stagingDb = text(env.HABITAT_STAGING_D1_DATABASE_ID).toLowerCase();
  const productionDb = text(env.HABITAT_D1_DATABASE_ID).toLowerCase();
  if (!stagingDb) return { ok: false, code: "staging_database_id_missing" };
  if (!productionDb) return { ok: false, code: "production_database_id_missing" };
  if (stagingDb === productionDb) return { ok: false, code: "staging_database_equals_production" };
  if (stagingDb === PRODUCTION_D1_DATABASE_ID) return { ok: false, code: "staging_database_is_production" };
  // The key is derived from the deployed commit, so a retry cannot claim a second mission. A
  // caller-supplied key is allowed only when it is the same derived key.
  const idempotencyKey = acceptanceKeyFor(commit);
  if (!idempotencyKey) return { ok: false, code: "idempotency_key_invalid" };
  const suppliedKey = text(env.HABITAT_ACCEPTANCE_IDEMPOTENCY_KEY);
  if (suppliedKey && suppliedKey !== idempotencyKey) {
    return { ok: false, code: "idempotency_key_not_durable", evidence: { expected: idempotencyKey } };
  }
  const workerId = text(env.WORKER_ID);
  if (requireWorker && !workerId) return { ok: false, code: "worker_id_missing" };
  if (text(env.HABITAT_GITHUB_REPO) !== REPOSITORY) return { ok: false, code: "repository_not_pinned" };
  return { ok: true, base, missionToken, tasksToken, commit, stagingDb, productionDb, idempotencyKey, workerId };
}

export function validateStagingIdentity(status, expectedCommit) {
  if (!status || typeof status !== "object") return { ok: false, code: "system_status_unavailable" };
  const env = status.components?.environment || {};
  if (env.name !== "staging" || env.marked !== true || env.databaseGuardActive !== true || env.productionDatabaseRefused !== false) {
    return {
      ok: false,
      code: "staging_identity_not_confirmed",
      evidence: {
        name: env.name ?? null,
        marked: env.marked ?? null,
        databaseGuardActive: env.databaseGuardActive ?? null,
        productionDatabaseRefused: env.productionDatabaseRefused ?? null
      }
    };
  }
  const commit = text(status.commit).toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(commit)) return { ok: false, code: "deployed_commit_missing" };
  if (commit !== expectedCommit) return { ok: false, code: "deployed_commit_mismatch", evidence: { commit, expectedCommit } };
  return { ok: true, commit, environment: { name: env.name, marked: env.marked, databaseGuardActive: env.databaseGuardActive } };
}

export function activeTasks(tasks) {
  return (Array.isArray(tasks) ? tasks : []).filter((task) => !TERMINAL_TASK_STATES.includes(String(task?.state || "")));
}

export function validateSubmission(body, expected) {
  if (!body || typeof body !== "object") return { ok: false, code: "submission_body_missing" };
  if (body.duplicate === true) return { ok: false, code: "submission_replayed" };
  const missionId = text(body.missionId);
  const taskId = text(body.taskId);
  if (!missionId) return { ok: false, code: "mission_id_missing" };
  if (!taskId) return { ok: false, code: "task_id_missing" };
  if (text(body.delivery?.taskId) !== taskId) return { ok: false, code: "delivery_task_mismatch" };
  if (body.delivery?.state !== "queued") return { ok: false, code: "delivery_not_queued", evidence: body.delivery?.state ?? null };
  if (body.delivery?.received !== true || body.delivery?.executed !== false || body.delivery?.verified !== false) {
    return { ok: false, code: "delivery_state_unexpected" };
  }
  const approvals = Array.isArray(body.approvals) ? body.approvals : [];
  if (approvals.some((item) => item?.status !== "approved")) return { ok: false, code: "approval_required" };
  return { ok: true, missionId, taskId, commit: expected.commit };
}

export function validateQueuedTask(task, expected, missionId) {
  if (!task || typeof task !== "object") return { ok: false, code: "task_missing" };
  if (text(task.delivery_id) !== expected.taskId) return { ok: false, code: "task_identity_mismatch" };
  if (task.state !== "queued") return { ok: false, code: "task_not_queued", evidence: task.state ?? null };
  if (task.kind !== "ci.status") return { ok: false, code: "task_kind_mismatch" };
  if (text(task.directive) !== "/habitat-task ci.status " + expected.commit) return { ok: false, code: "task_commit_mismatch" };
  if (text(task.mission_id) !== missionId) return { ok: false, code: "task_mission_mismatch" };
  if (Number(task.attempts) !== 0) return { ok: false, code: "task_already_attempted" };
  if (task.lease_owner) return { ok: false, code: "task_already_leased" };
  return { ok: true };
}

export function validateTerminalTask(task, expected, { requireLeaseOwner = true } = {}) {
  if (!task || typeof task !== "object") return { ok: false, code: "task_missing" };
  if (text(task.delivery_id) !== expected.taskId) return { ok: false, code: "task_identity_mismatch" };
  if (task.state !== "completed") return { ok: false, code: "task_not_completed", evidence: task.state ?? null };
  if (Number(task.attempts) !== 1) return { ok: false, code: "task_attempts_not_one", evidence: task.attempts ?? null };
  if (requireLeaseOwner) {
    const leaseOwner = text(expected.leaseOwner);
    if (!leaseOwner) return { ok: false, code: "expected_lease_owner_missing" };
    if (text(task.lease_owner) !== leaseOwner) return { ok: false, code: "task_owner_mismatch" };
  } else if (!text(task.lease_owner)) {
    // Reconciliation has no worker result, but a completed one-attempt task must still name the owner
    // that executed it. The row is cross-checked against its mission below.
    return { ok: false, code: "task_lease_owner_missing" };
  }
  if (text(task.directive) !== "/habitat-task ci.status " + expected.commit) return { ok: false, code: "task_commit_mismatch" };
  if (text(task.mission_id) !== expected.missionId) return { ok: false, code: "task_mission_mismatch" };
  const evidence = task.evidence;
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return { ok: false, code: "task_evidence_missing" };
  if (evidence.repository !== REPOSITORY) return { ok: false, code: "verifier_repository_mismatch" };
  if (text(evidence.commitSha).toLowerCase() !== expected.commit) return { ok: false, code: "verifier_commit_mismatch" };
  if (evidence.conclusion !== "success") return { ok: false, code: "verifier_not_successful", evidence: evidence.conclusion ?? null };
  if (!ALLOWED_WORKFLOWS.includes(String(evidence.workflow || ""))) return { ok: false, code: "verifier_workflow_not_allowed" };
  if (!Number.isInteger(Number(evidence.runId)) || Number(evidence.runId) <= 0) return { ok: false, code: "verifier_run_id_missing" };
  return { ok: true, evidence };
}

export function validateMissionStatus(body) {
  const mission = body?.mission;
  if (!mission || typeof mission !== "object") return { ok: false, code: "mission_read_body_missing" };
  const status = text(mission.status).toLowerCase();
  if (!status) return { ok: false, code: "mission_status_missing" };
  if (!MISSION_STATUSES.includes(status)) {
    return { ok: false, code: "mission_status_unknown", evidence: { status } };
  }
  if (MISSION_FAILED_STATUSES.includes(status)) {
    return { ok: false, code: "mission_status_failed", evidence: { status } };
  }
  if (!MISSION_VERIFIED_STATUSES.includes(status)) {
    return { ok: false, code: "mission_status_not_terminal", evidence: { status } };
  }
  // The route derives delivery.verified from this same status. Requiring both means a future
  // response that reports one without the other fails closed instead of being trusted by accident.
  if (body?.delivery?.verified !== true) {
    return {
      ok: false,
      code: "mission_delivery_not_verified",
      evidence: { status, verified: body?.delivery?.verified ?? null }
    };
  }
  return { ok: true, status };
}

/**
 * Prove the persisted plan from the mission read-back: exactly one task, it is the external delivery
 * task, and the mission is the submitted mission. The delivery row read back separately proves that
 * this plan is bound to the submitted delivery task id.
 */
export function validateMissionPlan(body, { missionId, taskId, requireCompleted = false }) {
  const mission = body?.mission;
  if (!mission || typeof mission !== "object") return { ok: false, code: "mission_read_body_missing" };
  const found = text(mission.missionId || mission.id);
  if (!found) return { ok: false, code: "mission_identity_missing" };
  if (found !== text(missionId)) return { ok: false, code: "mission_identity_mismatch", evidence: { missionId: found } };
  const plan = mission.tasks;
  if (!Array.isArray(plan)) return { ok: false, code: "mission_task_plan_missing" };
  if (plan.length !== 1) return { ok: false, code: "mission_task_count_invalid", evidence: { count: plan.length } };
  const task = plan[0];
  if (!task || typeof task !== "object") return { ok: false, code: "mission_task_invalid" };
  if (text(task.id) !== DELIVERY_PLAN_TASK_ID) {
    return { ok: false, code: "mission_task_not_the_delivery_task", evidence: { planTaskId: text(task.id) || null } };
  }
  if (task.external !== true) return { ok: false, code: "mission_task_not_external" };
  // A terminal read-back must show the mission's own single task completed, not merely a completed
  // delivery row that names it. Submission reads the fresh plan before any work, so it does not ask.
  if (requireCompleted && text(task.status) !== "completed") {
    return { ok: false, code: "mission_task_not_completed", evidence: { status: task.status ?? null } };
  }
  // The plan task carries no delivery id. The link is proven by the authenticated delivery row read
  // back under the same mission id, plus the verifier evidence on that row.
  return {
    ok: true, missionId: found, planTaskId: DELIVERY_PLAN_TASK_ID, taskCount: 1,
    taskStatus: text(task.status) || null, taskId: text(taskId)
  };
}

/** The first run's useful local evidence, kept when a later run replays the same acceptance. */
function originalEvidence(record) {
  return {
    at: record.at ?? null,
    status: record.status ?? null,
    missionId: record.missionId ?? null,
    taskId: record.taskId ?? null,
    preflightTaskIds: record.preflightTaskIds ?? null,
    newTaskCount: record.newTaskCount ?? null,
    queuedTask: record.queuedTask ?? null,
    missionPlan: record.missionPlan ?? null
  };
}

/**
 * The original record a later attempt must carry forward. A replay and a failed submission keep it
 * under `original`; only a plain first-run record still has the fields at the top level. A failed
 * attempt that never had an original returns null, so no evidence is invented.
 */
function carriedOriginal(record) {
  if (!record || typeof record !== "object") return null;
  if (record.duplicate === true || record.attempt?.failed === true) {
    return record.original && typeof record.original === "object" ? record.original : null;
  }
  return originalEvidence(record);
}

// A bounded history scan: enough for many acceptance retries, small enough to stay one short read
// loop. More ci.status rows than this fail closed instead of silently missing the matching one.
export const MAX_ACCEPTANCE_HISTORY = 100;

/**
 * Find an earlier acceptance task for this exact commit, under any client token. The list route does
 * not carry the directive or the mission id, so each ci.status row is read back. This is read-only
 * and runs before any write; it is what stops a rotated missions token from creating a second
 * mission for the same commit.
 */
async function findExistingAcceptance(base, token, tasks, commit, fetchImpl) {
  const directive = "/habitat-task ci.status " + commit;
  const candidates = (Array.isArray(tasks) ? tasks : [])
    .filter((task) => String(task?.kind || "") === "ci.status");
  if (candidates.length > MAX_ACCEPTANCE_HISTORY) {
    return failed("acceptance_history_too_large", { count: candidates.length, max: MAX_ACCEPTANCE_HISTORY });
  }
  for (const row of candidates) {
    const read = await call(base, "/ax/v1/tasks/" + encodeURIComponent(row.delivery_id), { token, fetchImpl });
    if (!read.ok || !read.json?.task) {
      return failed(read.json?.code || "acceptance_history_read_failed", { taskId: row.delivery_id });
    }
    // Only a mission-linked row is an acceptance. A standalone GitHub ci.status task for the same
    // commit is different work, and refusing on it would block the commit with no mission to
    // reconcile.
    if (text(read.json.task.directive) === directive && text(read.json.task.mission_id)) {
      return { ok: true, task: read.json.task };
    }
  }
  return { ok: true, task: null };
}

export function taskDifference(before, after) {
  const taskId = (task) => typeof task === "string" ? task : String(task?.delivery_id || "");
  const seen = new Set((Array.isArray(before) ? before : []).map(taskId));
  return (Array.isArray(after) ? after : []).filter((task) => !seen.has(taskId(task)));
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
      return { ok: false, code: response.json?.code || response.error || "http_" + response.status };
    }
    tasks.push(...response.json.tasks);
    if (response.json.tasks.length < 100) return { ok: true, tasks };
  }
  return { ok: false, code: "task_queue_too_large" };
}

async function readJson(file) {
  return JSON.parse(await readFile(path.join(process.cwd(), file), "utf8"));
}

async function writeJson(file, value) {
  const target = path.join(process.cwd(), file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify(value, null, 2) + "\n", "utf8");
}

/**
 * Give a fresh runner a record that `--reconcile` can consume after it finds a prior acceptance.
 * It never overwrites evidence already on disk and never invents a mission id: a row without one
 * stays visible, but reconciliation will fail closed on the missing identity.
 */
async function seedReconcileRecord(task, config, queue) {
  let existing = null;
  try { existing = await readJson(SUBMISSION_PATH); } catch { existing = null; }
  const missionId = text(task?.mission_id) || null;
  // Keep a record that already carries a complete identity. A failed attempt has no identity, so
  // upgrade it in place: the prior run's original evidence is preserved and reconciliation can use
  // the mission and task the service just proved.
  if (existing && text(existing.missionId) && text(existing.taskId)) return null;
  const at = new Date().toISOString();
  const ids = (queue?.tasks || []).map((item) => item.delivery_id);
  let original = existing?.original ?? null;
  // A carried record must name this mission; an unnamed or foreign one is not trustworthy evidence.
  if (original && text(original.missionId) !== text(missionId)) original = null;
  if (existing) {
    const upgraded = {
      ...existing,
      missionId,
      taskId: text(task?.delivery_id) || null,
      commit: config.commit,
      idempotencyKey: config.idempotencyKey,
      duplicate: true,
      original,
      retry: { at, status: "submit_fence_existing", preflightTaskIds: ids }
    };
    await writeJson(SUBMISSION_PATH, upgraded);
    return upgraded;
  }
  const record = {
    at,
    status: "preflight_existing",
    missionId,
    taskId: text(task?.delivery_id) || null,
    commit: config.commit,
    idempotencyKey: config.idempotencyKey,
    duplicate: true,
    preflightTaskIds: ids,
    original: null,
    retry: { at, status: "preflight_existing", preflightTaskIds: ids }
  };
  await writeJson(SUBMISSION_PATH, record);
  return record;
}

function failed(code, extra = {}) {
  return { ok: false, code, ...extra };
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
    } catch (error) {
      return { ok: false, status: 0, json: null, error: String(error?.message || error).slice(0, 120) };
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
  fetchImpl = globalThis.fetch, checkWorker = checkCompetingWorker, checkCi = null
} = {}) {
  const config = validateConfig(env);
  if (!config.ok) return config;

  const status = await call(config.base, "/system/status", { fetchImpl });
  if (!status.ok) return failed(status.json?.code || status.error || "system_status_http_" + status.status);
  const identity = validateStagingIdentity(status.json, config.commit);
  if (!identity.ok) return identity;

  const queue = await listAllTasks(config.base, config.tasksToken, fetchImpl);
  if (!queue.ok) return queue;
  const active = activeTasks(queue.tasks);
  if (active.length) {
    return failed("queue_not_isolated", {
      activeTasks: active.map((task) => ({ id: task.delivery_id, state: task.state }))
    });
  }

  // One deployed commit gets one acceptance, even if the missions token rotated between runs. The
  // gateway's idempotency key is client-scoped, so the commit-derived key alone cannot prove this.
  const existingAcceptance = await findExistingAcceptance(
    config.base, config.tasksToken, queue.tasks, config.commit, fetchImpl
  );
  if (!existingAcceptance.ok) return existingAcceptance;
  if (existingAcceptance.task) {
    await seedReconcileRecord(existingAcceptance.task, config, queue);
    return failed("existing_acceptance_found", {
      missionId: text(existingAcceptance.task.mission_id) || null,
      taskId: text(existingAcceptance.task.delivery_id) || null,
      state: existingAcceptance.task.state ?? null,
      source: "preflight"
    });
  }

  // A registered task worker can start after this check. It is safe only when the competing workflow
  // is disabled. This guard fails closed; it does not claim to remove races from re-enabled work.
  const competing = await checkWorker({
    token: text(env.GITHUB_TOKEN), workflow: COMPETING_WORKER_WORKFLOW, fetchImpl
  });
  if (!competing.ok) return competing;

  // Prove the mission token can read a mission before any write. A read-scope failure here
  // consumes no mission and no task.
  const probe = await call(config.base, "/ax/v1/missions/msn_scope_probe_020", {
    token: config.missionToken, fetchImpl
  });
  if (probe.status !== 404 && probe.status !== 200) {
    return failed("mission_read_scope_unproven", { status: probe.status, missionCode: probe.json?.code || null });
  }

  // The deployed commit must already have terminal successful CI from an allowed workflow. Otherwise
  // the one acceptance task would be submitted and fail at gateway verification, consuming the window.
  const verifyCi = checkCi || createGithubCiVerifier({
    repository: REPOSITORY, token: text(env.GITHUB_TOKEN), fetchImpl, allowedWorkflows: ALLOWED_WORKFLOWS
  });
  const ci = await verifyCi({ commit: config.commit });
  if (!ci.ok) return failed("ci_not_ready_for_commit", { ciCode: ci.code, ciStatus: ci.status || null });

  const report = {
    schemaVersion: 1,
    at: new Date().toISOString(),
    target: config.base,
    production: { touched: false, requestsToProductionHosts: 0 },
    staging: { commit: identity.commit, environment: identity.environment },
    acceptance: { idempotencyKey: config.idempotencyKey, durable: true },
    database: { stagingConfigured: true, productionConfigured: true, distinct: true },
    queue: { count: queue.tasks.length, taskIds: queue.tasks.map((task) => task.delivery_id), active: [] },
    competingWorker: { workflow: COMPETING_WORKER_WORKFLOW, state: competing.state, activeRuns: competing.activeRuns },
    missionReadScope: { proven: true, status: probe.status },
    ci: ci.evidence
  };
  await writeJson(PREFLIGHT_PATH, report);
  return { ok: true, report };
}

export async function submit(env = process.env, {
  fetchImpl = globalThis.fetch, checkWorker = checkCompetingWorker
} = {}) {
  const config = validateConfig(env);
  if (!config.ok) return config;
  let before;
  try {
    before = await readJson(PREFLIGHT_PATH);
  } catch {
    return failed("preflight_required");
  }
  if (before.staging?.commit !== config.commit) return failed("preflight_commit_mismatch");

  // The preflight file is a snapshot, not permission. Re-read identity and queue immediately
  // before the one write, so a stale snapshot cannot authorize a mission after staging moved or
  // another task became active.
  const status = await call(config.base, "/system/status", { fetchImpl });
  if (!status.ok) return failed(status.json?.code || status.error || "system_status_http_" + status.status);
  const identity = validateStagingIdentity(status.json, config.commit);
  if (!identity.ok) return identity;
  const fenceQueue = await listAllTasks(config.base, config.tasksToken, fetchImpl);
  if (!fenceQueue.ok) return fenceQueue;
  const fenceActive = activeTasks(fenceQueue.tasks);
  if (fenceActive.length) {
    return failed("queue_not_isolated_before_write", {
      activeTasks: fenceActive.map((task) => ({ id: task.delivery_id, state: task.state }))
    });
  }
  // The one-acceptance fence belongs to the write path too, not only to preflight. A direct
  // `--submit` with a stale preflight file and a rotated token must not create a second mission.
  const existingAcceptance = await findExistingAcceptance(
    config.base, config.tasksToken, fenceQueue.tasks, config.commit, fetchImpl
  );
  if (!existingAcceptance.ok) return existingAcceptance;
  if (existingAcceptance.task) {
    await seedReconcileRecord(existingAcceptance.task, config, fenceQueue);
    return failed("existing_acceptance_found", {
      missionId: text(existingAcceptance.task.mission_id) || null,
      taskId: text(existingAcceptance.task.delivery_id) || null,
      state: existingAcceptance.task.state ?? null,
      source: "submit_fence"
    });
  }
  const competing = await checkWorker({
    token: text(env.GITHUB_TOKEN), workflow: COMPETING_WORKER_WORKFLOW, fetchImpl
  });
  if (!competing.ok) return competing;

  const payload = acceptancePayload({ commit: config.commit, idempotencyKey: config.idempotencyKey });

  // Read the previous run's local evidence before this attempt overwrites the file below.
  let previous = null;
  try { previous = await readJson(SUBMISSION_PATH); } catch { previous = null; }

  const posted = await call(config.base, "/ax/v1/chatgpt/missions", {
    method: "POST", token: config.missionToken, body: payload, fetchImpl
  });
  const raw = { status: posted.status, at: new Date().toISOString(), body: posted.json };
  if (!posted.ok) {
    // A failed attempt never replaces earlier evidence with a partial record. The preserved record
    // may itself sit under `original` from an earlier failure, so carry that form too.
    const preserved = carriedOriginal(previous);
    await writeJson(SUBMISSION_PATH, { ...raw, original: preserved, attempt: { failed: true } });
    return failed(posted.json?.code || posted.error || "mission_submit_http_" + posted.status, { submit: raw });
  }

  // A replay is the durable key working. The gateway returned the mission and task of an earlier
  // run, so this run must not execute or create anything. It fails closed and names the owner
  // action instead of accepting the old work as this run's result.
  if (posted.json?.duplicate === true || posted.json?.delivery?.replay === true) {
    // This is a second run of the same acceptance. Keep the first run's local evidence instead of
    // overwriting it with a snapshot taken after the work was already done. A fresh runner has no
    // earlier file, so `original` stays null and reconciliation proves the acceptance from the
    // service read-back alone. The retry snapshot is recorded separately and is never used as proof.
    const missionId = text(posted.json?.missionId) || null;
    const taskId = text(posted.json?.taskId) || null;
    // A second retry has no original of its own, so it carries run 1's record forward unchanged.
    // A failed attempt between run 1 and this replay keeps that record under `original`, so it must
    // be carried too; otherwise one failed submit would silently drop the only local copy.
    const sameMission = previous &&
      text(previous.missionId) === text(missionId) && text(previous.taskId) === text(taskId);
    const carriesOriginal = Boolean(previous) &&
      (previous.duplicate === true || previous.attempt?.failed === true || sameMission);
    let original = carriesOriginal ? carriedOriginal(previous) : null;
    // A record carried through a failed attempt must name the mission that replayed. An unnamed or
    // foreign record is not evidence for this acceptance and is dropped, never relabelled.
    if (original && text(original.missionId) !== text(missionId)) original = null;
    const existing = {
      ...raw,
      schemaVersion: 2,
      missionId,
      taskId,
      idempotencyKey: config.idempotencyKey,
      commit: config.commit,
      duplicate: true,
      delivery: posted.json?.delivery || null,
      original,
      retry: { at: raw.at, status: raw.status, preflightTaskIds: before.queue?.taskIds || [] }
    };
    await writeJson(SUBMISSION_PATH, existing);
    return failed("existing_acceptance_found", {
      missionId: existing.missionId,
      taskId: existing.taskId,
      state: existing.delivery?.state ?? null,
      missionStatus: posted.json?.status ?? null,
      idempotencyKey: config.idempotencyKey
    });
  }

  const submission = validateSubmission(posted.json, { commit: config.commit });
  if (!submission.ok) return { ...submission, submit: raw };

  const after = await listAllTasks(config.base, config.tasksToken, fetchImpl);
  if (!after.ok) return after;
  const added = taskDifference(before.queue?.taskIds || [], after.tasks);
  if (added.length !== 1 || String(added[0].delivery_id) !== submission.taskId) {
    return failed("new_task_count_invalid", {
      added: added.map((task) => ({ id: task.delivery_id, state: task.state }))
    });
  }
  if (added[0].state !== "queued") return failed("new_task_not_queued", { state: added[0].state });

  const taskRead = await call(config.base, "/ax/v1/tasks/" + encodeURIComponent(submission.taskId), { token: config.tasksToken, fetchImpl });
  if (!taskRead.ok || !taskRead.json?.task) return failed(taskRead.json?.code || "queued_task_read_failed");
  const queued = validateQueuedTask(taskRead.json.task, { taskId: submission.taskId, commit: config.commit }, submission.missionId);
  if (!queued.ok) return queued;

  // Prove the persisted plan now, before any worker runs: one task, it is the external delivery
  // task, and the mission read-back is the mission the gateway just returned.
  const missionRead = await call(config.base, "/ax/v1/missions/" + encodeURIComponent(submission.missionId), {
    token: config.missionToken, fetchImpl
  });
  if (!missionRead.ok || !missionRead.json?.mission) return failed(missionRead.json?.code || "mission_read_failed");
  const plan = validateMissionPlan(missionRead.json, { missionId: submission.missionId, taskId: submission.taskId });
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
    missionPlan: plan,
    iteration: after.tasks.length - (before.queue?.count || 0)
  };
  await writeJson(SUBMISSION_PATH, report);
  return { ok: true, report };
}

export async function verifyQueued(env = process.env, {
  fetchImpl = globalThis.fetch, checkWorker = checkCompetingWorker
} = {}) {
  const config = validateConfig(env);
  if (!config.ok) return config;
  let submission;
  try {
    submission = await readJson(SUBMISSION_PATH);
  } catch {
    return failed("submission_evidence_missing_or_corrupt");
  }
  if (!submission.missionId || !submission.taskId) return failed("submission_identity_missing");
  // A replayed submission is an earlier run's work, never a queued acceptance for this run.
  if (submission.duplicate === true) return failed("existing_acceptance_found", { missionId: submission.missionId, taskId: submission.taskId });
  if (text(submission.commit).toLowerCase() !== config.commit) return failed("submission_commit_mismatch");

  // The tick can start on a different deploy than the submission. Re-prove identity and the exact
  // deployed commit before any queue or task request, so a redeploy stops the run before execution.
  const status = await call(config.base, "/system/status", { fetchImpl });
  if (!status.ok) return failed(status.json?.code || status.error || "system_status_http_" + status.status);
  const identity = validateStagingIdentity(status.json, config.commit);
  if (!identity.ok) return identity;

  const queue = await listAllTasks(config.base, config.tasksToken, fetchImpl);
  if (!queue.ok) return queue;
  const active = activeTasks(queue.tasks);
  if (active.length !== 1 || String(active[0].delivery_id) !== submission.taskId) {
    return failed("queue_changed_before_tick", {
      active: active.map((task) => ({ id: task.delivery_id, state: task.state }))
    });
  }
  if (active[0].state !== "queued") return failed("task_not_ready_before_tick", { state: active[0].state });
  const read = await call(config.base, "/ax/v1/tasks/" + encodeURIComponent(submission.taskId), { token: config.tasksToken, fetchImpl });
  if (!read.ok || !read.json?.task) return failed(read.json?.code || "queued_task_read_failed");
  const queued = validateQueuedTask(read.json.task, { taskId: submission.taskId, commit: config.commit }, submission.missionId);
  if (!queued.ok) return queued;
  const competing = await checkWorker({
    token: text(env.GITHUB_TOKEN), workflow: COMPETING_WORKER_WORKFLOW, fetchImpl
  });
  if (!competing.ok) return competing;
  await writeJson(SUBMISSION_PATH, {
    ...submission,
    preTickQueue: {
      count: queue.tasks.length,
      active: active.length,
      commit: identity.commit,
      environment: identity.environment,
      checkedAt: new Date().toISOString()
    }
  });
  return { ok: true, taskId: submission.taskId, commit: identity.commit };
}

/**
 * Read the acceptance facts from the service: the deployed commit, the mission, its persisted plan,
 * the delivery row and the whole queue. No local queue snapshot is used here, so a retry's fresh
 * preflight baseline can never stand in for the original run's work.
 */
async function readAcceptanceFacts(config, submission, fetchImpl) {
  const status = await call(config.base, "/system/status", { fetchImpl });
  if (!status.ok) return failed(status.json?.code || status.error || "system_status_http_" + status.status);
  const identity = validateStagingIdentity(status.json, config.commit);
  if (!identity.ok) return identity;

  const missionRead = await call(config.base, "/ax/v1/missions/" + encodeURIComponent(submission.missionId), {
    token: config.missionToken, fetchImpl
  });
  if (!missionRead.ok || !missionRead.json?.mission) return failed(missionRead.json?.code || "mission_read_failed");
  const mission = missionRead.json.mission;
  if (text(mission.missionId || mission.id) !== submission.missionId) return failed("mission_identity_mismatch");
  const plan = validateMissionPlan(missionRead.json, {
    missionId: submission.missionId, taskId: submission.taskId, requireCompleted: true
  });
  if (!plan.ok) return plan;
  const missionStatus = validateMissionStatus(missionRead.json);
  if (!missionStatus.ok) return missionStatus;

  const taskRead = await call(config.base, "/ax/v1/tasks/" + encodeURIComponent(submission.taskId), {
    token: config.tasksToken, fetchImpl
  });
  if (!taskRead.ok || !taskRead.json?.task) return failed(taskRead.json?.code || "terminal_task_read_failed");

  const queue = await listAllTasks(config.base, config.tasksToken, fetchImpl);
  if (!queue.ok) return queue;
  return { ok: true, identity, missionRead, mission, plan, missionStatus, taskRead, queue };
}

/**
 * No task other than the acceptance task may be active, and the acceptance task's own queue row must
 * be terminal. This uses only fields the list route returns; it never claims a mission link from it.
 */
export function validateNoOtherActiveWork(submission, queue) {
  const tasks = Array.isArray(queue?.tasks) ? queue.tasks : [];
  const self = tasks.find((task) => String(task.delivery_id) === String(submission.taskId));
  if (self && !TERMINAL_TASK_STATES.includes(String(self.state || ""))) {
    return failed("acceptance_task_not_terminal", { state: self.state ?? null });
  }
  const otherActive = activeTasks(tasks).filter((task) => String(task.delivery_id) !== String(submission.taskId));
  if (otherActive.length) {
    return failed("other_active_work_present", {
      active: otherActive.map((task) => ({ id: task.delivery_id, state: task.state }))
    });
  }
  return { ok: true, otherActive: [], selfPresent: Boolean(self) };
}

export async function verify(env = process.env, workerResultPath = REPORT_DIR + "/worker-result.json", {
  submissionPath = SUBMISSION_PATH, lifecyclePath = LIFECYCLE_PATH, fetchImpl = globalThis.fetch
} = {}) {
  const config = validateConfig(env);
  if (!config.ok) return config;
  let submission;
  try {
    submission = await readJson(submissionPath);
  } catch {
    return failed("submission_evidence_missing_or_corrupt");
  }
  if (!submission.missionId || !submission.taskId) return failed("submission_identity_missing");
  // A replayed submission is an earlier run's work. The always() verify step must fail closed and
  // leave the previous run to the owner's explicit `--reconcile` action.
  if (submission.duplicate === true) return failed("existing_acceptance_found", { missionId: submission.missionId, taskId: submission.taskId });
  if (text(submission.idempotencyKey) !== config.idempotencyKey) return failed("submission_key_mismatch");

  let worker = null;
  try {
    worker = await readJson(workerResultPath);
  } catch {
    worker = null;
  }
  if (!worker || worker.taskId !== submission.taskId) return failed("worker_result_missing_or_mismatched", { worker });
  if (text(worker.workerId) !== config.workerId) return failed("worker_identity_mismatch", { expected: config.workerId, actual: worker.workerId ?? null });
  if (worker.ok !== true || worker.status !== "completed" || worker.readBack !== true) {
    return failed("worker_tick_not_completed", { worker });
  }
  const leaseOwner = text(worker.leaseOwner);
  if (!leaseOwner) return failed("worker_lease_owner_missing", { worker });
  if (!Array.isArray(worker.lifecycle) || !worker.lifecycle.some((item) => item.step === "acknowledged") ||
      !worker.lifecycle.some((item) => item.step === "started") ||
      !worker.lifecycle.some((item) => item.step === "progress") ||
      !worker.lifecycle.some((item) => item.step === "completion") ||
      !worker.lifecycle.some((item) => item.step === "readback" && item.state === "completed")) {
    return failed("worker_lifecycle_incomplete", { worker });
  }

  const facts = await readAcceptanceFacts(config, submission, fetchImpl);
  if (!facts.ok) return facts;
  const { missionRead, mission, plan, missionStatus, taskRead, queue } = facts;
  const terminal = validateTerminalTask(taskRead.json.task, {
    taskId: submission.taskId, commit: config.commit, missionId: submission.missionId, leaseOwner
  });
  if (!terminal.ok) return terminal;
  // This run submitted the task itself, so its own preflight baseline is valid proof that exactly one
  // task was added. Reconciliation cannot use this baseline: its preflight runs after the work.
  const baseline = Array.isArray(submission.preflightTaskIds) ? submission.preflightTaskIds : null;
  if (!baseline) return failed("preflight_baseline_missing");
  const added = taskDifference(baseline, queue.tasks);
  if (added.length !== 1 || String(added[0].delivery_id) !== submission.taskId || added[0].state !== "completed") {
    return failed("new_task_count_invalid", { added: added.map((task) => ({ id: task.delivery_id, state: task.state })) });
  }
  const activeGate = validateNoOtherActiveWork(submission, queue);
  if (!activeGate.ok) return activeGate;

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
      id: submission.taskId,
      queued: submission.queuedTask,
      terminal: taskRead.json.task,
      evidence: terminal.evidence
    },
    worker: {
      id: worker.workerId,
      owner: leaseOwner,
      ok: worker.ok,
      status: worker.status,
      readBack: worker.readBack,
      lifecycle: worker.lifecycle
    },
    verifier: terminal.evidence,
    missionPlan: plan,
    readback: {
      taskState: taskRead.json.task.state,
      missionId: mission.missionId || mission.id,
      missionStatus: missionStatus.status,
      missionVerified: missionRead.json.delivery.verified
    },
    queueAfter: {
      count: queue.tasks.length,
      newTasks: added.length,
      newTaskId: added[0].delivery_id,
      activeOther: activeGate.otherActive.length
    },
    outcome: { state: "PASS", code: null }
  };
  await writeJson(lifecyclePath, lifecycle);
  return { ok: true, lifecycle };
}

/**
 * Explicit owner reconciliation of a previous acceptance run after `--submit` failed closed with
 * `existing_acceptance_found`. It never submits, never runs a worker and never ticks a scheduler:
 * it authenticates, reads the linked mission and task back, and reports PASS only when the persisted
 * plan, the mission-linked delivery row, the task evidence and the mission delivery already prove one
 * completed acceptance. The retry's fresh preflight snapshot is recorded but never used as proof.
 */
export async function reconcile(env = process.env, {
  submissionPath = SUBMISSION_PATH, lifecyclePath = LIFECYCLE_PATH, fetchImpl = globalThis.fetch
} = {}) {
  const config = validateConfig(env, { requireWorker: false });
  if (!config.ok) return config;
  let submission;
  try {
    submission = await readJson(submissionPath);
  } catch {
    return failed("submission_evidence_missing_or_corrupt");
  }
  if (!submission.missionId || !submission.taskId) return failed("submission_identity_missing");
  if (text(submission.commit).toLowerCase() !== config.commit) return failed("submission_commit_mismatch");
  if (text(submission.idempotencyKey) !== config.idempotencyKey) return failed("submission_key_mismatch");

  const facts = await readAcceptanceFacts(config, submission, fetchImpl);
  if (!facts.ok) return facts;
  const { identity, missionRead, plan, missionStatus, taskRead, queue } = facts;
  // There is no worker result on a retry, but the persisted row must still be one completed attempt
  // with independent verifier evidence and the same mission and commit as the submission.
  const terminal = validateTerminalTask(taskRead.json.task, {
    taskId: submission.taskId,
    commit: config.commit,
    missionId: submission.missionId
  }, { requireLeaseOwner: false });
  if (!terminal.ok) return terminal;
  // The mission's own record above already proved exactly one external delivery task, completed.
  // The authenticated row read proved that task names this mission. The list is used only to prove
  // that no other work is active; it carries no mission id and is never used as plan proof.
  const activeGate = validateNoOtherActiveWork(submission, queue);
  if (!activeGate.ok) return activeGate;

  const lifecycle = {
    schemaVersion: 1,
    at: new Date().toISOString(),
    target: config.base,
    production: { touched: false, requestsToProductionHosts: 0 },
    staging: submission.staging || identity.environment,
    submission: {
      at: submission.at,
      http: submission.status,
      missionId: submission.missionId,
      taskId: submission.taskId,
      idempotencyKey: submission.idempotencyKey,
      duplicate: submission.duplicate === true
    },
    mission: {
      id: plan.missionId,
      status: missionStatus.status,
      verified: missionRead.json.delivery?.verified === true,
      taskCount: plan.taskCount,
      planTaskId: plan.planTaskId
    },
    task: { id: submission.taskId, terminal: taskRead.json.task, evidence: terminal.evidence },
    reconciled: true,
    proof: {
      source: "mission_record_and_task_row",
      missionPlanTasks: plan.taskCount,
      missionPlanTaskId: plan.planTaskId,
      missionTaskStatus: plan.taskStatus,
      deliveryRowMissionId: text(taskRead.json.task.mission_id) || null,
      retryPreflightUsedAsProof: false
    },
    retryEvidence: submission.duplicate === true ? {
      preflightTaskIds: Array.isArray(submission.retry?.preflightTaskIds) ? submission.retry.preflightTaskIds : null,
      original: submission.original ?? null
    } : null,
    readback: {
      taskState: taskRead.json.task.state,
      missionStatus: missionStatus.status,
      missionVerified: missionRead.json.delivery?.verified === true
    },
    queueAfter: {
      count: queue.tasks.length,
      activeOther: activeGate.otherActive.length,
      acceptanceTaskInQueue: activeGate.selfPresent
    },
    outcome: { state: "PASS", code: null }
  };
  await writeJson(lifecyclePath, lifecycle);
  return { ok: true, lifecycle };
}

function parseArgs(argv) {
  const args = { mode: null, workerResult: REPORT_DIR + "/worker-result.json" };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (["--preflight", "--submit", "--verify-queued", "--verify", "--reconcile"].includes(item)) args.mode = item.slice(2);
    else if (item === "--worker-result") args.workerResult = argv[++index] || args.workerResult;
  }
  return args;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv);
  if (!args.mode) {
    console.error("usage: node scripts/mission-020-one-task-acceptance.mjs --preflight|--submit|--verify-queued|--verify|--reconcile [--worker-result file]");
    return 3;
  }
  let result;
  if (args.mode === "preflight") result = await preflight(env);
  else if (args.mode === "submit") result = await submit(env);
  else if (args.mode === "verify-queued") result = await verifyQueued(env);
  else if (args.mode === "reconcile") result = await reconcile(env);
  else result = await verify(env, args.workerResult);

  if (!result.ok) {
    if (["verify", "reconcile"].includes(args.mode)) {
      const soft = async (file) => { try { return await readJson(file); } catch { return null; } };
      await writeJson(LIFECYCLE_PATH, {
        schemaVersion: 1,
        at: new Date().toISOString(),
        target: STAGING_BASE,
        production: { touched: false, requestsToProductionHosts: 0 },
        submission: await soft(SUBMISSION_PATH),
        worker: await soft(args.workerResult),
        outcome: { state: "FAIL", code: result.code }
      });
    }
    console.error(JSON.stringify({ ok: false, mode: args.mode, code: result.code, detail: result.evidence || result.active || result.added || null }));
    return 1;
  }
  if (args.mode === "preflight") {
    console.log(JSON.stringify({ ok: true, mode: "preflight", commit: result.report.staging.commit, queuedTasks: result.report.queue.count }));
  } else if (args.mode === "submit") {
    console.log(JSON.stringify({ ok: true, mode: "submit", missionId: result.report.missionId, taskId: result.report.taskId, newTaskCount: result.report.newTaskCount }));
  } else if (args.mode === "verify-queued") {
    console.log(JSON.stringify({ ok: true, mode: "verify-queued", taskId: result.taskId, queued: true }));
  } else if (args.mode === "reconcile") {
    console.log(JSON.stringify({ ok: true, mode: "reconcile", missionId: result.lifecycle.mission.id, taskId: result.lifecycle.task.id, outcome: result.lifecycle.outcome.state }));
  } else {
    console.log(JSON.stringify({ ok: true, mode: "verify", taskId: result.lifecycle.task.id, state: result.lifecycle.readback.taskState, outcome: result.lifecycle.outcome.state }));
  }
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  process.exitCode = await main();
}
