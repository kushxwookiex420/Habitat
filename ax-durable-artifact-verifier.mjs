/**
 * Independent verification for durable artifacts.
 *
 * A provider's `verified` flag, summary or evidence strings are claims, not evidence. This verifier
 * reads the task's manifest and bytes back from durable storage, re-derives the digest, checks task
 * and objective binding, validates type/size/structure, and then records the verdict. It keeps no
 * process-local truth: a restart re-reads both the artifact and the recorded verdict.
 *
 * Failures are explicit. Missing/ambiguous/corrupt/unreadable artifacts are `rejected`; storage or
 * persistence failures are `verification_error`. A task is only told "verified" when every check
 * re-derived from storage succeeds.
 */
import { artifactObjectiveDigest, sha256Hex } from "./ax-artifact-store.mjs";
import { ARTIFACT_VERIFICATION_STATES } from "./d1-artifact-store.mjs";

export const DURABLE_VERIFIER_ID = "verifier:durable-artifacts";
export const ALLOWED_CONTENT_TYPES = Object.freeze([
  "application/json",
  "text/plain",
  "text/markdown"
]);

const TASK = /^[A-Za-z0-9_-]{1,80}$/;

function check(name, ok, detail = "") {
  return { name, ok: ok === true, detail: String(detail ?? "").slice(0, 240) };
}

function validateStructure(manifest, content, taskId) {
  const checks = [];
  const type = String(manifest.contentType || "");
  checks.push(check("content.type_allowed", ALLOWED_CONTENT_TYPES.includes(type), type || "missing"));
  checks.push(check("content.non_empty", content.length > 0, content.length + " bytes"));

  if (type === "application/json") {
    let parsed = null;
    try {
      parsed = JSON.parse(content);
    } catch {
      checks.push(check("content.json", false, "unparseable"));
      return checks;
    }
    checks.push(check("content.json", true, "parseable"));
    checks.push(check("content.json_object", Boolean(parsed) && typeof parsed === "object" && !Array.isArray(parsed), Array.isArray(parsed) ? "array" : typeof parsed));
    if (manifest.name === "provider-result.json") {
      checks.push(check("structure.version", parsed?.version === 1, parsed?.version));
      checks.push(check("structure.task", String(parsed?.taskId || "") === taskId, parsed?.taskId));
      checks.push(check("structure.artifacts", Array.isArray(parsed?.artifacts), Array.isArray(parsed?.artifacts) ? "array" : "missing"));
      checks.push(check("structure.summary", parsed?.summary === null || typeof parsed?.summary === "string", typeof parsed?.summary));
    }
  }
  return checks;
}

export function createDurableArtifactVerifier({
  store,
  backend,
  verifierId = DURABLE_VERIFIER_ID,
  requireDurable = false,
  now = () => new Date().toISOString()
} = {}) {
  if (!store || typeof store.verify !== "function" || typeof store.manifest !== "function") {
    throw new Error("Durable verifier requires the artifact store engine (verify/manifest/get).");
  }
  if (!backend || typeof backend.recordVerification !== "function" || typeof backend.getVerification !== "function") {
    throw new Error("Durable verifier requires a backend that persists verification state.");
  }

  async function record({ taskId, artifactId, state, objectiveSha256, checks, reason }) {
    if (!ARTIFACT_VERIFICATION_STATES.includes(state)) {
      return { ok: false, code: "invalid_state" };
    }
    try {
      return await backend.recordVerification({
        taskId,
        artifactId,
        state,
        verifierId,
        objectiveSha256,
        checks,
        reason,
        at: now()
      });
    } catch (error) {
      return { ok: false, code: "record_failed", error: String(error?.message || error).slice(0, 160) };
    }
  }

  async function verify({ task, adapterName = null, result = null } = {}) {
    const taskId = String(task?.id || "").trim();
    const objective = task?.objective ?? task?.input?.objective ?? "";
    const objectiveSha256 = objective ? artifactObjectiveDigest(objective) : null;
    const base = { verifierId, taskId, adapterName, providerClaimIgnored: true };

    if (!TASK.test(taskId)) {
      return { ...base, verified: false, state: "rejected", reason: "invalid_task_id", checks: [], persisted: false };
    }

    // A local filesystem store can verify bytes, but it cannot survive instance replacement. When
    // durability is required, a local-only artifact is refused instead of reported as verified.
    if (requireDurable && store.durable !== true) {
      const checks = [check("storage.durable", false, store.backend?.name || "unknown")];
      const recorded = await record({ taskId, artifactId: "none", state: "rejected", objectiveSha256, checks, reason: "durability_required" });
      return { ...base, verified: false, state: "rejected", reason: "durability_required", checks, artifactId: "none", persisted: recorded.ok === true };
    }

    let manifestRead;
    try {
      manifestRead = await store.manifest({ taskId });
    } catch (error) {
      const recorded = await record({ taskId, artifactId: "none", state: "verification_error", objectiveSha256, checks: [], reason: "storage_unavailable" });
      return { ...base, verified: false, state: "verification_error", reason: "storage_unavailable", detail: String(error?.message || error).slice(0, 160), checks: [], persisted: recorded.ok === true };
    }
    if (!manifestRead.ok) {
      const recorded = await record({
        taskId,
        artifactId: "none",
        state: "rejected",
        objectiveSha256,
        checks: [check("artifact.present", false, manifestRead.code || "missing")],
        reason: "artifact_missing"
      });
      return {
        ...base,
        verified: false,
        state: "rejected",
        reason: "artifact_missing",
        checks: [check("artifact.present", false, manifestRead.code || "missing")],
        persisted: recorded.ok === true
      };
    }

    const manifest = manifestRead.manifest;
    const artifactId = String(manifest.sha256 || manifest.artifactId || "none");
    if (requireDurable && manifest.durable !== true) {
      const checks = [check("artifact.durable", false, String(manifest.backend || "unknown"))];
      const recorded = await record({ taskId, artifactId, state: "rejected", objectiveSha256, checks, reason: "artifact_not_durable" });
      return { ...base, verified: false, state: "rejected", reason: "artifact_not_durable", checks, artifactId, persisted: recorded.ok === true };
    }
    const pending = await record({
      taskId,
      artifactId,
      state: "pending",
      objectiveSha256,
      checks: [check("verification.started", true, verifierId)],
      reason: null
    });
    if (!pending.ok) {
      return { ...base, verified: false, state: "verification_error", reason: "verification_not_persisted", checks: [], artifactId, persisted: false };
    }

    let report;
    try {
      report = await store.verify({ taskId, objective, artifactId });
    } catch (error) {
      const recorded = await record({ taskId, artifactId, state: "verification_error", objectiveSha256, checks: [], reason: "storage_unavailable" });
      return { ...base, verified: false, state: "verification_error", reason: "storage_unavailable", detail: String(error?.message || error).slice(0, 160), checks: [], artifactId, persisted: recorded.ok === true };
    }

    const checks = Array.isArray(report.checks) ? [...report.checks] : [];
    if (!report.verified) {
      const reason = String(report.reason || "artifact_verification_failed").slice(0, 240);
      const recorded = await record({ taskId, artifactId, state: "rejected", objectiveSha256, checks, reason });
      return { ...base, verified: false, state: "rejected", reason, checks, artifactId, persisted: recorded.ok === true };
    }

    let read;
    try {
      read = await store.get({ artifactId, taskId });
    } catch (error) {
      read = { ok: false, code: "unreadable", detail: String(error?.message || error).slice(0, 160) };
    }
    if (!read.ok) {
      checks.push(check("artifact.retrievable", false, read.code || "unreadable"));
      const recorded = await record({ taskId, artifactId, state: "verification_error", objectiveSha256, checks, reason: "artifact_unreadable" });
      return { ...base, verified: false, state: "verification_error", reason: "artifact_unreadable", checks, artifactId, persisted: recorded.ok === true };
    }
    checks.push(check("artifact.retrievable", true, read.length + " bytes"));

    const limits = store.limits || {};
    const ceiling = Number(limits.maxBytes || 0);
    checks.push(check("artifact.size", Number(manifest.bytes) === read.length && read.length > 0, read.length + " vs " + manifest.bytes));
    if (ceiling > 0) checks.push(check("artifact.within_limit", read.length <= ceiling, read.length + " <= " + ceiling));
    checks.push(check("artifact.name", /^[A-Za-z0-9._-]{1,64}$/.test(String(manifest.name || "")), manifest.name));

    const structure = validateStructure(manifest, read.text, taskId);
    checks.push(...structure);

    const failed = checks.filter(item => item.ok !== true);
    const state = failed.length === 0 ? "verified" : "rejected";
    const reason = failed.length === 0
      ? "artifact and manifest independently re-derived from durable storage"
      : failed.map(item => item.name).join(", ").slice(0, 240);
    const recorded = await record({ taskId, artifactId, state, objectiveSha256, checks, reason });
    if (!recorded.ok) {
      return { ...base, verified: false, state: "verification_error", reason: "verification_not_persisted", checks, artifactId, persisted: false };
    }

    return {
      ...base,
      verified: state === "verified",
      state,
      reason,
      checks,
      artifactId,
      artifact: { name: manifest.name, contentType: manifest.contentType, bytes: read.length, sha256: artifactId },
      durable: manifest.durable === true,
      persisted: true
    };
  }

  async function status({ taskId, artifactId = null } = {}) {
    const id = String(taskId || "").trim();
    if (!TASK.test(id)) return { ok: false, code: "invalid_task_id" };
    try {
      const record = await backend.getVerification({ taskId: id, artifactId });
      return { ok: true, record };
    } catch (error) {
      return { ok: false, code: "storage_unavailable", detail: String(error?.message || error).slice(0, 160) };
    }
  }

  return Object.freeze({
    verifierId,
    mode: "durable-artifacts",
    requireDurable,
    verify,
    status,
    record,
    limits: store.limits || {}
  });
}

/** Digest helper re-exported so a verifier caller can bind an objective without importing the store. */
export { sha256Hex };
