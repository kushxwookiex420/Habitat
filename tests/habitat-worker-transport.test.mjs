import test from "node:test";
import assert from "node:assert/strict";
import { runRemoteWorker, parseWorkerDirective, workerExitCode } from "../scripts/habitat-worker.mjs";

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

function harness({ directive = "ci.status " + SHA, runs = [{ name: "Build", head_sha: SHA, status: "completed", conclusion: "success" }], claimStatus = 200 } = {}) {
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
  assert.deepEqual(result, { ok: true, status: "idle", code: "no_claimable_task" });
  assert.equal(h.calls.length, 1);
});

test("invalid configuration fails before network access", async () => {
  let called = false;
  const fetchImpl = async () => { called = true; throw new Error("must not call"); };
  const result = await runRemoteWorker({ baseUrl: "http://staging.example.test", token: TOKEN, repo: REPO, fetchImpl });
  assert.equal(result.code, "worker_base_url_invalid");
  assert.equal(called, false);
});
