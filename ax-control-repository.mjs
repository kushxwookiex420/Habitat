/**
 * Durable storage for the execution control plane.
 *
 * Two additive tables are created with idempotent `CREATE TABLE IF NOT EXISTS` when the runtime
 * initialises, exactly like the NEXUS heartbeat table. No migration file is applied anywhere, and
 * no existing table, column or index is touched.
 *
 *   habitat_ax_execution_control  one row ('global') holding state, limits, scheduler config, version
 *   habitat_ax_control_events     append-only owner and execution decisions
 *
 * The control row is the single source of truth for execution state; the event log is diagnostics
 * and audit, never authority.
 */

import { d1DatabaseEndpoint } from "./d1-command-task-repository.mjs";

export const CONTROL_TABLE_SQL =
  "CREATE TABLE IF NOT EXISTS habitat_ax_execution_control (" +
  "id TEXT PRIMARY KEY NOT NULL, " +
  "state TEXT NOT NULL, " +
  "paused_at TEXT, paused_by TEXT, pause_reason TEXT, " +
  "stopped_at TEXT, stopped_by TEXT, stop_reason TEXT, " +
  "limits_json TEXT NOT NULL, " +
  "scheduler_json TEXT NOT NULL, " +
  "version INTEGER NOT NULL, " +
  "updated_at TEXT NOT NULL)";

export const CONTROL_EVENT_TABLE_SQL =
  "CREATE TABLE IF NOT EXISTS habitat_ax_control_events (" +
  "event_id TEXT PRIMARY KEY NOT NULL, " +
  "event TEXT NOT NULL, " +
  "actor TEXT NOT NULL, " +
  "subject TEXT, " +
  "detail TEXT, " +
  "outcome TEXT, " +
  "dedupe_key TEXT NOT NULL UNIQUE, " +
  "created_at TEXT NOT NULL)";

export const CONTROL_EVENT_INDEX_SQL =
  "CREATE INDEX IF NOT EXISTS habitat_ax_control_events_created " +
  "ON habitat_ax_control_events (created_at DESC)";

export const CONTROL_SCHEMA = Object.freeze([
  CONTROL_TABLE_SQL,
  CONTROL_EVENT_TABLE_SQL,
  CONTROL_EVENT_INDEX_SQL
]);

const SINGLETON = "global";

/**
 * Normalize the rows a conditional `UPDATE ... RETURNING` reports.
 *
 * The SQLite query adapter answers with row objects, the D1 HTTP adapter flattens `result[].results`
 * into row objects, and a positional adapter answers with arrays. All three shapes must decide the
 * same fact — how many rows this exact statement changed — so they are normalized before use.
 */
function returnedRows(rows, column) {
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const row of rows) {
    if (Array.isArray(row)) {
      if (row.every(item => item && typeof item === "object" && column in item)) out.push(...row);
      else if (row.length > 0) out.push({ [column]: row[0] });
      continue;
    }
    if (row && typeof row === "object" && column in row) out.push(row);
  }
  return out;
}

function clone(value) {
  return value === null || value === undefined ? null : JSON.parse(JSON.stringify(value));
}

function rowToRecord(row) {
  if (!row) return null;
  let limits = {};
  let scheduler = {};
  try { limits = JSON.parse(row.limits_json || "{}"); } catch { limits = {}; }
  try { scheduler = JSON.parse(row.scheduler_json || "{}"); } catch { scheduler = {}; }
  return {
    id: row.id,
    state: row.state,
    pausedAt: row.paused_at ?? null,
    pausedBy: row.paused_by ?? null,
    pauseReason: row.pause_reason ?? null,
    stoppedAt: row.stopped_at ?? null,
    stoppedBy: row.stopped_by ?? null,
    stopReason: row.stop_reason ?? null,
    limits,
    scheduler,
    version: Number(row.version || 0),
    updatedAt: row.updated_at
  };
}

function recordToParams(record) {
  return [
    record.id,
    record.state,
    record.pausedAt ?? null,
    record.pausedBy ?? null,
    record.pauseReason ?? null,
    record.stoppedAt ?? null,
    record.stoppedBy ?? null,
    record.stopReason ?? null,
    JSON.stringify(record.limits || {}),
    JSON.stringify(record.scheduler || {}),
    Number(record.version || 0),
    record.updatedAt
  ];
}

const UPSERT_SQL =
  "INSERT INTO habitat_ax_execution_control " +
  "(id, state, paused_at, paused_by, pause_reason, stopped_at, stopped_by, stop_reason, limits_json, scheduler_json, version, updated_at) " +
  "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
  "ON CONFLICT(id) DO UPDATE SET state = excluded.state, paused_at = excluded.paused_at, " +
  "paused_by = excluded.paused_by, pause_reason = excluded.pause_reason, " +
  "stopped_at = excluded.stopped_at, stopped_by = excluded.stopped_by, stop_reason = excluded.stop_reason, " +
  "limits_json = excluded.limits_json, scheduler_json = excluded.scheduler_json, " +
  "version = excluded.version, updated_at = excluded.updated_at";

// The conditional path is an explicit UPDATE ... WHERE version = ? inside the query adapter, so the
// upsert below is only used for unconditional first writes.

const EVENT_INSERT_SQL =
  "INSERT INTO habitat_ax_control_events " +
  "(event_id, event, actor, subject, detail, outcome, dedupe_key, created_at) " +
  "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(dedupe_key) DO NOTHING RETURNING event_id";

/**
 * Each adapter owns its own row<->record conversion, so the memory store keeps canonical records and
 * the SQL store keeps column-shaped rows. The public repository API is identical for both.
 *
 * @param {{ load: Function, save: Function, append: Function, list: Function, count: Function }} adapter
 */
function repositoryFrom(adapter, { initialize = async () => ({ ok: true }) } = {}) {
  return Object.freeze({
    initialize,
    loadSingleton: () => adapter.load(),
    saveSingleton: (record, { expectVersion = null } = {}) => adapter.save(record, { expectVersion }),
    appendEvent: event => adapter.append(event),
    listEvents: ({ limit = 50 } = {}) => adapter.list({ limit }),
    countEvents: ({ since = null } = {}) => adapter.count({ since })
  });
}

export function createMemoryControlRepository({ state = null, events = [] } = {}) {
  let stored = state ? clone(state) : null;
  const log = events.map(event => clone(event));
  const dedupe = new Set(log.map(event => event.dedupe_key ?? event.dedupeKey));

  return repositoryFrom({
    async load() {
      return stored ? clone(stored) : null;
    },
    async save(record, { expectVersion = null } = {}) {
      if (expectVersion !== null && expectVersion !== undefined) {
        const current = stored ? Number(stored.version || 0) : 0;
        if (current !== Number(expectVersion)) {
          return { ok: false, code: "control_conflict", version: current };
        }
      }
      stored = clone(record);
      return { ok: true, version: stored.version };
    },
    async append(event) {
      const key = event.dedupeKey ?? event.dedupe_key;
      if (dedupe.has(key)) return { ok: true, inserted: false, duplicate: true };
      dedupe.add(key);
      log.push(clone(event));
      return { ok: true, inserted: true, duplicate: false };
    },
    async list({ limit = 50 } = {}) {
      return clone(log)
        .sort((a, b) => String(b.createdAt ?? b.created_at).localeCompare(String(a.createdAt ?? a.created_at)))
        .slice(0, Math.max(1, Math.min(500, Number(limit) || 50)));
    },
    async count({ since = null } = {}) {
      if (!since) return log.length;
      return log.filter(event => String(event.createdAt ?? event.created_at) >= String(since)).length;
    }
  });
}

/**
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<object[]> }} options row-shaped query
 */
export function createQueryControlRepository({ query } = {}) {
  if (typeof query !== "function") throw new Error("A row-shaped query function is required.");

  return repositoryFrom(
    {
      async load() {
        const rows = await query("SELECT * FROM habitat_ax_execution_control WHERE id = ? LIMIT 1", [SINGLETON]);
        return rowToRecord(Array.isArray(rows) && rows.length ? rows[0] : null);
      },
      async save(record, { expectVersion = null } = {}) {
        // First write: no version to compare against, so the unconditional upsert owns the row.
        if (expectVersion === null || expectVersion === undefined) {
          await query(UPSERT_SQL, recordToParams(record));
          return { ok: true, version: Number(record.version || 0) };
        }
        // One atomic statement decides write ownership. The RETURNING row is the write receipt:
        // exactly one row means this statement matched the stored version and committed; zero rows
        // means another writer already moved it. A later SELECT can observe the winner's version and
        // would report the loser as successful, so it is never used to infer ownership.
        const rows = await query(
          "UPDATE habitat_ax_execution_control SET state = ?, paused_at = ?, paused_by = ?, pause_reason = ?, " +
            "stopped_at = ?, stopped_by = ?, stop_reason = ?, limits_json = ?, scheduler_json = ?, " +
            "version = ?, updated_at = ? WHERE id = ? AND version = ? RETURNING version",
          [
            record.state,
            record.pausedAt ?? null,
            record.pausedBy ?? null,
            record.pauseReason ?? null,
            record.stoppedAt ?? null,
            record.stoppedBy ?? null,
            record.stopReason ?? null,
            JSON.stringify(record.limits || {}),
            JSON.stringify(record.scheduler || {}),
            Number(record.version || 0),
            record.updatedAt,
            SINGLETON,
            Number(expectVersion)
          ]
        );
        const receipts = returnedRows(rows, "version");
        if (receipts.length !== 1) return { ok: false, code: "control_conflict", version: null };
        const version = Number(receipts[0].version);
        return { ok: true, version: Number.isFinite(version) ? version : Number(record.version || 0) };
      },
      async append(event) {
        const rows = await query(EVENT_INSERT_SQL, [
          event.eventId ?? event.event_id,
          event.event,
          event.actor,
          event.subject ?? null,
          event.detail ?? null,
          event.outcome ?? null,
          event.dedupeKey ?? event.dedupe_key,
          event.createdAt ?? event.created_at
        ]);
        const inserted = Array.isArray(rows) && rows.length > 0;
        return { ok: true, inserted, duplicate: !inserted };
      },
      async list({ limit = 50 } = {}) {
        const size = Math.max(1, Math.min(500, Number(limit) || 50));
        return query(
          "SELECT event_id, event, actor, subject, detail, outcome, dedupe_key, created_at " +
            "FROM habitat_ax_control_events ORDER BY created_at DESC, event_id DESC LIMIT ?",
          [size]
        );
      },
      async count({ since = null } = {}) {
        const rows = since
          ? await query("SELECT COUNT(*) AS n FROM habitat_ax_control_events WHERE created_at >= ?", [String(since)])
          : await query("SELECT COUNT(*) AS n FROM habitat_ax_control_events");
        return Number((rows && rows[0] && rows[0].n) || 0);
      }
    },
    {
      async initialize() {
        for (const statement of CONTROL_SCHEMA) await query(statement);
        return { ok: true, statements: CONTROL_SCHEMA.length };
      }
    }
  );
}

/** D1 over the HTTP API. The endpoint is built by the repository's single endpoint builder. */
export function createD1ControlRepository({ accountId, databaseId, apiToken, fetchImpl = fetch } = {}) {
  if (![accountId, databaseId, apiToken].every(value => String(value || "").trim())) {
    throw new Error("D1 control access requires Cloudflare D1 credentials.");
  }
  const endpoint = d1DatabaseEndpoint({ accountId, databaseId });
  const query = async (sql, params = []) => {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { Authorization: "Bearer " + apiToken, "Content-Type": "application/json" },
      body: JSON.stringify({ sql, params }),
      signal: AbortSignal.timeout(15_000)
    });
    let payload = {};
    try { payload = await response.json(); } catch {}
    if (!response.ok || payload?.success !== true) {
      throw new Error("D1 control query failed with HTTP " + response.status + ".");
    }
    return (payload.result || []).flatMap(item => (Array.isArray(item?.results) ? item.results : []));
  };
  const repository = createQueryControlRepository({ query });
  return repository;
}

/** True when the error means the control tables have not been created yet. */
export function isMissingControlSchema(error) {
  return /no such table/i.test(String(error?.message || error));
}
