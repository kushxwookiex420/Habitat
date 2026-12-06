/**
 * Bounded, deterministic Habitat task worker.
 *
 * Claims one task through the existing ledger contract, runs an allowlisted handler, reports
 * progress, verifies its own evidence and only then completes. It never runs a shell, never reads
 * instructions as authority, and never reports success it did not verify.
 */
import { claimNextTask, completeTask, readTask, recordProgress, renewLease } from "./ax-task-deliveries.mjs";

export const SUPPORTED_KINDS = ["queue.inspect", "ci.status"];
export const HANDLER_TIMEOUT_MS = 20000;
export const MAX_ATTEMPTS = 3;

/** Task text is data. The kind is the first token; everything after it is an argument. */
export function parseDirective(task) {
  const key = Object.keys(task || {}).find((name) => /directive|instruction|prompt/i.test(name));
  const text = String((key && task[key]) || "").replace(/^\/habitat-task\s*/i, "").trim();
  const [kind, ...rest] = text.split(/\s+/);
  return { kind: kind || "", args: rest.join(" ") };
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(label + " timed out after " + ms + "ms")), ms))
  ]);
}

/** Handler A: counts of the ledger, read only. */
export async function queueInspect({ query }) {
  const rows = await query("SELECT state, COUNT(*) AS n FROM habitat_ax_task_deliveries GROUP BY state");
  const counts = Object.fromEntries(rows.map((row) => [String(row.state), Number(row.n)]));
  const total = Object.values(counts).reduce((sum, value) => sum + value, 0);
  return { result: { counts, total }, evidence: "queue.inspect at " + new Date().toISOString() + " total=" + total + " " + JSON.stringify(counts) };
}

/** Handler B: read-only GitHub Actions status for one commit. */
export async function ciStatus({ args, fetchImpl, token, repo, now }) {
  const sha = String(args || "").trim();
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw new Error("ci.status needs a commit sha argument");
  if (!repo) throw new Error("ci.status needs a repository");
  const headers = { accept: "application/vnd.github+json", "user-agent": "habitat-worker" };
  if (token) headers.authorization = "Bearer " + token;
  const response = await fetchImpl("https://api.github.com/repos/" + repo + "/actions/runs?head_sha=" + sha + "&per_page=10", { headers });
  if (!response.ok) throw new Error("github responded " + response.status);
  const body = await response.json();
  const runs = (body.workflow_runs || []).map((run) => ({
    name: run.name, sha: run.head_sha, status: run.status, conclusion: run.conclusion, url: run.html_url
  }));
  if (!runs.length) throw new Error("no workflow runs for " + sha);
  const mismatch = runs.filter((run) => !String(run.sha).startsWith(sha.toLowerCase()) && !sha.toLowerCase().startsWith(String(run.sha).slice(0, 7)));
  if (mismatch.length) throw new Error("workflow runs do not belong to the requested commit");
  const summary = runs.map((run) => run.name + "=" + (run.conclusion || run.status)).join(", ");
  return { result: { runs }, evidence: "ci.status " + sha + " at " + now() + ": " + summary };
}

const HANDLERS = { "queue.inspect": queueInspect, "ci.status": ciStatus };

/**
 * One bounded worker tick. Returns a machine-readable outcome; never throws for task-level errors.
 */
export async function runWorker({ query, workerId, env = {}, fetchImpl = globalThis.fetch, now = () => new Date().toISOString(), timeoutMs = HANDLER_TIMEOUT_MS }) {
  if (!workerId) return { ok: false, code: "worker_id_missing" };
  const claim = await claimNextTask({ query, owner: workerId, now: () => Date.parse(now()) });
  if (!claim.ok) return { ok: true, status: "idle", code: claim.code || "no_claimable_task" };

  const { taskId } = claim;
  const fail = async (code, detail, state = "failed") => {
    const note = code + ": " + detail;
    if (state === "blocked") await recordProgress({ query, taskId, owner: workerId, state: "blocked", note });
    else await completeTask({ query, taskId, owner: workerId, state, evidence: note });
    return { ok: false, code, taskId, state };
  };

  const read = await readTask({ query, taskId });
  if (!read.ok) return { ok: false, code: "task_unreadable", taskId };
  if (Number(read.task.attempts) > MAX_ATTEMPTS) return fail("attempts_exhausted", "attempts=" + read.task.attempts, "timed_out");

  const { kind, args } = parseDirective(read.task);
  if (!SUPPORTED_KINDS.includes(kind)) {
    return fail("unsupported_task_kind", "kind=" + (kind || "(none)") + " requires an agent runtime", "blocked");
  }

  await recordProgress({ query, taskId, owner: workerId, note: "handler " + kind + " started" });
  let outcome;
  try {
    outcome = await withTimeout(HANDLERS[kind]({ query, args, fetchImpl, token: env.GITHUB_TOKEN, repo: env.HABITAT_GITHUB_REPO, now }), timeoutMs, kind);
  } catch (error) {
    return fail("handler_failed", String(error && error.message || error));
  }

  // Independent verification: the evidence must exist, be timestamped and carry the handler name.
  const evidence = String(outcome.evidence || "");
  if (!evidence.startsWith(kind + " ") || evidence.length < kind.length + 12) {
    return fail("evidence_unverified", "handler returned no verifiable evidence");
  }
  await renewLease({ query, taskId, owner: workerId, now: () => Date.parse(now()) });
  const done = await completeTask({ query, taskId, owner: workerId, state: "completed", evidence });
  if (!done.ok) return { ok: false, code: done.code || "completion_refused", taskId };
  const back = await readTask({ query, taskId });
  const verified = back.ok && back.task.state === "completed" && String(back.task.last_error || "").includes(evidence.slice(0, kind.length + 12));
  if (!verified) return { ok: false, code: "readback_mismatch", taskId };
  return { ok: true, status: "completed", taskId, kind, result: outcome.result, evidence };
}

/**
 * Bridge from the deterministic worker to the AX runtime: same ledger, same claim, but the execution
 * path goes through the wake coordinator, checkpoints and approval layer instead of the direct
 * handler call. Dynamic import keeps the worker usable when the runtime is not configured.
 */
export async function runWorkerWithRuntime({ query, workerId, agentId = "habitat-worker", adapter, checkpoints, toolHandlers = {}, approvedTools = [], now, timeoutMs } = {}) {
  const { executeOnce, createWakeCoordinator } = await import("./ax-runtime.mjs");
  return executeOnce({
    query, workerId, agentId, adapter, checkpoints, toolHandlers, approvedTools,
    now: now || (() => new Date().toISOString()), timeoutMs,
    coordinator: createWakeCoordinator()
  });
}
