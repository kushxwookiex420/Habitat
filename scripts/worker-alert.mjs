#!/usr/bin/env node
/**
 * One durable, idempotent owner alert for a failed scheduled worker run.
 *
 * The workflow run itself is the authority on failure; this only makes that failure visible. It
 * never reads task text, never reports completion, and never carries a credential into the issue.
 * The title is keyed by run id, so retrying the notification step finds the existing issue instead
 * of opening a second one.
 */
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const API = "https://api.github.com";

function clean(value, max = 300) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, " ").trim();
  return text ? text.slice(0, max) : null;
}

function bodyFor({ runUrl, workflow, commit, category, runId }) {
  return [
    "A task worker run failed.",
    "",
    "- Workflow: " + (clean(workflow) || "unknown"),
    "- Run: " + runId,
    "- Run URL: " + (clean(runUrl) || "unavailable"),
    "- Commit: " + (clean(commit, 64) || "unknown"),
    "- Failure category: " + (clean(category, 80) || "worker_run_failed"),
    "",
    "This alert does not claim task success or failure. The task's durable state and the",
    "independent verifier remain the authority. Open the run URL for the diagnostic log.",
    "",
    "Opened once per run id. A retried notification reuses this issue."
  ].join("\n");
}

export async function alertWorkerFailure({
  repo,
  runId,
  runUrl,
  workflow,
  commit,
  category = "worker_run_failed",
  token,
  fetchImpl = fetch
} = {}) {
  const repository = clean(repo);
  const id = clean(runId, 40);
  const bearer = String(token || "");
  if (!repository || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    return { ok: false, code: "alert_repository_invalid" };
  }
  if (!id || !/^[0-9]+$/.test(id)) return { ok: false, code: "alert_run_id_invalid" };
  if (!bearer) return { ok: false, code: "alert_token_missing" };
  if (typeof fetchImpl !== "function") return { ok: false, code: "alert_fetch_unavailable" };

  const title = "[worker] run " + id + " failed";
  const headers = {
    accept: "application/vnd.github+json",
    authorization: "Bearer " + bearer,
    "user-agent": "habitat-worker-alert",
    "content-type": "application/json"
  };

  // The list endpoint is not subject to the search index delay, so a retry seconds after the first
  // alert still sees the issue. Workflow concurrency serializes runs of this worker, so two alerts
  // for one run id cannot race in normal operation.
  let search;
  try {
    search = await fetchImpl(API + "/repos/" + repository + "/issues?state=all&per_page=100", { headers });
  } catch {
    return { ok: false, code: "alert_search_failed" };
  }
  if (!search?.ok) return { ok: false, code: "alert_search_failed", status: search?.status ?? null };
  const found = await search.json().catch(() => []);
  const existing = Array.isArray(found)
    ? found.find(item => item?.title === title && !item?.pull_request)
    : null;
  if (existing?.number) return { ok: true, created: false, issue: existing.number };

  let created;
  try {
    created = await fetchImpl(API + "/repos/" + repository + "/issues", {
      method: "POST",
      headers,
      body: JSON.stringify({
        title,
        body: bodyFor({ runUrl, workflow, commit, category, runId: id })
      })
    });
  } catch {
    return { ok: false, code: "alert_create_failed" };
  }
  if (!created?.ok) return { ok: false, code: "alert_create_failed", status: created?.status ?? null };
  const issue = await created.json().catch(() => ({}));
  return { ok: true, created: true, issue: issue?.number ?? null };
}

const invokedDirectly = process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  alertWorkerFailure({
    repo: process.env.HABITAT_REPO,
    runId: process.env.RUN_ID,
    runUrl: process.env.RUN_URL,
    workflow: process.env.WORKFLOW_NAME,
    commit: process.env.COMMIT_SHA,
    category: process.env.FAILURE_CATEGORY,
    token: process.env.GH_TOKEN
  })
    .then(result => {
      console.log(JSON.stringify(result));
      if (!result.ok) process.exitCode = 1;
    })
    .catch(() => {
      console.error("worker alert failed: unexpected error");
      process.exitCode = 1;
    });
}
