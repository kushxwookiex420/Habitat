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
export async function runWorker({ query, workerId, env = {}, fetchImpl = globalThis.fetch, now = null, timeoutMs = HANDLER_TIMEOUT_MS, checkpoints, claimTaskId = null, stopAfterObserve = false, finishOwned = false, resumeOwned = false, leaseMs = null } = {}) {
  if (!workerId) return { ok: false, code: "worker_id_missing" };
  const suppliedNow = now;
  const wallNow = typeof suppliedNow === "function" ? suppliedNow : () => new Date().toISOString();
  const { executeOnce, createAdapter, createMemoryCheckpoints } = await import("./ax-runtime.mjs");
  const store = checkpoints || createMemoryCheckpoints();
  let produced = null;

  // The runtime drives the claim, the checkpoint and the completion; the handler only supplies the
  // observation. A handler is never invoked twice for one task.
  const adapter = createAdapter({
    name: "deterministic",
    configured: true,
    capabilities: ["invoke"],
    invoke: async ({ taskId, checkpoint }) => {
      const read = await readTask({ query, taskId });
      if (!read.ok) throw new Error("task unreadable");
      const { kind, args } = parseDirective(read.task);
      if (!SUPPORTED_KINDS.includes(kind)) return { action: null, evidence: "unsupported task kind: " + (kind || "(none)") };
      const done = new Set((checkpoint && checkpoint.state && checkpoint.state.completed) || []);
      if (done.has(kind)) return { action: { tool: kind, args: { skipped: true } }, evidence: "skipped previously completed " + kind };
      produced = { kind, outcome: await HANDLERS[kind]({ query, args, fetchImpl, token: env.GITHUB_TOKEN, repo: env.HABITAT_GITHUB_REPO, now: wallNow }) };
      return { action: { tool: kind, args: {} }, evidence: produced.outcome.evidence, result: produced.outcome.result };
    }
  });

  const toolHandlers = Object.fromEntries(SUPPORTED_KINDS.map((kind) => [kind, async () => (produced && produced.outcome && produced.outcome.result) || {}]));
  const outcome = await executeOnce({ query, workerId, agentId: "habitat-worker", adapter, checkpoints: store, toolHandlers, now: wallNow, leaseNow: suppliedNow, timeoutMs, claimTaskId, stopAfterObserve, finishOwned, resumeOwned, leaseMs });

  // Keep the admission row in step with the ledger; a missing table simply means intake never ran.
  try {
    const { transitionAdmission } = await import("./ax-intake.mjs");
    if (outcome.taskId) await transitionAdmission({ query, taskId: outcome.taskId, state: outcome.status });
  } catch { /* admission is advisory for callers that never used acceptDelivery */ }

  if (outcome.status === "completed") {
    return { ok: true, status: "completed", taskId: outcome.taskId, kind: produced && produced.kind, result: produced && produced.outcome && produced.outcome.result, confirmed: outcome.confirmed === true, evidence: produced ? produced.outcome.evidence : outcome.evidence };
  }
  if (outcome.status === "idle" || outcome.status === "running") return outcome;
  if (outcome.status === "blocked" && !produced) return { ok: false, code: "unsupported_task_kind", taskId: outcome.taskId, state: "blocked" };
  // Handler-level failures keep their historical code so existing callers and tests stay valid.
  const code = outcome.status === "failed" || outcome.status === "timed_out" ? "handler_failed" : (outcome.code || outcome.status);
  return { ok: false, code, taskId: outcome.taskId, state: outcome.status };
}

export async function runWorkerWithRuntime({ query, workerId, agentId = "habitat-worker", adapter, checkpoints, toolHandlers = {}, approvedTools = [], now = null, leaseNow = null, timeoutMs } = {}) {
  const { executeOnce, createWakeCoordinator } = await import("./ax-runtime.mjs");
  const wallNow = typeof now === "function" ? now : (now === null || now === undefined ? () => new Date().toISOString() : () => String(now));
  return executeOnce({
    query, workerId, agentId, adapter, checkpoints, toolHandlers, approvedTools,
    now: wallNow, leaseNow, timeoutMs,
    coordinator: createWakeCoordinator()
  });
}
