/**
 * Provider-backed task worker.
 *
 * This is the transport between a durable task delivery and an approved external agent. It adds no
 * new authority of its own:
 *
 *   - `claim-next` is the acknowledgment. Before that call the task is only a receipt, and the worker
 *     says so; it never reports a delivery it did not claim.
 *   - Task text is data. Only the explicit `agent.run` directive with a JSON body is executable; every
 *     other kind is parked as `blocked` so a human decides, not a model.
 *   - A provider's "done" is not a result. The task completes only after the injected verifier
 *     re-derives the work and returns `verified === true`.
 *   - Idempotency is stable per delivery, not per attempt. A reclaimed lease re-sends the same key, so
 *     a restarted worker adopts the existing execution instead of starting a second one.
 *   - Every uncertain outcome (an unreadable lease, an indeterminate dispatch, a provider that cannot
 *     be reached) leaves the ledger untouched. The lease sweep recovers it; nothing is marked
 *     completed to make a run look clean.
 */
import { randomUUID } from "node:crypto";
import { redactSensitiveText } from "./ax-log-redaction.mjs";

export const AGENT_DIRECTIVE_KIND = "agent.run";

/**
 * True when a persisted directive asks for provider execution.
 *
 * The parser accepts the kind with or without the `/habitat-task` prefix, so this predicate must
 * accept both forms too. A guard that only matched the prefixed form would let the completion route
 * skip the durable execution check for a task the worker still sends to a provider.
 */
export function isProviderAgentDirective(value) {
  const text = String(value || "").trim().replace(/^\/habitat-task\s*/i, "");
  return new RegExp("^" + AGENT_DIRECTIVE_KIND.replace(".", "\\.") + "(\\s|$)", "i").test(text);
}
export const AGENT_SCOPES = Object.freeze([
  "research",
  "branch.create",
  "workspace.edit",
  "tests.run",
  "pr.draft",
  "staging.validate",
  "consequential.require_owner"
]);
export const MAX_PROMPT_CHARS = 4000;
export const MAX_ARTIFACTS = 20;

const TERMINAL_PROVIDER_STATES = Object.freeze(["succeeded", "failed", "cancelled", "timeout"]);
const COMPLETION_REFUSALS = Object.freeze([
  "provider_execution_disabled",
  "provider_not_configured",
  "provider_unknown",
  "scope_not_granted",
  "capability_unknown",
  "idempotency_conflict",
  "killed",
  "verification_refused"
]);
// These are worth another tick, not a terminal failure: the task stays running and its lease decides.
const RECOVERABLE_REFUSALS = Object.freeze([
  "concurrency_limit",
  "resource_limit",
  "provider_status_failed",
  "provider_result_failed",
  "provider_failed",
  "dispatch_indeterminate",
  "execution_store_unavailable"
]);

function clean(value, max = 300) {
  if (value === null || value === undefined) return "";
  return String(value).replace(/\s+/g, " ").trim().slice(0, max);
}

function loopback(hostname) {
  return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(String(hostname || "").toLowerCase());
}

/** Validate the worker's target. HTTPS only, except loopback, which is never a staging host. */
export function evaluateWorkerBaseUrl(raw) {
  const value = clean(raw, 400);
  if (!value) return { ok: false, code: "worker_base_url_missing" };
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, code: "worker_base_url_invalid" };
  }
  if (parsed.protocol === "https:") return { ok: true, baseUrl: parsed.origin };
  if (parsed.protocol === "http:" && loopback(parsed.hostname)) return { ok: true, baseUrl: parsed.origin };
  return { ok: false, code: "worker_base_url_insecure" };
}

/**
 * Parse one directive. Everything after the kind is a JSON object, so a newline cannot smuggle a
 * second instruction and free text is never interpreted as an argument.
 */
export function parseAgentDirective(value) {
  const text = String(value || "").replace(/^\/habitat-task\s*/i, "").trim();
  const [kind = "", ...rest] = text.split(/\s+/);
  if (!kind) return { ok: false, code: "task_kind_missing" };
  if (kind !== AGENT_DIRECTIVE_KIND) return { ok: false, code: "unsupported_task_kind", kind: kind.slice(0, 40) };
  let body;
  try {
    body = JSON.parse(rest.join(" "));
  } catch {
    return { ok: false, code: "agent_request_invalid_json", kind };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, code: "agent_request_invalid", kind };
  }
  const prompt = clean(body.prompt, MAX_PROMPT_CHARS + 1);
  if (!prompt) return { ok: false, code: "agent_prompt_required", kind };
  if (prompt.length > MAX_PROMPT_CHARS) return { ok: false, code: "agent_prompt_too_long", kind };
  const scope = Array.isArray(body.scope)
    ? [...new Set(body.scope.map((entry) => clean(entry, 60)).filter(Boolean))]
    : [];
  if (scope.length > 8) return { ok: false, code: "agent_scope_too_large", kind };
  const unknown = scope.filter((entry) => !AGENT_SCOPES.includes(entry));
  if (unknown.length) return { ok: false, code: "agent_scope_unknown", kind, unknown };
  const provider = clean(body.provider, 80) || null;
  const artifactName = clean(body.artifactName, 160) || null;
  return { ok: true, kind, request: { prompt, scope, provider, artifactName } };
}

/**
 * Independent verifier for provider output that was materialized as files. The provider's summary is
 * never trusted: the bytes are re-read and hashed, and a missing or empty artifact refuses the claim.
 * A deployment that needs a different check passes its own verifier to the gateway instead.
 */
export function createFileArtifactVerifier({
  verifyArtifact = null,
  verifierId = "verifier:file-artifacts",
  require = 1
} = {}) {
  const needed = Math.max(1, Number(require) || 1);
  const ready = typeof verifyArtifact === "function";
  return Object.freeze({
    verifierId,
    ready,
    async verify({ task, executionId, result } = {}) {
      const taskId = clean(task?.id, 200) || null;
      const execution = clean(executionId, 200) || null;
      const artifacts = Array.isArray(result?.artifacts) ? result.artifacts : [];
      const refuse = (reason) => ({
        verified: false, durable: false, verifierId, taskId, executionId: execution,
        verificationScope: null, taskCorrectnessVerified: false, reason
      });
      if (!ready) return refuse("durable_artifact_verifier_unconfigured");
      if (!taskId || !execution) return refuse("artifact_identity_missing");
      if (artifacts.length < needed || artifacts.length > MAX_ARTIFACTS) return refuse("artifact_count_invalid");
      try {
        const verdict = await verifyArtifact({ task, taskId, executionId: execution, result, artifacts });
        const bound = verdict?.verified === true &&
          verdict?.durable === true &&
          verdict?.taskId === taskId &&
          verdict?.executionId === execution &&
          Boolean(clean(verdict?.verifierId, 120));
        return {
          verified: bound,
          durable: verdict?.durable === true,
          verifierId: clean(verdict?.verifierId, 120) || verifierId,
          taskId: clean(verdict?.taskId, 200) || null,
          executionId: clean(verdict?.executionId, 200) || null,
          verificationScope: clean(verdict?.verificationScope, 80) || "artifact_persistence",
          taskCorrectnessVerified: verdict?.taskCorrectnessVerified === true,
          reason: bound ? null : clean(redactSensitiveText(verdict?.reason, { max: 240 }), 240) || "artifact_provenance_mismatch"
        };
      } catch {
        return refuse("artifact_verification_unavailable");
      }
    }
  });
}

function retryable(error) {
  const code = String(error?.code || "");
  if (RECOVERABLE_REFUSALS.includes(code)) return true;
  const status = Number(error?.status || 0);
  return status >= 500 || status === 408 || status === 429;
}

/**
 * Run one bounded worker tick against the gateway task API.
 *
 * @returns {Promise<object>} `{ ok, status, code, taskId, executionId? }` — never throws for a
 *   task-level outcome. `status` is the truthful ledger state, not the intent.
 */
export async function runAgentTaskWorker({
  baseUrl,
  token,
  workerId,
  gateway,
  providerId = null,
  fetchImpl = globalThis.fetch,
  now = () => new Date().toISOString(),
  epochMs = () => Date.now(),
  nonce = randomUUID,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  pollMs = 2000,
  leaseMs = 120000,
  maxExecutionMs = 10 * 60_000,
  heartbeatEveryMs = 30_000,
  maxProgressNotes = 40,
  // Optional graceful-shutdown signal. Aborting does not touch the ledger: the execution keeps its
  // durable row and the lease sweep recovers it, so a restart adopts the same execution.
  signal = null
} = {}) {
  const target = evaluateWorkerBaseUrl(baseUrl);
  if (!target.ok) return { ok: false, code: target.code };
  const bearer = String(token || "").trim();
  if (!bearer) return { ok: false, code: "worker_token_missing" };
  const identity = clean(workerId, 120);
  if (!identity) return { ok: false, code: "worker_id_missing" };
  if (!gateway || typeof gateway.submit !== "function" || typeof gateway.status !== "function") {
    return { ok: false, code: "worker_gateway_missing" };
  }
  if (typeof fetchImpl !== "function") return { ok: false, code: "worker_fetch_unavailable" };

  const request = async (method, path, body) => {
    const headers = {
      accept: "application/json",
      authorization: "Bearer " + bearer,
      "x-ax-nonce": nonce(),
      "x-ax-timestamp": String(epochMs())
    };
    const init = { method, headers };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const response = await fetchImpl(target.baseUrl + path, init);
    let parsed = {};
    try {
      parsed = await response.json();
    } catch {
      parsed = {};
    }
    if (!response.ok) {
      const error = new Error("gateway request failed: " + response.status);
      error.status = response.status;
      error.code = String(parsed.error || parsed.code || "gateway_request_failed");
      throw error;
    }
    return parsed;
  };

  const taskPath = (id) => "/ax/v1/tasks/" + encodeURIComponent(id);
  const notes = { count: 0 };
  const progress = async (taskId, note, blocked = false) => {
    if (notes.count >= maxProgressNotes) return { ok: false, code: "progress_note_limit" };
    notes.count += 1;
    try {
      await request("POST", taskPath(taskId) + "/progress", {
        note: clean(note, 480) || "worker progress",
        blocked
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, code: error.code || "progress_failed", status: error.status || 0 };
    }
  };
  const complete = async (taskId, outcome, evidence) => {
    try {
      await request("POST", taskPath(taskId) + "/complete", { outcome, evidence });
      return { ok: true };
    } catch (error) {
      return { ok: false, code: error.code || "completion_failed", status: error.status || 0 };
    }
  };
  const readBack = async (taskId) => {
    try {
      const response = await request("GET", taskPath(taskId));
      return { ok: true, task: response.task || null };
    } catch (error) {
      return { ok: false, code: error.code || "task_read_failed" };
    }
  };

  let claim;
  try {
    claim = await request("POST", "/ax/v1/tasks/claim-next", { workerId: identity });
  } catch (error) {
    if (error.status === 404) return { ok: true, status: "idle", code: error.code || "no_claimable_task" };
    return { ok: false, code: error.code || "claim_failed" };
  }
  const taskId = clean(claim.taskId || claim.task?.delivery_id, 200);
  if (!taskId) return { ok: true, status: "idle", code: claim.code || "no_claimable_task" };
  const acknowledgedAt = now();

  const read = await readBack(taskId);
  if (!read.ok || !read.task) {
    return { ok: false, status: "acknowledged", taskId, code: "claimed_task_unreadable" };
  }
  // claim-next is a durable acknowledgment, not permission to execute. The ledger must say
  // `acknowledged` before the separate start transition moves it to `running`.
  if (String(read.task.state) !== "acknowledged") {
    return { ok: false, status: String(read.task.state || "unknown"), taskId, code: "acknowledgment_readback_invalid" };
  }

  let started;
  try {
    await request("POST", taskPath(taskId) + "/start", {});
    started = await readBack(taskId);
  } catch (error) {
    return { ok: false, status: "acknowledged", taskId, code: error.code || "task_start_failed" };
  }
  if (!started.ok || !started.task || String(started.task.state) !== "running") {
    return { ok: false, status: "acknowledged", taskId, code: "task_start_not_visible" };
  }

  const directive = parseAgentDirective(started.task.directive);
  if (!directive.ok) {
    await progress(taskId, "unsupported task directive: " + directive.code, true);
    const verified = await readBack(taskId);
    return {
      ok: false,
      status: verified.task?.state === "blocked" ? "blocked" : "running",
      taskId,
      acknowledgedAt,
      code: directive.code
    };
  }

  const providers = typeof gateway.list === "function" ? gateway.list() : [];
  const configured = providers.filter((entry) => entry.configured === true);
  const chosen = clean(providerId || directive.request.provider, 80);
  const provider = chosen || (configured.length === 1 ? configured[0].id : null);
  if (!provider) {
    const code = configured.length === 0 ? "provider_unavailable" : "provider_selection_required";
    await complete(taskId, "failed", { code, detail: "no single configured provider could be selected" });
    const verified = await readBack(taskId);
    return { ok: false, status: verified.task?.state === "failed" ? "failed" : "running", taskId, code };
  }
  if (!configured.some((entry) => entry.id === provider)) {
    await complete(taskId, "failed", { code: "provider_unavailable", detail: "provider " + provider + " is not configured" });
    const verified = await readBack(taskId);
    return { ok: false, status: verified.task?.state === "failed" ? "failed" : "running", taskId, code: "provider_unavailable" };
  }

  let submitted;
  try {
    submitted = await gateway.submit({
      provider,
      taskId,
      // Stable per delivery. Attempt counts change on reclaim; using them here would dispatch a
      // second real execution after a crash, which is exactly the duplicate this key prevents.
      idempotencyKey: "delivery:" + taskId,
      scope: directive.request.scope,
      task: {
        id: taskId,
        prompt: directive.request.prompt,
        artifactName: directive.request.artifactName,
        source: "habitat-agent-worker"
      }
    });
  } catch (error) {
    return { ok: false, status: "running", taskId, code: clean(error?.code || error?.message, 80) || "provider_submit_failed" };
  }
  if (!submitted || submitted.ok !== true) {
    const code = String(submitted?.code || "provider_submit_failed");
    if (COMPLETION_REFUSALS.includes(code) || code === "provider_not_configured" || code === "provider_execution_disabled") {
      await complete(taskId, "failed", { code, detail: clean(submitted?.detail || submitted?.error, 240) });
      const verified = await readBack(taskId);
      return { ok: false, status: verified.task?.state === "failed" ? "failed" : "running", taskId, code };
    }
    // Concurrency, capacity and store failures are recoverable. Leave the ledger as it is: the
    // lease sweep requeues the delivery, and the stable key adopts the same execution next time.
    await progress(taskId, "provider dispatch deferred: " + code);
    return { ok: false, status: "running", taskId, code };
  }

  const executionId = String(submitted.executionId || "");
  await progress(taskId, "agent.run dispatched to " + provider + " execution " + executionId, false);
  const startedAt = epochMs();
  let lastHeartbeat = startedAt;
  let leaseLost = false;

  const renew = async () => {
    try {
      await request("POST", taskPath(taskId) + "/renew", {});
      return true;
    } catch (error) {
      if (error.status === 409) leaseLost = true;
      return false;
    }
  };

  let terminal = null;
  for (;;) {
    if (signal && signal.aborted) {
      await progress(taskId, "shutdown requested; execution stays running for lease recovery");
      return { ok: false, status: "running", taskId, executionId, code: "worker_shutdown" };
    }
    if (leaseLost) {
      return { ok: false, status: "running", taskId, executionId, code: "lease_lost" };
    }
    let status;
    try {
      status = await gateway.status(executionId);
    } catch (error) {
      status = { ok: false, code: clean(error?.code || error?.message, 80) || "provider_status_failed" };
    }
    if (status && status.ok === true && TERMINAL_PROVIDER_STATES.includes(String(status.state))) {
      terminal = String(status.state);
      break;
    }
    if (status && status.ok === false && status.code === "dispatch_indeterminate") {
      // The provider may or may not have started. Reporting a terminal state would lie; retrying
      // would duplicate. The lease and the durable row are the recovery path.
      await progress(taskId, "dispatch outcome is indeterminate; awaiting lease recovery");
      return { ok: false, status: "running", taskId, executionId, code: "dispatch_indeterminate" };
    }
    if (epochMs() - startedAt >= Math.max(1000, Number(maxExecutionMs) || 0)) {
      await progress(taskId, "agent execution is still running at " + provider + "; lease will recover it");
      return { ok: false, status: "running", taskId, executionId, code: "execution_deadline_exceeded" };
    }
    if (epochMs() - lastHeartbeat >= Math.max(100, Number(heartbeatEveryMs) || 1000)) {
      lastHeartbeat = epochMs();
      const renewed = await renew();
      if (!renewed && leaseLost) {
        return { ok: false, status: "running", taskId, executionId, code: "lease_lost" };
      }
      await progress(taskId, "agent execution " + executionId + " is " + String(status?.state || "running"));
    }
    await sleep(Math.max(10, Number(pollMs) || 1000));
  }

  const evidenceBase = { executionId, providerId: provider, state: terminal };

  if (terminal !== "succeeded") {
    // Best effort: a failed task should not leave a non-terminal execution row behind. A failure
    // here does not block the task failure, because the task state is already truthful.
    if (typeof gateway.reconcileTask === "function") {
      try { await gateway.reconcileTask({ taskId, outcome: "failed" }); } catch { /* the lease still recovers it */ }
    }
    await complete(taskId, "failed", { ...evidenceBase, code: "agent_execution_" + terminal });
    const verified = await readBack(taskId);
    const state = verified.task?.state || "running";
    return {
      ok: false,
      status: state === "failed" ? "failed" : "running",
      taskId,
      executionId,
      code: state === "failed" ? "agent_execution_" + terminal : "completion_not_visible"
    };
  }

  let result;
  try {
    result = await gateway.result(executionId);
  } catch (error) {
    result = { ok: false, code: clean(error?.code || error?.message, 80) || "provider_result_failed" };
  }
  if (!result || result.ok !== true) {
    await progress(taskId, "provider result is not available yet; lease will recover it");
    return { ok: false, status: "running", taskId, executionId, code: String(result?.code || "provider_result_failed") };
  }

  let verdict;
  try {
    // A restarted worker adopts an execution from D1, which does not store the full task body.
    // The directive it just re-read from the durable task row supplies the objective; the verifier
    // still re-derives the manifest and bytes independently and must match this objective.
    verdict = await gateway.verify(executionId, { task: { objective: directive.request.prompt } });
  } catch (error) {
    verdict = { ok: false, code: clean(error?.code || error?.message, 80) || "verification_unavailable" };
  }
  if (!verdict || verdict.ok !== true || verdict.verified !== true) {
    await complete(taskId, "failed", {
      ...evidenceBase,
      code: "verification_refused",
      reason: clean(redactSensitiveText(verdict?.reason || verdict?.code, { max: 240 }), 240) || "the independent verifier did not accept the result"
    });
    const verified = await readBack(taskId);
    return {
      ok: false,
      status: verified.task?.state === "failed" ? "failed" : "running",
      taskId,
      executionId,
      code: verified.task?.state === "failed" ? "verification_refused" : "completion_not_visible"
    };
  }

  const rawArtifacts = Array.isArray(result.artifacts) ? result.artifacts : [];
  if (rawArtifacts.length > MAX_ARTIFACTS) {
    await complete(taskId, "failed", {
      ...evidenceBase,
      code: "verification_refused",
      reason: "provider_artifact_count_exceeded"
    });
    const verified = await readBack(taskId);
    return {
      ok: false,
      status: verified.task?.state === "failed" ? "failed" : "running",
      taskId,
      executionId,
      code: verified.task?.state === "failed" ? "verification_refused" : "completion_not_visible"
    };
  }
  const evidence = {
    ...evidenceBase,
    verified: true,
    verifierId: clean(verdict.verifierId, 120) || null,
    verificationScope: clean(verdict.verificationScope, 80) || null,
    taskCorrectnessVerified: verdict.taskCorrectnessVerified === true,
    summary: clean(redactSensitiveText(result.summary, { max: 400 }), 400) || null,
    artifacts: rawArtifacts.map((item) => clean(redactSensitiveText(item, { max: 200 }), 200))
  };
  // Fail closed. A task may not report success unless the durable execution ledger proves that
  // every execution for this task is terminal, durably written and owned by this task. Each refusal
  // below returns before the completion request, so no `/complete` call is made.
  if (typeof gateway.reconcileTask !== "function") {
    await progress(taskId, "provider execution ledger is not attached; completion refused");
    return { ok: false, status: "running", taskId, executionId, code: "execution_ledger_unavailable" };
  }
  let closure;
  try {
    closure = await gateway.reconcileTask({ taskId, outcome: "completed", executionId });
  } catch (error) {
    closure = { ok: false, code: clean(error?.code || error?.message, 80) || "execution_closure_failed" };
  }
  const refusal = (code) => {
    progress(taskId, "durable execution closure is inconsistent: " + code).catch(() => {});
    return { ok: false, status: "running", taskId, executionId, code };
  };
  if (!closure || closure.ok !== true) return refusal(String(closure?.code || "execution_closure_failed"));
  if (closure.durable !== true) return refusal("execution_ledger_not_durable");
  if (closure.terminal !== true) return refusal("execution_ledger_not_terminal");
  const completed = await complete(taskId, "completed", evidence);
  if (!completed.ok) {
    return { ok: false, status: "running", taskId, executionId, code: completed.code };
  }
  const verified = await readBack(taskId);
  if (verified.task?.state !== "completed") {
    return { ok: false, status: "running", taskId, executionId, code: "task_readback_mismatch" };
  }
  return { ok: true, status: "completed", taskId, executionId, acknowledgedAt, evidence };
}

/** True when the failure is worth another tick rather than a terminal write. Exported for callers. */
export function isRecoverableWorkerCode(code) {
  return RECOVERABLE_REFUSALS.includes(String(code || ""));
}
