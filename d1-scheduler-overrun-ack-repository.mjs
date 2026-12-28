import { ACK_HEX64_RE, ACK_NONCE_RE, ACK_OPERATION } from "./ax-scheduler-overrun-ack.mjs";

/**
 * Durable single-use nonce registry for scheduler overrun acknowledgements (migration 0036).
 *
 * The nonce primary key is the replay boundary. There is deliberately no release/delete method:
 * once a proof is consumed, every later failure requires a fresh signed proof, not a reopened nonce.
 * Query errors and malformed D1 envelopes fail closed as unavailable, never as replay or success.
 */

export const SCHEDULER_ACK_TABLE = "habitat_ax_scheduler_overrun_ack_nonces";
export const SCHEDULER_ACK_MIGRATION = "0036_ax_scheduler_overrun_ack_nonces";

const INSERT_SQL =
  "INSERT INTO " + SCHEDULER_ACK_TABLE + " (" +
  "nonce, ack_key, key_id, owner_device_id, operation, previous_run_id, previous_started_at, " +
  "previous_finished_at, max_tick_duration_ms, statement_hash, issued_at, expires_at, consumed_at" +
  ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
  "ON CONFLICT(nonce) DO NOTHING RETURNING nonce";

function unavailable() {
  return { ok: false, code: "overrun_ack_replay_unavailable" };
}

function text(value, max = 200) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max ? value : null;
}

function time(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function validRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return false;
  if (!ACK_NONCE_RE.test(String(record.nonce || ""))) return false;
  if (!ACK_HEX64_RE.test(String(record.ackKey || ""))) return false;
  if (!ACK_HEX64_RE.test(String(record.statementHash || ""))) return false;
  if (!text(record.keyId, 120) || !text(record.ownerDeviceId, 120)) return false;
  if (record.operation !== ACK_OPERATION) return false;
  if (!text(record.previousRunId, 200)) return false;
  const started = time(record.previousStartedAt);
  const finished = time(record.previousFinishedAt);
  if (started === null || finished === null || finished < started) return false;
  if (!Number.isInteger(record.maxTickDurationMs) || record.maxTickDurationMs <= 0) return false;
  const issued = time(record.issuedAt);
  const expires = time(record.expiresAt);
  if (issued === null || expires === null || expires <= issued) return false;
  if (time(record.consumedAt) === null) return false;
  return true;
}

export function createSchedulerOverrunAckRepository({ query = null, now = () => new Date().toISOString() } = {}) {
  async function consumeAcknowledgement(record = {}) {
    if (typeof query !== "function") return unavailable();
    if (!validRecord(record)) return unavailable();
    let rows;
    try {
      rows = await query(INSERT_SQL, [
        record.nonce,
        record.ackKey,
        record.keyId,
        record.ownerDeviceId,
        record.operation,
        record.previousRunId,
        record.previousStartedAt,
        record.previousFinishedAt,
        record.maxTickDurationMs,
        record.statementHash,
        record.issuedAt,
        record.expiresAt,
        record.consumedAt
      ]);
    } catch {
      return unavailable();
    }
    if (!Array.isArray(rows)) return unavailable();
    if (rows.length === 0) return { ok: false, code: "overrun_ack_replayed" };
    if (rows.length !== 1) return unavailable();
    const row = rows[0];
    if (!row || typeof row !== "object" || Array.isArray(row) || row.nonce !== record.nonce) return unavailable();
    return { ok: true, nonce: record.nonce, ackKey: record.ackKey };
  }

  async function verifySchema() {
    if (typeof query !== "function") return { ok: false, code: "overrun_ack_replay_unavailable" };
    try {
      const rows = await query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [SCHEDULER_ACK_TABLE]);
      if (!Array.isArray(rows)) return { ok: false, code: "overrun_ack_replay_unavailable" };
      return rows.length === 1 && rows[0]?.name === SCHEDULER_ACK_TABLE
        ? { ok: true, table: SCHEDULER_ACK_TABLE }
        : { ok: false, code: "overrun_ack_replay_unavailable" };
    } catch {
      return { ok: false, code: "overrun_ack_replay_unavailable" };
    }
  }

  return Object.freeze({ consumeAcknowledgement, verifySchema });
}
