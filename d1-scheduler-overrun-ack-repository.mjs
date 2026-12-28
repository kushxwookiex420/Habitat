import {
  ACK_HEX64_RE,
  ACK_NONCE_RE,
  ACK_OPERATION,
  acknowledgementStatement,
  sha256Hex
} from "./ax-scheduler-overrun-ack.mjs";

/**
 * Durable acknowledgement registry (0036), confirmation gate (0038) and single-claim tracker
 * (0037). State transitions are explicit and fail closed:
 *
 *   beginAcknowledgement    durably records the single-use nonce row as pending; it is NOT claimable
 *   confirmAcknowledgement  binds the confirmation row to the exact pending nonce, ack_key and
 *                           statement_hash; only then is the acknowledgement executable
 *   claimAcknowledgement    atomically claims one confirmed acknowledgement for exact fresh facts
 *
 * The nonce primary key is the replay boundary. There is deliberately no release/delete method:
 * once a proof is begun or claimed, every later failure requires a fresh signed proof, not a
 * reopened nonce. Query errors and malformed D1 envelopes fail closed as unavailable, never as
 * replay or success.
 */

export const SCHEDULER_ACK_TABLE = "habitat_ax_scheduler_overrun_ack_nonces";
export const SCHEDULER_ACK_MIGRATION = "0036_ax_scheduler_overrun_ack_nonces";
export const SCHEDULER_ACK_CLAIM_TABLE = "habitat_ax_scheduler_overrun_ack_claims";
export const SCHEDULER_ACK_CLAIM_MIGRATION = "0037_ax_scheduler_overrun_ack_claims";
export const SCHEDULER_ACK_CONFIRMATION_TABLE = "habitat_ax_scheduler_overrun_ack_confirmations";
export const SCHEDULER_ACK_CONFIRMATION_MIGRATION = "0038_ax_scheduler_overrun_ack_confirmations";
export const SCHEDULER_ACK_CLAIM_INDEXES = Object.freeze([
  "habitat_ax_scheduler_overrun_ack_claims_token",
  "habitat_ax_scheduler_overrun_ack_claims_previous_run",
  "habitat_ax_scheduler_overrun_ack_claims_claimed_at"
]);
export const SCHEDULER_ACK_CONFIRMATION_INDEXES = Object.freeze([
  "habitat_ax_scheduler_overrun_ack_confirmations_confirmed_at"
]);

const ACK_COLUMNS =
  "ack_key, key_id, owner_device_id, operation, previous_run_id, previous_started_at, " +
  "previous_finished_at, max_tick_duration_ms, statement_hash, issued_at, expires_at";
const CLAIM_COLUMNS =
  "nonce, ack_key, key_id, owner_device_id, operation, previous_run_id, previous_started_at, " +
  "previous_finished_at, max_tick_duration_ms, statement_hash, issued_at, expires_at, " +
  "acknowledged_at, claim_token, claim_run_id, claimed_by, claimed_at";

const INSERT_SQL =
  "INSERT INTO " + SCHEDULER_ACK_TABLE + " (" +
  "nonce, " + ACK_COLUMNS + ", consumed_at" +
  ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
  "ON CONFLICT(nonce) DO NOTHING RETURNING nonce";

// Atomic single-claim statement. The candidate is selected in one SQL statement, so two concurrent
// ticks can never claim the same nonce: the claim primary key and the NOT EXISTS both refuse it.
const CLAIM_SQL =
  "INSERT INTO " + SCHEDULER_ACK_CLAIM_TABLE + " (" + CLAIM_COLUMNS + ") " +
  "SELECT n.nonce, n.ack_key, n.key_id, n.owner_device_id, n.operation, n.previous_run_id, " +
  "n.previous_started_at, n.previous_finished_at, n.max_tick_duration_ms, n.statement_hash, " +
  "n.issued_at, n.expires_at, n.consumed_at, ?, ?, ?, ? " +
  "FROM " + SCHEDULER_ACK_TABLE + " n " +
  "JOIN " + SCHEDULER_ACK_CONFIRMATION_TABLE + " f ON f.nonce = n.nonce " +
  "AND f.ack_key = n.ack_key AND f.statement_hash = n.statement_hash " +
  "WHERE n.nonce = (SELECT n2.nonce FROM " + SCHEDULER_ACK_TABLE + " n2 " +
  "WHERE n2.previous_run_id = ? AND n2.previous_started_at = ? AND n2.previous_finished_at = ? " +
  "AND n2.max_tick_duration_ms = ? AND n2.operation = ? AND n2.expires_at > ? " +
  "AND n2.owner_device_id IN (__OWNERS__) " +
  "AND NOT EXISTS (SELECT 1 FROM " + SCHEDULER_ACK_CLAIM_TABLE + " c WHERE c.nonce = n2.nonce OR (" +
  "c.previous_run_id = n2.previous_run_id AND c.previous_started_at = n2.previous_started_at AND " +
  "c.previous_finished_at = n2.previous_finished_at AND c.max_tick_duration_ms = n2.max_tick_duration_ms)) " +
  "ORDER BY n2.consumed_at DESC, n2.nonce ASC LIMIT 1) " +
  "ON CONFLICT(nonce) DO NOTHING RETURNING " + CLAIM_COLUMNS;

const CLAIMED_FOR_FACTS_SQL =
  "SELECT c.nonce FROM " + SCHEDULER_ACK_CLAIM_TABLE + " c JOIN " + SCHEDULER_ACK_TABLE + " n ON n.nonce = c.nonce " +
  "WHERE n.previous_run_id = ? AND n.previous_started_at = ? AND n.previous_finished_at = ? " +
  "AND n.max_tick_duration_ms = ? LIMIT 1";
const EXPIRED_FOR_FACTS_SQL =
  "SELECT n.nonce FROM " + SCHEDULER_ACK_TABLE + " n " +
  "WHERE n.previous_run_id = ? AND n.previous_started_at = ? AND n.previous_finished_at = ? " +
  "AND n.max_tick_duration_ms = ? AND n.expires_at <= ? LIMIT 1";
const ELIGIBLE_FOR_FACTS_SQL =
  "SELECT n.nonce FROM " + SCHEDULER_ACK_TABLE + " n " +
  "JOIN " + SCHEDULER_ACK_CONFIRMATION_TABLE + " f ON f.nonce = n.nonce " +
  "AND f.ack_key = n.ack_key AND f.statement_hash = n.statement_hash " +
  "WHERE n.previous_run_id = ? AND n.previous_started_at = ? AND n.previous_finished_at = ? " +
  "AND n.max_tick_duration_ms = ? AND n.expires_at > ? LIMIT 1";
const PENDING_FOR_FACTS_SQL =
  "SELECT n.nonce FROM " + SCHEDULER_ACK_TABLE + " n " +
  "WHERE n.previous_run_id = ? AND n.previous_started_at = ? AND n.previous_finished_at = ? " +
  "AND n.max_tick_duration_ms = ? AND n.expires_at > ? " +
  "AND NOT EXISTS (SELECT 1 FROM " + SCHEDULER_ACK_CONFIRMATION_TABLE + " f " +
  "WHERE f.nonce = n.nonce AND f.ack_key = n.ack_key AND f.statement_hash = n.statement_hash) LIMIT 1";
const STALE_FACTS_SQL =
  "SELECT n.nonce FROM " + SCHEDULER_ACK_TABLE + " n " +
  "WHERE NOT (n.previous_run_id = ? AND n.previous_started_at = ? AND n.previous_finished_at = ? " +
  "AND n.max_tick_duration_ms = ?) LIMIT 1";

function unavailable() {
  return { ok: false, code: "overrun_ack_replay_unavailable" };
}

function claimUnavailable() {
  return { ok: false, code: "overrun_ack_claim_unavailable" };
}

function confirmationUnavailable() {
  return { ok: false, code: "overrun_ack_confirmation_unavailable" };
}

const CONFIRM_SQL =
  "INSERT INTO " + SCHEDULER_ACK_CONFIRMATION_TABLE + " (nonce, ack_key, statement_hash, confirmed_at) " +
  "SELECT n.nonce, n.ack_key, n.statement_hash, ? FROM " + SCHEDULER_ACK_TABLE + " n " +
  "WHERE n.nonce = ? AND n.ack_key = ? AND n.statement_hash = ? AND n.expires_at > ? " +
  "AND NOT EXISTS (SELECT 1 FROM " + SCHEDULER_ACK_CONFIRMATION_TABLE + " c WHERE c.nonce = n.nonce) " +
  "ON CONFLICT(nonce) DO NOTHING RETURNING nonce, ack_key, statement_hash, confirmed_at";
const CONFIRM_STATE_SQL =
  "SELECT n.nonce, n.ack_key, n.statement_hash, n.expires_at, c.nonce AS confirmed_nonce " +
  "FROM " + SCHEDULER_ACK_TABLE + " n LEFT JOIN " + SCHEDULER_ACK_CONFIRMATION_TABLE + " c ON c.nonce = n.nonce " +
  "WHERE n.nonce = ? LIMIT 1";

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

function claimedRowToAcknowledgement(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const facts = {
    previousRunId: text(row.previous_run_id, 200),
    previousStartedAt: text(row.previous_started_at, 80),
    previousFinishedAt: text(row.previous_finished_at, 80),
    maxTickDurationMs: Number(row.max_tick_duration_ms),
    ownerDeviceId: text(row.owner_device_id, 120)
  };
  if (!facts.previousRunId || !facts.previousStartedAt || !facts.previousFinishedAt ||
      !facts.ownerDeviceId || !Number.isInteger(facts.maxTickDurationMs) || facts.maxTickDurationMs <= 0) return null;
  const started = time(facts.previousStartedAt);
  const finished = time(facts.previousFinishedAt);
  if (started === null || finished === null || finished < started) return null;
  if (row.operation !== ACK_OPERATION) return null;
  if (!ACK_NONCE_RE.test(String(row.nonce || ""))) return null;
  if (!ACK_HEX64_RE.test(String(row.ack_key || ""))) return null;
  if (!ACK_HEX64_RE.test(String(row.statement_hash || ""))) return null;
  if (!text(row.key_id, 120) || !text(row.claim_token, 120) || !text(row.claim_run_id, 120) || !text(row.claimed_by, 120)) return null;
  const issued = time(row.issued_at);
  const expires = time(row.expires_at);
  const acknowledged = time(row.acknowledged_at);
  const claimed = time(row.claimed_at);
  if (issued === null || expires === null || expires <= issued || acknowledged === null || claimed === null) return null;
  let statement;
  try {
    statement = acknowledgementStatement(facts);
  } catch {
    return null;
  }
  if (sha256Hex(statement) !== row.statement_hash) return null;
  return {
    nonce: row.nonce,
    ackKey: row.ack_key,
    keyId: row.key_id,
    ownerDeviceId: facts.ownerDeviceId,
    operation: row.operation,
    previousRunId: facts.previousRunId,
    previousStartedAt: facts.previousStartedAt,
    previousFinishedAt: facts.previousFinishedAt,
    maxTickDurationMs: facts.maxTickDurationMs,
    statement,
    statementHash: row.statement_hash,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    acknowledgedAt: row.acknowledged_at,
    claimToken: row.claim_token,
    claimRunId: row.claim_run_id,
    claimedBy: row.claimed_by,
    claimedAt: row.claimed_at
  };
}

export function createSchedulerOverrunAckRepository({ query = null, now = () => new Date().toISOString() } = {}) {
  async function beginAcknowledgement(record = {}) {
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
    return { ok: true, nonce: record.nonce, ackKey: record.ackKey, state: "pending" };
  }

  /**
   * Mark one durably begun acknowledgement executable. The insert is bound to the exact pending
   * nonce, ack_key and statement_hash and refuses an expired or already confirmed nonce.
   */
  async function confirmAcknowledgement(confirmation = {}) {
    if (typeof query !== "function") return confirmationUnavailable();
    const nonce = String(confirmation?.nonce || "");
    const ackKey = String(confirmation?.ackKey || "");
    const statementHash = String(confirmation?.statementHash || "");
    const confirmedAt = text(confirmation?.confirmedAt, 80);
    if (!ACK_NONCE_RE.test(nonce) || !ACK_HEX64_RE.test(ackKey) || !ACK_HEX64_RE.test(statementHash) || !confirmedAt || time(confirmedAt) === null) {
      return confirmationUnavailable();
    }
    let rows;
    try {
      rows = await query(CONFIRM_SQL, [confirmedAt, nonce, ackKey, statementHash, confirmedAt]);
    } catch {
      return confirmationUnavailable();
    }
    if (!Array.isArray(rows)) return confirmationUnavailable();
    if (rows.length === 1) {
      const row = rows[0];
      if (!row || typeof row !== "object" || Array.isArray(row) || row.nonce !== nonce ||
          row.ack_key !== ackKey || row.statement_hash !== statementHash || time(row.confirmed_at) === null) {
        return confirmationUnavailable();
      }
      return { ok: true, nonce, ackKey, statementHash, confirmedAt: row.confirmed_at, state: "confirmed" };
    }
    if (rows.length > 1) return confirmationUnavailable();
    // No confirmation row was inserted: diagnose read-only and fail closed. Nothing is reopened.
    try {
      const stateRows = await query(CONFIRM_STATE_SQL, [nonce]);
      if (!Array.isArray(stateRows) || stateRows.length !== 1) return confirmationUnavailable();
      const state = stateRows[0];
      if (!state || state.ack_key !== ackKey || state.statement_hash !== statementHash) return confirmationUnavailable();
      if (state.confirmed_nonce) return { ok: false, code: "overrun_ack_replayed" };
      const expires = time(state.expires_at);
      if (expires !== null && expires <= time(confirmedAt)) return { ok: false, code: "overrun_ack_expired" };
      return confirmationUnavailable();
    } catch {
      return confirmationUnavailable();
    }
  }

  /**
   * Atomically claim one eligible persisted acknowledgement for exactly these overrun facts.
   * Returns `{ ok: true, acknowledgement }` at most once for each persisted nonce. A refusal never
   * writes anything and is derived only after the atomic insert returned no row.
   */
  async function claimAcknowledgement(request = {}) {
    if (typeof query !== "function") return claimUnavailable();
    const facts = {
      previousRunId: text(request.previousRunId, 200),
      previousStartedAt: text(request.previousStartedAt, 80),
      previousFinishedAt: text(request.previousFinishedAt, 80),
      maxTickDurationMs: Number(request.maxTickDurationMs)
    };
    const owners = Array.isArray(request.allowedOwnerDeviceIds)
      ? request.allowedOwnerDeviceIds.map(value => text(value, 120)).filter(Boolean)
      : [];
    const claimToken = text(request.claimToken, 120);
    const claimRunId = text(request.claimRunId, 120);
    const claimedBy = text(request.claimedBy, 120);
    const nowMs = Number(request.nowMs);
    const claimedAt = typeof request.claimedAt === "string" && time(request.claimedAt) !== null
      ? request.claimedAt
      : (Number.isFinite(nowMs) ? new Date(nowMs).toISOString() : null);
    if (!facts.previousRunId || !facts.previousStartedAt || !facts.previousFinishedAt) return claimUnavailable();
    const started = time(facts.previousStartedAt);
    const finished = time(facts.previousFinishedAt);
    if (started === null || finished === null || finished < started) return claimUnavailable();
    if (!Number.isInteger(facts.maxTickDurationMs) || facts.maxTickDurationMs <= 0) return claimUnavailable();
    if (!owners.length || !claimToken || !claimRunId || !claimedBy || !Number.isFinite(nowMs) || !claimedAt) {
      return claimUnavailable();
    }
    const nowIso = new Date(nowMs).toISOString();
    const placeholders = owners.map(() => "?").join(", ");
    const sql = CLAIM_SQL.replace("__OWNERS__", placeholders);
    let rows;
    try {
      rows = await query(sql, [
        claimToken,
        claimRunId,
        claimedBy,
        claimedAt,
        facts.previousRunId,
        facts.previousStartedAt,
        facts.previousFinishedAt,
        facts.maxTickDurationMs,
        ACK_OPERATION,
        nowIso,
        ...owners
      ]);
    } catch {
      return claimUnavailable();
    }
    if (!Array.isArray(rows)) return claimUnavailable();
    if (rows.length === 1) {
      const acknowledgement = claimedRowToAcknowledgement(rows[0]);
      if (!acknowledgement || acknowledgement.claimToken !== claimToken) return claimUnavailable();
      return { ok: true, acknowledgement };
    }
    if (rows.length > 1) return claimUnavailable();

    // No row was claimed: inspect read-only for the most precise refusal. Any diagnostic failure
    // still fails closed as unavailable; no refund or reopen path exists.
    try {
      const claimedRows = await query(CLAIMED_FOR_FACTS_SQL, [
        facts.previousRunId, facts.previousStartedAt, facts.previousFinishedAt, facts.maxTickDurationMs
      ]);
      if (!Array.isArray(claimedRows)) return claimUnavailable();
      if (claimedRows.length > 0) return { ok: false, code: "overrun_ack_replayed" };

      const expiredRows = await query(EXPIRED_FOR_FACTS_SQL, [
        facts.previousRunId, facts.previousStartedAt, facts.previousFinishedAt, facts.maxTickDurationMs, nowIso
      ]);
      if (!Array.isArray(expiredRows)) return claimUnavailable();

      const eligibleRows = await query(ELIGIBLE_FOR_FACTS_SQL, [
        facts.previousRunId, facts.previousStartedAt, facts.previousFinishedAt, facts.maxTickDurationMs, nowIso
      ]);
      if (!Array.isArray(eligibleRows)) return claimUnavailable();
      if (eligibleRows.length > 0) return { ok: false, code: "overrun_ack_owner_required" };

      const pendingRows = await query(PENDING_FOR_FACTS_SQL, [
        facts.previousRunId, facts.previousStartedAt, facts.previousFinishedAt, facts.maxTickDurationMs, nowIso
      ]);
      if (!Array.isArray(pendingRows)) return claimUnavailable();
      if (pendingRows.length > 0) return { ok: false, code: "overrun_ack_confirmation_required" };

      if (expiredRows.length > 0) return { ok: false, code: "overrun_ack_expired" };

      const staleRows = await query(STALE_FACTS_SQL, [
        facts.previousRunId, facts.previousStartedAt, facts.previousFinishedAt, facts.maxTickDurationMs
      ]);
      if (!Array.isArray(staleRows)) return claimUnavailable();
      if (staleRows.length > 0) return { ok: false, code: "overrun_ack_binding_mismatch" };
      return { ok: false, code: "overrun_ack_required" };
    } catch {
      return claimUnavailable();
    }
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

  async function verifyClaimSchema() {
    if (typeof query !== "function") return { ok: false, code: "overrun_ack_claim_unavailable" };
    try {
      const rows = await query("SELECT type, name FROM sqlite_master WHERE name IN (?, ?, ?, ?)", [
        SCHEDULER_ACK_CLAIM_TABLE,
        ...SCHEDULER_ACK_CLAIM_INDEXES
      ]);
      if (!Array.isArray(rows)) return { ok: false, code: "overrun_ack_claim_unavailable" };
      const names = new Set(rows.map(row => row?.name));
      const table = rows.length > 0 && names.has(SCHEDULER_ACK_CLAIM_TABLE);
      const indexes = SCHEDULER_ACK_CLAIM_INDEXES.every(name => names.has(name));
      return table && indexes
        ? { ok: true, table: SCHEDULER_ACK_CLAIM_TABLE, indexes: [...SCHEDULER_ACK_CLAIM_INDEXES] }
        : { ok: false, code: "overrun_ack_claim_unavailable" };
    } catch {
      return { ok: false, code: "overrun_ack_claim_unavailable" };
    }
  }

  async function verifyConfirmationSchema() {
    if (typeof query !== "function") return { ok: false, code: "overrun_ack_confirmation_unavailable" };
    try {
      const rows = await query("SELECT type, name FROM sqlite_master WHERE name IN (?, ?)", [
        SCHEDULER_ACK_CONFIRMATION_TABLE,
        ...SCHEDULER_ACK_CONFIRMATION_INDEXES
      ]);
      if (!Array.isArray(rows)) return { ok: false, code: "overrun_ack_confirmation_unavailable" };
      const names = new Set(rows.map(row => row?.name));
      const table = names.has(SCHEDULER_ACK_CONFIRMATION_TABLE);
      const indexes = SCHEDULER_ACK_CONFIRMATION_INDEXES.every(name => names.has(name));
      return table && indexes
        ? { ok: true, table: SCHEDULER_ACK_CONFIRMATION_TABLE, indexes: [...SCHEDULER_ACK_CONFIRMATION_INDEXES] }
        : { ok: false, code: "overrun_ack_confirmation_unavailable" };
    } catch {
      return { ok: false, code: "overrun_ack_confirmation_unavailable" };
    }
  }

  return Object.freeze({ beginAcknowledgement, confirmAcknowledgement, claimAcknowledgement, verifySchema, verifyClaimSchema, verifyConfirmationSchema });
}
