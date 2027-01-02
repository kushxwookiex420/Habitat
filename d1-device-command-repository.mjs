import { createHash, timingSafeEqual } from "node:crypto";

const API = "https://api.cloudflare.com/client/v4";

export function createD1DeviceCommandRepository({ accountId, databaseId, apiToken, fetchImpl = fetch }) {
  if (![accountId, databaseId, apiToken].every(value => String(value || "").trim())) {
    throw new Error("Device command storage requires Cloudflare D1 credentials.");
  }
  const endpoint = `${API}/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`;

  async function query(sql, params = []) {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sql, params })
    });
    let payload = {};
    try { payload = await response.json(); } catch {}
    if (!response.ok || payload?.success !== true) {
      throw new Error(`D1 device-command query failed with HTTP ${response.status}; verify D1 configuration.`);
    }
    return payload.result || [];
  }
  async function batchQuery(statements) {
    // Mission 064: D1 REST batch request body. Cloudflare documents this request shape, but the
    // explicit all-or-nothing SQLite transaction guarantee is documented only for the Workers
    // D1Database.batch() binding, not for this REST body (developer-platform issue #79 is open).
    // Do not treat REST batch atomicity as proven; migration 0040 stays gated until it is.
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ batch: statements })
    });
    let payload = {};
    try { payload = await response.json(); } catch {}
    if (!response.ok || payload?.success !== true || !Array.isArray(payload.result)) {
      throw new Error(`D1 device-command batch failed with HTTP ${response.status}; verify D1 configuration.`);
    }
    return payload.result;
  }
  function decode(row) {
    try {
      const command = JSON.parse(row.record_json);
      return command && typeof command.id === "string" ? command : null;
    } catch { return null; }
  }
  function hash(value) {
    return createHash("sha256").update(String(value), "utf8").digest("hex");
  }

  return Object.freeze({
    adapter: "cloudflare-d1",
    durable: true,
    async initialize() {
      await query("CREATE TABLE IF NOT EXISTS habitat_device_commands (id TEXT PRIMARY KEY NOT NULL, device_id TEXT NOT NULL, record_json TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL)");
      await query("CREATE INDEX IF NOT EXISTS habitat_device_commands_queue ON habitat_device_commands(device_id, status, created_at)");
      await query("CREATE TABLE IF NOT EXISTS habitat_device_pairings (code_hash TEXT PRIMARY KEY NOT NULL, device_id TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, consumed_at TEXT)");
      await query("CREATE INDEX IF NOT EXISTS habitat_device_pairings_expiry ON habitat_device_pairings(expires_at, consumed_at)");
      await query("CREATE TABLE IF NOT EXISTS habitat_paired_devices (device_id TEXT PRIMARY KEY NOT NULL, token_hash TEXT NOT NULL, created_at TEXT NOT NULL, last_seen_at TEXT, device_json TEXT, revoked_at TEXT)");
      return { ok: true, adapter: "cloudflare-d1", durable: true };
    },
    async createPairing({ codeHash, deviceId, createdAt, expiresAt }) {
      await query(
        "INSERT INTO habitat_device_pairings (code_hash, device_id, created_at, expires_at, consumed_at) VALUES (?, ?, ?, ?, NULL)",
        [codeHash, deviceId, createdAt, expiresAt]
      );
      return true;
    },
    async seedBootstrapPairing({ codeHash, createdAt, expiresAt }) {
      await query(
        "INSERT INTO habitat_device_pairings (code_hash, device_id, created_at, expires_at, consumed_at) VALUES (?, '*', ?, ?, NULL) " +
        "ON CONFLICT(code_hash) DO UPDATE SET device_id = '*', created_at = excluded.created_at, expires_at = excluded.expires_at, consumed_at = NULL",
        [codeHash, createdAt, expiresAt]
      );
      return true;
    },
    async consumePairing({ codeHash, deviceId, consumedAt }) {
      const result = await query(
        "UPDATE habitat_device_pairings SET consumed_at = ?, device_id = ? WHERE code_hash = ? AND (device_id = ? OR device_id = '*') AND consumed_at IS NULL AND expires_at > ? RETURNING device_id",
        [consumedAt, deviceId, codeHash, deviceId, consumedAt]
      );
      return Boolean(result[0]?.results?.length);
    },
    // Used only to explain a failed exchange to the user (expired / already used / unknown).
    // It never returns or reconstructs the code itself.
    async findPairing({ codeHash }) {
      const result = await query(
        "SELECT code_hash, device_id, created_at, expires_at, consumed_at FROM habitat_device_pairings WHERE code_hash = ? LIMIT 1",
        [codeHash]
      );
      const row = result[0]?.results?.[0];
      if (!row) return null;
      return {
        codeHash: row.code_hash,
        deviceId: row.device_id,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        consumedAt: row.consumed_at || null
      };
    },
    async registerDevice({ deviceId, tokenHash, createdAt }) {
      await query(
        "INSERT INTO habitat_paired_devices (device_id, token_hash, created_at, last_seen_at, device_json, revoked_at) VALUES (?, ?, ?, NULL, NULL, NULL) " +
        "ON CONFLICT(device_id) DO UPDATE SET token_hash = excluded.token_hash, created_at = excluded.created_at, last_seen_at = NULL, device_json = NULL, revoked_at = NULL",
        [deviceId, tokenHash, createdAt]
      );
      return true;
    },
    /**
     * Mission 062: atomically record a single-use rotation nonce as consumed. The composite primary
     * key (key_id, nonce) is the durable replay boundary; there is no release/delete path. Returns
     * false when the nonce was already consumed. Never stores or returns credential material.
     */
    async consumeRotationNonce({ rotationId, keyId, nonce, ownerDeviceId, operation, statementHash, issuedAt, expiresAt, consumedAt }) {
      const result = await query(
        "INSERT INTO habitat_ax_owner_device_rotation_nonces (key_id, nonce, owner_device_id, operation, statement_hash, issued_at, expires_at, consumed_at, rotation_id, outcome) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'consumed') ON CONFLICT(key_id, nonce) DO NOTHING RETURNING rotation_id",
        [keyId, nonce, ownerDeviceId, operation, statementHash, issuedAt, expiresAt, consumedAt, rotationId]
      );
      return Boolean(result[0]?.results?.length);
    },
    /**
     * Mission 062/063/064: replace the credential hash for one active paired device without
     * changing its identity, and request the durable nonce outcome transition in the same D1 REST
     * batch body. The device UPDATE only matches the current hash, so two concurrent rotations or
     * a concurrent revocation cannot both succeed. The nonce outcome UPDATE only matches when the
     * new hash is present on the same active device. Neither hash is returned.
     *
     * Mission 064 blocker: Cloudflare does not document all-or-nothing rollback for the REST batch
     * body (only for the Workers D1Database.batch() binding). A partial or ambiguous commit could
     * replace the token while leaving the nonce outcome 'consumed'. This is not claimed atomic
     * until proven on live D1; migration 0040 remains unapplied and blocked for staging.
     */
    async rotateDeviceToken({ deviceId, nextTokenHash, rotationId, rotatedAt }) {
      const current = await query(
        "SELECT token_hash FROM habitat_paired_devices WHERE device_id = ? AND revoked_at IS NULL LIMIT 1",
        [deviceId]
      );
      const previousHash = String(current[0]?.results?.[0]?.token_hash || "");
      if (!previousHash) return { ok: false, code: "device_not_paired" };
      const results = await batchQuery([
        {
          sql: "UPDATE habitat_paired_devices SET token_hash = ? WHERE device_id = ? AND revoked_at IS NULL AND token_hash = ? RETURNING device_id",
          params: [nextTokenHash, deviceId, previousHash]
        },
        {
          sql: "UPDATE habitat_ax_owner_device_rotation_nonces SET outcome = 'rotated_unaudited', rotated_at = ? WHERE rotation_id = ? AND outcome = 'consumed' AND EXISTS (SELECT 1 FROM habitat_paired_devices WHERE device_id = ? AND revoked_at IS NULL AND token_hash = ?) RETURNING rotation_id",
          params: [rotatedAt, rotationId, deviceId, nextTokenHash]
        }
      ]);
      const deviceChanged = Boolean(results[0]?.results?.length);
      const outcomeChanged = Boolean(results[1]?.results?.length);
      if (!deviceChanged) return { ok: false, code: "rotation_conflict" };
      if (!outcomeChanged) return { ok: false, code: "rotation_outcome_not_recorded" };
      return { ok: true };
    },
    /** Mark the rotation fully audited only after the security event was durably recorded. */
    async markRotationAudited({ rotationId }) {
      const result = await query(
        "UPDATE habitat_ax_owner_device_rotation_nonces SET outcome = 'audited' WHERE rotation_id = ? AND outcome = 'rotated_unaudited' RETURNING rotation_id",
        [rotationId]
      );
      return Boolean(result[0]?.results?.length);
    },
    /** Mark a completed token replacement whose durable security event failed. */
    async markRotationAuditFailed({ rotationId }) {
      const result = await query(
        "UPDATE habitat_ax_owner_device_rotation_nonces SET outcome = 'audit_failed' WHERE rotation_id = ? AND outcome = 'rotated_unaudited' RETURNING rotation_id",
        [rotationId]
      );
      return Boolean(result[0]?.results?.length);
    },
    async verifyDeviceToken(token, deviceId) {
      const result = await query(
        "SELECT token_hash FROM habitat_paired_devices WHERE device_id = ? AND revoked_at IS NULL LIMIT 1",
        [deviceId]
      );
      const stored = String(result[0]?.results?.[0]?.token_hash || "");
      const supplied = hash(token);
      const a = Buffer.from(stored);
      const b = Buffer.from(supplied);
      return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
    },
    async isDevicePaired(deviceId) {
      const result = await query(
        "SELECT device_id FROM habitat_paired_devices WHERE device_id = ? AND revoked_at IS NULL LIMIT 1",
        [deviceId]
      );
      return Boolean(result[0]?.results?.length);
    },
    async touchDevice(deviceId, seenAt) {
      await query(
        "UPDATE habitat_paired_devices SET last_seen_at = ? WHERE device_id = ? AND revoked_at IS NULL",
        [seenAt, deviceId]
      );
      return true;
    },
    async updateDeviceInfo(deviceId, seenAt, details) {
      await query(
        "UPDATE habitat_paired_devices SET last_seen_at = ?, device_json = ? WHERE device_id = ? AND revoked_at IS NULL",
        [seenAt, JSON.stringify(details || {}), deviceId]
      );
      return true;
    },
    async listDevices() {
      const result = await query(
        "SELECT device_id, created_at, last_seen_at, device_json, revoked_at FROM habitat_paired_devices ORDER BY created_at DESC LIMIT 50"
      );
      return result[0]?.results || [];
    },
    async revokeDevice(deviceId, revokedAt) {
      await query(
        "UPDATE habitat_paired_devices SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL",
        [revokedAt, deviceId]
      );
      await query(
        "UPDATE habitat_device_pairings SET consumed_at = ? WHERE device_id = ? AND consumed_at IS NULL",
        [revokedAt, deviceId]
      );
      await query(
        "UPDATE habitat_device_commands SET status = 'cancelled', record_json = json_set(record_json, '$.status', 'cancelled', '$.cancelledAt', ?) WHERE device_id = ? AND status IN ('queued', 'claimed')",
        [revokedAt, deviceId]
      );
      return true;
    },
    async enqueue(command) {
      if (!command?.id || !command?.deviceId || !command?.type) throw new Error("A complete device command is required.");
      await query(
        "INSERT INTO habitat_device_commands (id, device_id, record_json, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
        [command.id, command.deviceId, JSON.stringify(command), "queued", command.createdAt, command.expiresAt]
      );
      return structuredClone(command);
    },
    async claimNext(deviceId) {
      const claimedAt = new Date().toISOString();
      const result = await query(
        "UPDATE habitat_device_commands SET status = 'claimed', record_json = json_set(record_json, '$.status', 'claimed', '$.claimedAt', ?) " +
        "WHERE id = (SELECT id FROM habitat_device_commands WHERE device_id = ? AND status = 'queued' AND expires_at > ? ORDER BY created_at ASC LIMIT 1) " +
        "AND status = 'queued' RETURNING record_json",
        [claimedAt, deviceId, claimedAt]
      );
      return decode(result[0]?.results?.[0] || {});
    },
    async complete({ id, deviceId, result: commandResult, completedAt }) {
      const currentResult = await query(
        "SELECT record_json FROM habitat_device_commands WHERE id = ? AND device_id = ? AND status = 'claimed' AND expires_at > ? LIMIT 1",
        [id, deviceId, completedAt]
      );
      const current = decode(currentResult[0]?.results?.[0] || {});
      if (!current) return false;
      const next = { ...current, status: "completed", result: commandResult, completedAt };
      const updated = await query(
        "UPDATE habitat_device_commands SET record_json = ?, status = 'completed' WHERE id = ? AND device_id = ? AND status = 'claimed' RETURNING id",
        [JSON.stringify(next), id, deviceId]
      );
      return Boolean(updated[0]?.results?.length);
    },
    async get(id) {
      const result = await query("SELECT record_json FROM habitat_device_commands WHERE id = ? LIMIT 1", [id]);
      return decode(result[0]?.results?.[0] || {});
    },
    /** Recent command receipts for one device. Read-only; used to derive states honestly. */
    async listCommands({ deviceId = null, limit = 20 } = {}) {
      const safeLimit = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)));
      const result = deviceId
        ? await query("SELECT record_json FROM habitat_device_commands WHERE device_id = ? ORDER BY created_at DESC LIMIT ?", [String(deviceId), safeLimit])
        : await query("SELECT record_json FROM habitat_device_commands ORDER BY created_at DESC LIMIT ?", [safeLimit]);
      return (result[0]?.results || []).map(decode).filter(Boolean);
    },
    /** Latest pairing row for a device. The code hash is never returned. */
    async latestPairing({ deviceId = null } = {}) {
      const result = deviceId
        ? await query("SELECT device_id, created_at, expires_at, consumed_at FROM habitat_device_pairings WHERE device_id = ? ORDER BY created_at DESC LIMIT 1", [String(deviceId)])
        : await query("SELECT device_id, created_at, expires_at, consumed_at FROM habitat_device_pairings ORDER BY created_at DESC LIMIT 1");
      const row = result[0]?.results?.[0];
      if (!row) return null;
      return {
        deviceId: row.device_id,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        consumedAt: row.consumed_at || null
      };
    },
    async healthCheck() {
      await query("SELECT 1 AS ok");
      return { ok: true, adapter: "cloudflare-d1", durable: true };
    }
  });
}
