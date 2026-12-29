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
 * Verification scope is explicit: this proves the provider result was persisted, integrity-bound and
 * re-read from durable storage. It does NOT prove the task objective was semantically satisfied.
 * That is a separate acceptance check and is reported as `taskCorrectnessVerified: false`.
 *
 * Nothing here contacts an external provider. Missing store, missing execution id, stale or
 * mismatched execution id, an empty result, and a missing objective all fail closed. Provider text
 * is redacted before it enters the durable record.
 */
import { createArtifactStore } from "./ax-artifact-store.mjs";
import { createD1ArtifactBackend } from "./d1-artifact-store.mjs";
import { createDurableArtifactVerifier } from "./ax-durable-artifact-verifier.mjs";
import { redactSensitiveText } from "./ax-log-redaction.mjs";

export const DURABLE_PROVIDER_VERIFIER_ID = "verifier:durable-provider-artifacts";
export const DURABLE_PROVIDER_VERIFICATION_SCOPE = "provider_result_persistence";
const TASK_ID = /^[A-Za-z0-9_-]{1,80}$/;
const ARTIFACT_NAME = "provider-result.json";
const MAX_PROVIDER_ARTIFACTS = 20;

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
      verificationScope: DURABLE_PROVIDER_VERIFICATION_SCOPE,
      taskCorrectnessVerified: false,
      reason: clean(reason, 240) || "provider_artifact_unverified"
    });
    if (!TASK_ID.test(id)) return refuse("provider_task_id_invalid");
    if (!execution) return refuse("provider_execution_id_missing");
    const objective = clean(task?.objective, 4000);
    if (!objective) return refuse("provider_objective_missing");

    const summary = result?.summary === null || result?.summary === undefined
      ? null
      : clean(redactSensitiveText(result.summary, { max: 2000 }), 2000) || null;
    const rawArtifacts = Array.isArray(result?.artifacts) ? result.artifacts : [];
    if (rawArtifacts.length > MAX_PROVIDER_ARTIFACTS) return refuse("provider_artifact_count_exceeded");
    const providerArtifacts = rawArtifacts
      .map((item) => clean(redactSensitiveText(item, { max: 200 }), 200))
      .filter(Boolean);
    if (!summary && providerArtifacts.length === 0) return refuse("provider_result_empty");

    // Deterministic bytes: no wall clock, so replaying verification for the same execution yields
    // the same digest and the immutable manifest binding is idempotent.
    const record = {
      version: 1,
      taskId: id,
      executionId: execution,
      provider: clean(task?.providerId, 80) || null,
      source: "habitat-agent-worker",
      verificationScope: DURABLE_PROVIDER_VERIFICATION_SCOPE,
      taskCorrectnessVerified: false,
      providerArtifactCount: providerArtifacts.length,
      summary,
      // Provider-claimed names are recorded as data, never trusted as independent proof.
      artifacts: providerArtifacts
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
      if (boundRecord.verificationScope !== DURABLE_PROVIDER_VERIFICATION_SCOPE) {
        return refuse("provider_record_scope_mismatch", true);
      }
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
        result: { summary, artifacts: providerArtifacts }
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
    if (parsed?.verificationScope !== DURABLE_PROVIDER_VERIFICATION_SCOPE) {
      return refuse("provider_record_scope_mismatch", true);
    }
    if (parsed?.executionId !== execution) return refuse("provider_record_execution_mismatch", true);

    return {
      verified: true,
      durable: true,
      taskId: id,
      executionId: execution,
      verifierId: verdict.verifierId || verifierId,
      verificationScope: DURABLE_PROVIDER_VERIFICATION_SCOPE,
      taskCorrectnessVerified: false,
      reason: null
    };
  }

  return Object.freeze({
    verifierId,
    durable: true,
    ready: true,
    mode: "durable-provider-artifacts",
    verificationScope: DURABLE_PROVIDER_VERIFICATION_SCOPE,
    async verify({ task, executionId, result } = {}) {
      const taskId = clean(task?.id, 200);
      const execution = clean(executionId, 200);
      if (!taskId || !execution) {
        return {
          verified: false, durable: false, verifierId,
          taskId: taskId || null, executionId: execution || null,
          verificationScope: null, taskCorrectnessVerified: false,
          reason: "artifact_identity_missing"
        };
      }
      return verifyArtifact({ task, taskId, executionId, result });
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
