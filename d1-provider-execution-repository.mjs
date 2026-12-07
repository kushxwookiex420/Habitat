/**
 * Durable provider execution records (`habitat_ax_provider_executions`).
 *
 * The provider gateway (`ax-agent-provider.mjs`) keeps its execution map in process memory. This store
 * is the optional durable backing for that map: one row per deterministic execution id, written before
 * the provider is called, then updated as the execution progresses.
 *
 * Contract, deliberately the same shape as the other D1 repositories:
 *   - `claim()` is the whole "may I dispatch this attempt?" decision. A single conditional INSERT is
 *     atomic: exactly one caller creates the 'dispatching' row, every other caller receives the
 *     existing record. No read-then-insert window.
 *   - `bind()` only moves a row out of 'dispatching'. `saveState()` never overwrites a terminal state.
 *   - A row that stays 'dispatching' is an unknown outcome, not a licence to retry. The gateway
 *     reconciles it and refuses to resend when the provider cannot confirm.
 *
 * Nothing here talks to D1 directly: the caller supplies a row-shaped `query(sql, params)` function,
 * exactly like the gateway, workforce and tick-run repositories.
 */
import { createD1RowQuery } from "./nexus-runtime.mjs";

export const PROVIDER_EXECUTION_TABLE = "habitat_ax_provider_executions";
export const PROVIDER_EXECUTION_MIGRATION = "0031_ax_provider_executions";
export const PROVIDER_EXECUTION_STATES = Object.freeze([
  "dispatching",
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "timeout"
]);
export const PROVIDER_EXECUTION_TERMINAL = Object.freeze(["succeeded", "failed", "cancelled", "timeout"]);

export const PROVIDER_EXECUTION_DDL = Object.freeze([
  "CREATE TABLE IF NOT EXISTS " + PROVIDER_EXECUTION_TABLE + " (" +
    "execution_id TEXT PRIMARY KEY NOT NULL, " +
    "provider_id TEXT NOT NULL, " +
    "task_id TEXT NOT NULL, " +
    "idempotency_key TEXT NOT NULL, " +
    "attempt INTEGER NOT NULL, " +
    "intent_digest TEXT NOT NULL, " +
    "state TEXT NOT NULL, " +
    "provider_execution_id TEXT, " +
    "failure_code TEXT, " +
    "result_json TEXT, " +
    "verified INTEGER NOT NULL DEFAULT 0, " +
    "verifier_id TEXT, " +
    "submitted_at TEXT NOT NULL, " +
    "updated_at TEXT NOT NULL, " +
    "UNIQUE (provider_id, idempotency_key, attempt))",
  "CREATE INDEX IF NOT EXISTS " + PROVIDER_EXECUTION_TABLE + "_provider_state ON " + PROVIDER_EXECUTION_TABLE + " (provider_id, state)",
  "CREATE INDEX IF NOT EXISTS " + PROVIDER_EXECUTION_TABLE + "_task ON " + PROVIDER_EXECUTION_TABLE + " (task_id)"
]);

function parseResult(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(rowText(raw));
    if (!parsed || typeof parsed !== "object") return null;
    return {
      summary: parsed.summary === null || parsed.summary === undefined ? null : String(parsed.summary),
      artifacts: Array.isArray(parsed.artifacts) ? parsed.artifacts.map(String) : []
    };
  } catch {
    return null;
  }
}

function rowText(value) {
  return typeof value === "string" ? value : String(value ?? "");
}

function parseRow(row) {
  if (!row) return null;
  return {
    executionId: row.execution_id,
    providerId: row.provider_id,
    taskId: row.task_id,
    idempotencyKey: row.idempotency_key,
    attempt: Number(row.attempt) || 0,
    intentDigest: row.intent_digest,
    state: row.state,
    providerExecutionId: row.provider_execution_id || null,
    failureCode: row.failure_code || null,
    result: parseResult(row.result_json),
    verified: Number(row.verified) === 1,
    verifierId: row.verifier_id || null,
    submittedAt: row.submitted_at,
    updatedAt: row.updated_at
  };
}

export function createProviderExecutionStore({ query, now = () => new Date().toISOString() } = {}) {
  if (typeof query !== "function") throw new Error("The provider execution store needs a query function.");
  let initializing = null;

  return Object.freeze({
    durable: true,
    adapter: "sql",
    table: PROVIDER_EXECUTION_TABLE,
    query,

    initialize() {
      if (!initializing) {
        initializing = (async () => {
          for (const statement of PROVIDER_EXECUTION_DDL) await query(statement);
          return { ok: true, statements: PROVIDER_EXECUTION_DDL.length };
        })().catch(error => { initializing = null; throw error; });
      }
      return initializing;
    },

    async verifySchema() {
      const rows = await query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        [PROVIDER_EXECUTION_TABLE]
      );
      return { ok: (rows || []).length === 1, migration: PROVIDER_EXECUTION_MIGRATION, missing: (rows || []).length === 1 ? [] : [PROVIDER_EXECUTION_TABLE] };
    },

    async get(executionId) {
      const rows = await query(
        "SELECT * FROM " + PROVIDER_EXECUTION_TABLE + " WHERE execution_id = ?",
        [String(executionId)]
      );
      return parseRow(rows?.[0]);
    },

    /**
     * Create the 'dispatching' row for one attempt, or return the row that already exists.
     * `created` is the only fact the gateway needs to decide whether it may call the provider.
     */
    async claim({ executionId, providerId, taskId, idempotencyKey, attempt = 0, intent, at = now() } = {}) {
      const id = String(executionId || "");
      if (!id) throw new Error("claim needs an execution id");
      if (!intent) throw new Error("claim needs an intent digest");
      const rows = await query(
        "INSERT INTO " + PROVIDER_EXECUTION_TABLE +
          " (execution_id, provider_id, task_id, idempotency_key, attempt, intent_digest, state, provider_execution_id, failure_code, result_json, verified, verifier_id, submitted_at, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, 'dispatching', NULL, NULL, NULL, 0, NULL, ?, ?) " +
          "ON CONFLICT(execution_id) DO NOTHING RETURNING execution_id",
        [id, String(providerId), String(taskId), String(idempotencyKey), Number(attempt) || 0, String(intent), at, at]
      );
      const created = (rows || []).length === 1;
      return { ok: true, created, record: await this.get(id) };
    },

    /** Record what the provider answered. Only a 'dispatching' row may become a real execution. */
    async bind({ executionId, providerExecutionId, state, at = now() } = {}) {
      if (!PROVIDER_EXECUTION_STATES.includes(String(state)) || state === "dispatching") {
        throw new Error("bind needs a non-dispatching execution state");
      }
      const rows = await query(
        "UPDATE " + PROVIDER_EXECUTION_TABLE + " SET provider_execution_id = ?, state = ?, updated_at = ? " +
          "WHERE execution_id = ? AND state = 'dispatching' RETURNING execution_id",
        [String(providerExecutionId), String(state), at, String(executionId)]
      );
      return { ok: (rows || []).length === 1 };
    },

    /** Move a non-terminal row to a new state. A terminal state is never overwritten. */
    async saveState({ executionId, state, failureCode = null, at = now() } = {}) {
      const next = String(state);
      if (!PROVIDER_EXECUTION_STATES.includes(next) || next === "dispatching") {
        throw new Error("saveState needs a non-dispatching execution state");
      }
      const terminal = PROVIDER_EXECUTION_TERMINAL;
      const rows = await query(
        "UPDATE " + PROVIDER_EXECUTION_TABLE + " SET state = ?, failure_code = ?, updated_at = ? " +
          "WHERE execution_id = ? AND state NOT IN (" + terminal.map(() => "?").join(", ") + ") RETURNING execution_id",
        [next, failureCode === null ? null : String(failureCode), at, String(executionId), ...terminal]
      );
      return { ok: (rows || []).length === 1 };
    },

    /** Mark an attempt that never produced a usable answer, so a redelivery of it cannot redispatch. */
    async markFailed({ executionId, failureCode = "provider_failed", at = now() } = {}) {
      return this.saveState({ executionId, state: "failed", failureCode, at });
    },

    async saveResult({ executionId, summary = null, artifacts = [], at = now() } = {}) {
      const rows = await query(
        "UPDATE " + PROVIDER_EXECUTION_TABLE + " SET result_json = ?, updated_at = ? WHERE execution_id = ? RETURNING execution_id",
        [JSON.stringify({ summary, artifacts: Array.isArray(artifacts) ? artifacts : [] }), at, String(executionId)]
      );
      return { ok: (rows || []).length === 1 };
    },

    async saveVerification({ executionId, verified = false, verifierId = null, at = now() } = {}) {
      const rows = await query(
        "UPDATE " + PROVIDER_EXECUTION_TABLE + " SET verified = ?, verifier_id = ?, updated_at = ? WHERE execution_id = ? RETURNING execution_id",
        [verified === true ? 1 : 0, verifierId === null ? null : String(verifierId), at, String(executionId)]
      );
      return { ok: (rows || []).length === 1 };
    },

    /** Non-terminal rows, optionally for one provider. Used for capacity across processes. */
    async countActive({ providerId = null } = {}) {
      const terminal = PROVIDER_EXECUTION_TERMINAL;
      let sql = "SELECT COUNT(*) AS count FROM " + PROVIDER_EXECUTION_TABLE +
        " WHERE state NOT IN (" + terminal.map(() => "?").join(", ") + ")";
      const params = [...terminal];
      if (providerId) {
        sql += " AND provider_id = ?";
        params.push(String(providerId));
      }
      const rows = await query(sql, params);
      return Number(rows?.[0]?.count || 0);
    },

    async list({ state = null, providerId = null, limit = 100 } = {}) {
      const clauses = [];
      const params = [];
      if (state) { clauses.push("state = ?"); params.push(String(state)); }
      if (providerId) { clauses.push("provider_id = ?"); params.push(String(providerId)); }
      const bounded = Math.max(1, Math.min(500, Number(limit) || 100));
      params.push(bounded);
      const rows = await query(
        "SELECT * FROM " + PROVIDER_EXECUTION_TABLE +
          (clauses.length ? " WHERE " + clauses.join(" AND ") : "") +
          " ORDER BY submitted_at ASC LIMIT ?",
        params
      );
      return (rows || []).map(parseRow);
    },

    async counts() {
      const rows = await query(
        "SELECT (SELECT COUNT(*) FROM " + PROVIDER_EXECUTION_TABLE + ") AS total, " +
          "(SELECT COUNT(*) FROM " + PROVIDER_EXECUTION_TABLE + " WHERE verified = 1) AS verified"
      );
      return { total: Number(rows?.[0]?.total || 0), verified: Number(rows?.[0]?.verified || 0) };
    }
  });
}

export function createD1ProviderExecutionStore({ accountId, databaseId, apiToken, fetchImpl = fetch } = {}) {
  const query = createD1RowQuery({ accountId, databaseId, apiToken, fetchImpl });
  return Object.freeze({ ...createProviderExecutionStore({ query }), adapter: "cloudflare-d1" });
}
