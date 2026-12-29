/**
 * Mission 031: harmless read-only autonomy proof.
 *
 * One deterministic task runs DETECT -> DIAGNOSE -> ASSIGN -> EXECUTE -> VERIFY -> RECORD ->
 * RECOVER. It reads the deployed staging process status, builds a canonical diagnosis, stores it
 * as an immutable durable artifact, independently re-derives and verifies it through the existing
 * durable artifact verifier, and records the verdict in the existing artifact verification
 * ledger. A retry or restart re-reads and re-verifies the same immutable artifact instead of
 * overwriting it. The proof never writes to staging data, enables a provider, or claims that the
 * task's business correctness was verified; its scope is the staging status diagnosis and the
 * durable artifact binding.
 */
import { artifactObjectiveDigest } from "./ax-artifact-store.mjs";
import { createDurableArtifactVerifier, DURABLE_VERIFIER_ID } from "./ax-durable-artifact-verifier.mjs";

export const AUTONOMY_PROOF_KIND = "autonomy.proof";
export const AUTONOMY_PROOF_NAME = "autonomy-proof.json";
export const AUTONOMY_PROOF_VERSION = 1;
export const AUTONOMY_PROOF_SCOPE = "staging_status_diagnosis_and_durable_artifact";
export const AUTONOMY_PROOF_VERIFIER_ID = DURABLE_VERIFIER_ID;

const COMMIT = /^[0-9a-f]{40}$/;
const TASK_ID = /^[A-Za-z0-9_-]{1,80}$/;

function text(value) {
  return String(value ?? "").trim();
}

function objectOrNull(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function boolOrNull(value) {
  return typeof value === "boolean" ? value : null;
}

function taskIdOf(task) {
  return text(task?.id ?? task?.delivery_id);
}

function codePart(value) {
  return text(value).replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase();
}

export function canonicalJson(value) {
  const stable = (input) => {
    if (Array.isArray(input)) return "[" + input.map(stable).join(",") + "]";
    if (input && typeof input === "object") {
      return "{" + Object.keys(input).sort().map((key) => JSON.stringify(key) + ":" + stable(input[key])).join(",") + "}";
    }
    return JSON.stringify(input ?? null);
  };
  return stable(value);
}

/**
 * Return null when the directive is not an autonomy.proof directive. Once the kind matches, every
 * malformed form fails closed with ok:false rather than falling through to another handler.
 */
export function parseAutonomyProofDirective(value) {
  const raw = String(value || "").replace(/^\/habitat-task\s*/i, "").trim();
  if (!/^autonomy\.proof(?:\s|$)/i.test(raw)) return null;
  const parts = raw.split(/\s+/);
  if (parts.length !== 2 || parts[0].toLowerCase() !== AUTONOMY_PROOF_KIND) {
    return { ok: false, kind: AUTONOMY_PROOF_KIND, code: "autonomy_proof_directive_invalid" };
  }
  const commit = parts[1].toLowerCase();
  if (!COMMIT.test(commit)) {
    return { ok: false, kind: AUTONOMY_PROOF_KIND, code: "autonomy_proof_commit_invalid" };
  }
  return { ok: true, kind: AUTONOMY_PROOF_KIND, commit };
}

/**
 * Pure diagnosis of one observed status document. It lists every observed failure/blocker but
 * never decides that the staging service is healthy just because a field was omitted. Missing
 * status data is diagnosed as unknown, not clean.
 */
export function diagnoseStagingStatus(status, { expectedCommit = null, requireStaging = true, includeMissing = true } = {}) {
  const root = objectOrNull(status);
  if (!root) return { ok: false, code: "status_invalid" };
  const components = objectOrNull(root.components) || {};
  const environmentSection = objectOrNull(components.environment);
  const schedulerSection = objectOrNull(components.scheduler);
  const recoverySection = objectOrNull(components.recovery);
  const gatewaySection = objectOrNull(components.providerGateway);
  const tasksSection = objectOrNull(components.tasks);
  const routesSection = objectOrNull(objectOrNull(components.api)?.routes);
  const environment = environmentSection || {};
  const scheduler = schedulerSection || {};
  const recovery = recoverySection || {};
  const gateway = gatewaySection || {};
  const tasks = tasksSection || {};
  const routes = routesSection || {};

  const rawCommit = text(root.commit).toLowerCase();
  const commit = COMMIT.test(rawCommit) ? rawCommit : null;
  const expected = text(expectedCommit).toLowerCase();
  const expectedSha = COMMIT.test(expected) ? expected : null;
  const stagingIdentityOk = environment.name === "staging" &&
    environment.marked === true &&
    environment.databaseGuardActive === true &&
    environment.productionDatabaseRefused !== true;
  const commitMatchesExpected = expectedSha ? commit === expectedSha : null;

  const blockers = new Set();
  const missingSections = [];
  if (!COMMIT.test(rawCommit)) {
    if (includeMissing) blockers.add("deployed_commit_unknown");
    else missingSections.push("commit");
  }
  if (requireStaging && !stagingIdentityOk) blockers.add("staging_identity_not_proven");
  if (commitMatchesExpected === false) blockers.add("commit_mismatch");
  if (!environmentSection) {
    if (!includeMissing) missingSections.push("environment");
  }

  const schedulerState = codePart(scheduler.state) || "unknown";
  if (schedulerSection) {
    if (!["healthy", "operational"].includes(schedulerState)) blockers.add("scheduler_" + schedulerState);
    if (scheduler.overrunBlocked === true) blockers.add("scheduler_overrun_blocked");
    if (scheduler.acknowledgementRequired === true) blockers.add("scheduler_acknowledgement_required");
    if (scheduler.stale === true) blockers.add("scheduler_stale");
  } else if (includeMissing) {
    blockers.add("scheduler_unknown");
  } else {
    missingSections.push("scheduler");
  }

  const recoveryState = codePart(recovery.state) || "unknown";
  if (recoverySection) {
    if (!["healthy", "observed"].includes(recoveryState)) blockers.add("recovery_" + recoveryState);
    if (numberOrNull(recovery.mountedCount) === 0) blockers.add("recovery_not_mounted");
  } else if (includeMissing) {
    blockers.add("recovery_unknown");
  } else {
    missingSections.push("recovery");
  }

  if (gatewaySection) {
    if (gateway.executionEnabled !== true) blockers.add("provider_execution_disabled");
    if (gateway.readyForDispatch !== true) blockers.add("provider_not_ready");
    for (const reason of (Array.isArray(gateway.reasons) ? gateway.reasons.slice(0, 10) : [])) {
      const part = codePart(reason);
      if (part) blockers.add(part);
    }
  } else if (includeMissing) {
    blockers.add("provider_execution_disabled");
    blockers.add("provider_not_ready");
  } else {
    missingSections.push("providerGateway");
  }

  if (routesSection) {
    if (routes.nexusRuntime !== true) blockers.add("nexus_runtime_not_mounted");
  } else if (includeMissing) {
    blockers.add("nexus_runtime_not_mounted");
  } else {
    missingSections.push("nexusRuntime");
  }
  if (!tasksSection && !includeMissing) missingSections.push("tasks");

  const blockerList = [...blockers].sort();
  const incomplete = missingSections.length > 0;
  const healthy = blockerList.length > 0 ? false : (incomplete ? null : true);
  const diagnosis = {
    schemaVersion: AUTONOMY_PROOF_VERSION,
    generatedAt: text(root.generatedAt) || null,
    commitSha: commit,
    expectedCommitSha: expectedSha,
    commitMatchesExpected,
    stagingIdentityOk,
    environment: {
      name: text(environment.name) || null,
      marked: environment.marked === true,
      databaseGuardActive: environment.databaseGuardActive === true,
      productionDatabaseRefused: environment.productionDatabaseRefused === true
    },
    health: { healthy, blockers: blockerList, incomplete, missing: missingSections },
    scheduler: {
      state: schedulerState,
      operational: boolOrNull(scheduler.operational),
      lastTickOutcome: text(scheduler.lastTickOutcome) || null,
      overrunBlocked: scheduler.overrunBlocked === true,
      acknowledgementRequired: scheduler.acknowledgementRequired === true,
      stale: scheduler.stale === true,
      missedTicks: numberOrNull(scheduler.missedTicks),
      lastRunAt: text(scheduler.lastTickFinishedAt || scheduler.lastRunAt) || null,
      code: text(scheduler.code) || null
    },
    recovery: {
      state: recoveryState,
      mountedCount: numberOrNull(recovery.mountedCount),
      observedCount: numberOrNull(recovery.observedCount),
      lastResult: text(recovery.lastResult) || null,
      lastSuccessfulRunAt: text(recovery.lastSuccessfulRunAt) || null,
      lastRunAt: text(recovery.lastRun?.finishedAt || recovery.lastRun?.startedAt) || null
    },
    providerGateway: {
      stage: text(gateway.stage) || null,
      durable: text(gateway.durable) || null,
      executionEnabled: gateway.executionEnabled === true,
      readyForDispatch: gateway.readyForDispatch === true,
      providersCount: numberOrNull(gateway.providers?.count),
      reasons: (Array.isArray(gateway.reasons) ? gateway.reasons.slice(0, 10) : []).map((item) => text(item)).filter(Boolean),
      artifactStoreDurable: text(gateway.artifacts?.durable) || null,
      artifactSchemaVerified: gateway.artifacts?.schema?.verified === true
    },
    nexusRuntime: { mounted: routes.nexusRuntime === true },
    tasks: {
      total: numberOrNull(tasks.total),
      queued: numberOrNull(tasks.queued),
      claimed: numberOrNull(tasks.claimed),
      running: numberOrNull(tasks.running),
      failed: numberOrNull(tasks.failed),
      completed: numberOrNull(tasks.completed),
      blocked: numberOrNull(tasks.blocked)
    }
  };
  return {
    ok: true,
    diagnosis,
    healthy: diagnosis.health.healthy,
    blockers: blockerList,
    stagingIdentityOk,
    commitMatchesExpected,
    commit
  };
}

function bindingError(code, extra = {}) {
  return { ok: false, code, ...extra };
}

/**
 * The proof objective binds durable task identity + exact commit. The task delivery row does not
 * carry the free-text mission objective, so the deterministic directive identity is the binding
 * subject; this stays identical across worker restarts and read-only verification.
 */
export function proofObjectiveFor(task, commit) {
  const taskId = taskIdOf(task);
  const sha = text(commit).toLowerCase();
  const explicit = text(task?.objective ?? task?.input?.objective);
  if (explicit) return explicit;
  if (!TASK_ID.test(taskId) || !COMMIT.test(sha)) return "";
  return AUTONOMY_PROOF_KIND + " " + taskId + " " + sha;
}

export function buildAutonomyProofRecord({ task, commit, diagnosis } = {}) {
  const taskId = taskIdOf(task);
  const sha = text(commit).toLowerCase();
  const objective = proofObjectiveFor(task, sha);
  if (!TASK_ID.test(taskId)) return bindingError("autonomy_proof_task_invalid");
  if (!objective) return bindingError("autonomy_proof_objective_missing");
  if (!COMMIT.test(sha)) return bindingError("autonomy_proof_commit_invalid");
  if (!diagnosis || typeof diagnosis !== "object" || Array.isArray(diagnosis)) {
    return bindingError("autonomy_proof_diagnosis_invalid");
  }
  const record = {
    version: AUTONOMY_PROOF_VERSION,
    kind: AUTONOMY_PROOF_KIND,
    taskId,
    objectiveSha256: artifactObjectiveDigest(objective),
    commitSha: sha,
    verificationScope: AUTONOMY_PROOF_SCOPE,
    // Explicit boundary: this proves the diagnosis and artifact binding, never that a business
    // decision or external action was correct.
    taskCorrectnessVerified: false,
    diagnosis
  };
  return { ok: true, record, content: JSON.stringify(record, null, 2) + "\n" };
}

function validateRecordBinding(record, { taskId, objective, commit, diagnosis = null }) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return bindingError("proof_artifact_invalid");
  if (record.version !== AUTONOMY_PROOF_VERSION) return bindingError("proof_artifact_version_mismatch");
  if (record.kind !== AUTONOMY_PROOF_KIND) return bindingError("proof_artifact_kind_mismatch");
  if (text(record.taskId) !== taskId) return bindingError("proof_artifact_task_mismatch");
  if (text(record.objectiveSha256) !== artifactObjectiveDigest(objective)) return bindingError("proof_artifact_objective_mismatch");
  if (text(record.commitSha).toLowerCase() !== commit) return bindingError("proof_artifact_commit_mismatch");
  if (record.verificationScope !== AUTONOMY_PROOF_SCOPE) return bindingError("proof_artifact_scope_mismatch");
  if (record.taskCorrectnessVerified !== false) return bindingError("proof_artifact_scope_overclaim");
  if (diagnosis !== null && canonicalJson(record.diagnosis) !== canonicalJson(diagnosis)) {
    return bindingError("proof_artifact_diagnosis_mismatch");
  }
  if (!record.diagnosis || typeof record.diagnosis !== "object" || Array.isArray(record.diagnosis)) {
    return bindingError("proof_artifact_diagnosis_invalid");
  }
  return { ok: true, record };
}

function evidenceFor({ taskId, commit, record, artifact, verification, recovered }) {
  const fullBlockers = Array.isArray(record.diagnosis?.health?.blockers)
    ? record.diagnosis.health.blockers.map((item) => text(item)).filter(Boolean)
    : [];
  const evidence = {
    kind: AUTONOMY_PROOF_KIND,
    taskId,
    commitSha: commit,
    artifact: {
      sha256: artifact.sha256,
      bytes: artifact.bytes,
      durable: artifact.durable === true
    },
    verification: {
      verifierId: verification.verifierId || DURABLE_VERIFIER_ID,
      state: "verified",
      persisted: true,
      durable: true
    },
    diagnosis: {
      healthy: record.diagnosis?.health?.healthy === true,
      // The durable artifact keeps the complete diagnosis. The task evidence column is bounded, so
      // it carries the count plus the leading observed blockers, trimmed only to fit that column.
      blockers: fullBlockers.slice(0, 3),
      blockerCount: fullBlockers.length
    },
    recovered: recovered === true
  };
  while (JSON.stringify(evidence).length > 480 && evidence.diagnosis.blockers.length > 0) {
    evidence.diagnosis.blockers.pop();
  }
  return evidence;
}

async function readStoredRecord({ store, taskId, objective, commit, artifactId = null, diagnosis = null }) {
  const manifestRead = await store.manifest({ taskId });
  if (!manifestRead.ok) return bindingError(manifestRead.code === "missing" ? "proof_manifest_missing" : "proof_manifest_unreadable");
  const manifest = manifestRead.manifest;
  if (artifactId && text(manifest.sha256) !== artifactId) return bindingError("proof_manifest_artifactId_mismatch");
  if (manifest.durable !== true) return bindingError("artifact_not_durable");
  const artifactIdFinal = text(manifest.sha256 || manifest.artifactId);
  const read = await store.get({ artifactId: artifactIdFinal, taskId });
  if (!read.ok) return bindingError("proof_artifact_unreadable", { detail: read.code || "unreadable" });
  let record;
  try {
    record = JSON.parse(read.text);
  } catch {
    return bindingError("proof_artifact_invalid_json");
  }
  const bound = validateRecordBinding(record, { taskId, objective, commit, diagnosis });
  if (!bound.ok) return bound;
  return { ok: true, manifest, artifactId: artifactIdFinal, record: bound.record, bytes: read.length, text: read.text };
}

/**
 * Verify a proof from durable storage and record the independent verifier verdict. An existing
 * immutable artifact for this task is re-verified and reused; it is never overwritten. A bad
 * existing binding or a failed verifier refuses completion.
 */
export async function verifyAndRecordAutonomyProof({
  task, commit, status = null, statusProvider = null, store, verifier, now = () => new Date().toISOString()
} = {}) {
  const taskId = taskIdOf(task);
  const sha = text(commit).toLowerCase();
  const objective = proofObjectiveFor(task, sha);
  if (!TASK_ID.test(taskId) || !objective) return bindingError("autonomy_proof_task_invalid");
  if (!COMMIT.test(sha)) return bindingError("autonomy_proof_commit_invalid");
  if (!store || store.durable !== true) return bindingError("autonomy_proof_artifact_store_not_durable", { retryable: true });
  if (!verifier || typeof verifier.verify !== "function") return bindingError("autonomy_proof_verifier_unavailable", { retryable: true });

  let existing;
  try {
    existing = await store.manifest({ taskId });
  } catch {
    return bindingError("autonomy_proof_artifact_store_unavailable", { retryable: true });
  }

  let recovered = false;
  let artifactId;
  if (existing.ok) {
    // Replay/recovery reads the immutable artifact only. A sleeping staging instance or a fresh
    // status outage cannot block repair of an already-completed proof.
    recovered = true;
    const stored = await readStoredRecord({ store, taskId, objective, commit: sha });
    if (!stored.ok) return bindingError(stored.code === "proof_manifest_unreadable" ? "autonomy_proof_artifact_store_unavailable" : stored.code, { retryable: stored.code === "autonomy_proof_artifact_store_unavailable" });
    artifactId = stored.artifactId;
  } else if (existing.code === "missing") {
    let resolvedStatus = status;
    if (resolvedStatus === null || resolvedStatus === undefined) {
      if (typeof statusProvider !== "function") return bindingError("autonomy_proof_status_unavailable", { retryable: true });
      try {
        resolvedStatus = await statusProvider();
      } catch {
        return bindingError("autonomy_proof_status_unavailable", { retryable: true });
      }
    }
    const diagnosed = diagnoseStagingStatus(resolvedStatus, { expectedCommit: sha, requireStaging: true });
    if (!diagnosed.ok) return bindingError("autonomy_proof_status_invalid");
    if (!diagnosed.stagingIdentityOk) return bindingError("autonomy_proof_staging_identity_not_proven");
    if (diagnosed.commit !== sha) return bindingError("autonomy_proof_commit_mismatch");
    const built = buildAutonomyProofRecord({ task, commit: sha, diagnosis: diagnosed.diagnosis });
    if (!built.ok) return built;
    let written;
    try {
      written = await store.put({
        taskId,
        objective,
        name: AUTONOMY_PROOF_NAME,
        content: built.content,
        contentType: "application/json"
      });
    } catch {
      return bindingError("autonomy_proof_artifact_store_unavailable", { retryable: true });
    }
    if (!written.ok) {
      const code = written.code === "artifact_conflict" ? "autonomy_proof_artifact_conflict" : "autonomy_proof_artifact_store_unavailable";
      return bindingError(code, { retryable: code !== "autonomy_proof_artifact_conflict", detail: written.code || null });
    }
    artifactId = text(written.manifest?.sha256 || written.manifest?.artifactId);
    if (!/^[a-f0-9]{64}$/.test(artifactId)) return bindingError("autonomy_proof_artifact_invalid");
  } else {
    return bindingError("autonomy_proof_artifact_store_unavailable", { retryable: true });
  }

  let verdict;
  try {
    verdict = await verifier.verify({ task: { id: taskId, objective } });
  } catch {
    return bindingError("autonomy_proof_verification_failed", { retryable: true, detail: "verifier_error" });
  }
  if (!verdict || verdict.verified !== true || verdict.persisted !== true || verdict.durable !== true || text(verdict.artifactId) !== artifactId) {
    const code = verdict?.reason === "durability_required"
      ? "autonomy_proof_artifact_store_not_durable"
      : "autonomy_proof_verification_failed";
    return bindingError(code, { retryable: code.includes("not_durable"), detail: text(verdict?.reason).slice(0, 160) || null });
  }

  const stored = await readStoredRecord({ store, taskId, objective, commit: sha, artifactId });
  if (!stored.ok) return bindingError("autonomy_proof_readback_failed", { detail: stored.code, retryable: stored.code.includes("unavailable") });

  const rawBackend = store.backend?.raw;
  if (!rawBackend || typeof rawBackend.getVerification !== "function") {
    return bindingError("autonomy_proof_verification_backend_unavailable", { retryable: true });
  }
  let recorded;
  try {
    recorded = await rawBackend.getVerification({ taskId, artifactId });
  } catch {
    return bindingError("autonomy_proof_verification_readback_failed", { retryable: true });
  }
  if (!recorded ||
      recorded.state !== "verified" ||
      text(recorded.verifierId) !== text(verdict.verifierId || DURABLE_VERIFIER_ID) ||
      text(recorded.objectiveSha256) !== stored.record.objectiveSha256) {
    return bindingError("autonomy_proof_verification_not_persisted", { retryable: false });
  }

  return {
    ok: true,
    recovered,
    recordedAt: now(),
    evidence: evidenceFor({
      taskId,
      commit: sha,
      record: stored.record,
      artifact: { name: stored.manifest.name, sha256: artifactId, bytes: stored.bytes, durable: stored.manifest.durable === true },
      verification: verdict,
      recovered
    })
  };
}

/**
 * Read-only post-restart verification: re-read the manifest, immutable bytes, the recorded durable
 * verification verdict and the task-bound subject. No write method is called.
 */
export async function verifyAutonomyProofReadOnly({ task, commit, evidence, store } = {}) {
  const checks = [];
  const add = (name, ok, detail = "") => checks.push({ name, ok: ok === true, detail: text(detail).slice(0, 200) });
  const taskId = taskIdOf(task);
  const sha = text(commit).toLowerCase();
  const objective = proofObjectiveFor(task, sha);
  add("binding.task", TASK_ID.test(taskId) && Boolean(objective), taskId);
  add("binding.commit", COMMIT.test(sha), sha);
  if (!TASK_ID.test(taskId) || !objective || !COMMIT.test(sha)) {
    return { ok: false, code: "proof_binding_invalid", readOnly: true, checks };
  }
  if (!store || store.durable !== true) {
    add("storage.durable", false, store?.backend?.name || "missing");
    return { ok: false, code: "artifact_store_not_durable", readOnly: true, checks };
  }
  add("storage.durable", true, store.authoritative || "durable");

  let parsed = evidence;
  if (typeof parsed === "string") {
    try { parsed = JSON.parse(parsed); } catch { parsed = null; }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    add("evidence.present", false, "missing");
    return { ok: false, code: "proof_evidence_invalid", readOnly: true, checks };
  }
  add("evidence.kind", parsed.kind === AUTONOMY_PROOF_KIND, parsed.kind);
  add("evidence.task", text(parsed.taskId) === taskId, parsed.taskId);
  add("evidence.commit", text(parsed.commitSha).toLowerCase() === sha, parsed.commitSha);
  const artifactId = text(parsed.artifact?.sha256);
  add("evidence.artifact_id", /^[a-f0-9]{64}$/.test(artifactId), artifactId.slice(0, 12));
  add("evidence.artifact_durable", parsed.artifact?.durable === true, parsed.artifact?.durable);
  add("evidence.verification", text(parsed.verification?.verifierId) === DURABLE_VERIFIER_ID &&
    parsed.verification?.state === "verified" &&
    parsed.verification?.persisted === true &&
    parsed.verification?.durable === true, parsed.verification?.state);
  if (checks.some((item) => !item.ok)) {
    return { ok: false, code: "proof_evidence_invalid", readOnly: true, checks };
  }

  let verified;
  try {
    verified = await store.verify({ taskId, objective, artifactId });
  } catch {
    add("artifact.verify_read", false, "error");
    return { ok: false, code: "artifact_store_unavailable", readOnly: true, checks };
  }
  add("artifact.verify_read", true, "read");
  add("artifact.verified", verified?.verified === true, verified?.reason || "");
  add("artifact.durable", verified?.durable === true, verified?.durable);
  add("artifact.id", text(verified?.artifactId) === artifactId, verified?.artifactId);

  const stored = await readStoredRecord({ store, taskId, objective, commit: sha, artifactId });
  add("artifact.readback", stored.ok === true, stored.ok ? stored.code : stored.code);
  if (stored.ok) {
    add("artifact.bytes", stored.bytes === numberOrNull(parsed.artifact?.bytes), stored.bytes + " vs " + parsed.artifact?.bytes);
    add("artifact.name", stored.manifest.name === AUTONOMY_PROOF_NAME, stored.manifest.name);
    const fullHealth = stored.record.diagnosis?.health || {};
    const compact = parsed.diagnosis || {};
    const diagnosisSummaryMatches = compact.health
      ? canonicalJson(stored.record.diagnosis) === canonicalJson(compact)
      : compact.healthy === (fullHealth.healthy === true) &&
        numberOrNull(compact.blockerCount) === (Array.isArray(fullHealth.blockers) ? fullHealth.blockers.length : -1) &&
        Array.isArray(compact.blockers) &&
        compact.blockers.every((item) => Array.isArray(fullHealth.blockers) && fullHealth.blockers.includes(item));
    add("artifact.diagnosis", diagnosisSummaryMatches, "compared");
  }

  const rawBackend = store.backend?.raw;
  if (!rawBackend || typeof rawBackend.getVerification !== "function") {
    add("verification.backend", false, "unavailable");
  } else {
    let recorded = null;
    try {
      recorded = await rawBackend.getVerification({ taskId, artifactId });
    } catch {
      recorded = null;
    }
    add("verification.backend", true, "read");
    add("verification.present", Boolean(recorded), recorded ? recorded.updatedAt : "");
    add("verification.state", recorded?.state === "verified", recorded?.state);
    add("verification.verifier", text(recorded?.verifierId) === DURABLE_VERIFIER_ID, recorded?.verifierId);
    add("verification.objective", text(recorded?.objectiveSha256) === artifactObjectiveDigest(objective), "compared");
  }

  const failed = checks.filter((item) => item.ok !== true);
  return {
    ok: failed.length === 0,
    code: failed.length === 0 ? null : "proof_readback_failed",
    readOnly: true,
    taskId,
    commitSha: sha,
    artifactId,
    checks
  };
}

/**
 * Bounded summary for the existing cockpit. Every field is copied from a verified proof evidence
 * document or a truthful unknown; nothing is inferred as verified.
 */
export function summarizeAutonomyProofEvidence(value) {
  const model = objectOrNull(value);
  if (!model) {
    return {
      observed: false,
      available: false,
      verified: false,
      taskId: null,
      missionId: null,
      taskState: null,
      commitSha: null,
      updatedAt: null,
      recovered: null,
      note: "No autonomy proof readback was supplied."
    };
  }
  let rawEvidence = model.evidence;
  if (typeof rawEvidence === "string") {
    try { rawEvidence = JSON.parse(rawEvidence); } catch { rawEvidence = null; }
  }
  const evidence = objectOrNull(rawEvidence) || null;
  const diagnosis = objectOrNull(evidence?.diagnosis) || null;
  const verification = objectOrNull(evidence?.verification) || null;
  const artifact = objectOrNull(evidence?.artifact) || null;
  const verified = Boolean(evidence) &&
    evidence.kind === AUTONOMY_PROOF_KIND &&
    verification?.state === "verified" &&
    verification?.persisted === true &&
    verification?.durable === true &&
    artifact?.durable === true;
  return {
    observed: model.observed !== false,
    available: model.available === true && Boolean(evidence),
    verified,
    taskId: text(model.taskId || evidence?.taskId) || null,
    missionId: text(model.missionId) || null,
    taskState: text(model.taskState) || null,
    commitSha: text(evidence?.commitSha || null) || null,
    updatedAt: text(model.updatedAt) || null,
    recovered: typeof model.recovered === "boolean" ? model.recovered : (evidence ? evidence.recovered === true : null),
    artifact: artifact ? {
      name: text(artifact.name) || null,
      sha256: text(artifact.sha256) || null,
      bytes: numberOrNull(artifact.bytes),
      durable: artifact.durable === true
    } : null,
    verification: verification ? {
      verifierId: text(verification.verifierId) || null,
      state: text(verification.state) || null,
      persisted: verification.persisted === true,
      durable: verification.durable === true,
      scope: text(verification.scope) || null
    } : null,
    diagnosis: diagnosis ? {
      healthy: typeof diagnosis.healthy === "boolean"
        ? diagnosis.healthy
        : typeof diagnosis.health?.healthy === "boolean" ? diagnosis.health.healthy : null,
      blockers: Array.isArray(diagnosis.blockers)
        ? diagnosis.blockers.slice(0, 20)
        : Array.isArray(diagnosis.health?.blockers) ? diagnosis.health.blockers.slice(0, 20) : [],
      blockerCount: numberOrNull(diagnosis.blockerCount ?? diagnosis.health?.blockers?.length),
      schedulerState: diagnosis.scheduler?.state || null,
      schedulerOverrunBlocked: boolOrNull(diagnosis.scheduler?.overrunBlocked),
      schedulerAcknowledgementRequired: boolOrNull(diagnosis.scheduler?.acknowledgementRequired),
      recoveryState: diagnosis.recovery?.state || null,
      recoveryMountedCount: numberOrNull(diagnosis.recovery?.mountedCount),
      providerExecutionEnabled: boolOrNull(diagnosis.providerGateway?.executionEnabled),
      providerReadyForDispatch: boolOrNull(diagnosis.providerGateway?.readyForDispatch)
    } : null,
    note: text(model.note) || (evidence ? "Read from the latest completed autonomy.proof task." : "No completed autonomy proof task evidence is available.")
  };
}

/**
 * Production wiring for the gateway completion gate. Lazy providers keep the runtime dependency
 * out of construction order; a non-durable/missing artifact store or missing status refuses a new
 * proof instead of falling back. An existing immutable artifact is replay-verified without a
 * fresh status read. Exported so the real wiring is unit-testable without booting the full server
 * module.
 */
export function createAutonomyProofVerifier({
  artifacts = () => null,
  statusProvider = null,
  verifierFactory = createDurableArtifactVerifier
} = {}) {
  return async function autonomyProofVerifier({ task, commit } = {}) {
    let store = null;
    try {
      store = typeof artifacts === "function" ? artifacts() : artifacts;
    } catch {
      store = null;
    }
    if (!store || store.durable !== true) {
      return { ok: false, code: "autonomy_proof_artifact_store_not_durable", retryable: true };
    }
    const backend = store.backend?.raw;
    if (!backend || typeof backend.recordVerification !== "function" || typeof backend.getVerification !== "function") {
      return { ok: false, code: "autonomy_proof_artifact_store_not_durable", retryable: true };
    }
    const verifier = verifierFactory({ store, backend, requireDurable: true });
    return verifyAndRecordAutonomyProof({
      task, commit, statusProvider: typeof statusProvider === "function" ? statusProvider : null, store, verifier
    });
  };
}

/**
 * Read-only provider for the existing cockpit. It reads the latest terminal autonomy.proof task
 * delivery row and returns its parsed evidence, or a truthful absent/unavailable state. The ledger
 * query comes from the same gateway repository used everywhere else; no second store is created.
 */
export function createAutonomyProofLedgerProvider({ repositoryProvider = () => null } = {}) {
  return async function autonomyProofProvider() {
    let repository = null;
    try {
      repository = typeof repositoryProvider === "function" ? repositoryProvider() : repositoryProvider;
    } catch {
      repository = null;
    }
    if (!repository || typeof repository.query !== "function") {
      return { observed: true, available: false, note: "The task delivery ledger is not attached." };
    }
    let rows;
    try {
      rows = await repository.query(
        "SELECT delivery_id, mission_id, state, last_error, updated_at FROM habitat_ax_task_deliveries WHERE kind = ? ORDER BY updated_at DESC LIMIT 5",
        [AUTONOMY_PROOF_KIND]
      );
    } catch {
      return { observed: false, available: false, note: "The autonomy proof ledger could not be read." };
    }
    const row = (Array.isArray(rows) ? rows : []).find((item) => ["completed", "failed"].includes(text(item?.state)));
    if (!row) return { observed: true, available: false, note: "No completed autonomy proof task is recorded." };
    let evidence = null;
    try {
      const stored = row.last_error;
      evidence = typeof stored === "string" ? JSON.parse(stored) : (stored || null);
    } catch {
      evidence = null;
    }
    return {
      observed: true,
      available: row.state === "completed" && Boolean(evidence),
      taskId: row.delivery_id || null,
      missionId: row.mission_id || null,
      taskState: row.state || null,
      updatedAt: row.updated_at || null,
      evidence
    };
  };
}

