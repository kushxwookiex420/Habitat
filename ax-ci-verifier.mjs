/**
 * Independent CI verification for deterministic `ci.status` task completion.
 *
 * A worker may report what it saw, but the gateway decides whether the task completed. For a CI task
 * that means asking GitHub for the workflow runs of the exact commit and accepting only a terminal,
 * successful run from an allowed workflow in the configured repository. The worker's own evidence is
 * never trusted as proof.
 *
 * Failure codes are split between retryable (`ci_verifier_unavailable`, `ci_run_not_terminal`) and
 * terminal (`ci_commit_not_full`, `ci_workflow_not_allowed`, `ci_run_not_successful`). A retryable
 * failure leaves the task running, so the lease or a retry can try again; it never completes the task.
 *
 * The token, when present, is used only in the request header. It is never returned or logged.
 */

const FULL_SHA = /^[0-9a-f]{40}$/i;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export const DEFAULT_WORKFLOW_ALLOWLIST = Object.freeze([
  ".github/workflows/ax-pr-checks.yml",
  ".github/workflows/build.yml",
  ".github/workflows/test_runner.yml"
]);

export function createGithubCiVerifier({
  repository = "kushxwookiex420/Habitat",
  token = null,
  fetchImpl = globalThis.fetch,
  allowedWorkflows = DEFAULT_WORKFLOW_ALLOWLIST,
  apiBase = "https://api.github.com",
  now = () => new Date().toISOString()
} = {}) {
  const repo = String(repository || "").trim();
  const allowed = new Set((Array.isArray(allowedWorkflows) ? allowedWorkflows : []).map(String));

  return async function verify({ commit, captureRuns = false } = {}) {
    const sha = String(commit || "").trim().toLowerCase();
    if (!FULL_SHA.test(sha)) return { ok: false, code: "ci_commit_not_full" };
    if (!REPOSITORY.test(repo)) return { ok: false, code: "ci_repository_invalid" };
    if (typeof fetchImpl !== "function") return { ok: false, code: "ci_verifier_unavailable" };

    const headers = { accept: "application/vnd.github+json", "user-agent": "habitat-ci-verifier" };
    if (token) headers.authorization = "Bearer " + String(token);

    let response;
    try {
      response = await fetchImpl(`${apiBase}/repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`, {
        headers,
        // A stalled GitHub connection must not hold the completion request and its lease open.
        signal: AbortSignal.timeout(8_000)
      });
    } catch {
      return { ok: false, code: "ci_verifier_unavailable" };
    }
    if (!response || response.ok !== true) {
      const status = Number(response?.status) || 0;
      return { ok: false, status, code: status === 404 ? "ci_repository_not_found" : "ci_verifier_unavailable" };
    }
    let body;
    try { body = await response.json(); } catch { return { ok: false, code: "ci_verifier_invalid_response" }; }
    if (!Array.isArray(body?.workflow_runs)) return { ok: false, code: "ci_verifier_invalid_response" };
    // The first page is ordered newest-first. If the query returned more runs than this single
    // snapshot holds, an older success could hide a newer failure: fail closed instead of guessing.
    const total = Number(body?.total_count);
    if (Number.isFinite(total) && total > body.workflow_runs.length) {
      return { ok: false, code: "ci_run_list_incomplete" };
    }

    const runs = body.workflow_runs
      .filter((run) => String(run?.head_sha || "").toLowerCase() === sha);
    if (!runs.length) return { ok: false, code: "ci_run_missing" };

    // Two runs of one workflow with the same timestamp cannot be ordered. Refuse instead of
    // letting response order decide which one is authoritative.
    const byPathAndTime = new Map();
    for (const candidate of runs) {
      const key = String(candidate?.path || "") + "\u0000" + String(candidate?.updated_at || "");
      const seen = byPathAndTime.get(key);
      if (seen && String(seen.id) !== String(candidate.id)) return { ok: false, code: "ci_run_ambiguous" };
      byPathAndTime.set(key, candidate);
    }

    const matching = runs.filter((run) => allowed.has(String(run?.path || "")));
    if (!matching.length) return { ok: false, code: "ci_workflow_not_allowed" };

    // Only the newest run of each workflow counts. A failed run that was rerun and passed must not
    // block completion, and a newer unfinished run must not be ignored in favour of an old pass.
    const latestByPath = new Map();
    for (const candidate of matching.sort((a, b) => Date.parse(b?.updated_at || 0) - Date.parse(a?.updated_at || 0))) {
      const path = String(candidate?.path || "");
      if (!latestByPath.has(path)) latestByPath.set(path, candidate);
    }
    const latest = Array.from(latestByPath.values());
    const active = latest.find((item) => String(item?.status || "") !== "completed");
    if (active) return { ok: false, code: "ci_run_not_terminal", runId: active.id ?? null };

    const failed = latest.find((item) => String(item?.conclusion || "") !== "success");
    if (failed) {
      return { ok: false, code: "ci_run_not_successful", runId: failed.id ?? null, conclusion: failed.conclusion ?? null };
    }

    const run = latest.sort((a, b) =>
      (Date.parse(b?.updated_at || 0) - Date.parse(a?.updated_at || 0)) ||
      (Number(b?.id || 0) - Number(a?.id || 0)))[0];
    return {
      ok: true,
      evidence: {
        repository: repo,
        commitSha: sha,
        runId: run.id,
        workflow: run.path,
        workflowName: run.name || null,
        conclusion: run.conclusion,
        verifiedAt: now(),
        // Opt-in snapshot: every newest run per allowlisted workflow that this decision used.
        // Recovery stores these ids and conclusions; the default completion path keeps its shape.
        ...(captureRuns ? {
          runs: latest
            .slice()
            .sort((a, b) =>
              (String(a?.path || "").localeCompare(String(b?.path || ""))) ||
              (Number(a?.id || 0) - Number(b?.id || 0)))
            .map((item) => ({
              id: item?.id ?? null,
              path: item?.path ?? null,
              name: item?.name ?? null,
              headSha: String(item?.head_sha || "").toLowerCase() || null,
              status: item?.status ?? null,
              conclusion: item?.conclusion ?? null,
              updatedAt: item?.updated_at ?? null
            }))
        } : {})
      }
    };
  };
}
