/**
 * Dedicated task recovery.
 *
 * One exact blocked `ci.status` delivery may move to `completed` only through this module. It is
 * deliberately separate from the claim and completion paths: it never calls claimTask,
 * claimNextTask, claimExpectedTask, completeTask or the legacy `/claim` route, never creates a
 * lease, never increments attempts, and never requeues.
 *
 * Authorization is a durable owner approval row plus a fresh owner attestation on every call. An
 * empty mission approvals array is never authorization; mission approvals are not consulted here.
 *
 * Concurrency is built from two database facts, not from a multi-statement transaction:
 *   1. `delivery_id` is unique in the recovery ledger, so one delivery has one recovery.
 *   2. the task update is a compare-and-set on `state = 'blocked' AND attempts = 1`.
 * A crash between the two leaves an explicit `pending` row. The replay path reads the task and
 * reconciles: a completed task whose persisted evidence matches this ledger row, task, mission and
 * pinned commit and passes the strict CI snapshot becomes `applied`; a still-blocked task may retry
 * the same approval; anything else refuses. A marker that names only the approval id is not proof.
 * No outcome is guessed.
 *
 * Mission advancement is intentionally not performed. Recovery success and mission completion are
 * different decisions. The owner must advance the mission through its own authorized path.
 */

import { createHash, randomBytes } from "node:crypto";
import { ownerVerifierFromEnv } from "./ax-owner-attestation.mjs";
import { createGithubCiVerifier } from "./ax-ci-verifier.mjs";
import { ACTIVE_MISSION_STATES, activeMissionStatusSqlList } from "./ax-mission-transition-policy.mjs";

// Capture time primitives once. Replacing Date.now or Date.parse after this module loads cannot
// move production expiry or reinterpret a stored instant. The remaining assumption is in-process
// code that replaces them before import, the same class as replacing globalThis.fetch.
const systemDateNow = Date.now;
const systemDateParse = Date.parse;
/** The only production clock. It is module-private and is never accepted from a caller. */
const trustedNow = () => systemDateNow();

export const RECOVERY_TASK_ID = "tsk_54cdfeb5-3bba-4f9a-ac52-0f971578c810";
export const RECOVERY_MISSION_ID = "msn_18f69f41d544628896237746";
export const RECOVERY_COMMIT_SHA = "2b032217b2ee876413ba904813112746567339a8";
export const RECOVERY_TASK_KIND = "ci.status";
export const RECOVERY_DIRECTIVE = "/habitat-task ci.status " + RECOVERY_COMMIT_SHA;
export const RECOVERY_APPROVAL_TTL_MS = 15 * 60_000;
// A pending row left by a crash may be retried only after this window. Before it, a second caller
// is refused: pending is not an invitation to execute.
export const RECOVERY_PENDING_STALE_MS = 5 * 60_000;
export const RECOVERY_ALLOWED_MISSION_STATES = ACTIVE_MISSION_STATES;
const ACTIVE_MISSION_SQL = activeMissionStatusSqlList();
// This task's run set: both workflows ran for the pinned commit and both are allowlisted.
// build.yml is optional; if present it is also checked by the verifier.
export const RECOVERY_REQUIRED_WORKFLOWS = Object.freeze([
  ".github/workflows/ax-pr-checks.yml",
  ".github/workflows/test_runner.yml"
]);
export const RECOVERY_ALLOWED_WORKFLOWS = Object.freeze([
  ...RECOVERY_REQUIRED_WORKFLOWS,
  ".github/workflows/build.yml"
]);
export const RECOVERY_ACTIVE_STATES = Object.freeze(["prepared", "queued", "acknowledged", "dispatched", "running", "blocked"]);
// Recovery evidence is persisted twice: on the task (`last_error`) and in the ledger
// (`ci_evidence_json`). 256 KiB matches the repository's existing artifact and MCP body ceiling
// (262_144) and keeps headroom below SQLite/D1 row limits. It is a boundary, not a target.
export const RECOVERY_EVIDENCE_MAX_BYTES = 262_144;
const UTF8 = new TextEncoder();

/** Serialized UTF-8 byte length of a string, or null when the value is not a string. */
export function recoveryEvidenceBytes(value) {
  if (typeof value !== "string") return null;
  try { return UTF8.encode(value).length; } catch { return null; }
}

/**
 * The one timestamp contract for recovery authorization. Owner approvals, the pending fence and
 * the task lease accept only a canonical UTC ISO-8601 instant with exactly three fractional
 * digits: YYYY-MM-DDTHH:MM:SS.sssZ. The value must round-trip through Date, so impossible dates
 * (for example 30 February) and out-of-range fields are rejected. Numeric strings, Julian day
 * values, keywords such as `now`, whitespace padding, timezone offsets, date-only values and
 * sub-millisecond fractions are rejected.
 */
export const RECOVERY_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Parse the strict recovery timestamp contract, or null. Callers must treat null as unusable. */
export function recoveryTimestampMs(value) {
  if (typeof value !== "string") return null;
  if (!RECOVERY_TIMESTAMP_PATTERN.test(value)) return null;
  const ms = systemDateParse(value);
  if (!Number.isFinite(ms)) return null;
  let roundTrip;
  try { roundTrip = new Date(ms).toISOString(); } catch { return null; }
  return roundTrip === value ? ms : null;
}

/**
 * Parse an approval expiry with the same strict contract. Kept as the named approval API; the
 * repository SQL enforces the equivalent shape and instant.
 */
export function approvalExpiryMs(value) {
  return recoveryTimestampMs(value);
}

/** Fail closed: a missing, empty or unparseable expiry is expired. */
export function approvalExpired(value, nowMs = systemDateNow()) {
  const ms = approvalExpiryMs(value);
  if (ms === null) return true;
  return ms <= Number(nowMs);
}

export function approveStatement({ taskId, missionId, commit }) {
  return ["task-recovery:v1:approve", String(taskId), String(missionId), String(commit).toLowerCase()].join(":");
}

export function applyStatement({ taskId, missionId, commit, approvalId }) {
  return ["task-recovery:v1:apply", String(taskId), String(missionId), String(commit).toLowerCase(), String(approvalId)].join(":");
}

export function attestationFields({ operation, taskId, missionId, commit, statement }) {
  return {
    operation: "tasks.recovery." + operation,
    project: "habitat",
    key: String(taskId),
    kind: "task-recovery",
    statement: String(statement),
    tags: [String(missionId), String(commit).toLowerCase()],
    confidence: null
  };
}

function refuse(code, extra = {}) {
  return { ok: false, code, ...extra };
}

/**
 * Verify a fresh owner attestation and consume its nonce in a shared store.
 * Signature replay is checked by the durable row, not by process memory, so two instances cannot
 * both accept the same attestation.
 */
export async function verifyRecoveryAttestation({ ownerVerifier, nonceStore, attestation, fields, ttlMs = RECOVERY_APPROVAL_TTL_MS } = {}) {
  if (!ownerVerifier || typeof ownerVerifier.verify !== "function") return refuse("owner_attestation_unavailable");
  if (!nonceStore || typeof nonceStore.useNonce !== "function") return refuse("owner_attestation_replay_unavailable");
  const verified = ownerVerifier.verify(fields, attestation, { consumeReplay: false });
  if (!verified.ok) return refuse(verified.code || "owner_attestation_invalid");
  const issuedMs = systemDateParse(String(attestation?.issuedAt || ""));
  if (!Number.isFinite(issuedMs)) return refuse("owner_attestation_invalid_time");
  const expiresAt = new Date(issuedMs + Number(ttlMs)).toISOString();
  let consumed;
  try {
    consumed = await nonceStore.useNonce("owner:" + String(verified.keyId || attestation?.keyId || "owner-1"), String(attestation?.nonce || ""), expiresAt);
  } catch {
    // A database failure is not a replay and not a successful consume. Fail closed as unavailable.
    return refuse("owner_attestation_replay_unavailable");
  }
  if (!consumed?.ok) {
    // The shared nonce store reports `nonce_replayed`; normalize it so every caller sees the
    // owner-attestation vocabulary and the route maps it to 403, not a 503 wiring error.
    const code = String(consumed?.code || "");
    return refuse(code === "nonce_replayed" ? "owner_attestation_replayed" : (code || "owner_attestation_replayed"));
  }
  return { ok: true, keyId: verified.keyId || attestation?.keyId || null, nonce: String(attestation?.nonce || "") };
}

export function parseMission(record) {
  if (!record) return null;
  let plan = null;
  try { plan = typeof record.record_json === "string" ? JSON.parse(record.record_json) : record.record_json; } catch { plan = null; }
  if (!plan || typeof plan !== "object") return null;
  return {
    id: String(record.id || ""),
    status: String(record.status || ""),
    tasks: Array.isArray(plan.tasks) ? plan.tasks : null
  };
}

/**
 * Every precondition that does not depend on CI. Approval and application both use it, so an
 * approval can never be issued for a task that could not be recovered.
 */
export function checkPreconditions({ task, mission, activeDeliveries, taskId = RECOVERY_TASK_ID, missionId = RECOVERY_MISSION_ID, commit = RECOVERY_COMMIT_SHA, nowMs = systemDateNow() }) {
  const sha = String(commit || "").toLowerCase();
  if (taskId !== RECOVERY_TASK_ID) return refuse("recovery_task_not_pinned");
  if (missionId !== RECOVERY_MISSION_ID) return refuse("recovery_mission_not_pinned");
  if (sha !== RECOVERY_COMMIT_SHA) return refuse("recovery_commit_not_pinned");
  if (!task || typeof task !== "object") return refuse("recovery_task_missing");
  if (String(task.delivery_id || "") !== RECOVERY_TASK_ID) return refuse("recovery_task_identity_mismatch");
  if (String(task.kind || "") !== RECOVERY_TASK_KIND) return refuse("recovery_kind_mismatch");
  if (String(task.directive || "") !== RECOVERY_DIRECTIVE) return refuse("recovery_directive_mismatch");
  if (String(task.mission_id || "") !== RECOVERY_MISSION_ID) return refuse("recovery_task_mission_mismatch");
  if (String(task.state || "") !== "blocked") return refuse("recovery_task_not_blocked", { state: task.state ?? null });
  if (Number(task.attempts) !== 1) return refuse("recovery_attempts_unexpected", { attempts: task.attempts ?? null });
  if (task.lease_expires_at !== null && task.lease_expires_at !== undefined && String(task.lease_expires_at) !== "") {
    const leaseMs = recoveryTimestampMs(String(task.lease_expires_at));
    if (leaseMs === null) {
      return refuse("recovery_lease_timestamp_invalid", { leaseOwner: task.lease_owner ?? null, leaseExpiresAt: String(task.lease_expires_at) });
    }
    if (leaseMs > nowMs) {
      return refuse("recovery_lease_active", { leaseOwner: task.lease_owner ?? null, leaseExpiresAt: task.lease_expires_at });
    }
  }
  if (!mission || typeof mission !== "object") return refuse("recovery_mission_missing");
  if (String(mission.id || "") !== RECOVERY_MISSION_ID) return refuse("recovery_mission_identity_mismatch");
  if (!RECOVERY_ALLOWED_MISSION_STATES.includes(String(mission.status || ""))) {
    return refuse("recovery_mission_state_not_allowed", { status: mission.status ?? null });
  }
  const plan = Array.isArray(mission.tasks) ? mission.tasks : null;
  if (!plan) return refuse("recovery_mission_plan_missing");
  if (plan.length !== 1) return refuse("recovery_mission_plan_count_invalid", { count: plan.length });
  const planned = plan[0];
  if (!planned || String(planned.id || "") !== "delivery") return refuse("recovery_mission_plan_not_delivery");
  if (planned.external !== true) return refuse("recovery_mission_plan_not_external");
  if (String(planned.status || "") === "completed") return refuse("recovery_mission_plan_already_completed");
  const others = (Array.isArray(activeDeliveries) ? activeDeliveries : [])
    .filter((row) => String(row?.delivery_id || "") !== RECOVERY_TASK_ID)
    .filter((row) => RECOVERY_ACTIVE_STATES.includes(String(row?.state || "")));
  if (others.length) return refuse("recovery_other_active_work", { tasks: others.map((row) => String(row.delivery_id || "")) });
  return { ok: true, commit: sha };
}

/**
 * Strict snapshot: recovery refuses unless the verifier named real, successful runs for this exact
 * commit. An empty array is not evidence, and a missing required workflow is not a pass.
 */
export function strictSnapshot(evidence, commit = RECOVERY_COMMIT_SHA) {
  const runs = Array.isArray(evidence?.runs) ? evidence.runs : [];
  if (runs.length === 0) return refuse("ci_evidence_empty");
  const ids = new Set();
  const paths = new Set();
  const clean = [];
  for (const run of runs) {
    const id = String(run?.id ?? "").trim();
    const path = String(run?.path || "");
    const headSha = String(run?.headSha || "").toLowerCase();
    if (!id) return refuse("ci_run_identity_missing");
    if (!RECOVERY_ALLOWED_WORKFLOWS.includes(path)) return refuse("ci_workflow_not_allowed");
    if (headSha !== String(commit).toLowerCase()) return refuse("ci_run_commit_mismatch");
    if (String(run?.status || "") !== "completed") return refuse("ci_run_not_terminal");
    if (String(run?.conclusion || "") !== "success") return refuse("ci_run_not_successful");
    if (!run?.updatedAt || !Number.isFinite(systemDateParse(String(run.updatedAt)))) return refuse("ci_run_time_missing");
    if (ids.has(id) || paths.has(path)) return refuse("ci_run_duplicate");
    ids.add(id);
    paths.add(path);
    clean.push({ id, path, name: run?.name ?? null, headSha, status: "completed", conclusion: "success", updatedAt: String(run.updatedAt) });
  }
  const missing = RECOVERY_REQUIRED_WORKFLOWS.filter((path) => !paths.has(path));
  if (missing.length) return refuse("ci_evidence_incomplete", { missing });
  clean.sort((a, b) => a.path.localeCompare(b.path));
  return { ok: true, runs: clean, canonical: JSON.stringify(clean) };
}

/**
 * Validate the evidence a completed task stores as its durable proof. Replay may finalize a ledger
 * only from this value, and only when every field matches the exact ledger row, task, mission and
 * pinned commit. Run rules are delegated to `strictSnapshot`, so replay uses the same strict CI
 * snapshot rules as initial execution; there is no second, weaker CI validator.
 *
 * Evidence that is missing, unparseable, truncated, foreign, expired or internally inconsistent is
 * refused with a stable code. Callers must never finalize a ledger on `ok: false`.
 */
export function validatePersistedRecoveryEvidence(value, { row, taskId = RECOVERY_TASK_ID, missionId = RECOVERY_MISSION_ID, commit = RECOVERY_COMMIT_SHA } = {}) {
  if (!row || typeof row !== "object") return refuse("recovery_evidence_unavailable");
  let evidenceJson = null;
  if (typeof value === "string") {
    evidenceJson = value;
  } else if (value && typeof value === "object") {
    try { evidenceJson = JSON.stringify(value); } catch { return refuse("recovery_evidence_unserializable"); }
  }
  if (!evidenceJson) return refuse("recovery_evidence_malformed");
  // Size is checked on the serialized UTF-8 bytes before parsing and before any durable write.
  const bytes = recoveryEvidenceBytes(evidenceJson);
  if (!Number.isFinite(bytes)) return refuse("recovery_evidence_unserializable");
  if (bytes > RECOVERY_EVIDENCE_MAX_BYTES) return refuse("recovery_evidence_too_large");
  let evidence;
  try {
    evidence = typeof value === "string" ? JSON.parse(value) : value;
  } catch {
    return refuse("recovery_evidence_malformed");
  }
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return refuse("recovery_evidence_malformed");
  if (String(evidence.source || "") !== "task-recovery") return refuse("recovery_evidence_source_mismatch");
  const marker = evidence.recovery;
  if (!marker || typeof marker !== "object" || Array.isArray(marker)) return refuse("recovery_evidence_marker_missing");
  if (String(marker.approvalId || "") !== String(row.approval_id || "")) return refuse("recovery_evidence_approval_mismatch");
  // The approving owner is part of the evidence identity. A stored document cannot name a different
  // approver from the ledger row it is replayed against.
  const ledgerOwner = String(row.approved_key_id || "");
  if (!ledgerOwner || String(marker.approvedBy || "") !== ledgerOwner) {
    return refuse("recovery_evidence_owner_mismatch");
  }
  // Recompute the prior-evidence digest and byte count from the exact stored string. Never parse,
  // normalize or reserialize it first; a one-byte, Unicode, line-ending or whitespace change must
  // fail. Null means there was no prior value, and both attribution fields must then be null.
  const priorText = evidence.priorEvidenceText;
  if (priorText === null || priorText === undefined) {
    if (evidence.priorEvidenceSha256 != null || evidence.priorEvidenceBytes != null) {
      return refuse("recovery_evidence_prior_mismatch");
    }
  } else if (typeof priorText !== "string") {
    return refuse("recovery_evidence_prior_malformed");
  } else {
    const priorSha = createHash("sha256").update(priorText, "utf8").digest("hex");
    const priorBytes = UTF8.encode(priorText).length;
    if (evidence.priorEvidenceSha256 !== priorSha || evidence.priorEvidenceBytes !== priorBytes) {
      return refuse("recovery_evidence_prior_mismatch");
    }
  }
  if (String(marker.taskId || "") !== String(taskId) || String(row.delivery_id || "") !== String(taskId)) {
    return refuse("recovery_evidence_task_mismatch");
  }
  if (String(marker.missionId || "") !== String(missionId) || String(row.mission_id || "") !== String(missionId)) {
    return refuse("recovery_evidence_mission_mismatch");
  }
  const sha = String(commit || "").toLowerCase();
  if (String(marker.commit || "").toLowerCase() !== sha || String(row.commit_sha || "").toLowerCase() !== sha) {
    return refuse("recovery_evidence_commit_mismatch");
  }
  const runs = Array.isArray(evidence.runs) ? evidence.runs : [];
  if (runs.length === 0) return refuse("ci_evidence_empty");
  const strict = strictSnapshot(evidence, sha);
  if (!strict.ok) return refuse(strict.code, strict.missing ? { missing: strict.missing } : {});
  const runIds = Array.isArray(marker.runIds) ? marker.runIds.map((id) => String(id)) : null;
  if (!runIds) return refuse("recovery_evidence_inconsistent");
  const strictIds = strict.runs.map((run) => String(run.id));
  if (runIds.length !== strictIds.length || new Set(runIds).size !== runIds.length || strictIds.some((id) => !runIds.includes(id))) {
    return refuse("recovery_evidence_inconsistent");
  }
  return { ok: true, evidence, evidenceJson };
}

/**
 * Read the prior task value from the one free-text column (migration 0025's `last_error`). The
 * exact bytes are kept once, in `priorEvidenceText`, with a SHA-256 and byte count for attribution.
 * The parsed object is deliberately not copied into the document a second time: the text is the
 * source of truth, and duplicating a large JSON value would halve the usable size boundary.
 */
function priorEvidenceFrom(value) {
  const text = typeof value === "string" ? value : null;
  return {
    priorEvidenceText: text,
    priorEvidenceSha256: text === null ? null : createHash("sha256").update(text, "utf8").digest("hex"),
    priorEvidenceBytes: text === null ? null : UTF8.encode(text).length
  };
}

// ── Owner archive contract ──────────────────────────────────────────────────────────────────────
// There is no durable column for an archive proof and no migration in this mission. The tombstone
// therefore carries a self-verifying statement bound to the exact delivery, mission, commit,
// original SHA-256, original byte count and tombstone text. The recovery service refuses to issue
// or execute an approval over a malformed or foreign tombstone. Cryptographic owner signing of the
// archive record remains an owner procedure; see the Mission 103 document.
export const RECOVERY_ARCHIVE_SOURCE = "task-recovery-prior-archive:v1";

/** SHA-256 and UTF-8 byte count of the exact string. Parsed or normalized JSON is never used. */
export function archiveEvidenceDigest(value) {
  if (typeof value !== "string") return null;
  return {
    sha256: createHash("sha256").update(value, "utf8").digest("hex"),
    bytes: UTF8.encode(value).length
  };
}

export function archiveTombstoneStatement({ deliveryId, missionId, commit, archivedSha256, archivedBytes, archivedAt, approvedBy, reason }) {
  return [
    "task-recovery:v1:archive",
    String(deliveryId), String(missionId), String(commit).toLowerCase(),
    String(archivedSha256), String(archivedBytes), String(archivedAt), String(approvedBy), String(reason)
  ].join(":");
}

/** Build the bounded tombstone for an exact archived value. Deterministic for identical inputs. */
export function buildArchiveTombstone({ deliveryId = RECOVERY_TASK_ID, missionId = RECOVERY_MISSION_ID, commit = RECOVERY_COMMIT_SHA, archivedText, archivedAt, approvedBy, reason } = {}) {
  const digest = archiveEvidenceDigest(archivedText);
  if (!digest) return { ok: false, code: "recovery_prior_archive_invalid" };
  if (recoveryTimestampMs(archivedAt) === null) return { ok: false, code: "recovery_prior_archive_invalid" };
  const keyId = String(approvedBy || "");
  const why = String(reason || "");
  if (!keyId || !why || why.length > 512) return { ok: false, code: "recovery_prior_archive_invalid" };
  const tombstone = {
    source: RECOVERY_ARCHIVE_SOURCE,
    deliveryId: String(deliveryId),
    missionId: String(missionId),
    commit: String(commit).toLowerCase(),
    archivedSha256: digest.sha256,
    archivedBytes: digest.bytes,
    archivedAt,
    approvedBy: keyId,
    reason: why,
    archiveStatement: archiveTombstoneStatement({ deliveryId, missionId, commit, archivedSha256: digest.sha256, archivedBytes: digest.bytes, archivedAt, approvedBy: keyId, reason: why })
  };
  return { ok: true, tombstone, json: JSON.stringify(tombstone), archivedSha256: digest.sha256, archivedBytes: digest.bytes };
}

/**
 * Validate an archive tombstone. A value that is not an archive tombstone returns applies:false so
 * ordinary prior evidence is unaffected. Identity, hash shape, byte count, time and statement are
 * checked; a changed field, task, mission or commit is refused.
 */
export function validateArchiveTombstone(value, { deliveryId = RECOVERY_TASK_ID, missionId = RECOVERY_MISSION_ID, commit = RECOVERY_COMMIT_SHA } = {}) {
  if (typeof value !== "string") return { ok: true, applies: false };
  let parsed = null;
  try { parsed = JSON.parse(value); } catch { return { ok: true, applies: false }; }
  if (!parsed || typeof parsed !== "object" || parsed.source !== RECOVERY_ARCHIVE_SOURCE) return { ok: true, applies: false };
  const fail = (code) => ({ ok: false, applies: true, code });
  if (String(parsed.deliveryId || "") !== String(deliveryId) ||
      String(parsed.missionId || "") !== String(missionId) ||
      String(parsed.commit || "").toLowerCase() !== String(commit).toLowerCase()) {
    return fail("recovery_prior_archive_identity_mismatch");
  }
  if (!/^[0-9a-f]{64}$/.test(String(parsed.archivedSha256 || ""))) return fail("recovery_prior_archive_invalid");
  const bytes = Number(parsed.archivedBytes);
  if (!Number.isInteger(bytes) || bytes < 0) return fail("recovery_prior_archive_invalid");
  if (recoveryTimestampMs(parsed.archivedAt) === null) return fail("recovery_prior_archive_invalid");
  if (!parsed.approvedBy || !parsed.reason || String(parsed.reason).length > 512) return fail("recovery_prior_archive_invalid");
  const expected = archiveTombstoneStatement(parsed);
  if (String(parsed.archiveStatement || "") !== expected) return fail("recovery_prior_archive_statement_mismatch");
  return { ok: true, applies: true, tombstone: parsed, archivedSha256: parsed.archivedSha256, archivedBytes: bytes };
}

function recoveryMarker(value) {
  if (!value) return null;
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    return parsed?.recovery && typeof parsed.recovery === "object" ? parsed.recovery : null;
  } catch { return null; }
}

/**
 * The exact approval identity the repository will accept. This is shared by the service, the
 * repository and the durable read paths so the rules cannot drift. It does not decide whether the
 * task is currently eligible; `validateCanonicalApproval` adds that for a new or replacement row.
 */
export function validateApprovalIdentity(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return refuse("recovery_approval_record_invalid");
  }
  const text = (value) => (typeof value === "string" ? value : "");
  if (text(record.delivery_id) !== RECOVERY_TASK_ID) return refuse("recovery_approval_record_invalid");
  if (!text(record.approval_id).trim() || text(record.approval_id).length > 128) return refuse("recovery_approval_record_invalid");
  if (text(record.mission_id) !== RECOVERY_MISSION_ID) return refuse("recovery_approval_record_invalid");
  if (text(record.commit_sha) !== RECOVERY_COMMIT_SHA) return refuse("recovery_approval_record_invalid");
  if (text(record.task_kind) !== RECOVERY_TASK_KIND) return refuse("recovery_approval_record_invalid");
  if (text(record.directive) !== RECOVERY_DIRECTIVE) return refuse("recovery_approval_record_invalid");
  if (text(record.approval_statement) !== approveStatement({ taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA })) {
    return refuse("recovery_approval_record_invalid");
  }
  if (!text(record.approved_key_id).trim() || text(record.approved_key_id).length > 128) return refuse("recovery_approval_record_invalid");
  if (!text(record.approved_nonce).trim() || text(record.approved_nonce).length > 256) return refuse("recovery_approval_record_invalid");
  if (recoveryTimestampMs(record.approved_at) === null) return refuse("recovery_approval_record_invalid");
  if (recoveryTimestampMs(record.approval_expires_at) === null) return refuse("recovery_approval_record_invalid");
  if (recoveryTimestampMs(record.created_at) === null || recoveryTimestampMs(record.updated_at) === null) return refuse("recovery_approval_record_invalid");
  if (record.requested_by_client_id !== null && record.requested_by_client_id !== undefined && typeof record.requested_by_client_id !== "string") {
    return refuse("recovery_approval_record_invalid");
  }
  return { ok: true };
}

/** A new or replacement approval must also be live and eligible for this exact task and mission. */
export function validateCanonicalApproval({ record, task, mission, activeDeliveries, nowMs = systemDateNow() }) {
  const identity = validateApprovalIdentity(record);
  if (!identity.ok) return identity;
  if (!(recoveryTimestampMs(record.approval_expires_at) > nowMs)) return refuse("recovery_approval_expired");
  return checkPreconditions({
    task,
    mission: parseMission(mission),
    activeDeliveries,
    taskId: RECOVERY_TASK_ID,
    missionId: RECOVERY_MISSION_ID,
    commit: RECOVERY_COMMIT_SHA,
    nowMs
  });
}

/**
 * One authoritative applied-state validator, used by approval replay, apply replay and every
 * outcome read. An invalid row is never a replay and is never repaired.
 */
function validateAppliedRow(row) {
  const identity = validateApprovalIdentity(row);
  if (!identity.ok) return refuse("recovery_applied_record_invalid", { approvalId: row?.approval_id ?? null });
  if (String(row?.status) !== "applied") return refuse("recovery_applied_record_invalid", { approvalId: row?.approval_id ?? null });
  if (row.failure_code !== null && row.failure_code !== undefined) return refuse("recovery_applied_record_invalid", { approvalId: row.approval_id });
  if (recoveryTimestampMs(row.applied_at) === null || recoveryTimestampMs(row.ci_verified_at) === null) {
    return refuse("recovery_applied_record_invalid", { approvalId: row.approval_id });
  }
  const proof = validatePersistedRecoveryEvidence(row.ci_evidence_json, { row });
  if (!proof.ok) return refuse(proof.code, { approvalId: row.approval_id, applied: true });
  return proof;
}

/**
 * The one production constructor. It accepts only a D1-shaped query function. The clock, approval
 * lifetime, owner verifier, nonce store and CI verifier are built here from trusted process
 * configuration. A caller cannot supply storage, a verifier implementation, an authorization claim
 * or a clock.
 *
 * @param query      D1-shaped query function. The repository is constructed here and never returned.
 */
export function createTaskRecoveryService(options = {}) {
  if (!options || typeof options !== "object") throw new Error("task recovery needs an options object");
  if (Object.prototype.hasOwnProperty.call(options, "storage")) {
    throw new Error("task recovery does not accept caller-provided storage");
  }
  if (Object.prototype.hasOwnProperty.call(options, "ciVerifier")) {
    throw new Error("task recovery does not accept a caller-provided CI verifier");
  }
  if (Object.prototype.hasOwnProperty.call(options, "ownerVerifier") || Object.prototype.hasOwnProperty.call(options, "nonceStore")) {
    throw new Error("task recovery does not accept caller-provided authorization components");
  }
  // Time is authorization here: a moved clock can revive an expired attestation and an extended
  // lifetime can keep it live. Neither value is a production input.
  if (Object.prototype.hasOwnProperty.call(options, "now") || Object.prototype.hasOwnProperty.call(options, "approvalTtlMs")) {
    throw new Error("task recovery does not accept caller-provided time");
  }
  const { query } = options;
  if (typeof query !== "function") throw new Error("task recovery needs a query function");
  const now = trustedNow;
  const storage = createD1TaskRecoveryStorage({ query });
  const ownerVerifier = ownerVerifierFromEnv({ now });
  const workflows = String(process.env.HABITAT_CI_WORKFLOWS || "").trim()
    ? String(process.env.HABITAT_CI_WORKFLOWS).split(",").map(item => item.trim()).filter(Boolean)
    : undefined;
  const ciVerifier = createGithubCiVerifier({
    repository: process.env.HABITAT_GITHUB_REPO || "kushxwookiex420/Habitat",
    token: process.env.HABITAT_GITHUB_READ_TOKEN || null,
    ...(workflows ? { allowedWorkflows: workflows } : {})
  });

  // Durable nonce consumption for owner authorization. A repeat of the same owner nonce is a
  // replay across requests, workers and processes because the uniqueness constraint is the table.
  const nonceStore = {
    async useNonce(clientId, nonce, expiresAt) {
      try {
        await query(
          "INSERT INTO habitat_ax_gateway_nonces (client_id, nonce, expires_at) VALUES (?, ?, ?)",
          [String(clientId), String(nonce), String(expiresAt)]
        );
        return { ok: true };
      } catch (error) {
        if (!/unique|constraint|already exists/i.test(String(error?.message || error))) throw error;
        return { ok: false, code: "nonce_replayed" };
      }
    }
  };

  async function verifiedOwner({ operation, taskId, missionId, commit, approvalId = null, attestation }) {
    if (!attestation || typeof attestation !== "object") return refuse("owner_attestation_required");
    const statement = operation === "approve"
      ? approveStatement({ taskId, missionId, commit })
      : applyStatement({ taskId, missionId, commit, approvalId });
    return verifyRecoveryAttestation({
      ownerVerifier,
      nonceStore,
      attestation,
      fields: attestationFields({ operation, taskId, missionId, commit, statement }),
      ttlMs: RECOVERY_APPROVAL_TTL_MS
    });
  }

  const iso = (ms) => new Date(ms).toISOString();
  // Fail closed: an absent, empty or unparseable expiry can never be shown to be live.
  const expired = (row) => approvalExpired(row?.approval_expires_at, now());

  // An applied row may only be replayed from evidence that still validates against that exact row.
  // Never return stored proof that no longer binds to the approval, task, mission and commit.
  function appliedOutcome(row) {
    const proof = validateAppliedRow(row);
    if (!proof.ok) return proof;
    return {
      ok: true,
      replay: true,
      status: "applied",
      approvalId: row.approval_id,
      taskId: row.delivery_id,
      missionId: row.mission_id,
      commit: row.commit_sha,
      evidence: proof.evidence,
      appliedAt: row.applied_at,
      attemptsChanged: 0,
      leaseChanged: true,
      requeued: false,
      missionAdvanced: false
    };
  }

  // A concurrent reconciliation can finalize the same ledger row between this call's read and its
  // conditional update. The row is the authority then: when it is applied for this exact approval
  // and carries the identical evidence this call validated, report the applied replay instead of a
  // write failure. Any other state stays a refusal.
  async function reconciledOutcome({ row, evidenceJson, code }) {
    const current = await storage.getRecovery(row.delivery_id);
    if (current
      && String(current.approval_id) === String(row.approval_id)
      && String(current.status) === "applied"
      && String(current.ci_evidence_json ?? "") === String(evidenceJson)) {
      return appliedOutcome(current);
    }
    return refuse(code || "recovery_ledger_update_failed", { approvalId: row.approval_id });
  }

  async function load(taskId) {
    const task = await storage.getTask(taskId);
    const mission = await storage.getMission(RECOVERY_MISSION_ID);
    const active = await storage.listActiveDeliveries();
    return { task, mission: parseMission(mission), active };
  }

  async function approve({ taskId = RECOVERY_TASK_ID, missionId = RECOVERY_MISSION_ID, commit = RECOVERY_COMMIT_SHA, attestation, clientId = null } = {}) {
    const owner = await verifiedOwner({ operation: "approve", taskId, missionId, commit, attestation });
    if (!owner.ok) return owner;
    const { keyId, nonce } = owner;
    if (!keyId || !nonce) return refuse("recovery_approval_identity_required");
    const state = await load(taskId);
    const existing = await storage.getRecovery(RECOVERY_TASK_ID);
    // One applied validator for approve and apply. A malformed applied row is refused, never
    // returned as a replay, and never silently repaired. This check comes before preconditions so
    // both readers agree even when the task is already completed.
    if (existing && String(existing.status) === "applied") {
      if (String(existing.commit_sha) !== String(commit || "").toLowerCase()) return refuse("recovery_commit_mismatch", { approvalId: existing.approval_id });
      const boundKey = String(existing.applied_key_id || existing.approved_key_id || "");
      if (boundKey && boundKey !== String(keyId)) return refuse("recovery_approval_key_mismatch", { approvalId: existing.approval_id });
      const applied = validateAppliedRow(existing);
      if (!applied.ok) return applied;
      return { ok: true, replay: true, approvalId: existing.approval_id, status: existing.status, commit: existing.commit_sha, appliedAt: existing.applied_at };
    }
    const check = checkPreconditions({ ...state, taskId, missionId, commit, nowMs: now() });
    if (!check.ok) return check;
    // An archive tombstone is the only allowed prior value for an oversized archive. Never issue a
    // recovery approval over a malformed, tampered or foreign tombstone.
    const archive = validateArchiveTombstone(state.task?.last_error);
    if (archive.applies && !archive.ok) return refuse(archive.code, { archive: true });
    // `failed` is terminal for its approval, not for the delivery: a fresh owner approval may
    // replace it. An approved row may be replaced only when its expiry is a readable past instant.
    // A missing, empty or unparseable expiry is refused, never repaired or extended. A pending row
    // is a live fence and is never overwritten.
    let expiredApproval = false;
    if (existing) {
      const status = String(existing.status);
      if (status === "approved") {
        const expiryMs = approvalExpiryMs(existing.approval_expires_at);
        if (expiryMs === null) {
          return refuse("recovery_approval_expired", { approvalId: existing.approval_id, status });
        }
        expiredApproval = expiryMs <= now();
        if (!expiredApproval) {
          return refuse("recovery_already_approved", { approvalId: existing.approval_id, status });
        }
      } else if (status !== "failed") {
        return refuse("recovery_already_approved", { approvalId: existing.approval_id, status });
      }
    }
    const at = now();
    const approval = {
      delivery_id: RECOVERY_TASK_ID,
      approval_id: "rcv_" + randomBytes(9).toString("hex"),
      mission_id: RECOVERY_MISSION_ID,
      commit_sha: check.commit,
      task_kind: RECOVERY_TASK_KIND,
      directive: RECOVERY_DIRECTIVE,
      status: "approved",
      approval_statement: approveStatement({ taskId, missionId, commit }),
      approved_key_id: String(keyId),
      approved_nonce: String(nonce),
      approved_at: iso(at),
      approval_expires_at: iso(at + RECOVERY_APPROVAL_TTL_MS),
      requested_by_client_id: clientId ? String(clientId) : null,
      created_at: iso(at),
      updated_at: iso(at)
    };
    const replaceable = existing && (String(existing.status) === "failed" || expiredApproval);
    const inserted = replaceable
      ? await storage.replaceStale(approval, iso(now()))
      : await storage.insertApproval(approval);
    if (!inserted.ok) return refuse(inserted.code || "recovery_approval_not_recorded");
    return {
      ok: true,
      approvalId: approval.approval_id,
      missionId: approval.mission_id,
      commit: approval.commit_sha,
      expiresAt: approval.approval_expires_at,
      status: "approved",
      missionAdvanced: false
    };
  }

  async function apply({ taskId = RECOVERY_TASK_ID, missionId = RECOVERY_MISSION_ID, commit = RECOVERY_COMMIT_SHA, approvalId, attestation, clientId = null } = {}) {
    if (!approvalId) return refuse("recovery_approval_id_required");
    const owner = await verifiedOwner({ operation: "apply", taskId, missionId, commit, approvalId, attestation });
    if (!owner.ok) return owner;
    const { keyId, nonce } = owner;
    if (!keyId || !nonce) return refuse("recovery_approval_identity_required");
    const row = await storage.getRecovery(RECOVERY_TASK_ID);
    if (!row) return refuse("recovery_approval_missing");
    if (String(row.approval_id) !== String(approvalId)) return refuse("recovery_approval_mismatch");
    // Identity comes before any applied detail. A different owner key must not read the stored result.
    const boundKey = String(row.applied_key_id || row.approved_key_id || "");
    if (boundKey && boundKey !== String(keyId)) return refuse("recovery_approval_key_mismatch");
    if (String(row.status) === "applied") {
      if (String(row.commit_sha) !== String(commit || "").toLowerCase()) return refuse("recovery_commit_mismatch");
      return appliedOutcome(row);
    }
    if (String(row.commit_sha) !== String(commit || "").toLowerCase()) return refuse("recovery_commit_mismatch");
    if (String(row.approval_statement) !== approveStatement({ taskId, missionId, commit })) {
      return refuse("recovery_approval_statement_mismatch");
    }
    if (String(row.status) === "failed") return refuse(row.failure_code || "recovery_failed", { approvalId: row.approval_id });
    if (String(row.status) === "pending") return reconcilePending({ row, taskId, missionId, commit, approvalId, keyId, nonce, clientId });
    if (expired(row)) return refuse("recovery_approval_expired");

    const pre = await load(taskId);
    const check = checkPreconditions({ ...pre, taskId, missionId, commit, nowMs: now() });
    if (!check.ok) return check;

    const claimed = await storage.claimExecution({ deliveryId: row.delivery_id, approvalId: row.approval_id, clientId, keyId, nonce, at: iso(now()) });
    if (!claimed.ok) {
      const current = await storage.getRecovery(row.delivery_id);
      if (current && String(current.approval_id) !== String(row.approval_id)) {
        // The approval was replaced between the read and the claim. Never build evidence from one
        // approval and claim another; the exact validated id must win or the call must refuse.
        return refuse("recovery_approval_changed", { approvalId: current.approval_id, status: current.status ?? null });
      }
      if (current && String(current.status) === "applied") return appliedOutcome(current);
      // The conditional update refused; if the row now has an unusable expiry, name that reason.
      if (current && String(current.status) === "approved" && expired(current)) return refuse("recovery_approval_expired", { approvalId: row.approval_id });
      return refuse(claimed.code || "recovery_already_in_progress", { approvalId: row.approval_id });
    }
    return execute({ row, keyId, nonce, clientId });
  }

  async function reconcilePending({ row, keyId, nonce, clientId }) {
    // A completed task is the authority. Read it before any expiry decision: an approval that
    // expires after the task compare-and-set must still finalize the ledger, because that writes
    // down a fact that already committed and authorizes nothing new. Expiry still forbids every
    // path that could write the task; see the checks below and in execute().
    const task = await storage.getTask(RECOVERY_TASK_ID);
    const marker = recoveryMarker(task?.last_error);
    if (String(task?.state) === "completed" && marker && String(marker.approvalId) === String(row.approval_id)) {
      // The task's persisted evidence is the durable proof. A crash after the task CAS leaves the
      // ledger row pending with no CI column, so reconciliation must take the evidence from the
      // task, not from the empty ledger column. A marker that names only the approval id, or any
      // other incomplete, foreign or inconsistent value, is refused and never finalized.
      const proof = validatePersistedRecoveryEvidence(task?.last_error, { row });
      if (!proof.ok) {
        await storage.fail({ deliveryId: row.delivery_id, approvalId: row.approval_id, code: proof.code, at: iso(now()) });
        return refuse(proof.code, { approvalId: row.approval_id, reconciliationRequired: true });
      }
      const finalized = await storage.finalizeReconciled({ deliveryId: row.delivery_id, approvalId: row.approval_id, evidenceJson: proof.evidenceJson, at: iso(now()) });
      if (!finalized.ok) return reconciledOutcome({ row, evidenceJson: proof.evidenceJson, code: finalized.code });
      return {
        ok: true,
        replay: true,
        status: "applied",
        approvalId: row.approval_id,
        taskId: row.delivery_id,
        missionId: row.mission_id,
        commit: row.commit_sha,
        evidence: proof.evidence,
        attemptsChanged: 0,
        leaseChanged: true,
        requeued: false,
        missionAdvanced: false,
        reconciledAfterExpiry: expired(row)
      };
    }
    // No committed completion for this approval: the approval is the authorization again, so an
    // expired approval fails closed here and can never reach a task write.
    if (expired(row)) {
      await storage.fail({ deliveryId: row.delivery_id, approvalId: row.approval_id, code: "recovery_approval_expired", at: iso(now()) });
      return refuse("recovery_approval_expired");
    }
    if (String(task?.state) !== "blocked") {
      await storage.fail({ deliveryId: row.delivery_id, approvalId: row.approval_id, code: "recovery_state_changed_during_pending", at: iso(now()) });
      return refuse("recovery_state_changed", { state: task?.state ?? null });
    }
    // Pending is a fence, not an invitation. A live pending row refuses; only a stale one, left by
    // a crash, may be retried, and only through the same durable approval.
    const pendingAt = recoveryTimestampMs(typeof row.updated_at === "string" ? row.updated_at : null);
    if (pendingAt === null) {
      // A missing or malformed fence timestamp must never look stale. Fail closed and leave the row
      // unchanged so an operator can inspect it.
      return refuse("recovery_pending_timestamp_invalid", { approvalId: row.approval_id });
    }
    if (now() - pendingAt < RECOVERY_PENDING_STALE_MS) {
      return refuse("recovery_in_progress", { approvalId: row.approval_id });
    }
    return execute({ row, keyId, nonce, clientId });
  }

  async function execute({ row, keyId, nonce, clientId }) {
    const pre = await load(RECOVERY_TASK_ID);
    const check = checkPreconditions({ ...pre, nowMs: now() });
    // Revalidate the tombstone at execution time: a changed tombstone must not be recovered.
    const archive = validateArchiveTombstone(pre.task?.last_error);
    if (archive.applies && !archive.ok) {
      await storage.release({ deliveryId: row.delivery_id, approvalId: row.approval_id, code: archive.code, at: iso(now()) });
      return refuse(archive.code, { archive: true });
    }
    if (!check.ok) {
      await storage.release({ deliveryId: row.delivery_id, approvalId: row.approval_id, code: check.code, at: iso(now()) });
      return check;
    }
    // Policy: the second verifier response is the authoritative snapshot. It is fetched immediately
    // before the compare-and-set and must match the first call. A run that appears after the second
    // snapshot is outside this recovery decision; it cannot retroactively authorize anything, and a
    // later failure is a separate incident. The exact run ids and conclusions are stored, so the
    // decision is auditable against that snapshot.
    let first;
    try { first = await ciVerifier({ commit: RECOVERY_COMMIT_SHA, captureRuns: true }); } catch { first = { ok: false, code: "ci_verifier_unavailable" }; }
    if (!first?.ok) {
      await storage.release({ deliveryId: row.delivery_id, approvalId: row.approval_id, code: first?.code || "ci_verification_failed", at: iso(now()) });
      return refuse(first?.code || "ci_verification_failed");
    }
    let second;
    try { second = await ciVerifier({ commit: RECOVERY_COMMIT_SHA, captureRuns: true }); } catch { second = { ok: false, code: "ci_verifier_unavailable" }; }
    if (!second?.ok) {
      await storage.release({ deliveryId: row.delivery_id, approvalId: row.approval_id, code: second?.code || "ci_verification_failed", at: iso(now()) });
      return refuse(second?.code || "ci_verification_failed");
    }
    const strictFirst = strictSnapshot(first.evidence);
    if (!strictFirst.ok) {
      await storage.release({ deliveryId: row.delivery_id, approvalId: row.approval_id, code: strictFirst.code, at: iso(now()) });
      return refuse(strictFirst.code);
    }
    const strictSecond = strictSnapshot(second.evidence);
    if (!strictSecond.ok) {
      await storage.release({ deliveryId: row.delivery_id, approvalId: row.approval_id, code: strictSecond.code, at: iso(now()) });
      return refuse(strictSecond.code);
    }
    if (strictFirst.canonical !== strictSecond.canonical) {
      await storage.release({ deliveryId: row.delivery_id, approvalId: row.approval_id, code: "ci_snapshot_changed", at: iso(now()) });
      return refuse("ci_snapshot_changed");
    }
    const prior = priorEvidenceFrom(pre.task?.last_error);
    const evidence = {
      source: "task-recovery",
      // Keep whatever was on the task before this recovery, exactly. The task table has one
      // free-text column, `last_error`; recovery must not overwrite another writer's proof or
      // diagnostic. `priorEvidenceText` is the byte-for-byte prior value and `priorEvidence` is
      // its parsed object when that value was JSON.
      ...prior,
      // The exact runs stay with the task, so a crash before the ledger update still leaves the
      // durable proof that reconciliation can copy into the ledger.
      runs: strictSecond.runs,
      recovery: {
        approvalId: row.approval_id,
        taskId: RECOVERY_TASK_ID,
        missionId: RECOVERY_MISSION_ID,
        commit: RECOVERY_COMMIT_SHA,
        approvedBy: String(keyId),
        runIds: strictSecond.runs.map((run) => run.id),
        verifiedAt: second.evidence?.verifiedAt || iso(now()),
        workflow: second.evidence?.workflow || null,
        conclusion: second.evidence?.conclusion || null
      }
    };
    // Serialize once, measure the UTF-8 bytes and refuse before any durable write. Never truncate,
    // and never drop prior task evidence: the prior bytes are already inside this document.
    let evidenceJson;
    try { evidenceJson = JSON.stringify(evidence); } catch { evidenceJson = null; }
    const evidenceBytes = recoveryEvidenceBytes(evidenceJson);
    if (!Number.isFinite(evidenceBytes)) {
      await storage.release({ deliveryId: row.delivery_id, approvalId: row.approval_id, code: "recovery_evidence_unserializable", at: iso(now()) });
      return refuse("recovery_evidence_unserializable");
    }
    if (evidenceBytes > RECOVERY_EVIDENCE_MAX_BYTES) {
      await storage.release({ deliveryId: row.delivery_id, approvalId: row.approval_id, code: "recovery_evidence_too_large", at: iso(now()) });
      return refuse("recovery_evidence_too_large", { limitBytes: RECOVERY_EVIDENCE_MAX_BYTES, priorEvidenceBytes: prior.priorEvidenceBytes });
    }
    const updated = await storage.completeTask({ deliveryId: RECOVERY_TASK_ID, approvalId: row.approval_id, commit: RECOVERY_COMMIT_SHA, evidenceJson, at: iso(now()) });
    if (!updated.ok) {
      if (updated.code === "cas_zero_rows") {
        const current = await storage.getTask(RECOVERY_TASK_ID);
        const completed = String(current?.state) === "completed";
        // Re-read the ledger row: the expiry decision must use the value the conditional updates
        // actually saw, not an earlier in-memory copy.
        const currentRow = (await storage.getRecovery(row.delivery_id)) || row;
        // A replaced approval is not the approval this execution validated. Refuse without touching
        // the replacement row, so its own state is never failed or released by this call.
        if (String(currentRow.approval_id) !== String(row.approval_id)) {
          return refuse("recovery_approval_changed", { approvalId: currentRow.approval_id, status: currentRow.status ?? null });
        }
        // A committed completion reconciles first, even after expiry: the task CAS is the fact.
        // Full evidence validation is still required, so a marker that names only the approval id
        // is never enough. Only when no completion exists does an expired approval fail closed.
        const marker = recoveryMarker(current?.last_error);
        if (completed && marker && String(marker.approvalId) === String(currentRow.approval_id)) {
          const proof = validatePersistedRecoveryEvidence(current?.last_error, { row: currentRow });
          if (!proof.ok) {
            await storage.fail({ deliveryId: row.delivery_id, approvalId: row.approval_id, code: proof.code, at: iso(now()) });
            return refuse(proof.code, { taskChanged: true, approvalId: currentRow.approval_id, reconciliationRequired: true });
          }
          const finalized = await storage.finalizeReconciled({ deliveryId: row.delivery_id, approvalId: currentRow.approval_id, evidenceJson: proof.evidenceJson, at: iso(now()) });
          if (!finalized.ok) {
            // Another caller may have finalized this exact row first; report its applied replay.
            return reconciledOutcome({ row: currentRow, evidenceJson: proof.evidenceJson, code: finalized.code });
          }
          return { ok: true, replay: true, status: "applied", approvalId: row.approval_id, taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, evidence: proof.evidence, attemptsChanged: 0, leaseChanged: true, requeued: false, missionAdvanced: false, reconciledAfterExpiry: expired(currentRow) };
        }
        if (expired(currentRow)) {
          await storage.fail({ deliveryId: row.delivery_id, approvalId: row.approval_id, code: "recovery_approval_expired", at: iso(now()) });
          return refuse("recovery_approval_expired", { taskChanged: completed, approvalId: row.approval_id });
        }
        await storage.release({ deliveryId: row.delivery_id, approvalId: row.approval_id, code: "recovery_cas_zero_rows", at: iso(now()) });
        return refuse("recovery_cas_zero_rows", { state: current?.state ?? null });
      }
      await storage.release({ deliveryId: row.delivery_id, approvalId: row.approval_id, code: updated.code || "recovery_task_update_failed", at: iso(now()) });
      return refuse(updated.code || "recovery_task_update_failed");
    }
    const finalized = await storage.finalize({ deliveryId: row.delivery_id, approvalId: row.approval_id, evidenceJson, at: iso(now()) });
    if (!finalized.ok) {
      // The task is completed and carries the marker; a replay reconciles the ledger safely.
      return { ok: false, code: "recovery_applied_ledger_pending", taskChanged: true, approvalId: row.approval_id };
    }
    return {
      ok: true,
      status: "applied",
      approvalId: row.approval_id,
      taskId: RECOVERY_TASK_ID,
      missionId: RECOVERY_MISSION_ID,
      commit: RECOVERY_COMMIT_SHA,
      evidence,
      attemptsChanged: 0,
      leaseChanged: true,
      requeued: false,
      missionAdvanced: false
    };
  }

  return Object.freeze({ approve, apply });
}

/**
 * D1 storage for the dedicated task-recovery ledger (migration 0041).
 *
 * All statements are parameterized. No token, token hash or secret is selected or stored.
 *
 * Expiry is decided from the module-private production clock, never from a caller-supplied `at`
 * value. The `at` arguments remain in the signatures for callers that still pass them, but they are
 * ignored. No production caller can inject a clock.
 */


// The SQL half of the timestamp contract: a canonical UTC ISO-8601 instant with three fractional
// digits, explicit calendar and clock ranges, and a round-trip through SQLite's parser. `now`,
// numeric Julian values, padded text, offsets, date-only values, sub-millisecond fractions,
// impossible dates and hour 24 all fail this predicate. D1 support for GLOB/strftime is not
// verified; see docs/MISSION-103-RECOVERY-CONTRACT-CLOSURE.md.
const CANONICAL_TIMESTAMP_GLOB = "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z";
const canonicalTimestamp = (column) =>
  "(length(" + column + ") = 24 AND " + column + " GLOB '" + CANONICAL_TIMESTAMP_GLOB + "' " +
  "AND substr(" + column + ", 6, 2) BETWEEN '01' AND '12' " +
  "AND substr(" + column + ", 9, 2) BETWEEN '01' AND '31' " +
  // Hour 24 is a special case: SQLite echoes it from strftime and reads it as the next day,
  // while JavaScript rejects it. The explicit range closes that gap.
  "AND substr(" + column + ", 12, 2) BETWEEN '00' AND '23' " +
  "AND substr(" + column + ", 15, 2) BETWEEN '00' AND '59' " +
  "AND substr(" + column + ", 18, 2) BETWEEN '00' AND '59' " +
  "AND strftime('%Y-%m-%dT%H:%M:%fZ', " + column + ") = " + column + ")";
const unexpiredTimestamp = (column, atParam = "?") =>
  canonicalTimestamp(column) + " AND julianday(" + column + ") > julianday(" + atParam + ")";
const staleTimestamp = (column, atParam = "?") =>
  canonicalTimestamp(column) + " AND julianday(" + column + ") <= julianday(" + atParam + ")";

function createD1TaskRecoveryStorage({ query } = {}) {
  if (typeof query !== "function") throw new Error("task recovery storage needs a query function");

  // One authoritative clock for every expiry decision and every persisted timestamp.
  const trustedAt = () => {
    const ms = Number(trustedNow());
    if (!Number.isFinite(ms)) throw new Error("task recovery storage clock is invalid");
    return new Date(ms).toISOString();
  };

  // Write boundaries validate the canonical contract themselves. A direct caller cannot install a
  // timestamp the read paths would later refuse.
  const validRecordTimes = (record) =>
    recoveryTimestampMs(record?.approval_expires_at) !== null &&
    recoveryTimestampMs(record?.approved_at) !== null;

  const approvalContext = async (record) => {
    const task = (await query(
      "SELECT delivery_id, state, attempts, lease_owner, lease_expires_at, mission_id, kind, directive, last_error " +
      "FROM habitat_ax_task_deliveries WHERE delivery_id = ? LIMIT 1",
      [String(record?.delivery_id)]
    ))?.[0] || null;
    const mission = (await query(
      "SELECT id, status, record_json FROM habitat_ax_missions WHERE id = ? LIMIT 1",
      [String(record?.mission_id)]
    ))?.[0] || null;
    const active = await query(
      "SELECT delivery_id, state FROM habitat_ax_task_deliveries " +
      "WHERE state IN ('prepared','queued','acknowledged','dispatched','running','blocked')"
    ) || [];
    return { task, mission, active };
  };

  // Defense in depth: every durable evidence write passes the same byte boundary as the service.
  // This is a refusal, never a truncation.
  const evidenceRefusal = (evidenceJson) => {
    const bytes = recoveryEvidenceBytes(evidenceJson);
    if (!Number.isFinite(bytes)) return "recovery_evidence_unserializable";
    if (bytes > RECOVERY_EVIDENCE_MAX_BYTES) return "recovery_evidence_too_large";
    return null;
  };

  return Object.freeze({
    async getTask(deliveryId) {
      const rows = await query(
        "SELECT delivery_id, state, attempts, lease_owner, lease_expires_at, mission_id, kind, directive, last_error " +
        "FROM habitat_ax_task_deliveries WHERE delivery_id = ? LIMIT 1",
        [String(deliveryId)]
      );
      return rows?.[0] || null;
    },

    async getMission(missionId) {
      const rows = await query(
        "SELECT id, status, record_json FROM habitat_ax_missions WHERE id = ? LIMIT 1",
        [String(missionId)]
      );
      return rows?.[0] || null;
    },

    async listActiveDeliveries() {
      return await query(
        "SELECT delivery_id, state FROM habitat_ax_task_deliveries " +
        "WHERE state IN ('prepared','queued','acknowledged','dispatched','running','blocked')"
      ) || [];
    },

    async getRecovery(deliveryId) {
      const rows = await query(
        "SELECT delivery_id, approval_id, mission_id, commit_sha, task_kind, directive, status, " +
        "approval_statement, approved_key_id, approved_nonce, approved_at, approval_expires_at, " +
        "requested_by_client_id, applied_key_id, applied_nonce, ci_evidence_json, ci_verified_at, failure_code, created_at, applied_at, updated_at " +
        "FROM habitat_ax_task_recoveries WHERE delivery_id = ? LIMIT 1",
        [String(deliveryId)]
      );
      return rows?.[0] || null;
    },

    async insertApproval(record) {
      if (!record || typeof record !== "object") return { ok: false, code: "recovery_approval_record_invalid" };
      if (!validRecordTimes(record)) return { ok: false, code: "recovery_approval_timestamp_invalid" };
      const context = await approvalContext(record);
      const canonical = validateCanonicalApproval({ record, ...context, nowMs: Number(trustedNow()) });
      if (!canonical.ok) return canonical;
      try {
        await query(
          "INSERT INTO habitat_ax_task_recoveries (" +
          "delivery_id, approval_id, mission_id, commit_sha, task_kind, directive, status, " +
          "approval_statement, approved_key_id, approved_nonce, approved_at, approval_expires_at, " +
          "requested_by_client_id, created_at, updated_at" +
          ") VALUES (?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?, ?, ?, ?, ?, ?)",
          [
            record.delivery_id, record.approval_id, record.mission_id, record.commit_sha,
            record.task_kind, record.directive, record.approval_statement, record.approved_key_id,
            record.approved_nonce, record.approved_at, record.approval_expires_at,
            record.requested_by_client_id, record.created_at, record.updated_at
          ]
        );
        return { ok: true };
      } catch (error) {
        const text = String(error?.message || error);
        if (/UNIQUE|constraint/i.test(text)) return { ok: false, code: "recovery_already_approved" };
        return { ok: false, code: "recovery_approval_not_recorded" };
      }
    },

    async claimExecution({ deliveryId, approvalId, clientId = null, keyId = null, nonce = null }) {
      if (!approvalId) return { ok: false, code: "recovery_approval_id_required" };
      const at = trustedAt();
      const rows = await query(
        "UPDATE habitat_ax_task_recoveries SET status = 'pending', requested_by_client_id = ?, applied_key_id = ?, applied_nonce = ?, updated_at = ? " +
        "WHERE delivery_id = ? AND approval_id = ? AND status = 'approved' AND " + unexpiredTimestamp("approval_expires_at") + " RETURNING delivery_id",
        [clientId ? String(clientId) : null, keyId ? String(keyId) : null, nonce ? String(nonce) : null, at, String(deliveryId), String(approvalId), at]
      );
      if (!Array.isArray(rows) || rows.length !== 1) return { ok: false, code: "recovery_already_in_progress" };
      return { ok: true };
    },

    async finalize({ deliveryId, approvalId, evidenceJson }) {
      const refused = evidenceRefusal(evidenceJson);
      if (refused) return { ok: false, code: refused };
      if (!approvalId) return { ok: false, code: "recovery_approval_id_required" };
      // The repository validates the complete document itself. Service validation is not trusted,
      // so a direct caller cannot install arbitrary JSON as applied proof.
      const rows = await query(
        "SELECT delivery_id, approval_id, mission_id, commit_sha, task_kind, directive, approval_statement, " +
        "approved_key_id, approved_nonce, approved_at, approval_expires_at, created_at, updated_at, status " +
        "FROM habitat_ax_task_recoveries WHERE delivery_id = ? AND approval_id = ? LIMIT 1",
        [String(deliveryId), String(approvalId)]
      );
      const row = rows?.[0];
      if (!row || String(row.status) !== "pending") return { ok: false, code: "recovery_ledger_update_failed" };
      const identity = validateApprovalIdentity(row);
      if (!identity.ok) return { ok: false, code: "recovery_approval_record_invalid" };
      const proof = validatePersistedRecoveryEvidence(evidenceJson, { row });
      if (!proof.ok) return { ok: false, code: proof.code };
      const at = trustedAt();
      // One conditional statement binds the evidence to the exact pending row, owner, mission,
      // commit, live expiry and the completed task's identical durable proof. A direct caller
      // cannot manufacture an applied record without that task completion.
      const updated = await query(
        "UPDATE habitat_ax_task_recoveries SET status = 'applied', ci_evidence_json = ?, ci_verified_at = ?, applied_at = ?, updated_at = ?, failure_code = NULL " +
        "WHERE delivery_id = ? AND approval_id = ? AND status = 'pending' " +
        "AND mission_id = ? AND commit_sha = ? AND approved_key_id = ? AND " + unexpiredTimestamp("approval_expires_at") + " " +
        "AND EXISTS (SELECT 1 FROM habitat_ax_task_deliveries WHERE delivery_id = ? AND state = 'completed' AND last_error = ?) " +
        "RETURNING delivery_id",
        [evidenceJson, at, at, at, String(deliveryId), String(approvalId), row.mission_id, row.commit_sha,
          row.approved_key_id, at, String(deliveryId), evidenceJson]
      );
      if (!Array.isArray(updated) || updated.length !== 1) return { ok: false, code: "recovery_ledger_update_failed" };
      return { ok: true };
    },

    /**
     * Reconciliation only. Same evidence and identity binding as `finalize`, but it does not require
     * a live approval: the task compare-and-set already committed while the approval was unexpired,
     * and this statement only records that fact. It still requires the identical durable proof on
     * the completed task, so it can never authorize or manufacture a completion.
     */
    async finalizeReconciled({ deliveryId, approvalId, evidenceJson }) {
      const refused = evidenceRefusal(evidenceJson);
      if (refused) return { ok: false, code: refused };
      if (!approvalId) return { ok: false, code: "recovery_approval_id_required" };
      const rows = await query(
        "SELECT delivery_id, approval_id, mission_id, commit_sha, task_kind, directive, approval_statement, " +
        "approved_key_id, approved_nonce, approved_at, approval_expires_at, created_at, updated_at, status " +
        "FROM habitat_ax_task_recoveries WHERE delivery_id = ? AND approval_id = ? LIMIT 1",
        [String(deliveryId), String(approvalId)]
      );
      const row = rows?.[0];
      if (!row || String(row.status) !== "pending") return { ok: false, code: "recovery_ledger_update_failed" };
      const identity = validateApprovalIdentity(row);
      if (!identity.ok) return { ok: false, code: "recovery_approval_record_invalid" };
      const proof = validatePersistedRecoveryEvidence(evidenceJson, { row });
      if (!proof.ok) return { ok: false, code: proof.code };
      const at = trustedAt();
      const updated = await query(
        "UPDATE habitat_ax_task_recoveries SET status = 'applied', ci_evidence_json = ?, ci_verified_at = ?, applied_at = ?, updated_at = ?, failure_code = NULL " +
        "WHERE delivery_id = ? AND approval_id = ? AND status = 'pending' " +
        "AND mission_id = ? AND commit_sha = ? AND approved_key_id = ? " +
        "AND EXISTS (SELECT 1 FROM habitat_ax_task_deliveries WHERE delivery_id = ? AND state = 'completed' AND last_error = ?) " +
        "RETURNING delivery_id",
        [evidenceJson, at, at, at, String(deliveryId), String(approvalId), row.mission_id, row.commit_sha,
          row.approved_key_id, String(deliveryId), evidenceJson]
      );
      if (!Array.isArray(updated) || updated.length !== 1) return { ok: false, code: "recovery_ledger_update_failed" };
      return { ok: true };
    },

    async release({ deliveryId, approvalId, code }) {
      if (!approvalId) return { ok: false, code: "recovery_approval_id_required" };
      const at = trustedAt();
      const rows = await query(
        "UPDATE habitat_ax_task_recoveries SET status = 'approved', failure_code = ?, updated_at = ? " +
        "WHERE delivery_id = ? AND approval_id = ? AND status = 'pending' RETURNING delivery_id",
        [String(code || "recovery_refused"), at, String(deliveryId), String(approvalId)]
      );
      if (!Array.isArray(rows) || rows.length !== 1) return { ok: false, code: "recovery_approval_mismatch" };
      return { ok: true };
    },

    /** A failed or expired approval is terminal for that approval, not for the delivery: a fresh owner approval may replace it. */
    async replaceStale(record) {
      if (!record || typeof record !== "object") return { ok: false, code: "recovery_approval_record_invalid" };
      if (!validRecordTimes(record)) return { ok: false, code: "recovery_approval_timestamp_invalid" };
      const context = await approvalContext(record);
      const canonical = validateCanonicalApproval({ record, ...context, nowMs: Number(trustedNow()) });
      if (!canonical.ok) return canonical;
      const at = trustedAt();
      const rows = await query(
        "UPDATE habitat_ax_task_recoveries SET approval_id = ?, status = 'approved', approval_statement = ?, " +
        "approved_key_id = ?, approved_nonce = ?, approved_at = ?, approval_expires_at = ?, requested_by_client_id = ?, " +
        "applied_key_id = NULL, applied_nonce = NULL, ci_evidence_json = NULL, ci_verified_at = NULL, failure_code = NULL, updated_at = ? " +
        "WHERE delivery_id = ? AND (status = 'failed' OR (status = 'approved' AND " + staleTimestamp("approval_expires_at") + ")) RETURNING delivery_id",
        [record.approval_id, record.approval_statement, record.approved_key_id, record.approved_nonce,
          record.approved_at, record.approval_expires_at, record.requested_by_client_id, at, record.delivery_id, at]
      );
      if (!Array.isArray(rows) || rows.length !== 1) return { ok: false, code: "recovery_approval_not_recorded" };
      return { ok: true };
    },

    async fail({ deliveryId, approvalId, code }) {
      if (!approvalId) return { ok: false, code: "recovery_approval_id_required" };
      const at = trustedAt();
      const rows = await query(
        "UPDATE habitat_ax_task_recoveries SET status = 'failed', failure_code = ?, updated_at = ? " +
        "WHERE delivery_id = ? AND approval_id = ? AND status IN ('pending','approved') RETURNING delivery_id",
        [String(code || "recovery_failed"), at, String(deliveryId), String(approvalId)]
      );
      if (!Array.isArray(rows) || rows.length !== 1) return { ok: false, code: "recovery_approval_mismatch" };
      return { ok: true };
    },

    /**
     * One final statement. The task move, mission eligibility, approval validity and single-active-work
     * checks are evaluated in the same UPDATE, so a mission cancelled during CI cannot be completed on
     * a stale read. D1 serializes writes; this is not a multi-statement transaction.
     */
    async completeTask({ deliveryId, approvalId, evidenceJson }) {
      // `last_error` is the only free-text task column (migration 0025). The existing completion
      // path stores its proof there and `readTask` exposes it as `task.evidence`. Never reference a
      // physical `evidence` column: no migration creates one.
      const refused = evidenceRefusal(evidenceJson);
      if (refused) return { ok: false, code: refused };
      if (!approvalId) return { ok: false, code: "recovery_approval_id_required" };
      const at = trustedAt();
      const rows = await query(
        "UPDATE habitat_ax_task_deliveries SET state = 'completed', last_error = ?, updated_at = ? " +
        "WHERE delivery_id = ? AND state = 'blocked' AND attempts = 1 " +
        "AND mission_id = ? AND kind = ? AND directive = ? " +
        "AND EXISTS (SELECT 1 FROM habitat_ax_missions WHERE id = ? AND status IN (" + ACTIVE_MISSION_SQL + ")) " +
        "AND EXISTS (SELECT 1 FROM habitat_ax_task_recoveries WHERE delivery_id = ? AND approval_id = ? AND status = 'pending' AND " + unexpiredTimestamp("approval_expires_at") + ") " +
        "AND NOT EXISTS (SELECT 1 FROM habitat_ax_task_deliveries WHERE delivery_id <> ? AND state IN ('prepared','queued','acknowledged','dispatched','running','blocked')) " +
        "RETURNING delivery_id, state, attempts",
        [
          evidenceJson, at, String(deliveryId),
          String(RECOVERY_MISSION_ID), RECOVERY_TASK_KIND, RECOVERY_DIRECTIVE,
          String(RECOVERY_MISSION_ID), String(deliveryId), String(approvalId), at, String(deliveryId)
        ]
      );
      if (!Array.isArray(rows) || rows.length !== 1) return { ok: false, code: "cas_zero_rows" };
      return { ok: true, task: rows[0] };
    }
  });
}
