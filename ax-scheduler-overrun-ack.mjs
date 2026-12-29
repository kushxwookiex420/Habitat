import { createHash } from "node:crypto";

/**
 * Pure helpers for the scheduler overrun acknowledgement.
 *
 * No I/O, no secrets and no D1 access live here. The route verifies an owner HMAC attestation over a
 * statement built from these helpers, consumes its nonce once in D1, and passes a bound proof to the
 * bounded scheduler. The scheduler rebuilds the statement from its own fresh ledger read and checks
 * the proof again before audit, lock, ledger or execution.
 */

export const ACK_OPERATION = "scheduler.overrun.acknowledge";
export const ACK_KIND = "scheduler-overrun";
export const ACK_PROJECT = "habitat";
export const ACK_ATTEMPT_AUDIT_EVENT = "scheduler.duration_exceeded_acknowledgement_attempted";
// This audit row is written before finalization, so its event and outcome say only that the
// confirmation was prepared. It must never read as a completed acknowledgement when the later
// prepared -> confirmed update fails or expires.
export const ACK_CONFIRMATION_AUDIT_EVENT = "scheduler.duration_exceeded_acknowledgement_confirmation_prepared";
export const ACK_CONFIRMATION_AUDIT_OUTCOME = "prepared";
export const ACK_TTL_MS = 300_000;
export const ACK_MAX_FUTURE_SKEW_MS = 60_000;
export const ACK_NONCE_RE = /^[a-f0-9]{16,64}$/i;
export const ACK_HEX64_RE = /^[a-f0-9]{64}$/;
const ACK_KEY_MAX = 200;
const ACK_DEVICE_MAX = 120;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value, max = 200) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}

function finiteTime(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function fail(code) {
  return { ok: false, code };
}

/** Sorted-key canonical JSON matching ax-owner-attestation.mjs. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

export function sha256Hex(value) {
  return createHash("sha256").update(String(value), "utf8").digest("hex");
}

/** Dedupe key binding one acknowledgement confirmation audit to its exact ack key. */
export function acknowledgementAuditDedupeKey(ackKey) {
  return ACK_CONFIRMATION_AUDIT_EVENT + ":" + String(ackKey);
}

/** Mirrors the control-plane event id derivation, so the confirmation can bind its exact audit row. */
export function controlEventIdFor(dedupeKey) {
  return "ctl_" + sha256Hex(String(dedupeKey)).slice(0, 24);
}

export function ackKeyFor(keyId, nonce) {
  return sha256Hex(String(keyId) + ":" + String(nonce));
}

export function acknowledgementStatement({ previousRunId, previousStartedAt, previousFinishedAt, maxTickDurationMs, ownerDeviceId } = {}) {
  if (!nonEmptyString(previousRunId, ACK_KEY_MAX)) throw new Error("invalid previousRunId");
  if (!nonEmptyString(previousStartedAt, 80) || finiteTime(previousStartedAt) === null) throw new Error("invalid previousStartedAt");
  if (!nonEmptyString(previousFinishedAt, 80) || finiteTime(previousFinishedAt) === null) throw new Error("invalid previousFinishedAt");
  const max = Number(maxTickDurationMs);
  if (!Number.isInteger(max) || max <= 0) throw new Error("invalid maxTickDurationMs");
  if (!nonEmptyString(ownerDeviceId, ACK_DEVICE_MAX)) throw new Error("invalid ownerDeviceId");
  return canonicalJson({
    version: 1,
    operation: ACK_OPERATION,
    ownerDeviceId,
    previousRunId,
    previousStartedAt,
    previousFinishedAt,
    maxTickDurationMs: max
  });
}

export function acknowledgementFields({ previousRunId, statement } = {}) {
  return {
    operation: ACK_OPERATION,
    project: ACK_PROJECT,
    key: String(previousRunId),
    kind: ACK_KIND,
    statement: String(statement),
    tags: [],
    confidence: null
  };
}

export function validateAttestationShape(attestation) {
  if (!isPlainObject(attestation)) return fail("overrun_ack_malformed");
  if (!Number.isInteger(attestation.v)) return fail("overrun_ack_malformed");
  if (typeof attestation.keyId !== "string" || typeof attestation.issuedAt !== "string" ||
      typeof attestation.nonce !== "string" || typeof attestation.mac !== "string") {
    return fail("overrun_ack_malformed");
  }
  return { ok: true };
}

export function buildAcknowledgementProof({ keyId, nonce, ownerDeviceId, issuedAt, expiresAt, statement } = {}) {
  return {
    keyId: String(keyId),
    nonce: String(nonce),
    ownerDeviceId: String(ownerDeviceId),
    issuedAt: String(issuedAt),
    expiresAt: String(expiresAt),
    statement: String(statement),
    statementHash: sha256Hex(statement),
    ackKey: ackKeyFor(keyId, nonce)
  };
}

/**
 * Validate scheduler-side proof metadata. The caller supplies the scheduler's own fresh previous-run
 * facts and verified owner actor; the expected statement is rebuilt here, never accepted from proof.
 */
export function validateAcknowledgementProof(proof, {
  acknowledgedBy = null,
  ownerDeviceId = null,
  previousRunId = null,
  previousStartedAt = null,
  previousFinishedAt = null,
  maxTickDurationMs = null,
  nowMs = Date.now()
} = {}) {
  if (!isPlainObject(proof)) return fail("overrun_ack_owner_required");
  const actor = typeof acknowledgedBy === "string" ? acknowledgedBy : "";
  if (!actor.startsWith("owner:") || actor.length <= "owner:".length) return fail("overrun_ack_owner_required");
  const actorDeviceId = actor.slice("owner:".length);
  if (ownerDeviceId !== null && String(ownerDeviceId) !== actorDeviceId) return fail("overrun_ack_binding_mismatch");

  if (typeof proof.ownerDeviceId !== "string" || !nonEmptyString(proof.ownerDeviceId, ACK_DEVICE_MAX)) {
    return fail("overrun_ack_invalid");
  }
  if (typeof proof.keyId !== "string" || !nonEmptyString(proof.keyId, ACK_DEVICE_MAX)) return fail("overrun_ack_invalid");
  if (typeof proof.nonce !== "string" || !ACK_NONCE_RE.test(proof.nonce)) return fail("overrun_ack_invalid_nonce");
  if (typeof proof.statement !== "string" || typeof proof.statementHash !== "string") return fail("overrun_ack_invalid");
  if (!ACK_HEX64_RE.test(proof.statementHash)) return fail("overrun_ack_invalid");
  if (typeof proof.ackKey !== "string" || !ACK_HEX64_RE.test(proof.ackKey)) return fail("overrun_ack_invalid");

  if (proof.ownerDeviceId !== actorDeviceId) return fail("overrun_ack_binding_mismatch");
  let expected;
  try {
    expected = acknowledgementStatement({
      previousRunId,
      previousStartedAt,
      previousFinishedAt,
      maxTickDurationMs,
      ownerDeviceId: actorDeviceId
    });
  } catch {
    return fail("overrun_ack_binding_mismatch");
  }
  if (proof.statement !== expected || proof.statementHash !== sha256Hex(expected)) {
    return fail("overrun_ack_binding_mismatch");
  }
  if (proof.ackKey !== ackKeyFor(proof.keyId, proof.nonce)) return fail("overrun_ack_invalid");

  const issuedMs = finiteTime(proof.issuedAt);
  if (issuedMs === null) return fail("overrun_ack_invalid_time");
  const expiresMs = finiteTime(proof.expiresAt);
  if (expiresMs === null) return fail("overrun_ack_invalid");
  const now = Number(nowMs);
  if (!Number.isFinite(now)) return fail("overrun_ack_invalid_time");
  if (issuedMs > now + ACK_MAX_FUTURE_SKEW_MS) return fail("overrun_ack_invalid_time");
  if (expiresMs <= now) return fail("overrun_ack_expired");
  if (expiresMs <= issuedMs || expiresMs - issuedMs > ACK_TTL_MS) return fail("overrun_ack_invalid");

  return { ok: true, keyId: proof.keyId, ownerDeviceId: actorDeviceId, ackKey: proof.ackKey };
}

/**
 * Revalidate a durably claimed acknowledgement against the scheduler's fresh run facts. The claim
 * metadata itself is required: an unclaimed proof can never authorize execution.
 */
export function validateClaimedAcknowledgement(claimed, {
  previousRunId = null,
  previousStartedAt = null,
  previousFinishedAt = null,
  maxTickDurationMs = null,
  nowMs = Date.now()
} = {}) {
  if (!isPlainObject(claimed)) return fail("overrun_ack_claim_required");
  if (claimed.operation !== ACK_OPERATION) return fail("overrun_ack_claim_invalid");
  if (typeof claimed.ownerDeviceId !== "string" || !nonEmptyString(claimed.ownerDeviceId, ACK_DEVICE_MAX)) {
    return fail("overrun_ack_claim_invalid");
  }
  if (typeof claimed.claimToken !== "string" || !nonEmptyString(claimed.claimToken, 120)) {
    return fail("overrun_ack_claim_invalid");
  }
  if (typeof claimed.claimRunId !== "string" || !nonEmptyString(claimed.claimRunId, 120)) {
    return fail("overrun_ack_claim_invalid");
  }
  if (typeof claimed.claimedBy !== "string" || !nonEmptyString(claimed.claimedBy, 120)) {
    return fail("overrun_ack_claim_invalid");
  }
  if (finiteTime(claimed.claimedAt) === null) return fail("overrun_ack_claim_invalid_time");
  // The persisted facts must equal the current overrun facts exactly. The statement rebuild below
  // enforces the same binding from the scheduler's own fresh ledger row; this check refuses a
  // claimed record whose stored facts are absent or different.
  if (claimed.previousRunId !== previousRunId ||
      claimed.previousStartedAt !== previousStartedAt ||
      claimed.previousFinishedAt !== previousFinishedAt ||
      Number(claimed.maxTickDurationMs) !== Number(maxTickDurationMs)) {
    return fail("overrun_ack_binding_mismatch");
  }
  const verified = validateAcknowledgementProof(claimed, {
    acknowledgedBy: "owner:" + claimed.ownerDeviceId,
    previousRunId,
    previousStartedAt,
    previousFinishedAt,
    maxTickDurationMs,
    nowMs
  });
  if (!verified.ok) return verified;
  return {
    ok: true,
    keyId: verified.keyId,
    ownerDeviceId: verified.ownerDeviceId,
    ackKey: verified.ackKey,
    nonce: String(claimed.nonce),
    claimToken: claimed.claimToken,
    claimRunId: claimed.claimRunId,
    claimedBy: claimed.claimedBy,
    claimedAt: claimed.claimedAt
  };
}

/**
 * Narrow a scheduler status payload into facts for statement building. No provider is resolved.
 * An empty/running ledger is not over budget; a malformed present row is unavailable, not empty.
 */
export function factsFromStatus(status) {
  if (!isPlainObject(status) || status.ok !== true) return fail("scheduler_status_unavailable");
  const maxTickDurationMs = Number(status.maxTickDurationMs);
  if (!Number.isInteger(maxTickDurationMs) || maxTickDurationMs <= 0) return fail("scheduler_status_malformed");
  const last = status.lastRun;
  if (last === null || last === undefined) return { ok: true, overrun: false, lastRun: null };
  if (!isPlainObject(last) || !nonEmptyString(last.runId, ACK_KEY_MAX)) return fail("scheduler_status_malformed");
  const startedMs = finiteTime(last.startedAt);
  if (startedMs === null) return fail("scheduler_status_malformed");
  if (last.finishedAt === null || last.finishedAt === undefined || last.finishedAt === "") {
    return { ok: true, overrun: false, lastRun: last };
  }
  const finishedMs = finiteTime(last.finishedAt);
  if (finishedMs === null || finishedMs < startedMs) return fail("scheduler_status_malformed");
  const durationMs = finishedMs - startedMs;
  if (durationMs <= maxTickDurationMs) {
    return { ok: true, overrun: false, lastRun: last, durationMs, maxTickDurationMs };
  }
  return {
    ok: true,
    overrun: true,
    previousRunId: last.runId,
    previousStartedAt: last.startedAt,
    previousFinishedAt: last.finishedAt,
    maxTickDurationMs,
    durationMs,
    lastRun: last
  };
}
