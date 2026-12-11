import test from "node:test";
import assert from "node:assert/strict";
import { alertWorkerFailure } from "../scripts/worker-alert.mjs";

const BASE = {
  repo: "kushxwookiex420/Habitat",
  runId: "123456789",
  runUrl: "https://github.com/kushxwookiex420/Habitat/actions/runs/123456789",
  workflow: "Habitat task worker",
  commit: "a".repeat(40),
  category: "worker_run_failed",
  token: "test-token"
};

function reply(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

test("a failed run opens one issue with run evidence and no task content", async () => {
  const calls = [];
  const result = await alertWorkerFailure({
    ...BASE,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (url.includes("/issues?state=all")) return reply(200, []);
      return reply(201, { number: 77 });
    }
  });
  assert.equal(result.ok, true);
  assert.equal(result.created, true);
  assert.equal(result.issue, 77);
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /\/repos\/kushxwookiex420\/Habitat\/issues\?state=all&per_page=100/);
  assert.doesNotMatch(calls[0].url, /search\/issues/, "the index-delayed search endpoint is not used");
  const payload = JSON.parse(calls[1].init.body);
  assert.equal(payload.title, "[worker] run 123456789 failed");
  assert.match(payload.body, /Run URL: https:\/\/github\.com\/kushxwookiex420\/Habitat\/actions\/runs\/123456789/);
  assert.match(payload.body, /Commit: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/);
  assert.match(payload.body, /Failure category: worker_run_failed/);
  assert.doesNotMatch(payload.body, /token|authorization/i);
});

test("a retried notification reuses the issue opened for the same run", async () => {
  const calls = [];
  const result = await alertWorkerFailure({
    ...BASE,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return reply(200, [
        { number: 12, title: "some other issue" },
        { number: 13, title: "[worker] run 123456789 failed", pull_request: { url: "https://api.github.com/repos/x/y/pulls/13" } },
        { number: 77, title: "[worker] run 123456789 failed" }
      ]);
    }
  });
  assert.equal(result.ok, true);
  assert.equal(result.created, false);
  assert.equal(result.issue, 77, "a pull request with the same title is not the alert issue");
  assert.equal(calls.length, 1, "no create call on a retry");
});

test("missing or invalid configuration fails closed before any request", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return reply(200, []); };
  assert.equal((await alertWorkerFailure({ ...BASE, token: "", fetchImpl })).code, "alert_token_missing");
  assert.equal((await alertWorkerFailure({ ...BASE, runId: "not-a-run", fetchImpl })).code, "alert_run_id_invalid");
  assert.equal((await alertWorkerFailure({ ...BASE, repo: "not a repo", fetchImpl })).code, "alert_repository_invalid");
  assert.equal(calls, 0);
});

test("a failed search or create is reported, never a silent green", async () => {
  const searchFailed = await alertWorkerFailure({ ...BASE, fetchImpl: async () => reply(500, {}) });
  assert.equal(searchFailed.ok, false);
  assert.equal(searchFailed.code, "alert_search_failed");

  const createFailed = await alertWorkerFailure({
    ...BASE,
    fetchImpl: async url => url.includes("/issues?state=all") ? reply(200, []) : reply(403, {})
  });
  assert.equal(createFailed.ok, false);
  assert.equal(createFailed.code, "alert_create_failed");
});
