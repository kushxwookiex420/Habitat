/**
 * D1 backend for the storage-independent artifact engine (`ax-artifact-store.mjs`).
 *
 * The engine already content-addresses objects, writes a task/objective-bound manifest and re-derives
 * integrity on every read. This backend gives it a durable home:
 *
 *   - bytes are split into bounded base64 chunks (`habitat_ax_artifact_chunks`);
 *   - every object has a digest, byte count and content type (`habitat_ax_artifact_objects`);
 *   - manifests are content too, so a manifest cannot be rewritten to point at different bytes
 *     without the engine's own verification catching it;
 *   - verification verdicts are recorded separately (`habitat_ax_artifact_verifications`) so a later
 *     process can read what was decided, by whom, and from which bytes.
 *
 * Nothing here applies DDL. `verifySchema()` is read-only and the runtime refuses to report durable
 * storage until it passes.
 */
import { createHash } from "node:crypto";
import { createD1RowQuery } from "./nexus-runtime.mjs";

export const ARTIFACT_OBJECT_TABLE = "habitat_ax_artifact_objects";
export const ARTIFACT_CHUNK_TABLE = "habitat_ax_artifact_chunks";
export const ARTIFACT_VERIFICATION_TABLE = "habitat_ax_artifact_verifications";
export const ARTIFACT_MIGRATION = "0032_ax_artifacts";
export const ARTIFACT_VERIFICATION_STATES = Object.freeze([
  "pending",
  "verified",
  "rejected",
  "verification_error"
]);

const HASH = /^[a-f0-9]{64}$/;
const KEY = /^[A-Za-z0-9._/-]{1,300}$/;
const TASK = /^[A-Za-z0-9_-]{1,80}$/;
const DEFAULT_MAX_BYTES = 262_144;
const DEFAULT_CHUNK_BYTES = 24_000;

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function parseJson(value, fallback = null) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "object") return value;
  try {
    return JSON.parse(String(value));
  } catch {
    return fallback;
  }
}

/**
 * @param {object} options
 * @param {Function} options.query  row-shaped `query(sql, params)` over D1
 * @param {number} [options.maxBytes]  per-object ceiling; larger writes are refused, never truncated
 * @param {number} [options.chunkBytes] raw bytes per chunk (base64 stays under the statement budget)
 */
export function createD1ArtifactBackend({
  query,
  maxBytes = DEFAULT_MAX_BYTES,
  chunkBytes = DEFAULT_CHUNK_BYTES,
  now = () => new Date().toISOString()
} = {}) {
  if (typeof query !== "function") throw new Error("The D1 artifact backend needs a query function.");
  const ceiling = Math.max(1_024, Math.min(1_048_576, Number(maxBytes) || DEFAULT_MAX_BYTES));
  const chunkSize = Math.max(4_096, Math.min(64_000, Number(chunkBytes) || DEFAULT_CHUNK_BYTES));

  async function verifySchema() {
    const rows = await query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (?, ?, ?)",
      [ARTIFACT_OBJECT_TABLE, ARTIFACT_CHUNK_TABLE, ARTIFACT_VERIFICATION_TABLE]
    );
    const present = new Set((rows || []).map(row => String(row.name)));
    const missing = [ARTIFACT_OBJECT_TABLE, ARTIFACT_CHUNK_TABLE, ARTIFACT_VERIFICATION_TABLE]
      .filter(name => !present.has(name));
    return { ok: missing.length === 0, migration: ARTIFACT_MIGRATION, missing };
  }

  async function readObjectRow(key) {
    const rows = await query(
      "SELECT object_key, sha256, bytes, content_type, created_at FROM " + ARTIFACT_OBJECT_TABLE + " WHERE object_key = ?",
      [String(key)]
    );
    return rows?.[0] || null;
  }

  async function readChunks(key) {
    return query(
      "SELECT seq, content_b64, bytes FROM " + ARTIFACT_CHUNK_TABLE + " WHERE object_key = ? ORDER BY seq ASC",
      [String(key)]
    );
  }

  async function put(key, bytes, { contentType = "application/octet-stream" } = {}) {
    const objectKey = String(key || "");
    if (!KEY.test(objectKey)) return { ok: false, code: "invalid_key" };
    if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) return { ok: false, code: "invalid_bytes" };
    const buffer = Buffer.from(bytes);
    if (buffer.length === 0) return { ok: false, code: "empty_content" };
    if (buffer.length > ceiling) return { ok: false, code: "too_large", bytes: buffer.length, maxBytes: ceiling };

    const digest = sha256(buffer);
    const existing = await readObjectRow(objectKey);
    const manifestKey = objectKey.startsWith("manifests/");
    if (existing && !manifestKey) {
      if (existing.sha256 !== digest || Number(existing.bytes) !== buffer.length) {
        return { ok: false, code: "conflict", detail: "object key is already bound to different bytes" };
      }
      // A previous write may have crashed after the object row and before every chunk. A retry is
      // allowed to repair missing chunks, but never to change the bytes the key is bound to.
      const check = await get(objectKey);
      if (check.ok) return { ok: true, key: objectKey, bytes: buffer.length, reused: true };
    }

    // Manifests are keyed by task, not by content. Replacing one is safe because the engine reads it
    // back through the same verification path; objects themselves remain content-addressed.
    if (manifestKey) {
      await query("DELETE FROM " + ARTIFACT_CHUNK_TABLE + " WHERE object_key = ?", [objectKey]);
    }
    const inserted = await query(
      "INSERT INTO " + ARTIFACT_OBJECT_TABLE +
        " (object_key, sha256, bytes, content_type, created_at) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(object_key) DO UPDATE SET sha256 = excluded.sha256, bytes = excluded.bytes, " +
        "content_type = excluded.content_type, created_at = excluded.created_at RETURNING object_key",
      [objectKey, digest, buffer.length, String(contentType || "application/octet-stream").slice(0, 120), now()]
    );
    if (!Array.isArray(inserted) || inserted.length !== 1) {
      return { ok: false, code: "write_failed" };
    }

    for (let offset = 0, seq = 0; offset < buffer.length; offset += chunkSize, seq += 1) {
      const slice = buffer.subarray(offset, Math.min(buffer.length, offset + chunkSize));
      await query(
        "INSERT INTO " + ARTIFACT_CHUNK_TABLE + " (object_key, seq, content_b64, bytes) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT(object_key, seq) DO NOTHING",
        [objectKey, seq, slice.toString("base64"), slice.length]
      );
    }

    const readBack = await get(objectKey);
    if (!readBack.ok) return { ok: false, code: "write_unverified", detail: readBack.code || "unreadable" };
    if (readBack.digest !== digest) {
      return { ok: false, code: "write_unverified", detail: "bytes read back do not match the digest" };
    }
    return { ok: true, key: objectKey, bytes: buffer.length, reused: Boolean(existing) };
  }

  async function get(key) {
    const objectKey = String(key || "");
    if (!KEY.test(objectKey)) return { ok: false, code: "invalid_key" };
    const row = await readObjectRow(objectKey);
    if (!row) return { ok: false, code: "missing" };
    const chunks = await readChunks(objectKey);
    if (!Array.isArray(chunks) || chunks.length === 0) return { ok: false, code: "incomplete", detail: "no chunks" };
    const expectedChunks = Math.ceil(Number(row.bytes) / chunkSize);
    if (chunks.length !== expectedChunks) return { ok: false, code: "incomplete", detail: "missing chunks" };
    const parts = [];
    let total = 0;
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index];
      if (Number(chunk.seq) !== index) return { ok: false, code: "incomplete", detail: "non-contiguous chunks" };
      const part = Buffer.from(String(chunk.content_b64 || ""), "base64");
      if (part.length !== Number(chunk.bytes)) return { ok: false, code: "corrupt", detail: "chunk length mismatch" };
      parts.push(part);
      total += part.length;
    }
    if (total !== Number(row.bytes)) return { ok: false, code: "corrupt", detail: "total bytes mismatch" };
    const bytes = Buffer.concat(parts);
    const actual = sha256(bytes);
    if (actual !== row.sha256) return { ok: false, code: "corrupt", expected: row.sha256, actual };
    if (objectKey.startsWith("sha256/") && !objectKey.endsWith(actual)) {
      return { ok: false, code: "corrupt", detail: "content address does not match bytes" };
    }
    return {
      ok: true,
      key: objectKey,
      bytes,
      text: bytes.toString("utf8"),
      digest: actual,
      length: bytes.length,
      contentType: row.content_type,
      createdAt: row.created_at
    };
  }

  async function has(key) {
    const row = await readObjectRow(key);
    return Boolean(row);
  }

  async function remove(key) {
    await query("DELETE FROM " + ARTIFACT_CHUNK_TABLE + " WHERE object_key = ?", [String(key)]);
    await query("DELETE FROM " + ARTIFACT_OBJECT_TABLE + " WHERE object_key = ?", [String(key)]);
    return { ok: true };
  }

  async function health() {
    try {
      const schema = await verifySchema();
      if (!schema.ok) return { state: "unavailable", durable: true, detail: "schema_missing", missing: schema.missing };
      return { state: "ready", durable: true, detail: "cloudflare-d1", maxBytes: ceiling, chunkBytes: chunkSize };
    } catch (error) {
      return { state: "unavailable", durable: true, detail: String(error?.message || error).slice(0, 160) };
    }
  }

  async function recordVerification({
    taskId,
    artifactId,
    state,
    verifierId,
    objectiveSha256 = null,
    checks = [],
    reason = null,
    at = now()
  } = {}) {
    const task = String(taskId || "");
    if (!TASK.test(task)) return { ok: false, code: "invalid_task_id" };
    if (!ARTIFACT_VERIFICATION_STATES.includes(String(state))) return { ok: false, code: "invalid_state" };
    const artifact = String(artifactId || "none").slice(0, 120);
    const rows = await query(
      "INSERT INTO " + ARTIFACT_VERIFICATION_TABLE +
        " (task_id, artifact_id, state, verifier_id, objective_sha256, checks_json, reason, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(task_id, artifact_id) DO UPDATE SET state = excluded.state, " +
        "verifier_id = excluded.verifier_id, objective_sha256 = excluded.objective_sha256, " +
        "checks_json = excluded.checks_json, reason = excluded.reason, updated_at = excluded.updated_at " +
        "RETURNING task_id",
      [task, artifact, String(state), String(verifierId || "unknown"), objectiveSha256, JSON.stringify(checks), reason, at, at]
    );
    return { ok: Array.isArray(rows) && rows.length === 1 };
  }

  async function getVerification({ taskId, artifactId = null } = {}) {
    const params = [String(taskId)];
    let sql = "SELECT * FROM " + ARTIFACT_VERIFICATION_TABLE + " WHERE task_id = ?";
    if (artifactId) {
      sql += " AND artifact_id = ?";
      params.push(String(artifactId));
    }
    sql += " ORDER BY updated_at DESC LIMIT 1";
    const rows = await query(sql, params);
    const row = rows?.[0];
    if (!row) return null;
    return {
      taskId: row.task_id,
      artifactId: row.artifact_id,
      state: row.state,
      verifierId: row.verifier_id,
      objectiveSha256: row.objective_sha256,
      checks: parseJson(row.checks_json, []),
      reason: row.reason,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  async function counts() {
    const rows = await query(
      "SELECT (SELECT COUNT(*) FROM " + ARTIFACT_OBJECT_TABLE + ") AS objects, " +
        "(SELECT COUNT(*) FROM " + ARTIFACT_VERIFICATION_TABLE + ") AS verifications, " +
        "(SELECT COUNT(*) FROM " + ARTIFACT_VERIFICATION_TABLE + " WHERE state = 'verified') AS verified, " +
        "(SELECT COUNT(*) FROM " + ARTIFACT_VERIFICATION_TABLE + " WHERE state = 'rejected') AS rejected"
    );
    const row = rows?.[0] || {};
    return {
      objects: Number(row.objects || 0),
      verifications: Number(row.verifications || 0),
      verified: Number(row.verified || 0),
      rejected: Number(row.rejected || 0)
    };
  }

  return Object.freeze({
    name: "cloudflare-d1",
    durable: true,
    maxBytes: ceiling,
    chunkBytes: chunkSize,
    verifySchema,
    put,
    get,
    has,
    remove,
    health,
    recordVerification,
    getVerification,
    counts
  });
}

export function createD1ArtifactBackendFromEnv(env = process.env, { fetchImpl = fetch, maxBytes } = {}) {
  const accountId = String(env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  const databaseId = String(env.HABITAT_D1_DATABASE_ID || "").trim();
  const apiToken = String(env.HABITAT_D1_API_TOKEN || "").trim();
  if (!accountId || !databaseId || !apiToken) throw new Error("D1 artifact backend needs the standard D1 credentials.");
  return createD1ArtifactBackend({
    query: createD1RowQuery({ accountId, databaseId, apiToken, fetchImpl }),
    maxBytes
  });
}
