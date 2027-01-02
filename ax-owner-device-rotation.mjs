import { createHash, timingSafeEqual } from "node:crypto";
import { declaredEnvironment } from "./staging-guard.mjs";
import {
  PRODUCTION_D1_DATABASE_ID,
  STAGING_D1_DATABASE_ID,
  normalizeCloudflareId,
  validatePinnedStagingIdentity
} from "./staging-identity.mjs";

/**
 * Mission 062/064: staging-only owner device credential rotation and read-only verification.
 *
 * These helpers are pure or environment-only. They never read, return, hash or log a device
 * credential. A caller must present a service/operator credential plus a fresh owner attestation
 * bound to the exact device ID and rotation statement; the route consumes a durable single-use
 * nonce and requests replacement of the stored credential hash. Mission 064 treats actual D1 REST
 * batch atomicity as unproven and keeps migration 0040 gated.
 */

export const OWNER_DEVICE_ROTATION_OPERATION = "owner.device.rotate";
export const OWNER_DEVICE_ROTATION_TTL_MS = 2 * 60 * 1000;
export const OWNER_DEVICE_ROTATION_ROUTE = "/ax/command/device/:deviceId/rotate";
export const OWNER_DEVICE_ROTATION_STAGING_BASE_URL = "https://habitat-staging-e3ie.onrender.com";
export const OWNER_DEVICE_ROTATION_BODY_FIELDS = Object.freeze(["deviceId", "statement", "attestation"]);
export const OWNER_DEVICE_ROTATION_TTL_ENV = "HABITAT_OWNER_DEVICE_ROTATION_TTL_MS";
export const OWNER_CREDENTIAL_VERIFY_ROUTE = "/device/credential/verify";
export const OWNER_CREDENTIAL_VERIFY_LIMIT = 30;
export const OWNER_CREDENTIAL_VERIFY_WINDOW_MS = 60_000;
export const OWNER_CREDENTIAL_VERIFY_MAX_KEYS = 4096;

/**
 * Mission 064: bounded per-client limiter for the read-only credential verification route. It is
 * keyed by client address (never by device ID or credential), stores only a window start and
 * count, and fails closed when the live-key bound is reached. It returns no identifier to callers.
 */
export function createOwnerCredentialVerifyLimiter({
  limit = OWNER_CREDENTIAL_VERIFY_LIMIT,
  windowMs = OWNER_CREDENTIAL_VERIFY_WINDOW_MS,
  maxKeys = OWNER_CREDENTIAL_VERIFY_MAX_KEYS,
  now = () => Date.now()
} = {}) {
  const buckets = new Map();
  function consume(key, at = now()) {
    const safeKey = String(key || "unknown").slice(0, 128);
    let bucket = buckets.get(safeKey);
    if (!bucket || at - bucket.start >= windowMs) {
      if (!bucket && buckets.size >= maxKeys) {
        for (const [entryKey, entry] of buckets) {
          if (at - entry.start >= windowMs) buckets.delete(entryKey);
        }
        if (buckets.size >= maxKeys) return { allowed: false, retryAfterMs: windowMs };
      }
      bucket = { start: at, count: 0 };
      buckets.set(safeKey, bucket);
    }
    bucket.count += 1;
    if (bucket.count > limit) {
      return { allowed: false, retryAfterMs: Math.max(1, bucket.start + windowMs - at) };
    }
    return { allowed: true, retryAfterMs: 0 };
  }
  return { consume, size: () => buckets.size };
}

const HEX40 = /^[0-9a-f]{40}$/i;
const DEVICE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ""), "utf8");
  const b = Buffer.from(String(right || ""), "utf8");
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

export function validRotationDeviceId(value) {
  const id = String(value ?? "").trim();
  return id.length > 0 && id.length <= 128 && !id.includes("*") && DEVICE_ID.test(id);
}

/** The one statement the owner signs for a rotation. It is bound to the exact device ID. */
export function ownerDeviceRotationStatement(deviceId) {
  return "Rotate owner device credential for " + String(deviceId ?? "").trim() + " on pinned staging only.";
}

/** SHA-256 over the exact statement. No credential material is involved. */
export function rotationStatementHash(statement) {
  return createHash("sha256").update(String(statement ?? ""), "utf8").digest("hex");
}

/** Fields the owner signs: operation, exact device ID, and the statement hash. */
export function ownerDeviceRotationFields({ deviceId } = {}) {
  const id = String(deviceId ?? "").trim();
  return Object.freeze({
    operation: OWNER_DEVICE_ROTATION_OPERATION,
    deviceId: id,
    statementHash: rotationStatementHash(ownerDeviceRotationStatement(id))
  });
}

/**
 * Fail-closed staging target check. It uses the same independently pinned staging account and
 * database as the rest of the staging tooling, rejects production or any mismatched guard, and
 * requires the expected staging commit to match the deployment commit reported by the platform.
 * Codes are stable and contain no identifiers or secrets.
 */
export function validateOwnerDeviceRotationTarget(env = process.env) {
  if (declaredEnvironment(env) !== "staging") return { ok: false, code: "staging_environment_required" };

  const accountId = String(env?.CLOUDFLARE_ACCOUNT_ID ?? "").trim();
  const stagingId = String(env?.HABITAT_D1_DATABASE_ID ?? "").trim();
  const declaredStagingId = String(env?.HABITAT_STAGING_D1_DATABASE_ID ?? "").trim();
  const guardRaw = String(env?.HABITAT_PRODUCTION_D1_DATABASE_ID ?? env?.HABITAT_D1_PRODUCTION_DATABASE_ID ?? "").trim();

  if (declaredStagingId) {
    if (normalizeCloudflareId(declaredStagingId) !== normalizeCloudflareId(STAGING_D1_DATABASE_ID)) {
      return { ok: false, code: "staging_database_mismatch" };
    }
    if (normalizeCloudflareId(declaredStagingId) !== normalizeCloudflareId(stagingId)) {
      return { ok: false, code: "staging_database_mismatch" };
    }
  }
  if (guardRaw && normalizeCloudflareId(guardRaw) !== normalizeCloudflareId(PRODUCTION_D1_DATABASE_ID)) {
    return { ok: false, code: "production_guard_mismatch" };
  }
  if (normalizeCloudflareId(stagingId) === normalizeCloudflareId(PRODUCTION_D1_DATABASE_ID)) {
    return { ok: false, code: "production_database_refused" };
  }

  const pinned = validatePinnedStagingIdentity({
    accountId,
    stagingId,
    productionId: guardRaw || PRODUCTION_D1_DATABASE_ID,
    requireToken: false
  });
  if (!pinned.ok) return { ok: false, code: pinned.code };

  for (const key of ["HABITAT_BASE_URL", "RENDER_EXTERNAL_URL"]) {
    const value = String(env?.[key] ?? "").trim().replace(/\/+$/, "");
    if (value && value !== OWNER_DEVICE_ROTATION_STAGING_BASE_URL) {
      return { ok: false, code: "staging_base_url_not_pinned" };
    }
  }

  const expected = String(env?.HABITAT_EXPECTED_STAGING_COMMIT ?? "").trim();
  if (!HEX40.test(expected)) return { ok: false, code: "expected_staging_commit_required" };
  const deployed = String(env?.RENDER_GIT_COMMIT ?? env?.GIT_COMMIT ?? env?.HABITAT_COMMIT ?? "").trim();
  if (!HEX40.test(deployed)) return { ok: false, code: "deployed_staging_commit_required" };
  if (expected.toLowerCase() !== deployed.toLowerCase()) return { ok: false, code: "staging_commit_mismatch" };

  return { ok: true, code: null };
}

/** Only the configured owner device IDs may be rotated. Exact match; wildcards are never accepted. */
export function ownerDeviceRotationAllowed(env = process.env, deviceId = "") {
  const target = String(deviceId ?? "").trim();
  if (!validRotationDeviceId(target)) return false;
  const values = [env?.HABITAT_OWNER_DEVICE_ID, env?.HABITAT_OWNER_DEVICE_IDS];
  for (const value of values) {
    for (const part of String(value ?? "").split(",")) {
      if (part.trim() === target) return true;
    }
  }
  return false;
}

/**
 * Service/operator authentication for the rotation route. A bridge or operator token proves the
 * caller is a service session; it is never an owner proof. The owner attestation is verified
 * separately. The Ax command token is deliberately not accepted.
 */
export function ownerDeviceRotationServiceDecision({ headers = {}, env = process.env } = {}) {
  const operatorToken = String(env?.HABITAT_OPERATOR_TOKEN ?? "").trim();
  const bridgeToken = String(env?.HABITAT_AX_BRIDGE_TOKEN ?? "").trim();
  if (!operatorToken && !bridgeToken) {
    return { ok: false, status: 503, code: "rotation_service_unconfigured", actor: null };
  }
  const rawAuth = String(headers.authorization ?? "");
  const bearer = rawAuth.startsWith("Bearer ") ? rawAuth.slice(7).trim() : "";
  const supplied = bearer || String(headers["x-habitat-service-token"] ?? "").trim();
  if (!supplied) return { ok: false, status: 401, code: "rotation_service_required", actor: null };
  if (operatorToken && safeEqual(supplied, operatorToken)) return { ok: true, actor: "operator" };
  if (bridgeToken && safeEqual(supplied, bridgeToken)) return { ok: true, actor: "ax:bridge" };
  return { ok: false, status: 401, code: "rotation_service_invalid", actor: null };
}
