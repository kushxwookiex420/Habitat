/**
 * Mission 065: staging-only Cloudflare Worker for the coupled owner credential rotation write.
 *
 * Atomicity mechanism: Cloudflare Workers D1 binding `env.DB.batch([...])`. The official D1
 * Worker API documents that D1 runs the statements in order in one SQLite transaction and commits
 * them together, and that if a statement fails or D1 cannot commit the transaction, none of the
 * changes in the batch take effect. The Render Node process cannot use a D1 binding; it calls this
 * Worker over HTTPS with a shared service token. This Worker never receives or returns a raw
 * credential, token hash from the database, MAC, or attestation key.
 *
 * The Render route still owns service authentication, owner attestation, replay nonce insertion,
 * security-event recording and one-time credential delivery. This Worker owns only the coupled pair:
 *   1. conditional replacement of habitat_paired_devices.token_hash (old hash -> next hash),
 *   2. durable nonce transition outcome='consumed' -> 'rotated_unaudited' with rotated_at.
 * D1 rolls back the whole batch when a statement or the commit fails. D1 does not treat an UPDATE
 * matching 0 rows as a failure, so this Worker accepts success only when each statement returned
 * exactly its expected single row. A mixed result is rejected with 503; that rejection is
 * application-level response validation, not a database rollback.
 */

export const OWNER_ROTATION_WORKER_ROUTE = "/rotate";
const STAGING_DATABASE_ID = "0fdf1ac9-65a3-4e83-8042-f3fa52282068";
const PRODUCTION_DATABASE_ID = "3a906029-bc64-4e2a-b648-163e34a2d502";
const MAX_BODY_BYTES = 4096;
const HEX64 = /^[0-9a-f]{64}$/;
const DEVICE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ROTATION_ID = /^rot_[A-Za-z0-9_-]{1,76}$/;

const UPDATE_DEVICE_SQL =
  "UPDATE habitat_paired_devices SET token_hash = ? " +
  "WHERE device_id = ? AND revoked_at IS NULL AND token_hash = ? " +
  "AND EXISTS (SELECT 1 FROM habitat_ax_owner_device_rotation_nonces WHERE rotation_id = ? AND owner_device_id = ? AND outcome = 'consumed') " +
  "RETURNING device_id";

const FINALIZE_NONCE_SQL =
  "UPDATE habitat_ax_owner_device_rotation_nonces SET outcome = 'rotated_unaudited', rotated_at = ? " +
  "WHERE rotation_id = ? AND owner_device_id = ? AND outcome = 'consumed' " +
  "AND EXISTS (SELECT 1 FROM habitat_paired_devices WHERE device_id = ? AND revoked_at IS NULL AND token_hash = ?) " +
  "RETURNING rotation_id";

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

function safeEqual(left, right) {
  const a = new TextEncoder().encode(String(left ?? ""));
  const b = new TextEncoder().encode(String(right ?? ""));
  if (a.length === 0 || a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) diff |= a[index] ^ b[index];
  return diff === 0;
}

function validateEnvironment(env) {
  if (String(env?.HABITAT_ENVIRONMENT ?? "").trim() !== "staging") {
    return { ok: false, status: 403, code: "staging_environment_required" };
  }
  const databaseId = String(env?.HABITAT_D1_DATABASE_ID ?? "").trim().toLowerCase();
  const declaredStagingId = String(env?.HABITAT_STAGING_D1_DATABASE_ID ?? "").trim().toLowerCase();
  if (databaseId === PRODUCTION_DATABASE_ID) {
    return { ok: false, status: 403, code: "production_database_refused" };
  }
  if (declaredStagingId !== STAGING_DATABASE_ID) {
    return { ok: false, status: 403, code: "staging_database_mismatch" };
  }
  if (databaseId !== STAGING_DATABASE_ID) {
    return { ok: false, status: 403, code: "staging_database_mismatch" };
  }
  const productionGuard = String(env?.HABITAT_PRODUCTION_D1_DATABASE_ID ?? "").trim().toLowerCase();
  if (productionGuard !== PRODUCTION_DATABASE_ID) {
    return { ok: false, status: 403, code: "production_guard_mismatch" };
  }
  const token = String(env?.HABITAT_ROTATION_WORKER_TOKEN ?? "").trim();
  if (token.length < 32) {
    return { ok: false, status: 503, code: "rotation_worker_not_configured" };
  }
  if (!env?.DB || typeof env.DB.prepare !== "function" || typeof env.DB.batch !== "function") {
    return { ok: false, status: 503, code: "d1_binding_missing" };
  }
  return { ok: true, token };
}

/**
 * Handles one rotation request. Every failure path is fail-closed and every response is static
 * JSON with no credential material, database hash, token, or stack trace.
 */
export async function handleOwnerCredentialRotationWorkerRequest(request, env) {
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return json(400, { ok: false, code: "invalid_request" });
  }
  if (url.pathname !== OWNER_ROTATION_WORKER_ROUTE) {
    return json(404, { ok: false, code: "not_found" });
  }
  if (request.method !== "POST") {
    return json(405, { ok: false, code: "method_not_allowed" });
  }
  if (url.search) {
    return json(400, { ok: false, code: "invalid_request" });
  }

  const config = validateEnvironment(env);
  if (!config.ok) return json(config.status, { ok: false, code: config.code });

  const authorization = String(request.headers.get("authorization") ?? "");
  const supplied = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!safeEqual(supplied, config.token)) {
    return json(401, { ok: false, code: "unauthorized" });
  }

  const contentType = String(request.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    return json(400, { ok: false, code: "invalid_request" });
  }
  let raw;
  try {
    raw = await request.text();
  } catch {
    return json(400, { ok: false, code: "invalid_request" });
  }
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) {
    return json(413, { ok: false, code: "request_too_large" });
  }
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return json(400, { ok: false, code: "invalid_request" });
  }
  const fields = ["deviceId", "previousTokenHash", "nextTokenHash", "rotationId", "rotatedAt"];
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).some(key => !fields.includes(key)) ||
    fields.some(key => typeof body[key] !== "string")
  ) {
    return json(400, { ok: false, code: "invalid_request" });
  }
  if (
    !DEVICE_ID.test(body.deviceId) ||
    !ROTATION_ID.test(body.rotationId) ||
    !HEX64.test(body.previousTokenHash) ||
    !HEX64.test(body.nextTokenHash) ||
    body.previousTokenHash === body.nextTokenHash ||
    body.rotatedAt.length > 40 ||
    !Number.isFinite(Date.parse(body.rotatedAt))
  ) {
    return json(400, { ok: false, code: "invalid_request" });
  }

  let results;
  try {
    results = await env.DB.batch([
      env.DB.prepare(UPDATE_DEVICE_SQL).bind(body.nextTokenHash, body.deviceId, body.previousTokenHash, body.rotationId, body.deviceId),
      env.DB.prepare(FINALIZE_NONCE_SQL).bind(body.rotatedAt, body.rotationId, body.deviceId, body.deviceId, body.nextTokenHash)
    ]);
  } catch {
    return json(503, { ok: false, code: "rotation_transaction_failed" });
  }
  if (
    !Array.isArray(results) ||
    results.length !== 2 ||
    results.some(item => !item || item.success !== true || !Array.isArray(item.results))
  ) {
    return json(503, { ok: false, code: "rotation_transaction_failed" });
  }
  const deviceRows = results[0].results;
  const outcomeRows = results[1].results;
  if (
    deviceRows.length > 1 ||
    outcomeRows.length > 1 ||
    deviceRows.some(row => !row || row.device_id !== body.deviceId) ||
    outcomeRows.some(row => !row || row.rotation_id !== body.rotationId)
  ) {
    return json(503, { ok: false, code: "rotation_outcome_not_recorded" });
  }
  const deviceChanged = deviceRows.length === 1;
  const outcomeChanged = outcomeRows.length === 1;
  if (deviceChanged && outcomeChanged) return json(200, { ok: true });
  if (!deviceChanged && !outcomeChanged) return json(409, { ok: false, code: "rotation_conflict" });
  return json(503, { ok: false, code: "rotation_outcome_not_recorded" });
}

export default {
  async fetch(request, env) {
    return handleOwnerCredentialRotationWorkerRequest(request, env);
  }
};
