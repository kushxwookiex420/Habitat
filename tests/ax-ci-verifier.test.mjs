import test from "node:test";
import assert from "node:assert/strict";
import { createGithubCiVerifier, DEFAULT_WORKFLOW_ALLOWLIST } from "../ax-ci-verifier.mjs";

const SHA = "a46f6dc27eaf0205e1b36a429613534350ed1432";
const workflow = DEFAULT_WORKFLOW_ALLOWLIST[0];

function fakeFetch({ runs = [], status = 200, body = null, throwError = false } = {}) {
  const calls = [];
  const impl = async (url, options) => {
    calls.push({ url, options });
    if (throwError) throw new Error("network down");
    return {
      ok: status >= 200 && status < 300,
      status,
      async json() {
        if (body !== null) return body;
        return { workflow_runs: runs };
      }
    };
  };
  impl.calls = calls;
  return impl;
}

function run(overrides = {}) {
  return {
    id: 4242,
    head_sha: SHA,
    path: workflow,
    name: "AX PR checks",
    status: "completed",
    conclusion: "success",
    updated_at: "2026-12-10T19:00:00Z",
    ...overrides
  };
}

test("a terminal successful run for the exact commit is accepted with its identity", async () => {
  const fetchImpl = fakeFetch({ runs: [run()] });
  const verify = createGithubCiVerifier({ repository: "kushxwookiex420/Habitat", fetchImpl, now: () => "2026-12-10T20:00:00.000Z" });
  const result = await verify({ commit: SHA });
  assert.equal(result.ok, true);
  assert.deepEqual(result.evidence, {
    repository: "kushxwookiex420/Habitat",
    commitSha: SHA,
    runId: 4242,
    workflow,
    workflowName: "AX PR checks",
    conclusion: "success",
    verifiedAt: "2026-12-10T20:00:00.000Z"
  });
  assert.equal(fetchImpl.calls[0].url.includes("head_sha=" + SHA), true);
  assert.equal(fetchImpl.calls[0].url.includes("kushxwookiex420/Habitat"), true);
});

test("multiple successful runs resolve to the newest one", async () => {
  const fetchImpl = fakeFetch({ runs: [
    run({ id: 1, updated_at: "2026-12-10T18:00:00Z" }),
    run({ id: 9, updated_at: "2026-12-10T19:00:00Z" })
  ] });
  const result = await createGithubCiVerifier({ fetchImpl })({ commit: SHA });
  assert.equal(result.ok, true);
  assert.equal(result.evidence.runId, 9);
});

test("an older success cannot override a newer cancelled or failed run for the same workflow", async () => {
  for (const conclusion of ["failure", "cancelled"]) {
    const fetchImpl = fakeFetch({ runs: [
      run({ id: 1, updated_at: "2026-12-10T18:00:00Z" }),
      run({ id: 2, conclusion, updated_at: "2026-12-10T20:00:00Z" })
    ] });
    const result = await createGithubCiVerifier({ fetchImpl })({ commit: SHA });
    assert.equal(result.code, "ci_run_not_successful");
    assert.equal(result.runId, 2);
  }
});

test("an incomplete run list fails closed instead of using an older pass", async () => {
  const fetchImpl = fakeFetch({ body: { total_count: 150, workflow_runs: [run()] } });
  assert.equal((await createGithubCiVerifier({ fetchImpl })({ commit: SHA })).code, "ci_run_list_incomplete");
});

test("two runs with the same timestamp are ambiguous", async () => {
  const fetchImpl = fakeFetch({ runs: [
    run({ id: 1, updated_at: "2026-12-10T19:00:00Z" }),
    run({ id: 2, updated_at: "2026-12-10T19:00:00Z" })
  ] });
  assert.equal((await createGithubCiVerifier({ fetchImpl })({ commit: SHA })).code, "ci_run_ambiguous");
});

test("a short commit is refused before any request", async () => {
  const fetchImpl = fakeFetch({ runs: [run()] });
  const verify = createGithubCiVerifier({ fetchImpl });
  assert.equal((await verify({ commit: "a46f6dc2" })).code, "ci_commit_not_full");
  assert.equal(fetchImpl.calls.length, 0);
});

test("a run for a different commit is ignored", async () => {
  const fetchImpl = fakeFetch({ runs: [run({ head_sha: "b".repeat(40) })] });
  const verify = createGithubCiVerifier({ fetchImpl });
  assert.equal((await verify({ commit: SHA })).code, "ci_run_missing");
});

test("a workflow outside the allowlist is refused", async () => {
  const fetchImpl = fakeFetch({ runs: [run({ path: ".github/workflows/evil.yml" })] });
  const verify = createGithubCiVerifier({ fetchImpl });
  assert.equal((await verify({ commit: SHA })).code, "ci_workflow_not_allowed");
});

test("queued or in-progress runs are not terminal", async () => {
  for (const status of ["queued", "in_progress"]) {
    const fetchImpl = fakeFetch({ runs: [run({ status, conclusion: null })] });
    const verify = createGithubCiVerifier({ fetchImpl });
    const result = await verify({ commit: SHA });
    assert.equal(result.code, "ci_run_not_terminal");
  }
});

test("failed, cancelled, and skipped runs are refused", async () => {
  for (const conclusion of ["failure", "cancelled", "skipped", "timed_out"]) {
    const fetchImpl = fakeFetch({ runs: [run({ conclusion })] });
    const verify = createGithubCiVerifier({ fetchImpl });
    const result = await verify({ commit: SHA });
    assert.equal(result.code, "ci_run_not_successful");
    assert.equal(result.conclusion, conclusion);
  }
});

test("a failed run that was rerun and passed does not block completion", async () => {
  const fetchImpl = fakeFetch({ runs: [
    run({ id: 1, conclusion: "failure", updated_at: "2026-12-10T18:00:00Z" }),
    run({ id: 2, conclusion: "success", updated_at: "2026-12-10T19:00:00Z" })
  ] });
  const verify = createGithubCiVerifier({ fetchImpl });
  const result = await verify({ commit: SHA });
  assert.equal(result.ok, true);
  assert.equal(result.evidence.runId, 2);
});

test("a newer unfinished rerun outranks an older success", async () => {
  const fetchImpl = fakeFetch({ runs: [
    run({ id: 1, conclusion: "success", updated_at: "2026-12-10T18:00:00Z" }),
    run({ id: 2, status: "in_progress", conclusion: null, updated_at: "2026-12-10T19:00:00Z" })
  ] });
  const result = await createGithubCiVerifier({ fetchImpl })({ commit: SHA });
  assert.equal(result.code, "ci_run_not_terminal");
});

test("the GitHub request carries a bounded timeout signal", async () => {
  const fetchImpl = fakeFetch({ runs: [run()] });
  await createGithubCiVerifier({ fetchImpl })({ commit: SHA });
  assert.ok(fetchImpl.calls[0].options.signal instanceof AbortSignal);
});

test("a verifier outage is retryable, not a completion", async () => {
  const verify = createGithubCiVerifier({ fetchImpl: fakeFetch({ throwError: true }) });
  assert.equal((await verify({ commit: SHA })).code, "ci_verifier_unavailable");
  const limited = createGithubCiVerifier({ fetchImpl: fakeFetch({ status: 403 }) });
  assert.equal((await limited({ commit: SHA })).code, "ci_verifier_unavailable");
});

test("a missing repository or malformed body is refused", async () => {
  const missing = createGithubCiVerifier({ fetchImpl: fakeFetch({ status: 404 }) });
  assert.equal((await missing({ commit: SHA })).code, "ci_repository_not_found");
  const malformed = createGithubCiVerifier({ fetchImpl: fakeFetch({ body: { workflow_runs: "nope" } }) });
  assert.equal((await malformed({ commit: SHA })).code, "ci_verifier_invalid_response");
});

test("a configured token goes only into the authorization header", async () => {
  const fetchImpl = fakeFetch({ runs: [run()] });
  const verify = createGithubCiVerifier({ fetchImpl, token: "ghp_example" });
  const result = await verify({ commit: SHA });
  assert.equal(fetchImpl.calls[0].options.headers.authorization, "Bearer ghp_example");
  assert.equal(JSON.stringify(result).includes("ghp_example"), false);
});
