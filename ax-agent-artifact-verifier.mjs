/**
 * Durable artifact verification for provider-backed tasks.
 *
 * The provider worker used to refuse every task with `agent_artifact_verifier_unconfigured`: the
 * file verifier had no durable manifest adapter, so a result that was "verified" in one process
 * could not be re-derived after a restart. This module closes that gap without trusting the
 * provider or the worker:
 *
 *   - the provider result is written as a deterministic JSON record into the D1 artifact store;
 *   - the durable verifier re-reads the bytes and manifest from D1, re-hashes them, checks the
 *     task/objective binding and records its verdict;
 *   - the record is then read back and must name this exact task id and provider execution id;
 *   - the verdict returned to the gateway is bound to both ids and `durable: true`.
 *
 * Nothing here contacts an external provider. A missing store, a missing execution id, a stale or
 * mismatched execution id, and a missing objective all fail closed.
 */
import { createFileArtifactVerifier } from "./ax-agent-task-worker.mjs";
import { createArtifactStore } from "./ax-artifact-store.mjs";
import { createD1ArtifactBackend } from "./d1-artifact-store.mjs";
import { createDurableArtifactVerifier } from "./ax-durable-artifact-verifier.mjs";

export const DURABLE_PROVIDER_VERIFIER_ID = "verifier:durable-provider-artifacts";
const TASK_ID = /^[A-Za-z0-9_-]{1,80}$/;
const ARTIFACT_NAME = "provider-result.json";

function clean(value, max = 200) {
  if (value === null || value === undefined) return "";
  return String(value).replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * @param {object} options
 * @param {object} options.artifactStore  artifact store from `createArtifactStore`
 * @param {object} options.artifactBackend durable backend (must persist verification state)
 * @param {string} [options.verifierId]
 * @param {Function} [options.now]
 */
export function createDurableAgentArtifactVerifier({
  artifactStore,
  artifactBackend,
  verifierId = DURABLE_PROVIDER_VERIFIER_ID,
  now = () => new Date().toISOString()
} = {}) {
  if (
    !artifactStore ||
    typeof artifactStore.put !== "function" ||
    typeof artifactStore.get !== "function" ||
    artifactStore.durable !== true
  ) {
    throw new Error("The durable provider verifier needs a durable artifact store.");
  }
  if (
    !artifactBackend ||
    typeof artifactBackend.recordVerification !== "function" ||
    typeof artifactBackend.getVerification !== "function"
  ) {
    throw new Error("The durable provider verifier needs a backend that persists verification state.");
  }
  const durableVerifier = createDurableArtifactVerifier({
    store: artifactStore,
    backend: artifactBackend,
    verifierId,
    requireDurable: true,
    now
  });

  async function verifyArtifact({ task, taskId, executionId, result } = {}) {
    const id = clean(taskId, 200);
    const execution = clean(executionId, 200);
    const refuse = (reason, durable = false) => ({
      verified: false,
      durable,
      taskId: id || null,
      executionId: execution || null,
      verifierId,
      reason: clean(reason, 240) || "provider_artifact_unverified"
    });
    if (!TASK_ID.test(id)) return refuse("provider_task_id_invalid");
    if (!execution) return refuse("provider_execution_id_missing");
    const objective = clean(task?.objective, 4000);
    if (!objective) return refuse("provider_objective_missing");

    // Deterministic bytes: no wall clock, so replaying verification for the same execution yields
    // the same digest and the immutable manifest binding is idempotent.
    const record = {
      version: 1,
      taskId: id,
      executionId: execution,
      provider: clean(task?.providerId, 80) || null,
      source: "habitat-agent-worker",
      summary: result?.summary === null || result?.summary === undefined ? null : String(result.summary).slice(0, 2000),
      // The durable verifier's `provider-result.json` structure check requires an `artifacts`
      // array. These are provider-claimed names recorded as data, not independent proof.
      artifacts: Array.isArray(result?.artifacts)
        ? result.artifacts.map((item) => clean(item, 200)).filter(Boolean).slice(0, 100)
        : []
    };
    const content = JSON.stringify(record, null, 2) + "\n";

    // If the task is already bound, check the bound execution before writing anything new. A
    // different execution id must not orphan a second content-addressed object in the store.
    let existingManifest;
    try {
      existingManifest = await artifactStore.manifest({ taskId: id });
    } catch (error) {
      return refuse("artifact_store_unavailable: " + clean(error?.message || error, 160));
    }
    let written = { ok: true, reused: true };
    if (existingManifest?.ok) {
      let bound;
      try {
        bound = await artifactStore.get({ artifactId: existingManifest.manifest.artifactId, taskId: id });
      } catch (error) {
        return refuse("artifact_store_unavailable: " + clean(error?.message || error, 160), true);
      }
      if (!bound?.ok) return refuse("artifact_unreadable: " + clean(bound?.code, 160), true);
      let boundRecord = null;
      try { boundRecord = JSON.parse(bound.text); } catch { boundRecord = null; }
      if (!boundRecord || boundRecord.taskId !== id) return refuse("provider_record_task_mismatch", true);
      if (boundRecord.executionId !== execution) return refuse("provider_record_execution_mismatch", true);
      if (bound.text !== content) return refuse("provider_record_conflict", true);
    } else if (existingManifest?.code && existingManifest.code !== "missing") {
      return refuse("artifact_store_unavailable: " + clean(existingManifest.code, 160));
    } else {
      try {
        written = await artifactStore.put({
          taskId: id,
          objective,
          name: ARTIFACT_NAME,
          content,
          contentType: "application/json"
        });
      } catch (error) {
        return refuse("artifact_store_unavailable: " + clean(error?.message || error, 160));
      }
      if (!written?.ok) return refuse("artifact_not_durable: " + clean(written?.code || written?.detail, 160));
    }

    let verdict;
    try {
      verdict = await durableVerifier.verify({
        task: { id, objective },
        executionId: execution,
        result
      });
    } catch (error) {
      return refuse("verification_unavailable: " + clean(error?.message || error, 160));
    }
    if (
      verdict?.verified !== true ||
      verdict?.durable !== true ||
      verdict?.persisted !== true ||
      verdict?.taskId !== id
    ) {
      return refuse(verdict?.reason || "durable_verifier_refused", verdict?.durable === true);
    }

    // Bind the verified bytes to this exact execution. The artifact store reads the bytes back
    // from D1, so this is not the in-memory `record` object written above.
    let stored;
    try {
      stored = await artifactStore.get({ artifactId: verdict.artifactId, taskId: id });
    } catch (error) {
      return refuse("artifact_unreadable: " + clean(error?.message || error, 160), true);
    }
    if (!stored?.ok) return refuse("artifact_unreadable: " + clean(stored?.code, 160), true);
    let parsed;
    try {
      parsed = JSON.parse(stored.text);
    } catch {
      return refuse("provider_record_invalid_json", true);
    }
    if (parsed?.version !== 1 || parsed?.taskId !== id) return refuse("provider_record_task_mismatch", true);
    if (parsed?.executionId !== execution) return refuse("provider_record_execution_mismatch", true);

    return {
      verified: true,
      durable: true,
      taskId: id,
      executionId: execution,
      verifierId: verdict.verifierId || verifierId,
      reason: null
    };
  }

  // Reuse Habitat's existing artifact-count / identity guard. The durable record itself is the
  // required evidence; provider-claimed artifact names are kept inside that record, never trusted
  // as separate proof.
  const fileVerifier = createFileArtifactVerifier({ verifyArtifact, verifierId, require: 1 });
  return Object.freeze({
    verifierId,
    durable: true,
    ready: true,
    mode: "durable-provider-artifacts",
    async verify({ task, executionId, result } = {}) {
      return fileVerifier.verify({
        task,
        executionId,
        result: { ...(result || {}), artifacts: [ARTIFACT_NAME] }
      });
    }
  });
}

/**
 * Construct the D1-backed verifier used by `scripts/habitat-agent-worker.mjs`. Construction does
 * not contact D1; call `backend.verifySchema()` before claiming a task.
 */
export function createD1AgentArtifactVerifier({
  query,
  verifierId = DURABLE_PROVIDER_VERIFIER_ID,
  maxBytes = 262_144,
  now = () => new Date().toISOString()
} = {}) {
  const ceiling = Math.max(65_536, Math.min(1_048_576, Number(maxBytes) || 262_144));
  const artifactBackend = createD1ArtifactBackend({ query, maxBytes: ceiling, now });
  const artifactStore = createArtifactStore({ backend: artifactBackend, maxBytes: ceiling, now });
  const verifier = createDurableAgentArtifactVerifier({
    artifactStore,
    artifactBackend,
    verifierId,
    now
  });
  return Object.freeze({ artifactBackend, artifactStore, verifier });
}
