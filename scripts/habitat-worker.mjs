#!/usr/bin/env node
/**
 * Remote transport for the scheduled, bounded Habitat task worker.
 *
 * The worker never executes arbitrary task text. It reads the persisted directive after claiming,
 * supports only the explicit ci.status handler, and blocks every other kind for a real agent runtime.
 * It records the observed acknowledgement, start, progress, completion and read-back so one
 * acceptance run can show the whole bounded lifecycle.
 */
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { STAGING_BASE_URL } from "./habitat-worker-preflight.mjs";
import { diagnoseStagingStatus } from "../ax-autonomy-proof.mjs";

// The only workflow allowed to exclude its own run from a ci.status check. Any other workflow keeps
// the fail-closed rule: every run for the commit counts, including its own.
export const ACCEPTANCE_WORKFLOW_PATH = ".github/workflows/staging-one-task-acceptance.yml";

/**
 * The workflow run that is executing this worker, but only when that workflow is the one-task
 * acceptance. GitHub sets GITHUB_RUN_ID and GITHUB_WORKFLOW_REF in every step, so the worker learns
 * its own run without a new input. A missing, malformed or foreign context returns null and the
 * pending-run check stays strict.
 */
export function acceptanceSelfRun(env = {}) {
  const id = String(env.HABITAT_ACCEPTANCE_RUN_ID || env.GITHUB_RUN_ID || "").trim();
  const ref = String(env.HABITAT_ACCEPTANCE_WORKFLOW_REF || env.GITHUB_WORKFLOW_REF || "").trim();
  if (!/^[1-9][0-9]{0,19}$/.test(id)) return null;
  if (!ref.includes("@")) return null;
  const [file] = ref.split("@");
  // GitHub writes `<owner>/<repo>/<path>@<ref>`; accept only this exact workflow file.
  if (!file.endsWith("/" + ACCEPTANCE_WORKFLOW_PATH)) return null;
  return { id, workflowPath: ACCEPTANCE_WORKFLOW_PATH, ref };
}

export function parseWorkerDirective(value) {
  const text = String(value || "").replace(/^\/habitat-task\s*/i, "").trim();
  const [kind = "", ...args] = text.split(/\s+/);
  return { kind, args: args.join(" ") };
}

function jsonResponse(response) {
  return response.json().catch(() => ({}));
}

export async function runRemoteWorker({
  baseUrl, token, githubToken = "", workerId = "worker-unidentified", repo, expectedTaskId = "", selfRun = null, fetchImpl = globalThis.fetch,
  now = () => new Date().toISOString(), nonce = randomUUID
} = {}) {
  const base = String(baseUrl || "").replace(/\/$/, "");
  const bearer = String(token || "");
  const repository = String(repo || "");
  // Every result names the process identity, including early refusals. A result without it cannot
  // be matched to the worker that was assigned, so the acceptance verifier must see it as a failure.
  const worker = String(workerId || "").trim() || "worker-unidentified";
  if (!base || !bearer) return { ok: false, code: "worker_configuration_incomplete", workerId: worker };
  if (!/^https:\/\//i.test(base)) return { ok: false, code: "worker_base_url_invalid", workerId: worker };
  if (base !== STAGING_BASE_URL) return { ok: false, code: "worker_host_not_staging", workerId: worker };
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) return { ok: false, code: "worker_repository_invalid", workerId: worker };
  if (typeof fetchImpl !== "function") return { ok: false, code: "worker_fetch_unavailable", workerId: worker };

  // The gateway's replay guard reads epoch milliseconds. The lifecycle timestamps stay ISO strings.
  const requestTimestamp = () => {
    const value = now();
    const numeric = typeof value === "number" ? value : Date.parse(String(value));
    return Number.isFinite(numeric) ? String(numeric) : String(value);
  };
  const request = async (method, path, body) => {
    const headers = {
      accept: "application/json",
      authorization: "Bearer " + bearer,
      "x-ax-nonce": nonce(),
      "x-ax-timestamp": requestTimestamp()
    };
    const init = { method, headers, redirect: "error" };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const response = await fetchImpl(base + path, init);
    const parsed = await jsonResponse(response);
    if (!response.ok) {
      const error = new Error("gateway request failed: " + response.status);
      error.status = response.status;
      error.code = String(parsed.error || parsed.code || "gateway_request_failed");
      throw error;
    }
    return parsed;
  };

  const expected = String(expectedTaskId || "").trim();
  // Queue isolation is a workflow preflight. The claim itself is exact-id-only, so an unrelated
  // task cannot be selected or acknowledged here even when it exists.
  let claim;
  try {
    claim = expected
      ? await request("POST", "/ax/v1/tasks/" + encodeURIComponent(expected) + "/claim-expected", {})
      : await request("POST", "/ax/v1/tasks/claim-next", { workerId: worker });
  } catch (error) {
    if (expected) return { ok: false, status: "conflict", taskId: expected, workerId: worker, code: error.code || "expected_task_not_claimable" };
    if (error.status === 404) return { ok: true, status: "idle", code: error.code, workerId: worker };
    return { ok: false, code: error.code || "claim_failed", workerId: worker };
  }
  const taskId = String(claim.taskId || "");
  if (!taskId) return { ok: true, status: "idle", code: claim.code || "no_claimable_task", workerId: worker };
  if (expected && taskId !== expected) {
    return { ok: false, status: "unexpected_task", taskId, expectedTaskId: expected, code: "unexpected_task_claimed", workerId: worker };
  }

  const lifecycle = [];
  const record = (step, extra = {}) => lifecycle.push({ step, at: now(), ...extra });
  const tracked = (value) => ({ workerId: worker, ...value, lifecycle });
  record("acknowledged", { taskId, state: "acknowledged" });

  const taskPath = "/ax/v1/tasks/" + encodeURIComponent(taskId);
  const progress = async (note, blocked = false) => {
    const result = await request("POST", taskPath + "/progress", { note, blocked });
    record(blocked ? "blocked" : "progress", { taskId, state: blocked ? "blocked" : "running" });
    return result;
  };
  const complete = async (outcome, evidence) => {
    const result = await request("POST", taskPath + "/complete", { outcome, evidence });
    record("completion", { taskId, state: outcome });
    return result;
  };
  const readBack = async (expected) => {
    const response = await request("GET", taskPath);
    const state = response.task && response.task.state;
    record("readback", { taskId, state: state || null });
    if (state !== expected) return { ok: false, code: "task_readback_mismatch", state: state || null };
    return { ok: true, state, task: response.task };
  };

  let task;
  try {
    const response = await request("GET", taskPath);
    task = response.task;
    if (!task || String(task.delivery_id || taskId) !== taskId || task.state !== "acknowledged") {
      return tracked({ ok: false, status: task?.state || "unknown", taskId, code: "acknowledgment_readback_invalid" });
    }
  } catch (error) {
    return tracked({ ok: false, status: "acknowledged", taskId, code: error.code || "task_read_failed" });
  }

  // Acknowledgment is durable receipt, not permission to execute. Start is a second authenticated
  // transition and the worker verifies running before interpreting the persisted directive.
  try {
    await request("POST", taskPath + "/start", {});
    const started = await readBack("running");
    if (!started.ok) return tracked({ ok: false, status: "acknowledged", taskId, code: started.code });
    record("started", { taskId, state: "running" });
    task = started.task;
  } catch (error) {
    return tracked({ ok: false, status: "acknowledged", taskId, code: error.code || "task_start_failed" });
  }

  const { kind, args } = parseWorkerDirective(task.directive);

  // Read-only autonomy proof: GET the deployed process status, diagnose it deterministically, and
  // submit the observation. The gateway independently re-reads status, stores the durable proof
  // artifact and verifies it; worker text is never treated as proof.
  if (kind === "autonomy.proof") {
    const commit = String(args || "").trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(commit)) {
      await complete("failed", "autonomy.proof rejected: commit SHA must be 40 hexadecimal characters");
      const verified = await readBack("failed");
      return tracked({ ok: false, status: verified.ok ? "failed" : "running", taskId, kind, code: verified.ok ? "autonomy_proof_commit_invalid" : verified.code });
    }
    try {
      await progress("handler autonomy.proof started for " + commit);
      let response;
      try {
        response = await fetchImpl(base + "/system/status", {
          headers: { accept: "application/json", "cache-control": "no-store" },
          redirect: "error"
        });
      } catch {
        await complete("failed", "autonomy.proof: staging status request failed");
        const verified = await readBack("failed");
        return tracked({ ok: false, status: verified.ok ? "failed" : "running", taskId, kind, code: verified.ok ? "staging_status_unavailable" : verified.code });
      }
      if (!response.ok) {
        await complete("failed", "autonomy.proof: staging status returned HTTP " + response.status);
        const verified = await readBack("failed");
        return tracked({ ok: false, status: verified.ok ? "failed" : "running", taskId, kind, code: verified.ok ? "staging_status_unavailable" : verified.code });
      }
      const status = await jsonResponse(response);
      const diagnosed = diagnoseStagingStatus(status, { expectedCommit: commit, requireStaging: true });
      if (!diagnosed.ok || !diagnosed.stagingIdentityOk || diagnosed.commit !== commit) {
        const reason = !diagnosed.ok ? diagnosed.code : (!diagnosed.stagingIdentityOk ? "staging_identity_not_proven" : "staging_commit_mismatch");
        await complete("failed", "autonomy.proof diagnosis refused: " + reason);
        const verified = await readBack("failed");
        return tracked({ ok: false, status: verified.ok ? "failed" : "running", taskId, kind, code: verified.ok ? reason : verified.code });
      }
      // The observation is submitted, never trusted: the gateway replaces it with its own
      // independently verified durable proof evidence before persisting completion.
      await complete("completed", {
        kind: "autonomy.proof",
        taskId,
        commitSha: commit,
        observed: diagnosed.diagnosis
      });
      const verified = await readBack("completed");
      if (!verified.ok) return tracked({ ok: false, status: "running", taskId, kind, code: verified.code });
      let storedEvidence = verified.task.evidence;
      if (typeof storedEvidence === "string") {
        try { storedEvidence = JSON.parse(storedEvidence); } catch { storedEvidence = null; }
      }
      return tracked({
        ok: true, status: "completed", taskId, kind, commitSha: commit,
        evidence: storedEvidence || null, readBack: true, workerId: worker,
        leaseOwner: verified.task.lease_owner || null
      });
    } catch (error) {
      return tracked({ ok: false, status: "running", taskId, kind, code: error.code || "worker_execution_failed" });
    }
  }

  if (kind !== "ci.status") {
    await progress("unsupported task kind: " + (kind || "(none)"), true);
    const verified = await readBack("blocked");
    return tracked({ ok: false, status: verified.ok ? "blocked" : "running", taskId, kind: kind || null, code: verified.ok ? "unsupported_task_kind" : verified.code });
  }

  if (!/^[0-9a-f]{7,40}$/i.test(args)) {
    await complete("failed", "ci.status rejected: commit SHA must be 7-40 hexadecimal characters");
    const verified = await readBack("failed");
    return tracked({ ok: false, status: verified.ok ? "failed" : "running", taskId, code: verified.ok ? "commit_sha_invalid" : verified.code });
  }

  try {
    await progress("handler ci.status started for " + args);
    const url = "https://api.github.com/repos/" + repository + "/actions/runs?head_sha=" + encodeURIComponent(args) + "&per_page=10";
    const headers = { accept: "application/vnd.github+json", "user-agent": "habitat-worker" };
    if (String(githubToken || "")) headers.authorization = "Bearer " + String(githubToken);
    const response = await fetchImpl(url, { headers, redirect: "error" });
    if (!response.ok) {
      await complete("failed", "ci.status GitHub API returned HTTP " + response.status);
      const verified = await readBack("failed");
      return tracked({ ok: false, status: verified.ok ? "failed" : "running", taskId, code: verified.ok ? "github_api_failed" : verified.code });
    }
    const body = await jsonResponse(response);
    let runs = (body.workflow_runs || []).filter((run) =>
      String(run.head_sha || "").toLowerCase().startsWith(args.toLowerCase())
    );
    // The acceptance workflow runs this worker from the same commit it is verifying, so its own run
    // is always present and not yet complete. Exclude exactly that run: same id, same path, and only
    // when the caller proved it is the acceptance workflow. Every independent run still counts.
    const selfId = selfRun && selfRun.workflowPath === ACCEPTANCE_WORKFLOW_PATH && /^[0-9]+$/.test(String(selfRun.id || ""))
      ? String(selfRun.id) : "";
    let excludedSelfRunId = null;
    if (selfId) {
      runs = runs.filter((run) => {
        const isSelf = String(run.id) === selfId && String(run.path || "") === ACCEPTANCE_WORKFLOW_PATH;
        if (isSelf) excludedSelfRunId = selfId;
        return !isSelf;
      });
    }
    if (!runs.length) {
      const reason = excludedSelfRunId
        ? "ci.status: no independent workflow runs remained after excluding the acceptance run"
        : "ci.status: no workflow runs matched the requested commit";
      await complete("failed", reason);
      const verified = await readBack("failed");
      return tracked({ ok: false, status: verified.ok ? "failed" : "running", taskId, code: verified.ok ? "no_workflow_runs" : verified.code, excludedSelfRunId });
    }

    const pending = runs.filter((run) => run.status !== "completed");
    if (pending.length) {
      await progress("ci.status waiting: " + pending.length + " workflow run(s) are not complete", true);
      const verified = await readBack("blocked");
      return tracked({ ok: false, status: verified.ok ? "blocked" : "running", taskId, code: verified.ok ? "workflow_runs_pending" : verified.code, excludedSelfRunId });
    }

    const failed = runs.filter((run) => run.conclusion !== "success");
    const outcome = failed.length ? "failed" : "completed";
    const evidence = "ci.status " + args + ": " + runs.map((run) =>
      String(run.name || "workflow") + "=" + String(run.conclusion || "unknown")
    ).join(", ");
    await complete(outcome, evidence);
    const verified = await readBack(outcome);
    if (!verified.ok) return tracked({ ok: false, status: "running", taskId, code: verified.code });
    // The authenticated gateway client owns the lease. Report that durable owner, plus the execution
    // identity, so the acceptance verifier can check both without assuming the client id.
    return tracked({
      ok: outcome === "completed", status: outcome, taskId, evidence, readBack: true,
      workerId: worker, leaseOwner: verified.task.lease_owner || null, excludedSelfRunId
    });
  } catch (error) {
    return tracked({ ok: false, status: "running", taskId, code: error.code || "worker_execution_failed" });
  }
}

/**
 * A run's exit code. Idle and blocked are valid bounded outcomes (nothing to do, or waiting), but a
 * task that ended failed, or an expected task that could not be claimed, must fail the run.
 * Treating a conflict as green hid a refused claim behind a successful worker step.
 */
export function workerExitCode(result) {
  if (!result || typeof result !== "object") return 1;
  // An allowlist, not a default: a status this build does not know must never look green.
  if (result.status === "completed") return result.ok === true ? 0 : 1;
  if (result.status === "idle" || result.status === "blocked") return 0;
  return 1;
}

async function main() {
  const result = await runRemoteWorker({
    baseUrl: process.env.HABITAT_BASE_URL,
    token: process.env.HABITAT_WORKER_TOKEN,
    githubToken: process.env.GITHUB_TOKEN,
    workerId: process.env.WORKER_ID || "worker-unidentified",
    expectedTaskId: process.env.EXPECTED_TASK_ID || "",
    repo: process.env.HABITAT_GITHUB_REPO,
    selfRun: acceptanceSelfRun(process.env),
    fetchImpl: globalThis.fetch
  });
  console.log(JSON.stringify(result));
  process.exitCode = workerExitCode(result);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("worker failed: unexpected error");
    process.exitCode = 1;
  });
}
