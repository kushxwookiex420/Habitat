import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  STAGING_BASE,
  LIFECYCLE_PATH,
  activeTasks,
  taskDifference,
  submit,
  preflight,
  main,
  checkCompetingWorker,
  COMPETING_WORKER_WORKFLOW,
  validateConfig,
  verify,
  validateQueuedTask,
  validateStagingIdentity,
  validateSubmission,
  validateTerminalTask,
  validateMissionStatus,
  validateMissionPlan,
  acceptanceKeyFor,
  reconcile,
  verifyQueued
} from "../scripts/mission-020-one-task-acceptance.mjs";
import { runRemoteWorker, workerExitCode } from "../scripts/habitat-worker.mjs";

const SHA = "a".repeat(40);
const TOKENS = { mission: "axg_mission_" + "m".repeat(32), tasks: "axg_tasks_" + "t".repeat(32) };

function env(overrides = {}) {
  return {
    STAGING_BASE_URL: STAGING_BASE,
    HABITAT_STAGING_MISSIONS_TOKEN: TOKENS.mission,
    HABITAT_STAGING_TASKS_TOKEN: TOKENS.tasks,
    HABITAT_EXPECTED_STAGING_COMMIT: SHA,
    HABITAT_STAGING_D1_DATABASE_ID: "staging-db-id",
    HABITAT_D1_DATABASE_ID: "production-db-id",
    HABITAT_ACCEPTANCE_IDEMPOTENCY_KEY: acceptanceKeyFor(SHA),
    WORKER_ID: "worker-mission-020-123-1",
    HABITAT_GITHUB_REPO: "kushxwookiex420/Habitat",
    ...overrides
  };
}

function status(overrides = {}) {
  return {
    commit: SHA,
    components: {
      environment: {
        name: "staging",
        marked: true,
        databaseGuardActive: true,
        productionDatabaseRefused: false
      }
    },
    ...overrides
  };
}

function submission(overrides = {}) {
  return {
    missionId: "mis_020",
    taskId: "tsk_020",
    duplicate: false,
    approvals: [],
    delivery: { taskId: "tsk_020", state: "queued", received: true, executed: false, verified: false },
    ...overrides
  };
}

function queuedTask(overrides = {}) {
  return {
    delivery_id: "tsk_020",
    state: "queued",
    kind: "ci.status",
    directive: "/habitat-task ci.status " + SHA,
    mission_id: "mis_020",
    attempts: 0,
    lease_owner: null,
    ...overrides
  };
}

function missionBody({ missionId = "mis_020", status = "completed", tasks = [{ id: "delivery", external: true, status: "completed" }] } = {}) {
  return {
    mission: { missionId, status, tasks },
    delivery: { received: true, executed: status !== "planned", verified: status === "completed" }
  };
}

function terminalTask(overrides = {}) {
  return {
    ...queuedTask(),
    state: "completed",
    attempts: 1,
    lease_owner: "gw_mission_020_owner",
    evidence: {
      repository: "kushxwookiex420/Habitat",
      commitSha: SHA,
      runId: 123456,
      workflow: ".github/workflows/build.yml",
      workflowName: "Build",
      conclusion: "success"
    },
    ...overrides
  };
}

test("configuration pins staging, separates credentials and databases, and requires a full commit", () => {
  assert.equal(validateConfig(env()).ok, true);
  assert.equal(validateConfig(env({ STAGING_BASE_URL: "https://example.com" })).code, "staging_target_not_pinned");
  assert.equal(validateConfig(env({ HABITAT_STAGING_MISSIONS_TOKEN: "", HABITAT_STAGING_TASKS_TOKEN: "" })).code, "mission_token_missing");
  assert.equal(validateConfig(env({ HABITAT_STAGING_MISSIONS_TOKEN: "not-a-gateway-token" })).code, "mission_token_invalid_format");
  assert.equal(validateConfig(env({ HABITAT_STAGING_TASKS_TOKEN: TOKENS.mission })).code, "tokens_must_be_separate");
  assert.equal(validateConfig(env({ HABITAT_EXPECTED_STAGING_COMMIT: "a".repeat(7) })).code, "expected_commit_must_be_full_sha");
  assert.equal(validateConfig(env({ HABITAT_STAGING_D1_DATABASE_ID: "production-db-id" })).code, "staging_database_equals_production");
  assert.equal(validateConfig(env({ HABITAT_STAGING_D1_DATABASE_ID: "3a906029-bc64-4e2a-b648-163e34a2d502" })).code, "staging_database_is_production");
  assert.equal(validateConfig(env({ HABITAT_ACCEPTANCE_IDEMPOTENCY_KEY: "mission-020-live-123-1" })).code, "idempotency_key_not_durable");
  assert.equal(validateConfig(env({ HABITAT_ACCEPTANCE_IDEMPOTENCY_KEY: acceptanceKeyFor(SHA) })).ok, true);
  assert.equal(validateConfig(env({ HABITAT_GITHUB_REPO: "other/repo" })).code, "repository_not_pinned");
});

test("staging identity requires the marker, database guard and exact deployed commit", () => {
  assert.equal(validateStagingIdentity(status(), SHA).ok, true);
  assert.equal(validateStagingIdentity(status({ commit: "b".repeat(40) }), SHA).code, "deployed_commit_mismatch");
  assert.equal(validateStagingIdentity(status({ components: { environment: { name: "production", marked: true, databaseGuardActive: true } } }), SHA).code, "staging_identity_not_confirmed");
  assert.equal(validateStagingIdentity(status({ components: { environment: { name: "staging", marked: true, databaseGuardActive: false, productionDatabaseRefused: false } } }), SHA).code, "staging_identity_not_confirmed");
  assert.equal(validateStagingIdentity(status({ components: { environment: { name: "staging", marked: true, databaseGuardActive: true, productionDatabaseRefused: true } } }), SHA).code, "staging_identity_not_confirmed");
});

test("every non-terminal task blocks queue isolation, including prepared and blocked work", () => {
  for (const state of ["prepared", "queued", "acknowledged", "dispatched", "running", "blocked"]) {
    assert.equal(activeTasks([{ delivery_id: "t", state }]).length, 1, state);
  }
  for (const state of ["completed", "failed", "timed_out"]) {
    assert.equal(activeTasks([{ delivery_id: "t", state }]).length, 0, state);
  }
});

test("submission must be fresh, queued, unexecuted and unverified", () => {
  assert.equal(validateSubmission(submission(), { commit: SHA }).ok, true);
  assert.equal(validateSubmission(submission({ duplicate: true }), { commit: SHA }).code, "submission_replayed");
  assert.equal(validateSubmission(submission({ missionId: "" }), { commit: SHA }).code, "mission_id_missing");
  assert.equal(validateSubmission(submission({ taskId: "" }), { commit: SHA }).code, "task_id_missing");
  assert.equal(validateSubmission(submission({ delivery: { ...submission().delivery, state: "blocked" } }), { commit: SHA }).code, "delivery_not_queued");
  assert.equal(validateSubmission(submission({ delivery: { ...submission().delivery, executed: true } }), { commit: SHA }).code, "delivery_state_unexpected");
  assert.equal(validateSubmission(submission({ approvals: [{ status: "pending" }] }), { commit: SHA }).code, "approval_required");
});

test("the new task must be exactly the returned task, queued for the deployed commit", () => {
  assert.equal(validateQueuedTask(queuedTask(), { taskId: "tsk_020", commit: SHA }, "mis_020").ok, true);
  assert.equal(validateQueuedTask(queuedTask({ state: "acknowledged" }), { taskId: "tsk_020", commit: SHA }, "mis_020").code, "task_not_queued");
  assert.equal(validateQueuedTask(queuedTask({ directive: "/habitat-task ci.status " + "b".repeat(40) }), { taskId: "tsk_020", commit: SHA }, "mis_020").code, "task_commit_mismatch");
  assert.equal(validateQueuedTask(queuedTask({ mission_id: "mis_other" }), { taskId: "tsk_020", commit: SHA }, "mis_020").code, "task_mission_mismatch");
  assert.equal(validateQueuedTask(queuedTask({ attempts: 1 }), { taskId: "tsk_020", commit: SHA }, "mis_020").code, "task_already_attempted");
  assert.equal(taskDifference(["a", "b"], [{ delivery_id: "a" }, { delivery_id: "b" }, { delivery_id: "c" }]).length, 1);
});

test("terminal evidence must match the verifier shape and one worker attempt", () => {
  const expected = { taskId: "tsk_020", commit: SHA, missionId: "mis_020", leaseOwner: "gw_mission_020_owner" };
  assert.equal(validateTerminalTask(terminalTask(), expected).ok, true);
  assert.equal(validateTerminalTask(terminalTask(), { ...expected, leaseOwner: "" }).code, "expected_lease_owner_missing");
  assert.equal(validateTerminalTask(terminalTask({ state: "failed" }), expected).code, "task_not_completed");
  assert.equal(validateTerminalTask(terminalTask({ attempts: 2 }), expected).code, "task_attempts_not_one");
  assert.equal(validateTerminalTask(terminalTask({ lease_owner: "other" }), expected).code, "task_owner_mismatch");
  assert.equal(validateTerminalTask(terminalTask({ evidence: null }), expected).code, "task_evidence_missing");
  assert.equal(validateTerminalTask(terminalTask({ evidence: { ...terminalTask().evidence, conclusion: "failure" } }), expected).code, "verifier_not_successful");
  assert.equal(validateTerminalTask(terminalTask({ evidence: { ...terminalTask().evidence, workflow: "other.yml" } }), expected).code, "verifier_workflow_not_allowed");
  assert.equal(validateTerminalTask(terminalTask({ evidence: { ...terminalTask().evidence, runId: null } }), expected).code, "verifier_run_id_missing");
});

test("the worker refuses any host except the pinned staging host before a request", async () => {
  let called = false;
  const result = await runRemoteWorker({
    baseUrl: "https://habitat.example.com", token: TOKENS.tasks, repo: "kushxwookiex420/Habitat",
    expectedTaskId: "tsk_expected", fetchImpl: async () => { called = true; throw new Error("must not call"); }
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "worker_host_not_staging");
  assert.equal(called, false);
});

test("an atomic expected-task conflict is refused without starting or completing anything", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    const parsed = new URL(url);
    if (parsed.pathname === "/ax/v1/tasks" && init.method === "GET") {
      return { ok: true, status: 200, json: async () => ({ ok: true, tasks: [{ delivery_id: "tsk_expected", state: "queued" }] }) };
    }
    if (parsed.pathname === "/ax/v1/tasks/tsk_expected" && init.method === "GET") {
      return { ok: true, status: 200, json: async () => ({ ok: true, task: { delivery_id: "tsk_expected", directive: "/habitat-task ci.status " + SHA, state: "queued" } }) };
    }
    if (parsed.pathname === "/ax/v1/tasks/tsk_expected/claim-expected") {
      return { ok: false, status: 409, json: async () => ({ ok: false, error: "task_already_claimed", state: "acknowledged" }) };
    }
    throw new Error("must not use the claim-next path or execute: " + url);
  };
  const result = await runRemoteWorker({
    baseUrl: "https://habitat-staging-e3ie.onrender.com", token: TOKENS.tasks, repo: "kushxwookiex420/Habitat",
    expectedTaskId: "tsk_expected", fetchImpl, workerId: "worker-mission-020-123-1"
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "task_already_claimed");
  assert.equal(result.taskId, "tsk_expected");
  assert.equal(calls.some((call) => call.url.includes("/claim-next")), false);
  assert.equal(calls.some((call) => call.url.includes("/start") || call.url.includes("/progress") || call.url.includes("/complete")), false);
  assert.equal(calls.some((call) => call.url.includes("api.github.com")), false);
  assert.equal(workerExitCode(result), 1, "a refused expected claim must fail the worker step");
  assert.equal(workerExitCode({ ok: true, status: "idle" }), 0, "a genuinely empty queue stays safe idle");
});

test("the worker records acknowledged, started, progress, completion and completed read-back", async () => {
  let state = "queued";
  const gatewayInits = [];
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    if (parsed.origin === "https://habitat-staging-e3ie.onrender.com") gatewayInits.push(init);
    if (parsed.pathname === "/ax/v1/tasks" && init.method === "GET") {
      return { ok: true, status: 200, json: async () => ({ ok: true, tasks: [{ delivery_id: "tsk_020", state: "queued" }] }) };
    }
    if (parsed.pathname === "/ax/v1/tasks/tsk_020/claim-expected") {
      state = "acknowledged";
      return { ok: true, status: 200, json: async () => ({ ok: true, taskId: "tsk_020", state }) };
    }
    if (parsed.pathname === "/ax/v1/tasks/tsk_020" && init.method === "GET") {
      return { ok: true, status: 200, json: async () => ({ ok: true, task: { delivery_id: "tsk_020", directive: "/habitat-task ci.status " + SHA, state, lease_owner: "gw_mission_020_owner" } }) };
    }
    if (parsed.pathname.endsWith("/start")) {
      state = "running";
      return { ok: true, status: 200, json: async () => ({ ok: true, state }) };
    }
    if (parsed.pathname.endsWith("/progress")) {
      return { ok: true, status: 202, json: async () => ({ ok: true, state }) };
    }
    if (parsed.pathname.endsWith("/complete")) {
      state = body.outcome;
      return { ok: true, status: 200, json: async () => ({ ok: true, state }) };
    }
    if (parsed.hostname === "api.github.com") {
      return { ok: true, status: 200, json: async () => ({ workflow_runs: [{ name: "Build", head_sha: SHA, status: "completed", conclusion: "success" }] }) };
    }
    throw new Error("unexpected request " + url);
  };
  const result = await runRemoteWorker({
    baseUrl: "https://habitat-staging-e3ie.onrender.com",
    token: TOKENS.tasks,
    repo: "kushxwookiex420/Habitat",
    fetchImpl,
    expectedTaskId: "tsk_020",
    workerId: "worker-mission-020-123-1",
    now: () => "2026-12-11T12:00:00.000Z",
    nonce: () => "nonce"
  });
  assert.equal(result.ok, true);
  assert.equal(result.readBack, true);
  assert.equal(result.workerId, "worker-mission-020-123-1");
  assert.equal(result.leaseOwner, "gw_mission_020_owner");
  const steps = result.lifecycle.map((item) => item.step);
  for (const step of ["acknowledged", "started", "progress", "completion", "readback"]) {
    assert.ok(steps.includes(step), step);
  }
  assert.ok(steps.indexOf("acknowledged") < steps.indexOf("started"));
  assert.ok(steps.indexOf("started") < steps.indexOf("progress"));
  assert.ok(steps.indexOf("progress") < steps.indexOf("completion"));
  assert.ok(steps.indexOf("completion") < steps.lastIndexOf("readback"));
  assert.ok(gatewayInits.length > 0);
  assert.equal(gatewayInits.every((init) => init.redirect === "error"), true, "every gateway request must refuse redirects");
});

test("final verification accepts historical terminal tasks and requires exactly one new completed task", async () => {
  const dir = path.join(process.cwd(), ".scratch/mission-020");
  await mkdir(dir, { recursive: true });
  const workerFile = ".scratch/mission-020/worker-result.json";
  await writeFile(path.join(dir, "submission.json"), JSON.stringify({
    at: "2026-12-11T12:00:00.000Z", status: 202, missionId: "mis_020", taskId: "tsk_020",
    idempotencyKey: acceptanceKeyFor(SHA), commit: SHA,
    staging: { name: "staging", marked: true, databaseGuardActive: true },
    preflightTaskIds: ["tsk_old_done", "tsk_old_failed"],
    queuedTask: queuedTask()
  }));
  await writeFile(path.join(process.cwd(), workerFile), JSON.stringify({
    ok: true, status: "completed", taskId: "tsk_020", readBack: true,
    workerId: "worker-mission-020-123-1", leaseOwner: "gw_mission_020_owner",
    lifecycle: [
      { step: "acknowledged" }, { step: "started" }, { step: "progress" },
      { step: "completion" }, { step: "readback", state: "completed" }
    ]
  }));
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/system/status") {
      return { ok: true, status: 200, async text() { return JSON.stringify(status()); } };
    }
    if (parsed.pathname === "/ax/v1/tasks/tsk_020") {
      return { ok: true, status: 200, async text() { return JSON.stringify({ ok: true, task: terminalTask() }); } };
    }
    if (parsed.pathname === "/ax/v1/missions/mis_020") {
      return { ok: true, status: 200, async text() { return JSON.stringify({ ok: true, ...missionBody(), events: [] }); } };
    }
    if (parsed.pathname === "/ax/v1/tasks") {
      return { ok: true, status: 200, async text() { return JSON.stringify({ ok: true, tasks: [
        terminalTask(),
        { delivery_id: "tsk_old_done", state: "completed" },
        { delivery_id: "tsk_old_failed", state: "failed" }
      ] }); } };
    }
    throw new Error("unexpected request " + url);
  };
  try {
    const result = await verify(env(), workerFile);
    assert.equal(result.ok, true);
    assert.equal(result.lifecycle.queueAfter.newTasks, 1);
    assert.equal(result.lifecycle.queueAfter.newTaskId, "tsk_020");
    assert.equal(result.lifecycle.staging.name, "staging");
    assert.equal(result.lifecycle.readback.missionStatus, "completed");
    assert.equal(result.lifecycle.readback.missionVerified, true);
  } finally {
    globalThis.fetch = original;
  }
});

test("a failed final verification writes the worker lifecycle and the actual failure reason", async () => {
  const dir = path.join(process.cwd(), ".scratch/mission-020");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "submission.json"), JSON.stringify({
    at: "2026-12-11T12:00:00.000Z", status: 202, missionId: "mis_020", taskId: "tsk_020",
    idempotencyKey: acceptanceKeyFor(SHA), commit: SHA, preflightTaskIds: [], queuedTask: queuedTask()
  }));
  await writeFile(path.join(dir, "worker-result.json"), JSON.stringify({
    ok: false, status: "failed", taskId: "tsk_020", workerId: "worker-mission-020-123-1", readBack: true,
    code: "no_workflow_runs", lifecycle: [
      { step: "acknowledged" }, { step: "started" }, { step: "progress" },
      { step: "completion", state: "failed" }, { step: "readback", state: "failed" }
    ]
  }));
  const exitCode = await main(["--verify"], env());
  assert.equal(exitCode, 1);
  const artifact = JSON.parse(await readFile(path.join(process.cwd(), LIFECYCLE_PATH), "utf8"));
  assert.equal(artifact.outcome.state, "FAIL");
  assert.equal(artifact.outcome.code, "worker_tick_not_completed");
  assert.equal(artifact.submission.taskId, "tsk_020");
  assert.equal(artifact.worker.status, "failed");
  assert.equal(artifact.worker.lifecycle.some((item) => item.step === "completion" && item.state === "failed"), true);
  assert.equal(artifact.worker.lifecycle.some((item) => item.step === "readback" && item.state === "failed"), true);
});

test("preflight records the competing-worker gate and refuses when the worker is active", async () => {
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/system/status") return { ok: true, status: 200, async text() { return JSON.stringify(status()); } };
    if (parsed.pathname === "/ax/v1/tasks") return { ok: true, status: 200, async text() { return JSON.stringify({ ok: true, tasks: [] }); } };
    if (parsed.pathname === "/ax/v1/missions/msn_scope_probe_020") return { ok: false, status: 404, async text() { return JSON.stringify({ ok: false, code: "mission_not_found" }); } };
    throw new Error("unexpected request " + url);
  };
  const checkCi = async () => ({ ok: true, evidence: { commitSha: SHA, runId: 1, workflow: ".github/workflows/ax-pr-checks.yml" } });
  const ok = await preflight(env({ GITHUB_TOKEN: "github-test" }), {
    fetchImpl, checkCi, checkWorker: async () => ({ ok: true, workflow: COMPETING_WORKER_WORKFLOW, state: "disabled_manually", activeRuns: 0 })
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.report.competingWorker.state, "disabled_manually");
  assert.equal(ok.report.competingWorker.activeRuns, 0);
  assert.equal(ok.report.missionReadScope.proven, true);
  assert.equal(ok.report.ci.runId, 1);
  const blocked = await preflight(env({ GITHUB_TOKEN: "github-test" }), {
    fetchImpl, checkCi, checkWorker: async () => ({ ok: false, code: "competing_worker_not_disabled" })
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "competing_worker_not_disabled");
});

test("preflight refuses a commit with no terminal successful CI and an unproven mission read scope", async () => {
  const routes = (missionStatus) => async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/system/status") return { ok: true, status: 200, async text() { return JSON.stringify(status()); } };
    if (parsed.pathname === "/ax/v1/tasks") return { ok: true, status: 200, async text() { return JSON.stringify({ ok: true, tasks: [] }); } };
    if (parsed.pathname === "/ax/v1/missions/msn_scope_probe_020") return { ok: missionStatus === 200, status: missionStatus, async text() { return JSON.stringify({ ok: missionStatus === 200, code: "insufficient_scope" }); } };
    throw new Error("unexpected request " + url);
  };
  const worker = async () => ({ ok: true, workflow: COMPETING_WORKER_WORKFLOW, state: "disabled_manually", activeRuns: 0 });
  const noCi = await preflight(env({ GITHUB_TOKEN: "github-test" }), {
    fetchImpl: routes(404), checkWorker: worker, checkCi: async () => ({ ok: false, code: "ci_run_missing" })
  });
  assert.equal(noCi.ok, false);
  assert.equal(noCi.code, "ci_not_ready_for_commit");
  assert.equal(noCi.ciCode, "ci_run_missing");
  const noRead = await preflight(env({ GITHUB_TOKEN: "github-test" }), {
    fetchImpl: routes(403), checkWorker: worker, checkCi: async () => ({ ok: true, evidence: {} })
  });
  assert.equal(noRead.ok, false);
  assert.equal(noRead.code, "mission_read_scope_unproven");
});

test("submission refuses before the one write when the competing worker is not disabled", async () => {
  const dir = path.join(process.cwd(), ".scratch/mission-020");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "preflight.json"), JSON.stringify({ staging: { commit: SHA }, queue: { count: 0, taskIds: [] } }));
  let posts = 0;
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/system/status") return { ok: true, status: 200, async text() { return JSON.stringify(status()); } };
    if (parsed.pathname === "/ax/v1/tasks") return { ok: true, status: 200, async text() { return JSON.stringify({ ok: true, tasks: [] }); } };
    if (parsed.pathname === "/ax/v1/chatgpt/missions") { posts += 1; throw new Error("must not post"); }
    throw new Error("unexpected request " + url);
  };
  const result = await submit(env({ GITHUB_TOKEN: "github-test" }), {
    fetchImpl, checkWorker: async () => ({ ok: false, code: "competing_worker_not_disabled" })
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "competing_worker_not_disabled");
  assert.equal(posts, 0, "no mission may be written while the competing worker is enabled");
});

test("submission re-reads identity and an isolated queue immediately before the one write", async () => {
  const dir = path.join(process.cwd(), ".scratch/mission-020");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "preflight.json"), JSON.stringify({
    staging: { commit: SHA, environment: { name: "staging" } },
    queue: { count: 0, taskIds: [] }
  }));
  let posts = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/system/status") {
      return { ok: true, status: 200, async text() { return JSON.stringify(status()); } };
    }
    if (parsed.pathname === "/ax/v1/tasks") {
      return { ok: true, status: 200, async text() { return JSON.stringify({ ok: true, tasks: [{ delivery_id: "tsk_other", state: "queued" }] }); } };
    }
    if (parsed.pathname === "/ax/v1/chatgpt/missions") {
      posts += 1;
      return { ok: true, status: 202, async text() { return JSON.stringify(submission()); } };
    }
    throw new Error("unexpected request " + url);
  };
  try {
    const result = await submit(env());
    assert.equal(result.ok, false);
    assert.equal(result.code, "queue_not_isolated_before_write");
    assert.equal(posts, 0, "no mission may be written when active work appears after preflight");
  } finally {
    globalThis.fetch = original;
  }
});

test("the workflow is manual only, ordered, pinned and cannot enable, deploy or dispatch", async () => {
  const workflow = await readFile(new URL("../.github/workflows/staging-one-task-acceptance.yml", import.meta.url), "utf8");
  assert.equal((workflow.match(/^on:/gm) || []).length, 1);
  assert.equal(workflow.includes("workflow_dispatch:"), true);
  assert.equal(workflow.includes("schedule:"), false);
  assert.equal(workflow.includes("if: github.actor == github.repository_owner"), true);
  assert.equal(workflow.includes("https://habitat-staging-e3ie.onrender.com"), true);
  assert.equal(workflow.includes("HABITAT_STAGING_MISSIONS_TOKEN"), true);
  assert.equal(workflow.includes("mission-020-live-${{ github.run_id }}"), false, "a per-run key could create a second mission");
  assert.equal(workflow.includes("mission-020-acceptance-${{ inputs.expected_commit }}"), true, "the key must be derived from the deployed commit");
  assert.equal(workflow.includes("mission-020-one-task-acceptance.mjs --reconcile"), false, "reconciliation must stay an explicit owner action");
  assert.equal(workflow.includes("HABITAT_AX_COMMAND_TOKEN"), false);
  assert.equal(workflow.includes("HABITAT_STAGING_TASKS_TOKEN"), true);
  assert.match(workflow, /ref: staging\/integration/);
  assert.match(workflow, /actions: read/);
  assert.match(workflow, /git rev-parse HEAD/);
  assert.equal((workflow.match(/GITHUB_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/g) || []).length >= 3, true);
  assert.equal(workflow.includes("HABITAT_STAGING_D1_DATABASE_ID"), true);
  assert.match(workflow, /^\s+HABITAT_D1_DATABASE_ID:/m);
  assert.equal((workflow.match(/node scripts\/habitat-worker\.mjs/g) || []).length, 1);
  assert.equal(workflow.includes("gh workflow run"), false);
  assert.equal(workflow.includes("wrangler"), false);
  assert.equal(workflow.includes("/ax/command/"), false);
  assert.equal(workflow.includes("HABITAT_STAGING_SCHEDULER_ENABLED"), false);
  assert.equal(workflow.includes("HABITAT_PROVIDER_EXECUTION_ENABLED"), false);
  assert.equal(workflow.includes("acknowledgeOverrun"), false);
  assert.equal(workflow.includes("/ax/command/scheduler/tick"), false);
  const preflight = workflow.indexOf("--preflight");
  const submit = workflow.indexOf("--submit");
  const queued = workflow.indexOf("--verify-queued");
  const worker = workflow.indexOf("node scripts/habitat-worker.mjs");
  const verify = workflow.indexOf("--verify --worker-result");
  assert.ok(preflight >= 0 && submit > preflight && queued > submit && worker > queued && verify > worker);
});

test("the cold-start warm-up is bounded, read-only and cannot bypass preflight", async () => {
  const workflow = await readFile(new URL("../.github/workflows/staging-one-task-acceptance.yml", import.meta.url), "utf8");
  const source = await readFile(new URL("../scripts/mission-020-one-task-acceptance.mjs", import.meta.url), "utf8");
  const step = (name) => {
    const start = workflow.indexOf(`- name: ${name}`);
    assert.ok(start >= 0, `missing step: ${name}`);
    const next = workflow.indexOf("\n      - name:", start + 1);
    return workflow.slice(start, next === -1 ? workflow.length : next);
  };
  const warmName = "Warm staging /system/status before preflight";
  const preflightName = "Preflight staging identity and an isolated queue";
  const submitName = "Submit exactly one idempotent ci.status mission";
  const warm = step(warmName);
  const preflightStep = step(preflightName);
  const submitStep = step(submitName);
  const warmIndex = workflow.indexOf(warmName);
  const preflightIndex = workflow.indexOf(preflightName);
  const submitIndex = workflow.indexOf(submitName);

  assert.ok(warmIndex >= 0 && warmIndex < preflightIndex && preflightIndex < submitIndex, "warm-up must precede preflight and submission");
  assert.equal((workflow.match(/Warm staging \/system\/status before preflight/g) || []).length, 1);
  assert.deepEqual(warm.match(/https:\/\/[^\s"']+/g) || [], ["https://habitat-staging-e3ie.onrender.com/system/status"]);
  assert.equal(warm.includes("curl -sS"), true);
  assert.equal(warm.includes("-o /dev/null"), true);
  assert.equal(warm.includes("--max-time 120"), true);
  assert.equal(warm.includes("--connect-timeout 10"), true);
  assert.equal(warm.includes("for attempt in 1 2 3; do"), true);
  assert.equal(warm.includes("sleep 10"), true);
  assert.equal(warm.includes("timeout-minutes: 7"), true);
  assert.equal(warm.includes("exit 1"), true);
  assert.equal(warm.includes("::error::warm-up failed after 3 attempts"), true);
  assert.equal(warm.includes("continue-on-error"), false);
  assert.equal(warm.includes("secrets."), false);
  assert.equal(warm.includes("HABITAT_"), false);
  assert.equal(warm.includes("Bearer"), false);
  assert.equal(/production/i.test(warm), false);
  assert.equal(/\s-X\s+(POST|PUT|PATCH|DELETE)/i.test(warm), false);
  assert.equal(warm.includes("--data"), false);
  assert.equal(warm.includes("--upload-file"), false);
  assert.equal(warm.includes("--form"), false);
  for (const diagnostic of ["attempt", "http_status", "elapsed_ms", "error_class", "result="]) {
    assert.equal(warm.includes(diagnostic), true, `missing diagnostic: ${diagnostic}`);
  }

  // A failing step stops the job by default; neither later step may opt back in with always().
  assert.equal(preflightStep.includes("if:"), false);
  assert.equal(submitStep.includes("if:"), false);
  assert.equal(preflightStep.includes("node scripts/mission-020-one-task-acceptance.mjs --preflight"), true);
  assert.equal(preflightStep.includes("HABITAT_STAGING_MISSIONS_TOKEN"), true);
  assert.equal(preflightStep.includes("HABITAT_EXPECTED_STAGING_COMMIT"), true);
  assert.equal(preflightStep.includes("HABITAT_D1_DATABASE_ID"), true);
  assert.equal(workflow.includes("if: github.actor == github.repository_owner"), true);
  assert.equal(workflow.includes("workflow_dispatch:"), true);
  assert.equal(workflow.includes("schedule:"), false);
  assert.match(workflow, /concurrency:\s*\n\s*group: habitat-staging-d1-operations/);
  assert.match(source, /AbortSignal\.timeout\(90_000\)/);
});

test("the acceptance script has one submission route and no retry, deployment or provider path", async () => {
  const source = await readFile(new URL("../scripts/mission-020-one-task-acceptance.mjs", import.meta.url), "utf8");
  assert.equal((source.match(/\/ax\/v1\/chatgpt\/missions/g) || []).length, 1);
  assert.equal(source.includes("for (let attempt"), false);
  assert.equal(source.includes("child_process"), false);
  assert.equal(source.includes("wrangler"), false);
  assert.equal(source.includes("/ax/command/"), false);
  assert.equal(source.includes("/ax/v1/recover"), false);
  assert.equal((source.match(/redirect: "error"/g) || []).length >= 1, true, "staging requests must refuse redirects");
  assert.equal(source.includes("HABITAT_PROVIDER_EXECUTION_ENABLED"), false);
  assert.equal(source.includes("HABITAT_STAGING_SCHEDULER_ENABLED"), false);
  assert.equal(source.includes("HABITAT_AX_COMMAND_TOKEN"), false);
  assert.equal(source.includes("/ax/missions/"), false);
  assert.equal(source.includes("/ax/v1/missions/"), true);
  assert.equal(source.includes("HABITAT_FETCH_IMPL"), false);
  const ci = await readFile(new URL("../.github/workflows/ax-pr-checks.yml", import.meta.url), "utf8");
  assert.match(ci, /push:\s*\n\s*branches:\s*\n\s*- staging\/integration/);
});

test("the competing worker check fails closed unless the scheduled worker is disabled with no active run", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    if (url.includes("/actions/workflows/" + COMPETING_WORKER_WORKFLOW)) {
      if (url.includes("/runs?status=queued")) return { ok: true, status: 200, json: async () => ({ total_count: 0 }) };
      if (url.includes("/runs?status=in_progress")) return { ok: true, status: 200, json: async () => ({ total_count: 0 }) };
      return { ok: true, status: 200, json: async () => ({ state: "disabled_manually" }) };
    }
    throw new Error("unexpected request " + url);
  };
  assert.equal((await checkCompetingWorker({ token: "github-test", fetchImpl })).ok, true);
  assert.equal(calls.every((call) => call.init.redirect === "error"), true);

  const active = async (url) => ({ ok: true, status: 200, json: async () => url.includes("/runs?") ? { total_count: 0 } : { state: "active" } });
  assert.equal((await checkCompetingWorker({ token: "github-test", fetchImpl: active })).code, "competing_worker_not_disabled");

  const busy = async (url) => ({ ok: true, status: 200, json: async () => url.includes("status=in_progress") ? { total_count: 1 } : url.includes("/runs?") ? { total_count: 0 } : { state: "disabled_manually" } });
  assert.equal((await checkCompetingWorker({ token: "github-test", fetchImpl: busy })).code, "competing_worker_run_active");

  assert.equal((await checkCompetingWorker({ token: "", fetchImpl })).code, "competing_worker_check_unavailable");
});

test("mission read-back requires an accepted terminal verified status", () => {
  const accepted = { mission: { missionId: "mis_020", status: "completed" }, delivery: { verified: true } };
  assert.equal(validateMissionStatus(accepted).ok, true);
  assert.equal(validateMissionStatus(accepted).status, "completed");

  // Missing and nonterminal states are separate failures, so the artifact names the real cause.
  assert.equal(validateMissionStatus({ mission: { missionId: "mis_020" }, delivery: { verified: true } }).code, "mission_status_missing");
  assert.equal(validateMissionStatus({ mission: null }).code, "mission_read_body_missing");
  for (const status of ["planned", "running", "blocked", "approval_required"]) {
    const body = { mission: { missionId: "mis_020", status }, delivery: { verified: false } };
    assert.equal(validateMissionStatus(body).code, "mission_status_not_terminal", status);
  }
  // A status outside the engine's lifecycle is a contract change, never a pass.
  for (const status of ["verified", "done", "completed_successfully"]) {
    const body = { mission: { missionId: "mis_020", status }, delivery: { verified: true } };
    assert.equal(validateMissionStatus(body).code, "mission_status_unknown", status);
  }
  for (const status of ["failed", "verification_failed", "rejected"]) {
    const body = { mission: { missionId: "mis_020", status }, delivery: { verified: false } };
    assert.equal(validateMissionStatus(body).code, "mission_status_failed", status);
  }
  // Completed without the gateway's own verified flag is refused too.
  assert.equal(validateMissionStatus({ mission: { missionId: "mis_020", status: "completed" }, delivery: { verified: false } }).code, "mission_delivery_not_verified");
  assert.equal(validateMissionStatus({ mission: { missionId: "mis_020", status: "completed" } }).code, "mission_delivery_not_verified");
});

async function writeAcceptanceFixture({ commit = SHA } = {}) {
  const dir = path.join(process.cwd(), ".scratch/mission-020");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "submission.json"), JSON.stringify({
    at: "2026-12-11T12:00:00.000Z", status: 202, missionId: "mis_020", taskId: "tsk_020",
    idempotencyKey: acceptanceKeyFor(SHA), commit,
    staging: { name: "staging", marked: true, databaseGuardActive: true },
    preflightTaskIds: [], queuedTask: queuedTask()
  }));
  const workerFile = ".scratch/mission-020/worker-result.json";
  await writeFile(path.join(process.cwd(), workerFile), JSON.stringify({
    ok: true, status: "completed", taskId: "tsk_020", readBack: true,
    workerId: "worker-mission-020-123-1", leaseOwner: "gw_mission_020_owner",
    lifecycle: [
      { step: "acknowledged" }, { step: "started" }, { step: "progress" },
      { step: "completion" }, { step: "readback", state: "completed" }
    ]
  }));
  return workerFile;
}

function verifyRoutes(missionBody) {
  return async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/system/status") {
      return { ok: true, status: 200, async text() { return JSON.stringify(status()); } };
    }
    if (parsed.pathname === "/ax/v1/tasks/tsk_020") {
      return { ok: true, status: 200, async text() { return JSON.stringify({ ok: true, task: terminalTask() }); } };
    }
    if (parsed.pathname === "/ax/v1/missions/mis_020") {
      return { ok: true, status: 200, async text() { return JSON.stringify(missionBody); } };
    }
    if (parsed.pathname === "/ax/v1/tasks") {
      return { ok: true, status: 200, async text() { return JSON.stringify({ ok: true, tasks: [terminalTask()] }); } };
    }
    throw new Error("unexpected request " + url);
  };
}

test("final verification fails closed when the mission is not completed and verified", async () => {
  const cases = [
    [missionBody({ status: "running" }), "mission_status_not_terminal"],
    [missionBody({ status: "failed" }), "mission_status_failed"],
    [{ ...missionBody(), delivery: { received: true, executed: true, verified: false } }, "mission_delivery_not_verified"]
  ];
  for (const [missionBody, code] of cases) {
    const workerFile = await writeAcceptanceFixture();
    const result = await verify(env(), workerFile, { fetchImpl: verifyRoutes(missionBody) });
    assert.equal(result.ok, false, code);
    assert.equal(result.code, code);
  }
});

test("queued verification rechecks staging identity and the deployed commit before any task request", async () => {
  const dir = path.join(process.cwd(), ".scratch/mission-020");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "submission.json"), JSON.stringify({
    at: "2026-12-11T12:00:00.000Z", status: 202, missionId: "mis_020", taskId: "tsk_020",
    idempotencyKey: acceptanceKeyFor(SHA), commit: SHA, preflightTaskIds: [], queuedTask: queuedTask()
  }));
  const workerGate = async () => { throw new Error("the worker gate must not run before identity is proven"); };

  const productionCalls = [];
  const production = async (url) => {
    productionCalls.push(url);
    if (new URL(url).pathname !== "/system/status") throw new Error("must not request " + url);
    return {
      ok: true, status: 200,
      async text() {
        return JSON.stringify(status({ components: { environment: { name: "production", marked: true, databaseGuardActive: false, productionDatabaseRefused: false } } }));
      }
    };
  };
  const wrongIdentity = await verifyQueued(env({ GITHUB_TOKEN: "github-test" }), { fetchImpl: production, checkWorker: workerGate });
  assert.equal(wrongIdentity.ok, false);
  assert.equal(wrongIdentity.code, "staging_identity_not_confirmed");
  assert.equal(productionCalls.length, 1);

  const staleCalls = [];
  const stale = async (url) => {
    staleCalls.push(url);
    if (new URL(url).pathname !== "/system/status") throw new Error("must not request " + url);
    return { ok: true, status: 200, async text() { return JSON.stringify(status({ commit: "b".repeat(40) })); } };
  };
  const wrongCommit = await verifyQueued(env({ GITHUB_TOKEN: "github-test" }), { fetchImpl: stale, checkWorker: workerGate });
  assert.equal(wrongCommit.ok, false);
  assert.equal(wrongCommit.code, "deployed_commit_mismatch");
  assert.equal(staleCalls.length, 1);
  assert.equal(staleCalls.some((url) => url.includes("/ax/v1/tasks")), false, "no task may be read or claimed after a commit mismatch");
});

test("queued verification stops on a /system/status outage before any queue or task request", async () => {
  await writeAcceptanceFixture();
  const urls = [];
  const outage = async (url) => {
    urls.push(url);
    if (new URL(url).pathname !== "/system/status") throw new Error("must not request " + url);
    return { ok: true, status: 503, async text() { return JSON.stringify({ ok: false, code: "status_unavailable" }); } };
  };
  const result = await verifyQueued(env({ GITHUB_TOKEN: "github-test" }), {
    fetchImpl: outage,
    checkWorker: async () => { throw new Error("the worker gate must not run when status is down"); }
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "status_unavailable");
  assert.equal(urls.length, 1);
  assert.equal(urls.some((url) => url.includes("/ax/v1/tasks")), false, "an outage must not read or claim a task");
});

test("queued verification refuses a submission recorded for another commit without a request", async () => {
  const workerFile = await writeAcceptanceFixture({ commit: "c".repeat(40) });
  assert.ok(workerFile);
  let calls = 0;
  const result = await verifyQueued(env({ GITHUB_TOKEN: "github-test" }), {
    fetchImpl: async () => { calls += 1; throw new Error("no request is allowed"); },
    checkWorker: async () => { throw new Error("the worker gate must not run"); }
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "submission_commit_mismatch");
  assert.equal(calls, 0);
});

test("queued verification proceeds when identity, commit and the only queued task agree", async () => {
  await writeAcceptanceFixture();
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    const parsed = new URL(url);
    if (parsed.pathname === "/system/status") {
      return { ok: true, status: 200, async text() { return JSON.stringify(status()); } };
    }
    if (parsed.pathname === "/ax/v1/tasks") {
      return { ok: true, status: 200, async text() { return JSON.stringify({ ok: true, tasks: [queuedTask()] }); } };
    }
    if (parsed.pathname === "/ax/v1/tasks/tsk_020") {
      return { ok: true, status: 200, async text() { return JSON.stringify({ ok: true, task: queuedTask() }); } };
    }
    throw new Error("unexpected request " + url);
  };
  const result = await verifyQueued(env({ GITHUB_TOKEN: "github-test" }), {
    fetchImpl,
    checkWorker: async () => ({ ok: true, workflow: COMPETING_WORKER_WORKFLOW, state: "disabled_manually", activeRuns: 0 })
  });
  assert.equal(result.ok, true);
  assert.equal(result.commit, SHA);
  assert.equal(new URL(urls[0]).pathname, "/system/status", "identity is revalidated first");
  assert.equal(urls.some((url) => url.includes("/ax/v1/tasks")), true);
});

test("the acceptance key is durable and derived only from the deployed commit", () => {
  assert.equal(acceptanceKeyFor(SHA), "mission-020-acceptance-" + SHA);
  assert.equal(acceptanceKeyFor(SHA.toUpperCase()), acceptanceKeyFor(SHA));
  assert.notEqual(acceptanceKeyFor(SHA), acceptanceKeyFor("b".repeat(40)));
  assert.match(acceptanceKeyFor(SHA), /^[A-Za-z0-9_-]{16,128}$/);
  assert.equal(acceptanceKeyFor("short"), null);
});

test("the persisted mission plan must be exactly one external delivery task", () => {
  const expected = { missionId: "mis_020", taskId: "tsk_020" };
  const ok = validateMissionPlan(missionBody(), expected);
  assert.equal(ok.ok, true);
  assert.equal(ok.taskCount, 1);
  assert.equal(ok.planTaskId, "delivery");

  assert.equal(validateMissionPlan({ mission: null }, expected).code, "mission_read_body_missing");
  assert.equal(validateMissionPlan(missionBody({ missionId: "mis_other" }), expected).code, "mission_identity_mismatch");
  assert.equal(validateMissionPlan({ mission: { missionId: "mis_020", status: "completed" } }, expected).code, "mission_task_plan_missing");
  assert.equal(validateMissionPlan(missionBody({ tasks: [] }), expected).code, "mission_task_count_invalid");
  assert.equal(validateMissionPlan(missionBody({ tasks: [{ id: "delivery", external: true }, { id: "t2", external: true }] }), expected).code, "mission_task_count_invalid");
  assert.equal(validateMissionPlan(missionBody({ tasks: [{ id: "t1", external: true }] }), expected).code, "mission_task_not_the_delivery_task");
  assert.equal(validateMissionPlan(missionBody({ tasks: [{ id: "delivery", external: false }] }), expected).code, "mission_task_not_external");
  // A terminal read-back must also show the mission's own single task completed.
  const completed = { ...expected, requireCompleted: true };
  assert.equal(validateMissionPlan(missionBody(), completed).ok, true);
  assert.equal(validateMissionPlan(missionBody({ tasks: [{ id: "delivery", external: true, status: "running" }] }), completed).code, "mission_task_not_completed");
});

test("submission reads the mission plan back and refuses a wrong task count before success", async () => {
  const dir = path.join(process.cwd(), ".scratch/mission-020");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "preflight.json"), JSON.stringify({ staging: { commit: SHA }, queue: { count: 0, taskIds: [] } }));
  let posted = false;
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/system/status") return { ok: true, status: 200, async text() { return JSON.stringify(status()); } };
    if (parsed.pathname === "/ax/v1/tasks") {
      return { ok: true, status: 200, async text() { return JSON.stringify({ ok: true, tasks: posted ? [queuedTask()] : [] }); } };
    }
    if (parsed.pathname === "/ax/v1/chatgpt/missions") {
      posted = true;
      return { ok: true, status: 202, async text() { return JSON.stringify(submission()); } };
    }
    if (parsed.pathname === "/ax/v1/tasks/tsk_020") return { ok: true, status: 200, async text() { return JSON.stringify({ ok: true, task: queuedTask() }); } };
    if (parsed.pathname === "/ax/v1/missions/mis_020") {
      return { ok: true, status: 200, async text() { return JSON.stringify(missionBody({ tasks: [{ id: "delivery", external: true }, { id: "t2", external: true }] })); } };
    }
    throw new Error("unexpected request " + url);
  };
  const result = await submit(env({ GITHUB_TOKEN: "github-test" }), {
    fetchImpl, checkWorker: async () => ({ ok: true, workflow: COMPETING_WORKER_WORKFLOW, state: "disabled_manually", activeRuns: 0 })
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "mission_task_count_invalid");
  assert.equal(result.evidence.count, 2);
});

test("an interrupted submission cannot create a second mission on retry", async () => {
  const dir = path.join(process.cwd(), ".scratch/mission-020");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "preflight.json"), JSON.stringify({ staging: { commit: SHA }, queue: { count: 0, taskIds: [] } }));
  const state = { missionId: null, task: null, posts: 0 };
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/system/status") return { ok: true, status: 200, async text() { return JSON.stringify(status()); } };
    if (parsed.pathname === "/ax/v1/tasks") {
      return { ok: true, status: 200, async text() { return JSON.stringify({ ok: true, tasks: state.task && !state.hideFromList ? [state.task] : [] }); } };
    }
    if (parsed.pathname === "/ax/v1/chatgpt/missions") {
      state.posts += 1;
      if (state.missionId) {
        return { ok: true, status: 202, async text() { return JSON.stringify({ ...submission(), duplicate: true, delivery: { ...submission().delivery, replay: true } }); } };
      }
      state.missionId = "mis_020";
      state.task = queuedTask();
      return { ok: true, status: 202, async text() { return JSON.stringify(submission()); } };
    }
    if (parsed.pathname.startsWith("/ax/v1/tasks/")) {
      const id = decodeURIComponent(parsed.pathname.slice("/ax/v1/tasks/".length));
      if (!state.task || String(state.task.delivery_id) !== id) {
        return { ok: false, status: 404, async text() { return JSON.stringify({ ok: false, code: "task_not_found" }); } };
      }
      return { ok: true, status: 200, async text() { return JSON.stringify({ ok: true, task: state.task }); } };
    }
    if (parsed.pathname === "/ax/v1/missions/mis_020") {
      return { ok: true, status: 200, async text() { return JSON.stringify(missionBody()); } };
    }
    throw new Error("unexpected request " + url);
  };
  const checkWorker = async () => ({ ok: true, workflow: COMPETING_WORKER_WORKFLOW, state: "disabled_manually", activeRuns: 0 });

  // First attempt: one mission and one queued task, then the run is interrupted before the worker.
  const first = await submit(env({ GITHUB_TOKEN: "github-test" }), { fetchImpl, checkWorker });
  assert.equal(first.ok, true);
  assert.equal(state.missionId, "mis_020");

  // Retry while the first task is still queued: refused before any write.
  const queuedRetry = await submit(env({ GITHUB_TOKEN: "github-test" }), { fetchImpl, checkWorker });
  assert.equal(queuedRetry.ok, false);
  assert.equal(queuedRetry.code, "queue_not_isolated_before_write");
  assert.equal(state.posts, 1, "a queued retry must not reach the write at all");

  // The worker finished, but the run died before verify. The queue is isolated again, and the
  // write-path fence now sees the completed task for this commit before the POST. It must refuse
  // and leave run 1's evidence untouched.
  state.task = terminalTask();
  const second = await submit(env({ GITHUB_TOKEN: "github-test" }), { fetchImpl, checkWorker });
  assert.equal(second.ok, false);
  assert.equal(second.code, "existing_acceptance_found");
  assert.equal(second.source, "submit_fence");
  assert.equal(second.missionId, "mis_020");
  assert.equal(second.taskId, "tsk_020");
  assert.equal(state.posts, 1, "the retry must not reach the write");
  assert.equal(state.missionId, "mis_020", "the retry must not create a second mission");

  const artifact = JSON.parse(await readFile(path.join(dir, "submission.json"), "utf8"));
  assert.equal(artifact.duplicate, undefined, "the successful first-run record is not overwritten");
  assert.equal(artifact.newTaskCount, 1);
  assert.equal(artifact.idempotencyKey, acceptanceKeyFor(SHA));

  // A refused run never reaches the worker, so a fresh runner has no worker result. The always()
  // verify step must fail, not turn the earlier acceptance into this run's PASS.
  await rm(path.join(dir, "worker-result.json"), { force: true });
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    assert.equal(await main(["--verify"], env()), 1);
    const lifecycle = JSON.parse(await readFile(path.join(process.cwd(), LIFECYCLE_PATH), "utf8"));
    assert.equal(lifecycle.outcome.state, "FAIL");
  } finally {
    globalThis.fetch = original;
  }
});

async function writeReplayFixture() {
  const dir = path.join(process.cwd(), ".scratch/mission-020");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "submission.json"), JSON.stringify({
    at: "2026-12-11T12:00:00.000Z", status: 202, missionId: "mis_020", taskId: "tsk_020",
    idempotencyKey: acceptanceKeyFor(SHA), commit: SHA, duplicate: true, preflightTaskIds: [],
    delivery: { taskId: "tsk_020", state: "queued", received: true, executed: false, verified: false }
  }));
}

function reconcileRoutes({
  mission = missionBody(), task = terminalTask(), tasks = [terminalTask()],
  missionStatus = 200, taskStatus = 200, statusBody = status()
} = {}) {
  return async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/system/status") return { ok: true, status: 200, async text() { return JSON.stringify(statusBody); } };
    if (parsed.pathname === "/ax/v1/missions/mis_020") {
      return {
        ok: missionStatus === 200, status: missionStatus,
        async text() { return JSON.stringify(missionStatus === 200 ? mission : { ok: false, code: "mission_read_unavailable" }); }
      };
    }
    if (parsed.pathname === "/ax/v1/tasks/tsk_020") {
      return {
        ok: taskStatus === 200, status: taskStatus,
        async text() { return JSON.stringify(taskStatus === 200 ? { ok: true, task } : { ok: false, code: "task_read_unavailable" }); }
      };
    }
    if (parsed.pathname === "/ax/v1/tasks") return { ok: true, status: 200, async text() { return JSON.stringify({ ok: true, tasks }); } };
    throw new Error("unexpected request " + url);
  };
}

test("reconciliation reports PASS only for a completed previous acceptance and writes no mission", async () => {
  await writeReplayFixture();
  const urls = [];
  const fetchImpl = async (url) => { urls.push(url); return reconcileRoutes()(url); };
  // Reconciliation never runs a worker, so it must not demand a worker id.
  const result = await reconcile(env({ WORKER_ID: "" }), { fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.lifecycle.reconciled, true);
  assert.equal(result.lifecycle.outcome.state, "PASS");
  assert.equal(result.lifecycle.mission.taskCount, 1);
  assert.equal(result.lifecycle.mission.planTaskId, "delivery");
  assert.equal(result.lifecycle.task.evidence.commitSha, SHA);
  assert.equal(urls.some((url) => url.includes("/ax/v1/chatgpt/missions")), false, "reconciliation must never submit");
  assert.equal(urls.some((url) => url.includes("/claim") || url.includes("/complete")), false, "reconciliation must never execute");
});

test("reconciliation fails closed on an incomplete or wrongly linked previous run", async () => {
  await writeReplayFixture();
  const incomplete = await reconcile(env(), { fetchImpl: reconcileRoutes({ mission: missionBody({ status: "running" }) }) });
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.code, "mission_status_not_terminal");

  const wrongMission = await reconcile(env(), { fetchImpl: reconcileRoutes({ mission: missionBody({ missionId: "mis_other" }) }) });
  assert.equal(wrongMission.ok, false);
  assert.equal(wrongMission.code, "mission_identity_mismatch");

  const wrongLink = await reconcile(env(), { fetchImpl: reconcileRoutes({ task: terminalTask({ mission_id: "mis_other" }) }) });
  assert.equal(wrongLink.ok, false);
  assert.equal(wrongLink.code, "task_mission_mismatch");

  const twoTasks = await reconcile(env(), {
    fetchImpl: reconcileRoutes({ mission: missionBody({ tasks: [{ id: "delivery", external: true }, { id: "t2", external: true }] }) })
  });
  assert.equal(twoTasks.ok, false);
  assert.equal(twoTasks.code, "mission_task_count_invalid");

  const notCompletedTask = await reconcile(env(), { fetchImpl: reconcileRoutes({ task: terminalTask({ state: "running", attempts: 0 }) }) });
  assert.equal(notCompletedTask.ok, false);
  assert.equal(notCompletedTask.code, "task_not_completed");
});

test("final verification fails closed when the persisted mission plan has more than one task", async () => {
  const workerFile = await writeAcceptanceFixture();
  const result = await verify(env(), workerFile, {
    fetchImpl: verifyRoutes(missionBody({ tasks: [{ id: "delivery", external: true }, { id: "t2", external: true }] }))
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "mission_task_count_invalid");
});

function twoRunHarness() {
  const state = { missionId: null, missionCount: 0, taskCount: 0, posts: 0, task: null, hideFromList: false, sideEffects: [] };
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    if (init.method && init.method !== "GET") state.sideEffects.push(parsed.pathname);
    if (parsed.pathname === "/system/status") {
      return { ok: true, status: 200, async text() { return JSON.stringify(status()); } };
    }
    if (parsed.pathname === "/ax/v1/tasks") {
      return { ok: true, status: 200, async text() { return JSON.stringify({ ok: true, tasks: state.task && !state.hideFromList ? [state.task] : [] }); } };
    }
    if (parsed.pathname === "/ax/v1/missions/msn_scope_probe_020") {
      return { ok: false, status: 404, async text() { return JSON.stringify({ ok: false, code: "mission_not_found" }); } };
    }
    if (parsed.pathname === "/ax/v1/missions/mis_020") {
      return { ok: true, status: 200, async text() { return JSON.stringify({ ok: true, ...missionBody() }); } };
    }
    if (parsed.pathname.startsWith("/ax/v1/tasks/")) {
      const id = decodeURIComponent(parsed.pathname.slice("/ax/v1/tasks/".length));
      if (!state.task || String(state.task.delivery_id) !== id) {
        return { ok: false, status: 404, async text() { return JSON.stringify({ ok: false, code: "task_not_found" }); } };
      }
      return { ok: true, status: 200, async text() { return JSON.stringify({ ok: true, task: state.task }); } };
    }
    if (parsed.pathname === "/ax/v1/chatgpt/missions") {
      state.posts += 1;
      if (state.missionId) {
        return {
          ok: true, status: 202,
          async text() {
            return JSON.stringify({
              ...submission(), duplicate: true,
              delivery: { ...submission().delivery, state: state.task.state, replay: true }
            });
          }
        };
      }
      state.missionId = "mis_020";
      state.missionCount += 1;
      state.taskCount += 1;
      state.task = queuedTask();
      return { ok: true, status: 202, async text() { return JSON.stringify(submission()); } };
    }
    throw new Error("unexpected request " + url);
  };
  return { state, fetchImpl };
}

test("a two-run retry reconciles the original acceptance without creating or executing work", async () => {
  const dir = path.join(process.cwd(), ".scratch/mission-020");
  await mkdir(dir, { recursive: true });
  const { state, fetchImpl } = twoRunHarness();
  const checkWorker = async () => ({ ok: true, workflow: COMPETING_WORKER_WORKFLOW, state: "disabled_manually", activeRuns: 0 });
  const checkCi = async () => ({ ok: true, evidence: { commitSha: SHA, runId: 1, workflow: ".github/workflows/build.yml" } });

  // Run 1: an empty preflight, one mission and one queued task.
  const firstPreflight = await preflight(env({ GITHUB_TOKEN: "github-test" }), { fetchImpl, checkWorker, checkCi });
  assert.equal(firstPreflight.ok, true);
  assert.equal(firstPreflight.report.queue.count, 0);
  const firstSubmit = await submit(env({ GITHUB_TOKEN: "github-test" }), { fetchImpl, checkWorker });
  assert.equal(firstSubmit.ok, true);
  assert.equal(firstSubmit.report.newTaskCount, 1);

  // The worker completes the task, then run 1 stops before the final verification step.
  state.task = terminalTask();
  assert.equal(state.missionCount, 1);
  assert.equal(state.taskCount, 1);

  // Run 2: a fresh preflight sees the completed task for this commit and refuses before any write,
  // so a second mission cannot be created even if the missions token rotated.
  const secondPreflight = await preflight(env({ GITHUB_TOKEN: "github-test" }), { fetchImpl, checkWorker, checkCi });
  assert.equal(secondPreflight.ok, false);
  assert.equal(secondPreflight.code, "existing_acceptance_found");
  assert.equal(secondPreflight.taskId, "tsk_020");
  assert.equal(secondPreflight.state, "completed");
  assert.equal(state.posts, 1, "the retry must not reach the write");
  assert.equal(state.missionCount, 1, "no second mission");
  assert.equal(state.taskCount, 1, "no second task");

  // Run 1's evidence stays intact; a refused preflight never overwrites it.
  const keptRecord = JSON.parse(await readFile(path.join(dir, "submission.json"), "utf8"));
  assert.equal(keptRecord.duplicate, undefined);
  assert.equal(keptRecord.newTaskCount, 1, "run 1's evidence survives the refused retry");
  assert.deepEqual(keptRecord.preflightTaskIds, []);

  // A third retry is refused the same way.
  const thirdPreflight = await preflight(env({ GITHUB_TOKEN: "github-test" }), { fetchImpl, checkWorker, checkCi });
  assert.equal(thirdPreflight.code, "existing_acceptance_found");
  const thirdRecord = JSON.parse(await readFile(path.join(dir, "submission.json"), "utf8"));
  assert.equal(thirdRecord.newTaskCount, 1);
  assert.equal(state.missionCount, 1);
  assert.equal(state.taskCount, 1);

  // Reconciliation must prove the acceptance from the mission-linked row, not from the retry snapshot
  // that already contains the completed task.
  const sideEffects = [];
  const guardedFetch = async (url, init = {}) => {
    const parsed = new URL(url);
    if (init.method && init.method !== "GET") sideEffects.push(parsed.pathname);
    return fetchImpl(url, init);
  };
  const result = await reconcile(env({ WORKER_ID: "" }), { fetchImpl: guardedFetch });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.lifecycle.outcome.state, "PASS");
  assert.equal(result.lifecycle.proof.source, "mission_record_and_task_row");
  assert.equal(result.lifecycle.proof.retryPreflightUsedAsProof, false);
  assert.equal(result.lifecycle.proof.missionPlanTasks, 1);
  assert.equal(result.lifecycle.proof.deliveryRowMissionId, "mis_020");
  assert.equal(result.lifecycle.proof.missionTaskStatus, "completed");
  assert.equal(result.lifecycle.retryEvidence, null, "no replay record was needed");
  assert.equal(result.lifecycle.submission.duplicate, false);
  assert.equal(result.lifecycle.queueAfter.acceptanceTaskInQueue, true);
  assert.equal(result.lifecycle.task.evidence.commitSha, SHA);
  assert.equal(result.lifecycle.mission.status, "completed");
  assert.equal(result.lifecycle.mission.verified, true);
  assert.deepEqual(sideEffects, [], "reconciliation must not write, claim or execute");
  assert.equal(state.missionCount, 1);
  assert.equal(state.taskCount, 1);
  assert.equal(state.posts, 1, "only the first run ever wrote");
});

test("a retry with a rotated missions token is refused before a second mission exists", async () => {
  const dir = path.join(process.cwd(), ".scratch/mission-020");
  await mkdir(dir, { recursive: true });
  const { state, fetchImpl } = twoRunHarness();
  const checkWorker = async () => ({ ok: true, workflow: COMPETING_WORKER_WORKFLOW, state: "disabled_manually", activeRuns: 0 });
  const checkCi = async () => ({ ok: true, evidence: { commitSha: SHA, runId: 1, workflow: ".github/workflows/build.yml" } });

  const firstPreflight = await preflight(env({ GITHUB_TOKEN: "github-test" }), { fetchImpl, checkWorker, checkCi });
  assert.equal(firstPreflight.ok, true);
  const first = await submit(env({ GITHUB_TOKEN: "github-test" }), { fetchImpl, checkWorker });
  assert.equal(first.ok, true);
  state.task = terminalTask();

  // A fresh runner has no local file, and the rotated token would make the gateway derive a different
  // mission key. Only the ci.status task scan can stop a second mission here.
  await rm(path.join(dir, "submission.json"), { force: true });
  const rotated = env({
    GITHUB_TOKEN: "github-test",
    HABITAT_STAGING_MISSIONS_TOKEN: "axg_rotated_" + "r".repeat(32)
  });
  const retry = await preflight(rotated, { fetchImpl, checkWorker, checkCi });
  assert.equal(retry.ok, false);
  assert.equal(retry.code, "existing_acceptance_found");
  assert.equal(retry.missionId, "mis_020");
  assert.equal(retry.taskId, "tsk_020");
  assert.equal(retry.state, "completed");
  assert.equal(retry.source, "preflight");
  assert.equal(state.posts, 1, "the rotated token must never reach the write");
  assert.equal(state.missionCount, 1, "no second mission");
  assert.equal(state.taskCount, 1, "no second task");

  // The seed names the prior mission and task, so an owner can reconcile from a fresh runner.
  const seed = JSON.parse(await readFile(path.join(dir, "submission.json"), "utf8"));
  assert.equal(seed.duplicate, true);
  assert.equal(seed.missionId, "mis_020");
  assert.equal(seed.taskId, "tsk_020");
  assert.equal(seed.original, null, "a fresh runner has no original to invent");
  assert.ok(seed.retry.preflightTaskIds.includes("tsk_020"), "the retry snapshot is recorded");

  // A direct --submit with the rotated token is fenced at the write too, not only in preflight.
  const direct = await submit(rotated, { fetchImpl, checkWorker });
  assert.equal(direct.code, "existing_acceptance_found");
  assert.equal(direct.source, "submit_fence");
  assert.equal(state.posts, 1, "the direct submit must not write either");

  const result = await reconcile(rotated, { fetchImpl });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.lifecycle.outcome.state, "PASS");
  assert.equal(result.lifecycle.proof.retryPreflightUsedAsProof, false);
  assert.equal(result.lifecycle.retryEvidence.original, null);
  assert.equal(state.missionCount, 1);
});

test("a failed submission preserves the first run's evidence and a later replay keeps it", async () => {
  const dir = path.join(process.cwd(), ".scratch/mission-020");
  await mkdir(dir, { recursive: true });
  const { state, fetchImpl } = twoRunHarness();
  const checkWorker = async () => ({ ok: true, workflow: COMPETING_WORKER_WORKFLOW, state: "disabled_manually", activeRuns: 0 });
  const checkCi = async () => ({ ok: true, evidence: { commitSha: SHA, runId: 1, workflow: ".github/workflows/build.yml" } });
  const submissionFile = path.join(dir, "submission.json");

  // Run 1 submits and writes its local evidence.
  const firstPreflight = await preflight(env({ GITHUB_TOKEN: "github-test" }), { fetchImpl, checkWorker, checkCi });
  assert.equal(firstPreflight.ok, true);
  const first = await submit(env({ GITHUB_TOKEN: "github-test" }), { fetchImpl, checkWorker });
  assert.equal(first.ok, true);
  state.task = terminalTask();

  // Staging is briefly unreachable when the second run submits, so the POST fails after run 1's
  // evidence is already on disk. The list gap forces the failed POST path; otherwise the write-path
  // fence would refuse before the request.
  state.hideFromList = true;
  const failPost = async (url, init = {}) => {
    if (new URL(url).pathname === "/ax/v1/chatgpt/missions") throw new Error("connection reset");
    return fetchImpl(url, init);
  };
  const failed = await submit(env({ GITHUB_TOKEN: "github-test" }), { fetchImpl: failPost, checkWorker });
  assert.equal(failed.ok, false);
  const afterFailure = JSON.parse(await readFile(submissionFile, "utf8"));
  assert.equal(afterFailure.attempt.failed, true);
  assert.equal(afterFailure.original.newTaskCount, 1, "the failed submit keeps run 1's evidence");

  // A second failure must not replace the preserved record with an empty one.
  const failedAgain = await submit(env({ GITHUB_TOKEN: "github-test" }), { fetchImpl: failPost, checkWorker });
  assert.equal(failedAgain.ok, false);
  const afterSecondFailure = JSON.parse(await readFile(submissionFile, "utf8"));
  assert.equal(afterSecondFailure.original.newTaskCount, 1, "a second failure keeps run 1's evidence");
  assert.deepEqual(afterSecondFailure.original.preflightTaskIds, []);

  // The next run reaches the write-path fence. It finds the completed task for this commit and
  // upgrades the failed record in place instead of posting: the mission and task come back from the
  // service, and run 1's original evidence is carried.
  state.hideFromList = false;
  const retry = await submit(env({ GITHUB_TOKEN: "github-test" }), { fetchImpl, checkWorker });
  assert.equal(retry.code, "existing_acceptance_found");
  assert.equal(retry.source, "submit_fence");
  assert.equal(state.posts, 1, "neither failed attempt reached the write");
  const record = JSON.parse(await readFile(submissionFile, "utf8"));
  assert.equal(record.duplicate, true);
  assert.equal(record.missionId, "mis_020");
  assert.equal(record.taskId, "tsk_020");
  assert.equal(record.original.newTaskCount, 1, "the retry after failures keeps run 1's evidence");
  assert.deepEqual(record.original.preflightTaskIds, []);
  assert.ok(Array.isArray(record.retry.preflightTaskIds), "the retry snapshot is kept separate");
  assert.equal(state.missionCount, 1);
  assert.equal(state.taskCount, 1);

  // The preserved evidence must not weaken reconciliation: it still proves the acceptance from the
  // mission and the delivery row, and never uses the retry snapshot as proof.
  const result = await reconcile(env({ WORKER_ID: "" }), { fetchImpl });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.lifecycle.outcome.state, "PASS");
  assert.equal(result.lifecycle.retryEvidence.original.newTaskCount, 1);
  assert.equal(result.lifecycle.proof.retryPreflightUsedAsProof, false);

  // A failed record whose original names another mission, or no mission, is never relabelled.
  for (const original of [
    { missionId: "mis_other", taskId: "tsk_other", newTaskCount: 1 },
    { taskId: "tsk_unknown", newTaskCount: 9 }
  ]) {
    await writeFile(submissionFile, JSON.stringify({
      at: "2026-12-11T12:01:00.000Z", status: 0, attempt: { failed: true }, original
    }));
    const refused = await submit(env({ GITHUB_TOKEN: "github-test" }), { fetchImpl, checkWorker });
    assert.equal(refused.code, "existing_acceptance_found");
    const upgraded = JSON.parse(await readFile(submissionFile, "utf8"));
    assert.equal(upgraded.duplicate, true);
    assert.equal(upgraded.missionId, "mis_020");
    assert.equal(upgraded.taskId, "tsk_020");
    assert.equal(upgraded.original, null, "an unnamed or foreign original is dropped");
  }
});

test("a service list gap falls back to the idempotent replay without a second mission", async () => {
  const dir = path.join(process.cwd(), ".scratch/mission-020");
  await mkdir(dir, { recursive: true });
  const { state, fetchImpl } = twoRunHarness();
  const checkWorker = async () => ({ ok: true, workflow: COMPETING_WORKER_WORKFLOW, state: "disabled_manually", activeRuns: 0 });
  const checkCi = async () => ({ ok: true, evidence: { commitSha: SHA, runId: 1, workflow: ".github/workflows/build.yml" } });

  await preflight(env({ GITHUB_TOKEN: "github-test" }), { fetchImpl, checkWorker, checkCi });
  const first = await submit(env({ GITHUB_TOKEN: "github-test" }), { fetchImpl, checkWorker });
  assert.equal(first.ok, true);
  state.task = terminalTask();
  // If the list omits the task, the commit-derived key must still replay the same mission.
  state.hideFromList = true;
  const replay = await submit(env({ GITHUB_TOKEN: "github-test" }), { fetchImpl, checkWorker });
  assert.equal(replay.code, "existing_acceptance_found");
  const record = JSON.parse(await readFile(path.join(dir, "submission.json"), "utf8"));
  assert.equal(record.duplicate, true);
  assert.equal(record.original.newTaskCount, 1, "the replay keeps run 1's evidence");
  assert.deepEqual(record.retry.preflightTaskIds, []);
  assert.equal(state.posts, 2, "the replay is the only write attempt after run 1");
  assert.equal(state.missionCount, 1);
  assert.equal(state.taskCount, 1);
});

test("a standalone ci.status task for the commit does not block the acceptance", async () => {
  const dir = path.join(process.cwd(), ".scratch/mission-020");
  await mkdir(dir, { recursive: true });
  const { state, fetchImpl } = twoRunHarness();
  state.task = terminalTask({ delivery_id: "tsk_standalone", mission_id: null });
  const checkWorker = async () => ({ ok: true, workflow: COMPETING_WORKER_WORKFLOW, state: "disabled_manually", activeRuns: 0 });
  const checkCi = async () => ({ ok: true, evidence: { commitSha: SHA, runId: 1, workflow: ".github/workflows/build.yml" } });
  const pre = await preflight(env({ GITHUB_TOKEN: "github-test" }), { fetchImpl, checkWorker, checkCi });
  assert.equal(pre.ok, true, JSON.stringify(pre));
  const sub = await submit(env({ GITHUB_TOKEN: "github-test" }), { fetchImpl, checkWorker });
  assert.equal(sub.ok, true, JSON.stringify(sub));
  assert.equal(state.missionCount, 1);
});

test("too many ci.status rows fail closed before any task read or write", async () => {
  const tasks = Array.from({ length: 101 }, (_, index) => ({
    delivery_id: "tsk_history_" + index, state: "completed", kind: "ci.status"
  }));
  const calls = [];
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    calls.push(parsed.pathname);
    if (parsed.pathname === "/system/status") {
      return { ok: true, status: 200, async text() { return JSON.stringify(status()); } };
    }
    if (parsed.pathname === "/ax/v1/tasks") {
      const offset = Number(parsed.searchParams.get("offset") || 0);
      return { ok: true, status: 200, async text() { return JSON.stringify({ ok: true, tasks: tasks.slice(offset, offset + 100) }); } };
    }
    throw new Error("must not request " + url);
  };
  const result = await preflight(env(), { fetchImpl, checkWorker: async () => { throw new Error("no worker gate"); } });
  assert.equal(result.ok, false);
  assert.equal(result.code, "acceptance_history_too_large");
  assert.equal(result.count, 101);
  assert.equal(result.max, 100);
  assert.equal(calls.some((pathname) => pathname.startsWith("/ax/v1/tasks/")), false);
});

test("reconciliation fails closed on an incomplete, wrongly linked or unreadable previous run", async () => {
  await writeReplayFixture();
  const expectCode = async (options, code) => {
    const result = await reconcile(env({ WORKER_ID: "" }), { fetchImpl: reconcileRoutes(options) });
    assert.equal(result.ok, false, code);
    assert.equal(result.code, code, JSON.stringify(result));
  };

  // A queued original task never completed.
  await expectCode({ task: queuedTask(), tasks: [queuedTask()] }, "task_not_completed");
  // A failed original task is terminal but not an acceptance.
  await expectCode({ task: terminalTask({ state: "failed" }), tasks: [terminalTask({ state: "failed" })] }, "task_not_completed");
  // More than one task attached to the mission, or the mission's own task not completed.
  await expectCode({ mission: missionBody({ tasks: [{ id: "delivery", external: true }, { id: "t2", external: true }] }) }, "mission_task_count_invalid");
  await expectCode({ mission: missionBody({ tasks: [{ id: "delivery", external: true, status: "running" }] }) }, "mission_task_not_completed");
  // The delivery row belongs to another mission.
  await expectCode({ task: terminalTask({ mission_id: "mis_other" }), tasks: [terminalTask({ mission_id: "mis_other" })] }, "task_mission_mismatch");
  // The acceptance task's own queue row must be terminal when the list returns it.
  await expectCode({ tasks: [terminalTask({ state: "running" })] }, "acceptance_task_not_terminal");
  // Missing verifier evidence, wrong attempt count, wrong directive and wrong verifier commit.
  await expectCode({ task: terminalTask({ evidence: null }) }, "task_evidence_missing");
  await expectCode({ task: terminalTask({ attempts: 2 }) }, "task_attempts_not_one");
  await expectCode({ task: terminalTask({ directive: "/habitat-task ci.status " + "b".repeat(40) }) }, "task_commit_mismatch");
  await expectCode({ task: terminalTask({ evidence: { ...terminalTask().evidence, commitSha: "b".repeat(40) } }) }, "verifier_commit_mismatch");
  // Mission or task read-back unavailable, and staging moved.
  await expectCode({ missionStatus: 503 }, "mission_read_unavailable");
  await expectCode({ taskStatus: 503 }, "task_read_unavailable");
  await expectCode({ statusBody: status({ commit: "b".repeat(40) }) }, "deployed_commit_mismatch");
  // Other active work is never allowed next to a reconciled acceptance.
  await expectCode({ tasks: [terminalTask(), { delivery_id: "tsk_active_020", mission_id: "mis_other", state: "queued" }] }, "other_active_work_present");
});

test("reconciliation fails closed when the local submission evidence is missing or corrupt", async () => {
  const dir = path.join(process.cwd(), ".scratch/mission-020");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "submission.json");
  let calls = 0;
  const fetchImpl = async () => { calls += 1; throw new Error("no request is allowed"); };

  await rm(file, { force: true });
  const missing = await reconcile(env({ WORKER_ID: "" }), { fetchImpl });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "submission_evidence_missing_or_corrupt");

  await writeFile(file, "{not json");
  const corrupt = await reconcile(env({ WORKER_ID: "" }), { fetchImpl });
  assert.equal(corrupt.ok, false);
  assert.equal(corrupt.code, "submission_evidence_missing_or_corrupt");

  await writeFile(file, JSON.stringify({ duplicate: true, commit: SHA, idempotencyKey: acceptanceKeyFor(SHA) }));
  const noIdentity = await reconcile(env({ WORKER_ID: "" }), { fetchImpl });
  assert.equal(noIdentity.code, "submission_identity_missing");

  await writeFile(file, JSON.stringify({ missionId: "mis_020", taskId: "tsk_020", commit: "b".repeat(40), idempotencyKey: acceptanceKeyFor(SHA) }));
  const wrongCommit = await reconcile(env({ WORKER_ID: "" }), { fetchImpl });
  assert.equal(wrongCommit.code, "submission_commit_mismatch");

  await writeFile(file, JSON.stringify({ missionId: "mis_020", taskId: "tsk_020", commit: SHA, idempotencyKey: acceptanceKeyFor("b".repeat(40)) }));
  const wrongKey = await reconcile(env({ WORKER_ID: "" }), { fetchImpl });
  assert.equal(wrongKey.code, "submission_key_mismatch");
  assert.equal(calls, 0, "no request without usable local evidence");
});
