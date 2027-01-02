import test from "node:test";
import assert from "node:assert/strict";
import {
  runRemoteWorker, parseWorkerDirective, workerExitCode, acceptanceSelfRun, ACCEPTANCE_WORKFLOW_PATH
} from "../scripts/habitat-worker.mjs";

const BASE = "https://habitat-staging-e3ie.onrender.com";
const TOKEN = "axg_worker_" + "x".repeat(32);
const REPO = "kushxwookiex420/Habitat";
const SHA = "a".repeat(40);

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return body; }
  };
}

function harness({ directive = "ci.status " + SHA, runs = [{ id: 1, name: "Build", path: ".github/workflows/test_runner.yml", head_sha: SHA, status: "completed", conclusion: "success" }], claimStatus = 200 } = {}) {
  const calls = [];
  let state = "queued";
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    const parsed = new URL(url);
    if (parsed.origin === BASE) {
      if (parsed.pathname.endsWith("/tasks/claim-next")) {
        return claimStatus === 200 ? (state = "acknowledged", response(200, { ok: true, taskId: "task-1", state: "acknowledged" })) : response(claimStatus, { error: "no_claimable_task" });
      }
      if (parsed.pathname === "/ax/v1/tasks/task-1" && init.method === "GET") {
        return response(200, { ok: true, task: { delivery_id: "task-1", directive, state } });
      }
      if (parsed.pathname === "/ax/v1/tasks/task-1/start" && init.method === "POST") {
        if (state !== "acknowledged") return response(409, { error: "task_not_startable" });
        state = "running";
        return response(200, { ok: true, state });
      }
      if (parsed.pathname.endsWith("/progress")) {
        state = calls.at(-1).body.blocked ? "blocked" : "running";
        return response(202, { ok: true, state });
      }
      if (parsed.pathname.endsWith("/complete")) {
        state = calls.at(-1).body.outcome;
        return response(200, { ok: true, state });
      }
    }
    if (parsed.hostname === "api.github.com") {
      return response(200, { workflow_runs: runs });
    }
    throw new Error("unexpected request " + url);
  };
  return { calls, fetchImpl, get state() { return state; } };
}

test("missing and malformed base URLs are refused before any request", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return response(200, {}); };
  const missing = await runRemoteWorker({ baseUrl: "", token: TOKEN, repo: REPO, fetchImpl });
  assert.equal(missing.code, "worker_configuration_incomplete");

  for (const baseUrl of ["not-a-url", "ftp://habitat-staging-e3ie.onrender.com", "http://habitat-staging-e3ie.onrender.com"]) {
    const result = await runRemoteWorker({ baseUrl, token: TOKEN, repo: REPO, fetchImpl });
    assert.equal(result.code, "worker_base_url_invalid", baseUrl);
  }
  assert.equal(calls, 0);
});

test("production, lookalike and non-staging hosts are refused before any request", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return response(200, {}); };
  for (const baseUrl of [
    "https://habitat.example.com",
    "https://habitat-staging-e3ie.onrender.com.evil.test",
    "https://habitat-staging-e3ie.onrender.com@evil.test",
    "https://not-staging.example.test"
  ]) {
    const result = await runRemoteWorker({ baseUrl, token: TOKEN, repo: REPO, fetchImpl });
    assert.equal(result.ok, false, baseUrl);
    assert.equal(result.code, "worker_host_not_staging", baseUrl);
  }
  assert.equal(calls, 0, "no request may carry the token to another host");
});

test("an expected task is claimed through the atomic by-id operation, never claim-next", async () => {
  let state = "queued";
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    calls.push({ host: parsed.hostname, path: parsed.pathname, method: init.method, headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : null });
    if (parsed.pathname === "/ax/v1/tasks/task-1/claim-expected") {
      state = "acknowledged";
      return response(200, { ok: true, taskId: "task-1", state });
    }
    if (parsed.pathname === "/ax/v1/tasks/task-1" && init.method === "GET") {
      return response(200, { ok: true, task: { delivery_id: "task-1", directive: "/habitat-task ci.status " + SHA, state } });
    }
    if (parsed.pathname.endsWith("/start")) {
      state = "running";
      return response(200, { ok: true, state });
    }
    if (parsed.pathname.endsWith("/progress")) return response(202, { ok: true, state });
    if (parsed.pathname.endsWith("/complete")) {
      state = "completed";
      return response(200, { ok: true, state });
    }
    if (parsed.hostname === "api.github.com") {
      return response(200, { workflow_runs: [{ name: "Build", head_sha: SHA, status: "completed", conclusion: "success" }] });
    }
    throw new Error("unexpected request " + url);
  };
  const result = await runRemoteWorker({
    baseUrl: BASE, token: TOKEN, githubToken: "github-ci-token", repo: REPO, expectedTaskId: "task-1", fetchImpl
  });
  assert.equal(result.ok, true);
  assert.equal(result.taskId, "task-1");
  assert.equal(calls.some((call) => call.path.endsWith("/claim-next")), false);
  assert.equal(calls.filter((call) => call.path.endsWith("/claim-expected")).length, 1);
  const github = calls.find((call) => call.host === "api.github.com");
  assert.equal(github.headers.authorization, "Bearer github-ci-token");
  for (const call of calls.filter((item) => item.host !== "api.github.com")) {
    assert.notEqual(call.headers.authorization, "Bearer github-ci-token", "the GitHub token must not reach the gateway");
  }
});

test("an unavailable expected task is refused without trying another claim path", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push(new URL(url).pathname);
    return response(404, { error: "task_not_found" });
  };
  const result = await runRemoteWorker({ baseUrl: BASE, token: TOKEN, repo: REPO, expectedTaskId: "missing", fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.code, "task_not_found");
  assert.equal(calls.some((path) => path.endsWith("/claim-next")), false);
  assert.equal(calls.some((path) => path.endsWith("/start") || path.endsWith("/complete")), false);
});

test("the pin is unconditional: no extra argument is needed to reject another host", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return response(200, {}); };
  for (const baseUrl of [
    "https://habitat.example.com",
    "https://habitat-staging-e3ie.onrender.com.evil.test",
    "https://not-staging.example.test"
  ]) {
    const result = await runRemoteWorker({ baseUrl, token: TOKEN, repo: REPO, fetchImpl });
    assert.equal(result.ok, false, baseUrl);
    assert.equal(result.code, "worker_host_not_staging", baseUrl);
  }
  assert.equal(calls, 0);
});

test("the pinned host with a trailing slash is accepted", async () => {
  let calls = 0;
  const result = await runRemoteWorker({
    baseUrl: "https://habitat-staging-e3ie.onrender.com/",
    token: TOKEN,
    repo: REPO,
    fetchImpl: async () => { calls += 1; return response(404, { error: "no_task" }); }
  });
  assert.equal(result.status, "idle");
  assert.equal(calls, 1);
});

test("worker exit is an allowlist: only completed, idle and blocked can be green", () => {
  assert.equal(workerExitCode({ ok: true, status: "completed" }), 0);
  assert.equal(workerExitCode({ ok: true, status: "idle" }), 0);
  assert.equal(workerExitCode({ ok: false, status: "blocked" }), 0, "waiting for another cycle is not a failure");

  assert.equal(workerExitCode({ ok: true, status: "failed" }), 1, "failed work must not look green even if ok is true");
  assert.equal(workerExitCode({ ok: false, status: "failed" }), 1);
  assert.equal(workerExitCode({ ok: true, status: "unknown" }), 1, "an unknown status is not success");
  assert.equal(workerExitCode({ ok: false, status: "completed" }), 1, "completed without ok is not success");
  assert.equal(workerExitCode({ ok: false, status: "acknowledged", code: "task_start_failed" }), 1);
  assert.equal(workerExitCode({ ok: true }), 1, "a missing status is not success");
  assert.equal(workerExitCode({ status: "completed" }), 1, "a missing ok is not success");
  assert.equal(workerExitCode({ ok: true, status: 42 }), 1, "a malformed status is not success");
  assert.equal(workerExitCode(null), 1);
  assert.equal(workerExitCode(undefined), 1);
  assert.equal(workerExitCode("completed"), 1);
});

test("directive parser treats everything after the kind as data", () => {
  assert.deepEqual(parseWorkerDirective("/habitat-task ci.status " + SHA), { kind: "ci.status", args: SHA });
});

test("remote worker reads claimed task, records progress, completes with outcome, and verifies read-back", async () => {
  const h = harness();
  const result = await runRemoteWorker({ baseUrl: BASE, token: TOKEN, repo: REPO, fetchImpl: h.fetchImpl, nonce: () => "nonce", now: () => "2026-12-09T12:00:00.000Z" });
  assert.equal(result.ok, true);
  assert.equal(result.status, "completed");
  assert.equal(result.readBack, true);
  assert.equal(h.state, "completed");
  const taskRead = h.calls.find(call => call.url.endsWith("/ax/v1/tasks/task-1") && call.init.method === "GET");
  assert.ok(taskRead);
  const ackRead = h.calls.findIndex(call => call.url.endsWith("/ax/v1/tasks/task-1") && call.init.method === "GET");
  const start = h.calls.findIndex(call => call.url.endsWith("/ax/v1/tasks/task-1/start"));
  const runningRead = h.calls.findIndex((call, index) => index > start && call.url.endsWith("/ax/v1/tasks/task-1") && call.init.method === "GET");
  const progressStart = h.calls.findIndex(call => call.url.endsWith("/progress"));
  assert.ok(ackRead >= 0 && start > ackRead && runningRead > start && progressStart > runningRead,
    "worker must read acknowledged, start, read running, then execute");
  const completion = h.calls.find(call => call.url.endsWith("/complete"));
  assert.equal(completion.body.outcome, "completed");
  assert.equal(Object.hasOwn(completion.body, "state"), false);
  assert.equal(h.calls.at(-1).init.method, "GET");
});

test("failed CI is persisted as failed, never completed", async () => {
  const h = harness({ runs: [{ name: "Build", head_sha: SHA, status: "completed", conclusion: "failure" }] });
  const result = await runRemoteWorker({ baseUrl: BASE, token: TOKEN, repo: REPO, fetchImpl: h.fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.status, "failed");
  assert.equal(h.state, "failed");
  assert.equal(h.calls.find(call => call.url.endsWith("/complete")).body.outcome, "failed");
});

test("pending CI is parked as blocked and is not reported completed", async () => {
  const h = harness({ runs: [{ name: "Build", head_sha: SHA, status: "in_progress", conclusion: null }] });
  const result = await runRemoteWorker({ baseUrl: BASE, token: TOKEN, repo: REPO, fetchImpl: h.fetchImpl });
  assert.equal(result.status, "blocked");
  assert.equal(h.state, "blocked");
  assert.equal(h.calls.some(call => call.url.endsWith("/complete")), false);
});

test("unsupported task kinds are blocked rather than interpreted as commands", async () => {
  const h = harness({ directive: "run.shell rm -rf /" });
  const result = await runRemoteWorker({ baseUrl: BASE, token: TOKEN, repo: REPO, fetchImpl: h.fetchImpl });
  assert.equal(result.status, "blocked");
  assert.equal(h.state, "blocked");
  assert.equal(h.calls.some(call => call.url.includes("api.github.com")), false);
});

test("empty queue is a successful idle tick", async () => {
  const h = harness({ claimStatus: 404 });
  const result = await runRemoteWorker({ baseUrl: BASE, token: TOKEN, repo: REPO, fetchImpl: h.fetchImpl });
  assert.deepEqual(result, { ok: true, status: "idle", code: "no_claimable_task", workerId: "worker-unidentified" });
  assert.equal(h.calls.length, 1);
});

test("the acceptance reads its own run only from the exact acceptance workflow context", () => {
  const runId = "49021006671";
  const ref = "kushxwookiex420/Habitat/" + ACCEPTANCE_WORKFLOW_PATH + "@refs/heads/staging/integration";
  assert.deepEqual(acceptanceSelfRun({ GITHUB_RUN_ID: runId, GITHUB_WORKFLOW_REF: ref }), {
    id: runId, workflowPath: ACCEPTANCE_WORKFLOW_PATH, ref
  });
  // Another workflow on the same commit must not get the exclusion, even with a valid run id.
  assert.equal(acceptanceSelfRun({
    GITHUB_RUN_ID: runId,
    GITHUB_WORKFLOW_REF: "kushxwookiex420/Habitat/.github/workflows/habitat-task-worker.yml@refs/heads/main"
  }), null);
  assert.equal(acceptanceSelfRun({ GITHUB_RUN_ID: runId }), null, "a missing workflow ref is not a context");
  assert.equal(acceptanceSelfRun({ GITHUB_WORKFLOW_REF: ref }), null, "a missing run id is not a context");
  assert.equal(acceptanceSelfRun({ GITHUB_RUN_ID: "run-1", GITHUB_WORKFLOW_REF: ref }), null, "a non-numeric id is refused");
  assert.equal(acceptanceSelfRun({ GITHUB_RUN_ID: "0", GITHUB_WORKFLOW_REF: ref }), null);
  assert.equal(acceptanceSelfRun({ GITHUB_RUN_ID: runId, GITHUB_WORKFLOW_REF: "x/staging-one-task-acceptance.yml.evil@refs/heads/main" }), null);
});

test("the current acceptance run is excluded from its own pending check", async () => {
  const h = harness({ runs: [
    { id: 49021006671, name: "One bounded staging task", path: ACCEPTANCE_WORKFLOW_PATH, head_sha: SHA, status: "in_progress", conclusion: null },
    { id: 49019864562, name: "Habitat Build Test", path: ".github/workflows/test_runner.yml", head_sha: SHA, status: "completed", conclusion: "success" }
  ] });
  const result = await runRemoteWorker({
    baseUrl: BASE, token: TOKEN, repo: REPO, workerId: "worker-083", fetchImpl: h.fetchImpl,
    selfRun: { id: "49021006671", workflowPath: ACCEPTANCE_WORKFLOW_PATH }
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, "completed");
  assert.equal(result.workerId, "worker-083");
  assert.equal(result.excludedSelfRunId, "49021006671");
  assert.equal(h.state, "completed");
  const evidence = h.calls.find((call) => call.url.endsWith("/complete")).body.evidence;
  assert.ok(evidence.includes("Habitat Build Test=success"), evidence);
  assert.ok(evidence.includes("One bounded staging task") === false, "the acceptance run is not evidence");
});

test("an independent pending check still blocks after the self run is excluded", async () => {
  const h = harness({ runs: [
    { id: 49021006671, path: ACCEPTANCE_WORKFLOW_PATH, head_sha: SHA, status: "in_progress", conclusion: null },
    { id: 7, name: "Habitat Build Test", path: ".github/workflows/test_runner.yml", head_sha: SHA, status: "queued", conclusion: null }
  ] });
  const result = await runRemoteWorker({
    baseUrl: BASE, token: TOKEN, repo: REPO, workerId: "worker-083", fetchImpl: h.fetchImpl,
    selfRun: { id: "49021006671", workflowPath: ACCEPTANCE_WORKFLOW_PATH }
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, "blocked");
  assert.equal(result.code, "workflow_runs_pending");
  assert.equal(result.workerId, "worker-083");
  assert.equal(h.state, "blocked");
  assert.equal(h.calls.some((call) => call.url.endsWith("/complete")), false);
  const waiting = h.calls.filter((call) => call.url.endsWith("/progress") && call.body.blocked === true);
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].body.note, "ci.status waiting: 1 workflow run(s) are not complete", "only the independent run is counted");
});

test("an independent failed or cancelled check is never treated as success", async () => {
  for (const conclusion of ["failure", "cancelled", "timed_out", null]) {
    const h = harness({ runs: [
      { id: 49021006671, path: ACCEPTANCE_WORKFLOW_PATH, head_sha: SHA, status: "in_progress", conclusion: null },
      { id: 8, name: "Habitat Build Test", path: ".github/workflows/test_runner.yml", head_sha: SHA, status: "completed", conclusion }
    ] });
    const result = await runRemoteWorker({
      baseUrl: BASE, token: TOKEN, repo: REPO, workerId: "worker-083", fetchImpl: h.fetchImpl,
      selfRun: { id: "49021006671", workflowPath: ACCEPTANCE_WORKFLOW_PATH }
    });
    assert.equal(result.ok, false, String(conclusion));
    assert.equal(result.status, "failed", String(conclusion));
    assert.equal(result.workerId, "worker-083", String(conclusion));
    assert.equal(h.state, "failed", String(conclusion));
  }
});

test("the acceptance run alone is not enough independent evidence", async () => {
  const h = harness({ runs: [
    { id: 49021006671, path: ACCEPTANCE_WORKFLOW_PATH, head_sha: SHA, status: "in_progress", conclusion: null }
  ] });
  const result = await runRemoteWorker({
    baseUrl: BASE, token: TOKEN, repo: REPO, workerId: "worker-083", fetchImpl: h.fetchImpl,
    selfRun: { id: "49021006671", workflowPath: ACCEPTANCE_WORKFLOW_PATH }
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, "failed");
  assert.equal(result.code, "no_workflow_runs");
  assert.equal(h.state, "failed");
});

test("a self run id is not excluded when it is not the acceptance workflow", async () => {
  const h = harness({ runs: [
    { id: 49021006671, name: "Acceptance-shaped", path: ".github/workflows/other.yml", head_sha: SHA, status: "in_progress", conclusion: null }
  ] });
  const result = await runRemoteWorker({
    baseUrl: BASE, token: TOKEN, repo: REPO, workerId: "worker-083", fetchImpl: h.fetchImpl,
    selfRun: { id: "49021006671", workflowPath: ACCEPTANCE_WORKFLOW_PATH }
  });
  assert.equal(result.status, "blocked", "the mismatch keeps the run in the pending set");
  assert.equal(result.excludedSelfRunId, null);
});

test("a self run id that is absent from the list excludes nothing", async () => {
  const h = harness({ runs: [
    { id: 9, name: "Habitat Build Test", path: ".github/workflows/test_runner.yml", head_sha: SHA, status: "in_progress", conclusion: null }
  ] });
  const result = await runRemoteWorker({
    baseUrl: BASE, token: TOKEN, repo: REPO, workerId: "worker-083", fetchImpl: h.fetchImpl,
    selfRun: { id: "49021006671", workflowPath: ACCEPTANCE_WORKFLOW_PATH }
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.excludedSelfRunId, null);
});

test("identity is present on blocked and failed outcomes", async () => {
  const blocked = harness({ runs: [{ id: 1, path: ".github/workflows/test_runner.yml", head_sha: SHA, status: "in_progress", conclusion: null }] });
  const blockedResult = await runRemoteWorker({ baseUrl: BASE, token: TOKEN, repo: REPO, workerId: "worker-identity", fetchImpl: blocked.fetchImpl });
  assert.equal(blockedResult.status, "blocked");
  assert.equal(blockedResult.ok, false);
  assert.equal(blockedResult.workerId, "worker-identity");

  const failed = harness({ runs: [{ id: 1, path: ".github/workflows/test_runner.yml", head_sha: SHA, status: "completed", conclusion: "failure" }] });
  const failedResult = await runRemoteWorker({ baseUrl: BASE, token: TOKEN, repo: REPO, workerId: "worker-identity", fetchImpl: failed.fetchImpl });
  assert.equal(failedResult.status, "failed");
  assert.equal(failedResult.ok, false);
  assert.equal(failedResult.workerId, "worker-identity");
});

test("an interrupted or uncertain GitHub read is a failed running outcome, not success", async () => {
  const h = harness();
  const fetchImpl = async (url, init) => {
    if (new URL(url).hostname === "api.github.com") throw new Error("socket hang up");
    return h.fetchImpl(url, init);
  };
  const result = await runRemoteWorker({ baseUrl: BASE, token: TOKEN, repo: REPO, workerId: "worker-identity", fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.status, "running");
  assert.equal(result.code, "worker_execution_failed");
  assert.equal(result.workerId, "worker-identity");
  assert.equal(workerExitCode(result), 1);
  assert.equal(h.state, "running", "an uncertain task stays running; it is never completed");
});

test("invalid configuration fails before network access", async () => {
  let called = false;
  const fetchImpl = async () => { called = true; throw new Error("must not call"); };
  const result = await runRemoteWorker({ baseUrl: "http://staging.example.test", token: TOKEN, repo: REPO, fetchImpl });
  assert.equal(result.code, "worker_base_url_invalid");
  assert.equal(called, false);
});
