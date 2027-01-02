/**
 * `agent.provider` command adapter: an approved external agent executes a command task.
 *
 * This is the bridge between the command engine and the provider gateway. It adds no execution
 * authority of its own:
 *
 *  - the command engine still owns identity, claim, lease, fence and completion; this adapter only
 *    runs inside a task the worker has already claimed and fenced;
 *  - dispatch, capability scope, concurrency, timeout, cancellation and the audit trail come from
 *    `ax-agent-provider.mjs`, which refuses an unconfigured provider or an ungranted scope;
 *  - the output is written through the existing contained artifact capability, so the bytes are
 *    content-addressed, contained in one directory, and re-derived by the existing independent
 *    verifier. This adapter never marks anything verified and never reports a provider's own claim
 *    as evidence.
 *
 * Determinism: the provider idempotency key includes the command task id and its attempt, so a
 * redelivery of the same attempt adopts the same execution, while an explicit engine retry starts a
 * new one. The written record contains no wall-clock value, so replaying an execution produces
 * identical bytes and an identical digest.
 */
import path from "node:path";
import { CONTAINED_ARTIFACT_ADAPTER, createContainedArtifactAdapter } from "./ax-artifact-adapter.mjs";

export const AGENT_PROVIDER_ADAPTER = "agent.provider";

const PROVIDER_ID = /^[a-z][a-z0-9._-]{0,60}$/;
const ARTIFACT_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const TERMINAL = Object.freeze(["succeeded", "failed", "cancelled", "timeout"]);

function refusalText(refusal) {
  const parts = [String(refusal?.code || "provider_refused")];
  if (Array.isArray(refusal?.missing) && refusal.missing.length) parts.push("missing: " + refusal.missing.join(", "));
  if (refusal?.refusal) parts.push("prerequisite: " + String(refusal.refusal));
  if (refusal?.error) parts.push(String(refusal.error));
  if (typeof refusal?.limit === "string") parts.push(refusal.limit + "=" + String(refusal.value));
  return parts.join("; ").slice(0, 500);
}

/** Abort-aware sleep, so a cancelled task stops polling instead of waiting out the interval. */
function pause(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, Math.max(0, ms));
    signal?.addEventListener?.("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

/**
 * @param {object} options
 * @param {object} options.gateway       `createAgentProviderGateway(...)`; already holds the verifier
 * @param {string} [options.artifactsDir] absolute contained directory for the execution record
 * @param {object} [options.store]        artifact store, when the deployment uses one instead
 * @param {number} [options.pollMs]       status poll interval
 * @param {number} [options.maxWaitMs]    ceiling for one execution, under the worker's own deadline
 */
export function createProviderCommandAdapter({
  gateway,
  artifactsDir = null,
  store = null,
  pollMs = 50,
  maxWaitMs = 120_000,
  log = console
} = {}) {
  if (!gateway || typeof gateway.submit !== "function" || typeof gateway.status !== "function" || typeof gateway.result !== "function") {
    throw new Error("agent.provider needs the provider gateway (submit, status, result).");
  }
  if (!store && (typeof artifactsDir !== "string" || !path.isAbsolute(artifactsDir))) {
    throw new Error("agent.provider needs an absolute artifactsDir or an artifact store to make its output verifiable.");
  }
  const writer = createContainedArtifactAdapter({ artifactsDir, store, log })[CONTAINED_ARTIFACT_ADAPTER];
  const interval = Math.max(5, Math.min(5_000, Number(pollMs) || 50));
  const ceiling = Math.max(1_000, Math.min(24 * 60 * 60_000, Number(maxWaitMs) || 120_000));

  async function stop(executionId, reason) {
    try {
      await gateway.cancel(executionId);
    } catch (error) {
      log?.warn?.("AGENT_PROVIDER_CANCEL_FAILED", String(error?.message || error).slice(0, 160));
    }
    return { ok: false, error: reason };
  }

  async function run(task = {}, { signal, timeoutMs } = {}) {
    const input = task.input && typeof task.input === "object" ? task.input : {};
    const provider = String(input.provider || "").trim();
    if (!PROVIDER_ID.test(provider)) return { ok: false, error: "agent.provider needs a provider id matching [a-z][a-z0-9._-]{0,60}." };
    const prompt = String(input.prompt || "").trim();
    if (prompt.length < 3) return { ok: false, error: "agent.provider needs a prompt of at least 3 characters." };
    const scope = Array.isArray(input.scope) ? [...new Set(input.scope.map(value => String(value || "").trim()).filter(Boolean))] : ["research"];
    if (scope.length > 8) return { ok: false, error: "agent.provider accepts at most 8 scopes." };
    const artifactName = input.artifactName === undefined ? "provider-result.json" : String(input.artifactName);
    if (!ARTIFACT_NAME.test(artifactName) || artifactName.includes("..")) {
      return { ok: false, error: "agent.provider artifactName must match [A-Za-z0-9._-]{1,64} without '..'." };
    }

    // An already-aborted task has no work to cancel, so it must not cause a dispatch at all.
    if (signal?.aborted) return { ok: false, error: "provider execution cancelled before dispatch" };

    const attempt = Math.max(0, Number(task.attempts) || 0);
    const submitted = await gateway.submit({
      provider,
      taskId: String(task.id || ""),
      idempotencyKey: "command:" + String(task.id || "") + ":attempt:" + attempt,
      scope,
      task: { prompt, model: input.model ?? null }
    });
    if (!submitted.ok) return { ok: false, error: "provider dispatch refused: " + refusalText(submitted) };
    const executionId = submitted.executionId;

    const budget = Math.max(1_000, Math.min(ceiling, Number(timeoutMs) || ceiling));
    const deadline = Date.now() + budget;
    let state = String(submitted.state || "queued");
    while (!TERMINAL.includes(state)) {
      if (signal?.aborted) return stop(executionId, "provider execution cancelled because the task was aborted");
      if (Date.now() >= deadline) return stop(executionId, "provider execution timed out after " + budget + "ms");
      await pause(Math.min(interval, Math.max(0, deadline - Date.now())), signal);
      const checked = await gateway.status(executionId);
      if (!checked.ok) return { ok: false, error: "provider status unavailable: " + refusalText(checked) };
      state = String(checked.state || "queued");
    }
    if (state !== "succeeded") {
      return { ok: false, error: "provider execution ended " + state + " (" + executionId + ")" };
    }

    const collected = await gateway.result(executionId);
    if (!collected.ok) return { ok: false, error: "provider result unavailable: " + refusalText(collected) };
    // A deterministic record of what the provider returned. The provider's own "verified" flag is
    // deliberately not copied: verification is Habitat's, and the record's bytes are what gets
    // re-hashed.
    const record = {
      version: 1,
      taskId: String(task.id || ""),
      provider,
      executionId,
      providerExecutionId: submitted.providerExecutionId ?? null,
      summary: collected.summary ?? null,
      artifacts: Array.isArray(collected.artifacts) ? collected.artifacts : []
    };
    const written = await writer({
      id: task.id,
      objective: task.objective,
      input: { name: artifactName, content: JSON.stringify(record, null, 2) + "\n" }
    });
    if (!written.ok) return { ok: false, error: "provider output could not be recorded: " + String(written.error || "unknown") };

    return {
      ok: true,
      summary: ("Provider " + provider + " finished execution " + executionId.slice(0, 16) + "…; " + written.summary).slice(0, 2000),
      evidence: written.evidence,
      artifacts: written.artifacts,
      providerExecutionId: executionId
    };
  }

  return Object.freeze({ [AGENT_PROVIDER_ADAPTER]: run, artifactName: AGENT_PROVIDER_ADAPTER });
}
