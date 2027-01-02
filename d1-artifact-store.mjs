/**
 * D1 backend for the storage-independent artifact engine (`ax-artifact-store.mjs`).
 *
 * Durability and immutability are enforced by the database, not by a read-before-write check:
 *
 *   - content objects are content-addressed (`sha256/<aa>/<digest>`) and split into bounded chunks;
 *   - a task binding lives in `habitat_ax_artifact_manifests`, whose `task_id` primary key is the
 *     compare-and-set boundary. `INSERT ... ON CONFLICT DO NOTHING` creates it once; no later writer
 *     can replace its digest, name, objective or object key;
 *   - an existing object row is immutable. A retry may repair missing or corrupted chunks only when
 *     the object row still carries the expected digest and byte count, and the repaired bytes are
 *     read back and re-hashed before a manifest can be created;
 *   - verification verdicts are stored separately so a later process can read what was decided.
 *
 * Nothing here applies DDL. `verifySchema()` is read-only and the runtime refuses to report durable
 * storage until it passes.
 */
import { createHash } from "node:crypto";
import { createD1RowQuery } from "./nexus-runtime.mjs";

export const ARTIFACT_OBJECT_TABLE = "habitat_ax_artifact_objects";
export const ARTIFACT_CHUNK_TABLE = "habitat_ax_artifact_chunks";
export const ARTIFACT_MANIFEST_TABLE = "habitat_ax_artifact_manifests";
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
const MANIFEST_KEY = /^manifests\/([A-Za-z0-9_-]{1,80})\.json$/;
const DEFAULT_MAX_BYTES = 262_144;
const DEFAULT_CHUNK_BYTES = 24_000;
const SCHEMA_COLUMNS = Object.freeze({
  [ARTIFACT_OBJECT_TABLE]: Object.freeze(["object_key", "sha256", "bytes", "content_type", "chunk_bytes", "created_at"]),
  [ARTIFACT_CHUNK_TABLE]: Object.freeze(["object_key", "seq", "content_b64", "bytes"]),
  [ARTIFACT_MANIFEST_TABLE]: Object.freeze(["task_id", "sha256", "object_key", "name", "objective_sha256", "content_type", "bytes", "created_at"]),
  [ARTIFACT_VERIFICATION_TABLE]: Object.freeze(["task_id", "artifact_id", "state", "verifier_id", "objective_sha256", "checks_json", "reason", "created_at", "updated_at"])
});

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

function manifestTask(key) {
  return MANIFEST_KEY.exec(String(key || ""))?.[1] || null;
}

function manifestFromRow(row) {
  return {
    taskId: row.task_id,
    objectiveSha256: row.objective_sha256,
    name: row.name,
    artifactId: row.sha256,
    key: row.object_key,
    contentType: row.content_type,
    sha256: row.sha256,
    bytes: Number(row.bytes),
    backend: "cloudflare-d1",
    durable: true
  };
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
    const required = [ARTIFACT_OBJECT_TABLE, ARTIFACT_CHUNK_TABLE, ARTIFACT_MANIFEST_TABLE, ARTIFACT_VERIFICATION_TABLE];
    const rows = await query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (?, ?, ?, ?)",
      required
    );
    const present = new Set((rows || []).map(row => String(row.name)));
    const missing = required.filter(name => !present.has(name));
    const missingColumns = [];
    for (const table of required) {
      if (!present.has(table)) continue;
      const columns = await query("SELECT name FROM pragma_table_info('" + table + "')");
      const names = new Set((columns || []).map(row => String(row.name)));
      for (const column of SCHEMA_COLUMNS[table]) {
        if (!names.has(column)) missingColumns.push(table + "." + column);
      }
    }
    return {
      ok: missing.length === 0 && missingColumns.length === 0,
      migration: ARTIFACT_MIGRATION,
      missing,
      missingColumns
    };
  }

  async function readObjectRow(key) {
    const rows = await query(
      "SELECT object_key, sha256, bytes, content_type, chunk_bytes, created_at FROM " + ARTIFACT_OBJECT_TABLE + " WHERE object_key = ?",
      [String(key)]
    );
    return rows?.[0] || null;
  }

  async function readManifestRow(taskId) {
    const rows = await query(
      "SELECT task_id, sha256, object_key, name, objective_sha256, content_type, bytes, created_at FROM " +
        ARTIFACT_MANIFEST_TABLE + " WHERE task_id = ?",
      [String(taskId)]
    );
    return rows?.[0] || null;
  }

  async function readChunks(key) {
    return query(
      "SELECT seq, content_b64, bytes FROM " + ARTIFACT_CHUNK_TABLE + " WHERE object_key = ? ORDER BY seq ASC",
      [String(key)]
    );
  }

  /**
   * First-writer-wins task binding. The only write that can create a binding is an insert that
   * conflicts on the task_id primary key; the read-back is for comparison, never permission to
   * replace. Two different concurrent payloads therefore produce one winner and one explicit
   * conflict, and a retry of the winner succeeds without changing the binding.
   */
  async function bindManifest(_manifestKey, bytes, taskId) {
    let manifest;
    try {
      manifest = JSON.parse(Buffer.from(bytes).toString("utf8"));
    } catch {
      return { ok: false, code: "manifest_invalid" };
    }
    if (!manifest || typeof manifest !== "object" || manifest.taskId !== taskId) {
      return { ok: false, code: "manifest_task_mismatch" };
    }
    if (!HASH.test(String(manifest.sha256 || "")) || Number(manifest.bytes) <= 0) {
      return { ok: false, code: "manifest_invalid" };
    }
    const contentKey = String(manifest.key || "");
    if (!KEY.test(contentKey) || !contentKey.startsWith("sha256/") || !contentKey.endsWith(manifest.sha256)) {
      return { ok: false, code: "manifest_key_invalid" };
    }
    // A binding may only name complete, content-addressed bytes. This is checked inside the same
    // operation that creates it, so a manifest can never point at a missing or different object.
    const object = await readObjectRow(contentKey);
    if (!object || object.sha256 !== manifest.sha256 || Number(object.bytes) !== Number(manifest.bytes)) {
      return { ok: false, code: "manifest_object_mismatch" };
    }

    let inserted;
    try {
      // The object-existence guard is part of the insert statement itself, so a concurrent orphan
      // cleanup cannot delete the object between a read and this binding.
      inserted = await query(
        "INSERT INTO " + ARTIFACT_MANIFEST_TABLE +
          " (task_id, sha256, object_key, name, objective_sha256, content_type, bytes, created_at) " +
          "SELECT ?, ?, ?, ?, ?, ?, ?, ? " +
          "WHERE EXISTS (SELECT 1 FROM " + ARTIFACT_OBJECT_TABLE + " WHERE object_key = ? AND sha256 = ? AND bytes = ?) " +
          "ON CONFLICT(task_id) DO NOTHING RETURNING task_id",
        [
          taskId,
          manifest.sha256,
          contentKey,
          String(manifest.name || ""),
          String(manifest.objectiveSha256 || ""),
          String(manifest.contentType || ""),
          Number(manifest.bytes),
          now(),
          contentKey,
          manifest.sha256,
          Number(manifest.bytes)
        ]
      );
    } catch (error) {
      return { ok: false, code: "storage_unavailable", detail: String(error?.message || error).slice(0, 160) };
    }

    const row = await readManifestRow(taskId);
    if (!row) return { ok: false, code: "manifest_object_mismatch", detail: "object was absent when the task binding was written" };
    const same =
      row.sha256 === manifest.sha256 &&
      row.object_key === contentKey &&
      row.name === String(manifest.name || "") &&
      row.objective_sha256 === String(manifest.objectiveSha256 || "") &&
      row.content_type === String(manifest.contentType || "") &&
      Number(row.bytes) === Number(manifest.bytes);
    if (!same) {
      return {
        ok: false,
        code: "artifact_conflict",
        detail: "this task already has a different immutable artifact binding",
        winner: { taskId: row.task_id, sha256: row.sha256, objectKey: row.object_key }
      };
    }
    return { ok: true, created: Array.isArray(inserted) && inserted.length === 1, manifest: manifestFromRow(row) };
  }

  async function put(key, bytes, { contentType = "application/octet-stream" } = {}) {
    const objectKey = String(key || "");
    if (!KEY.test(objectKey)) return { ok: false, code: "invalid_key" };
    if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) return { ok: false, code: "invalid_bytes" };
    const buffer = Buffer.from(bytes);
    if (buffer.length === 0) return { ok: false, code: "empty_content" };
    if (buffer.length > ceiling) return { ok: false, code: "too_large", bytes: buffer.length, maxBytes: ceiling };

    const taskId = manifestTask(objectKey);
    if (taskId) {
      const bound = await bindManifest(objectKey, buffer, taskId);
      if (!bound.ok) return bound;
      return { ok: true, key: objectKey, bytes: buffer.length, reused: bound.created !== true };
    }

    const digest = sha256(buffer);
    const existing = await readObjectRow(objectKey);
    if (existing && (existing.sha256 !== digest || Number(existing.bytes) !== buffer.length)) {
      return { ok: false, code: "conflict", detail: "object key is already bound to different bytes" };
    }

    try {
      // The object row is immutable. Do not update its digest or length; a key that exists with the
      // wrong digest is a conflict, never something a retry can rewrite.
      await query(
        "INSERT INTO " + ARTIFACT_OBJECT_TABLE +
          " (object_key, sha256, bytes, content_type, chunk_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(object_key) DO NOTHING",
        [objectKey, digest, buffer.length, String(contentType || "application/octet-stream").slice(0, 120), chunkSize, now()]
      );
    } catch (error) {
      return { ok: false, code: "storage_unavailable", detail: String(error?.message || error).slice(0, 160) };
    }

    const row = await readObjectRow(objectKey);
    if (!row || row.sha256 !== digest || Number(row.bytes) !== buffer.length) {
      return { ok: false, code: "conflict", detail: "object row does not match the requested bytes" };
    }

    const current = await get(objectKey);
    if (current.ok) return { ok: true, key: objectKey, bytes: buffer.length, reused: true };

    // Compare-and-repair. Every chunk update is conditional on the object row still carrying the
    // immutable digest and byte count observed above. Missing chunks are inserted; a corrupted chunk
    // is replaced only under that guard. The object digest itself is never changed.
    try {
      for (let offset = 0, seq = 0; offset < buffer.length; offset += Number(row.chunk_bytes) || chunkSize, seq += 1) {
        const size = Number(row.chunk_bytes) || chunkSize;
        const slice = buffer.subarray(offset, Math.min(buffer.length, offset + size));
        await query(
          "INSERT INTO " + ARTIFACT_CHUNK_TABLE + " (object_key, seq, content_b64, bytes) VALUES (?, ?, ?, ?) " +
            "ON CONFLICT(object_key, seq) DO UPDATE SET content_b64 = excluded.content_b64, bytes = excluded.bytes " +
            "WHERE EXISTS (SELECT 1 FROM " + ARTIFACT_OBJECT_TABLE + " WHERE object_key = ? AND sha256 = ? AND bytes = ?)",
          [objectKey, seq, slice.toString("base64"), slice.length, objectKey, digest, buffer.length]
        );
      }
    } catch (error) {
      return { ok: false, code: "storage_unavailable", detail: String(error?.message || error).slice(0, 160) };
    }

    const readBack = await get(objectKey);
    if (!readBack.ok) {
      return { ok: false, code: "repair_failed", detail: readBack.code || "unreadable" };
    }
    if (readBack.digest !== digest) {
      return { ok: false, code: "repair_failed", detail: "bytes read back do not match the digest" };
    }
    return { ok: true, key: objectKey, bytes: buffer.length, reused: Boolean(existing) };
  }

  async function get(key) {
    const objectKey = String(key || "");
    if (!KEY.test(objectKey)) return { ok: false, code: "invalid_key" };

    const taskId = manifestTask(objectKey);
    if (taskId) {
      const row = await readManifestRow(taskId);
      if (!row) return { ok: false, code: "missing" };
      const manifest = manifestFromRow(row);
      const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
      return {
        ok: true,
        key: objectKey,
        bytes: manifestBytes,
        text: manifestBytes.toString("utf8"),
        digest: sha256(manifestBytes),
        length: manifestBytes.length,
        contentType: "application/json",
        createdAt: row.created_at
      };
    }

    const row = await readObjectRow(objectKey);
    if (!row) return { ok: false, code: "missing" };
    const chunks = await readChunks(objectKey);
    if (!Array.isArray(chunks) || chunks.length === 0) return { ok: false, code: "incomplete", detail: "no chunks" };
    const size = Number(row.chunk_bytes) || chunkSize;
    const expectedChunks = Math.ceil(Number(row.bytes) / size);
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
    const objectKey = String(key || "");
    const taskId = manifestTask(objectKey);
    if (taskId) return Boolean(await readManifestRow(taskId));
    return Boolean(await readObjectRow(objectKey));
  }

  /**
   * First-writer-wins create. For a manifest key this is the conditional insert in `bindManifest`;
   * for an object key the object row is immutable, so a second write of different bytes conflicts.
   */
  async function putIfAbsent(key, bytes, options = {}) {
    return put(key, bytes, options);
  }

  async function remove(key) {
    const objectKey = String(key || "");
    if (manifestTask(objectKey)) return { ok: false, code: "immutable_manifest" };
    await query("DELETE FROM " + ARTIFACT_CHUNK_TABLE + " WHERE object_key = ?", [objectKey]);
    await query("DELETE FROM " + ARTIFACT_OBJECT_TABLE + " WHERE object_key = ?", [objectKey]);
    return { ok: true };
  }

  async function health() {
    try {
      const schema = await verifySchema();
      if (!schema.ok) return { state: "unavailable", durable: true, detail: "schema_missing", missing: schema.missing, missingColumns: schema.missingColumns || [] };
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

  /**
   * Remove a content object only when no manifest references it. A losing concurrent writer may
   * have persisted its bytes before discovering the task's immutable binding already exists; this
   * reclaims that orphan without ever touching an object another task's manifest points to.
   */
  async function cleanupUnreferencedObject(key) {
    const objectKey = String(key || "");
    if (!KEY.test(objectKey) || manifestTask(objectKey)) return { ok: false, code: "invalid_key" };
    try {
      // Delete the object row first, guarded by the manifest check inside the same statement. A
      // concurrent writer that owns a live binding makes the guard false; a writer in flight without
      // a binding either fails cleanly or inserts a fresh object row, which protects its chunks below.
      await query(
        "DELETE FROM " + ARTIFACT_OBJECT_TABLE + " WHERE object_key = ? AND NOT EXISTS (SELECT 1 FROM " +
          ARTIFACT_MANIFEST_TABLE + " WHERE object_key = ?)",
        [objectKey, objectKey]
      );
      // Chunks are removed only while no object row exists, so chunks for a concurrently inserted
      // object row are never deleted and an old orphan's chunks are still reclaimed.
      await query(
        "DELETE FROM " + ARTIFACT_CHUNK_TABLE + " WHERE object_key = ? AND NOT EXISTS (SELECT 1 FROM " +
          ARTIFACT_OBJECT_TABLE + " WHERE object_key = ?)",
        [objectKey, objectKey]
      );
      return { ok: true };
    } catch (error) {
      return { ok: false, code: "cleanup_failed", detail: String(error?.code || error).slice(0, 80) };
    }
  }

  async function counts() {
    const rows = await query(
      "SELECT (SELECT COUNT(*) FROM " + ARTIFACT_OBJECT_TABLE + ") AS objects, " +
        "(SELECT COUNT(*) FROM " + ARTIFACT_MANIFEST_TABLE + ") AS manifests, " +
        "(SELECT COUNT(*) FROM " + ARTIFACT_VERIFICATION_TABLE + ") AS verifications, " +
        "(SELECT COUNT(*) FROM " + ARTIFACT_VERIFICATION_TABLE + " WHERE state = 'verified') AS verified, " +
        "(SELECT COUNT(*) FROM " + ARTIFACT_VERIFICATION_TABLE + " WHERE state = 'rejected') AS rejected"
    );
    const row = rows?.[0] || {};
    return {
      objects: Number(row.objects || 0),
      manifests: Number(row.manifests || 0),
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
    putIfAbsent,
    get,
    has,
    remove,
    health,
    recordVerification,
    getVerification,
    cleanupUnreferencedObject,
    counts
  });
}

export function createD1ArtifactBackendFromEnv(env = process.env, { fetchImpl = fetch, maxBytes } = {}) {
  const accountId = String(env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  const databaseId = String(env.HABITAT_D1_DATABASE_ID || "").trim();
  const apiToken = String(env.HABITAT_D1_API_TOKEN || "").trim();
  const productionId = String(env.HABITAT_PRODUCTION_D1_DATABASE_ID || env.HABITAT_D1_PRODUCTION_DATABASE_ID || "").trim();
  if (!accountId || !databaseId || !apiToken) throw new Error("D1 artifact backend needs the standard D1 credentials.");
  if (productionId && productionId.toLowerCase() === databaseId.toLowerCase()) {
    throw new Error("D1 artifact backend refuses the production database.");
  }
  return createD1ArtifactBackend({
    query: createD1RowQuery({ accountId, databaseId, apiToken, fetchImpl }),
    maxBytes
  });
}
