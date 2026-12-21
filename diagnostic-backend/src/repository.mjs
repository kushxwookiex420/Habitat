// AX-M286 — repository over the dedicated diagnostic schema.
// Runs only against SQL tables in migrations/0001_diagnostic_init.sql.
// Multi-statement state changes use the D1 batch primitive so revoke/exchange/
// issuance are atomic and revocation cannot be undone by a concurrent exchange.
// No task, mission, worker, gateway, or generic device table is referenced.
import { timingSafeEqual } from 'node:crypto';
import {
  MAX_AUDIT_DETAIL_CHARS,
  isAllowedDiagnosticCommand
} from './policy.mjs';

export const REQUIRED_TABLES = Object.freeze([
  'diagnostic_audit',
  'diagnostic_commands',
  'diagnostic_devices',
  'diagnostic_pairings'
]);

export const REQUIRED_INDEXES = Object.freeze([
  'idx_diagnostic_audit_device',
  'idx_diagnostic_commands_device_status',
  'idx_diagnostic_commands_one_pending',
  'idx_diagnostic_pairings_device'
]);

export const ALLOWED_TABLE_NAMES = Object.freeze([
  ...REQUIRED_TABLES,
  'sqlite_sequence',
  '_cf_KV',
  'd1_migrations'
]);

export class RepositoryError extends Error {
  constructor(code) {
    super(code);
    this.name = 'RepositoryError';
    this.code = code;
  }
}

function changesOf(result) {
  const value = Number(result?.meta?.changes ?? 0);
  return Number.isFinite(value) ? value : 0;
}

export function createDiagnosticRepository(d1) {
  if (!d1 || typeof d1.query !== 'function' || typeof d1.batch !== 'function') {
    throw new RepositoryError('d1_client_required');
  }
  const q = (sql, params = []) => d1.query(sql, params);
  const b = (statements) => d1.batch(statements);

  async function assertSchema() {
    const { results } = await q(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
    );
    const names = (results || []).map((row) => String(row.name));
    const missing = REQUIRED_TABLES.filter((table) => !names.includes(table));
    if (missing.length > 0) throw new RepositoryError('schema_incomplete');
    const unexpected = names.filter(
      (name) => !ALLOWED_TABLE_NAMES.includes(name) && !name.startsWith('sqlite_')
    );
    if (unexpected.length > 0) throw new RepositoryError('schema_unexpected_tables');

    const { results: indexRows } = await q(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    );
    const indexNames = (indexRows || []).map((row) => String(row.name));
    const missingIndexes = REQUIRED_INDEXES.filter((name) => !indexNames.includes(name));
    if (missingIndexes.length > 0) throw new RepositoryError('schema_index_missing');
    const unexpectedIndexes = indexNames.filter((name) => !REQUIRED_INDEXES.includes(name));
    if (unexpectedIndexes.length > 0) throw new RepositoryError('schema_unexpected_indexes');

    return {
      tables: names.filter((name) => REQUIRED_TABLES.includes(name)).sort(),
      indexes: [...REQUIRED_INDEXES].sort()
    };
  }

  async function ping() {
    const { results } = await q('SELECT 1 AS ok');
    if (!results || results.length !== 1 || Number(results[0].ok) !== 1) {
      throw new RepositoryError('store_ping_failed');
    }
    return true;
  }

  async function getDeviceRow(deviceId) {
    const { results } = await q(
      `SELECT device_id, token_hash, created_at, expires_at, last_seen_at, device_json, revoked_at
       FROM diagnostic_devices WHERE device_id = ?`,
      [deviceId]
    );
    return results && results.length > 0 ? results[0] : null;
  }

  async function issuePairing({ deviceId, codeHash, nowIso, expiresAtIso, resetRevokedDevice }) {
    const device = await getDeviceRow(deviceId);
    if (device && device.revoked_at && !resetRevokedDevice) return { ok: false, reason: 'device_revoked' };
    if ((!device || !device.revoked_at) && resetRevokedDevice) {
      return { ok: false, reason: 'reset_not_applicable' };
    }
    const reset = resetRevokedDevice ? 1 : 0;
    const results = await b([
      {
        sql: `UPDATE diagnostic_pairings SET consumed_at = ?, consumed_by = 'issue'
              WHERE device_id = ? AND consumed_at IS NULL`,
        params: [nowIso, deviceId]
      },
      {
        sql: `INSERT INTO diagnostic_pairings (code_hash, device_id, created_at, expires_at, consumed_at, reset_revoked)
              SELECT ?, ?, ?, ?, NULL, ?
              WHERE (? = 0 AND NOT EXISTS (
                       SELECT 1 FROM diagnostic_devices WHERE device_id = ? AND revoked_at IS NOT NULL
                     ))
                 OR (? = 1 AND EXISTS (
                       SELECT 1 FROM diagnostic_devices WHERE device_id = ? AND revoked_at IS NOT NULL
                     ))`,
        params: [codeHash, deviceId, nowIso, expiresAtIso, reset, reset, deviceId, reset, deviceId]
      }
    ]);
    if (changesOf(results[1]) === 1) return { ok: true };
    const current = await getDeviceRow(deviceId);
    if (current && current.revoked_at) return { ok: false, reason: 'device_revoked' };
    return { ok: false, reason: reset ? 'reset_not_applicable' : 'device_revoked' };
  }

  async function exchangePairing({ deviceId, codeHash, tokenHash, nowIso, expiresAtIso }) {
    const { results } = await q(
      `SELECT code_hash, device_id, expires_at, consumed_at, reset_revoked
       FROM diagnostic_pairings WHERE code_hash = ? AND device_id = ?`,
      [codeHash, deviceId]
    );
    const pairing = results && results.length > 0 ? results[0] : null;
    if (!pairing) return { ok: false, reason: 'pairing_invalid' };
    if (pairing.consumed_at) return { ok: false, reason: 'pairing_consumed' };
    if (String(pairing.expires_at) <= nowIso) return { ok: false, reason: 'pairing_expired' };
    const device = await getDeviceRow(deviceId);
    const reset = Number(pairing.reset_revoked) === 1;
    if (device && device.revoked_at && !reset) return { ok: false, reason: 'device_revoked' };
    if (reset && device && !device.revoked_at) return { ok: false, reason: 'pairing_invalid' };

    const exchangeMarker = 'exchange:' + tokenHash;
    const deviceColumns =
      'INSERT INTO diagnostic_devices (device_id, token_hash, created_at, expires_at, last_seen_at, device_json, revoked_at)';
    const deviceUpsert =
      'ON CONFLICT(device_id) DO UPDATE SET token_hash = excluded.token_hash, created_at = excluded.created_at, expires_at = excluded.expires_at, revoked_at = NULL, last_seen_at = NULL, device_json = NULL';
    const insertSql = reset
      ? `${deviceColumns}
         SELECT ?, ?, ?, ?, NULL, NULL, NULL
         WHERE EXISTS (
           SELECT 1 FROM diagnostic_pairings WHERE code_hash = ? AND device_id = ? AND consumed_by = ?
         )
         ${deviceUpsert}`
      : `${deviceColumns}
         SELECT ?, ?, ?, ?, NULL, NULL, NULL
         WHERE EXISTS (
           SELECT 1 FROM diagnostic_pairings WHERE code_hash = ? AND device_id = ? AND consumed_by = ?
         ) AND NOT EXISTS (
           SELECT 1 FROM diagnostic_devices WHERE device_id = ? AND revoked_at IS NOT NULL
         )
         ${deviceUpsert}
         WHERE diagnostic_devices.revoked_at IS NULL`;
    const insertParams = reset
      ? [deviceId, tokenHash, nowIso, expiresAtIso, codeHash, deviceId, exchangeMarker]
      : [deviceId, tokenHash, nowIso, expiresAtIso, codeHash, deviceId, exchangeMarker, deviceId];

    const batchResults = await b([
      {
        sql: `UPDATE diagnostic_pairings SET consumed_at = ?, consumed_by = ?
              WHERE code_hash = ? AND device_id = ? AND consumed_at IS NULL AND expires_at > ?
                AND reset_revoked = ?`,
        params: [nowIso, exchangeMarker, codeHash, deviceId, nowIso, reset ? 1 : 0]
      },
      { sql: insertSql, params: insertParams }
    ]);
    if (changesOf(batchResults[0]) !== 1) return { ok: false, reason: 'pairing_consumed' };
    const current = await getDeviceRow(deviceId);
    if (!current || current.token_hash !== tokenHash) {
      if (current && current.revoked_at) return { ok: false, reason: 'device_revoked' };
      return { ok: false, reason: 'pairing_consumed' };
    }
    if (current.revoked_at) return { ok: false, reason: 'device_revoked' };
    return { ok: true };
  }

  async function authenticateDevice({ deviceId, tokenHash, nowIso }) {
    const device = await getDeviceRow(deviceId);
    if (!device) return { ok: false, reason: 'unauthorized' };
    const stored = typeof device.token_hash === 'string' ? device.token_hash : '';
    if (stored.length !== tokenHash.length) return { ok: false, reason: 'unauthorized' };
    if (!timingSafeEqual(Buffer.from(stored, 'utf8'), Buffer.from(tokenHash, 'utf8'))) {
      return { ok: false, reason: 'unauthorized' };
    }
    if (device.revoked_at) return { ok: false, reason: 'unauthorized' };
    if (String(device.expires_at) <= nowIso) return { ok: false, reason: 'unauthorized' };
    return { ok: true, device: { deviceId: device.device_id, expiresAt: device.expires_at } };
  }

  async function recordHeartbeat({ deviceId, nowIso, detailsJson }) {
    const updated = await q(
      `UPDATE diagnostic_devices SET last_seen_at = ?, device_json = ?
       WHERE device_id = ? AND revoked_at IS NULL AND expires_at > ?`,
      [nowIso, detailsJson, deviceId, nowIso]
    );
    return changesOf(updated) === 1;
  }

  async function expirePending(deviceId, nowIso) {
    await q(
      `UPDATE diagnostic_commands SET status = 'expired'
       WHERE device_id = ? AND status IN ('queued', 'claimed') AND expires_at <= ?`,
      [deviceId, nowIso]
    );
  }

  async function queueCommand({ deviceId, type, commandId, payloadJson, nowIso, expiresAtIso }) {
    if (!isAllowedDiagnosticCommand(type)) return { ok: false, reason: 'command_not_allowed' };
    await expirePending(deviceId, nowIso);
    const device = await getDeviceRow(deviceId);
    if (!device) return { ok: false, reason: 'device_not_found' };
    if (device.revoked_at) return { ok: false, reason: 'device_revoked' };
    if (String(device.expires_at) <= nowIso) return { ok: false, reason: 'device_expired' };
    try {
      // Conditional insert avoids exception-based control flow across the D1
      // REST transport, which intentionally hides provider error text.
      const inserted = await q(
        `INSERT INTO diagnostic_commands (
           id, device_id, type, payload_json, status, created_at, expires_at,
           claimed_at, completed_at, result_json
         )
         SELECT ?, ?, ?, ?, 'queued', ?, ?, NULL, NULL, NULL
         WHERE NOT EXISTS (
           SELECT 1 FROM diagnostic_commands
           WHERE device_id = ? AND status IN ('queued', 'claimed')
         )`,
        [commandId, deviceId, type, payloadJson, nowIso, expiresAtIso, deviceId]
      );
      if (changesOf(inserted) !== 1) return { ok: false, reason: 'command_pending' };
    } catch (error) {
      const text = String(error?.message || '');
      if (/unique|constraint/i.test(text)) return { ok: false, reason: 'command_pending' };
      throw error;
    }
    return { ok: true };
  }

  async function cancelCommand({ deviceId, commandId, nowIso }) {
    const updated = await q(
      `UPDATE diagnostic_commands SET status = 'cancelled', completed_at = ?
       WHERE id = ? AND device_id = ? AND status IN ('queued', 'claimed')`,
      [nowIso, commandId, deviceId]
    );
    return changesOf(updated) === 1;
  }

  async function claimNextCommand({ deviceId, nowIso }) {
    await expirePending(deviceId, nowIso);
    const { results } = await q(
      `SELECT id, type, payload_json, expires_at FROM diagnostic_commands
       WHERE device_id = ? AND status = 'queued' AND expires_at > ?
       ORDER BY created_at ASC, id ASC LIMIT 1`,
      [deviceId, nowIso]
    );
    const row = results && results.length > 0 ? results[0] : null;
    if (!row) return { ok: true, command: null };
    if (!isAllowedDiagnosticCommand(String(row.type))) {
      await q(
        `UPDATE diagnostic_commands SET status = 'cancelled', completed_at = ?
         WHERE id = ? AND device_id = ? AND status = 'queued'`,
        [nowIso, row.id, deviceId]
      );
      return { ok: false, reason: 'stored_command_not_allowed', commandId: String(row.id) };
    }
    const claimed = await q(
      `UPDATE diagnostic_commands SET status = 'claimed', claimed_at = ?
       WHERE id = ? AND device_id = ? AND status = 'queued' AND expires_at > ?
         AND type = 'diagnostic.ping'`,
      [nowIso, row.id, deviceId, nowIso]
    );
    if (changesOf(claimed) !== 1) return { ok: true, command: null };
    return {
      ok: true,
      command: {
        id: String(row.id),
        type: 'diagnostic.ping',
        payloadJson: String(row.payload_json ?? '{}'),
        expiresAt: String(row.expires_at)
      }
    };
  }

  async function recordCommandResult({ deviceId, commandId, ok, resultJson, nowIso }) {
    const { results } = await q(
      `SELECT id, device_id, type, status, expires_at FROM diagnostic_commands
       WHERE id = ? AND device_id = ?`,
      [commandId, deviceId]
    );
    const row = results && results.length > 0 ? results[0] : null;
    if (!row) return { ok: false, reason: 'command_not_found' };
    if (String(row.type) !== 'diagnostic.ping') return { ok: false, reason: 'command_type_mismatch' };
    if (String(row.status) !== 'claimed') return { ok: false, reason: 'command_not_claimed' };
    if (String(row.expires_at) <= nowIso) {
      await q(
        `UPDATE diagnostic_commands SET status = 'expired'
         WHERE id = ? AND device_id = ? AND status = 'claimed' AND expires_at <= ?`,
        [commandId, deviceId, nowIso]
      );
      return { ok: false, reason: 'command_expired' };
    }
    const status = ok === true ? 'completed' : 'recorded_rejection';
    const updated = await q(
      `UPDATE diagnostic_commands SET status = ?, completed_at = ?, result_json = ?
       WHERE id = ? AND device_id = ? AND status = 'claimed' AND expires_at > ?
         AND type = 'diagnostic.ping'`,
      [status, nowIso, resultJson, commandId, deviceId, nowIso]
    );
    if (changesOf(updated) !== 1) return { ok: false, reason: 'command_conflict' };
    return { ok: true, status };
  }

  async function revokeDevice({ deviceId, nowIso }) {
    // One transactional batch: set revocation, consume outstanding pairing
    // codes, cancel pending commands. A concurrent exchange batch either sees
    // the consumed pairing code or is followed by revocation; revoke always wins.
    const results = await b([
      {
        sql: 'UPDATE diagnostic_devices SET revoked_at = COALESCE(revoked_at, ?) WHERE device_id = ?',
        params: [nowIso, deviceId]
      },
      {
        sql: `UPDATE diagnostic_pairings SET consumed_at = ?, consumed_by = 'revoke'
              WHERE device_id = ? AND consumed_at IS NULL`,
        params: [nowIso, deviceId]
      },
      {
        sql: `UPDATE diagnostic_commands SET status = 'cancelled', completed_at = ?
              WHERE device_id = ? AND status IN ('queued', 'claimed')`,
        params: [nowIso, deviceId]
      }
    ]);
    if (changesOf(results[0]) !== 1) return { ok: false, reason: 'device_not_found' };
    return { ok: true };
  }

  async function appendAudit({ nowIso, category, deviceId, outcome, detail }) {
    let detailJson = '{}';
    try {
      detailJson = JSON.stringify(detail ?? {}).slice(0, MAX_AUDIT_DETAIL_CHARS);
    } catch {
      detailJson = '{}';
    }
    await q(
      `INSERT INTO diagnostic_audit (at, category, device_id, outcome, detail_json)
       VALUES (?, ?, ?, ?, ?)`,
      [nowIso, String(category).slice(0, 64), deviceId ?? null, String(outcome).slice(0, 64), detailJson]
    );
  }

  return {
    assertSchema,
    ping,
    issuePairing,
    exchangePairing,
    authenticateDevice,
    recordHeartbeat,
    queueCommand,
    claimNextCommand,
    cancelCommand,
    recordCommandResult,
    revokeDevice,
    appendAudit
  };
}
