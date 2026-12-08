/**
 * Durable tick-run ledger.
 *
 * One row per tick attempt, over a row-shaped `query(sql, params)` function — the same contract the
 * checkpoint store uses, so a deployment reaches the migrated 0028 table through the D1 HTTP query it
 * already has and no second transport is introduced.
 *
 * Design rules:
 *
 *   - `begin()` is idempotent on run_id (INSERT ... ON CONFLICT DO NOTHING RETURNING). A duplicate
 *     begin reports `duplicate: true` and writes nothing.
 *   - `finish()` only closes a row that is still `running`. A second close returns
 *     `tick_run_not_open`, so a retry can never overwrite a recorded result.
 *   - A row left `running` past the lease window is an interrupted tick. `reapStale()` marks it
 *     `interrupted` with an explicit code; nothing is silently reassigned to `ok`.
 *   - Only outcomes, timestamps and counters are stored. No objective, payload, adapter output,
 *     credential or database identifier is ever written here.
 */

export const TICK_LANES = Object.freeze(["nexus_tick"]);
export const TICK_OUTCOMES = Object.freeze(["running", "ok", "failed", "interrupted", "incomplete"]);
const CLOSED_OUTCOMES = new Set(["ok", "failed", "interrupted", "incomplete"]);

/**
 * How a tick was authorized. `manual` is the single owner-approved one-shot exception; `recurring` is
 * the external scheduler credential, which must still pass the durable `enabled` gate.
 */
export const TICK_EXECUTION_CLASSES = Object.freeze(["manual", "recurring"]);
const EXECUTION_CLASS_SET = new Set(TICK_EXECUTION_CLASSES);

/** Migration 0033. Separate table so the migration stays additive and idempotent (no ALTER TABLE). */
export const TICK_AUTHORIZATION_TABLE = "habitat_ax_tick_run_authorization";

/** Returned when the authorization ledger is missing; the caller must refuse, not execute unrecorded. */
export const TICK_AUTHORIZATION_SCHEMA_CODE = "tick_run_authorization_schema_missing";

export class TickRunConflict extends Error {
  constructor(message, code = "tick_run_conflict") {
    super(message);
    this.code = code;
  }
}

/** Normalize an execution class, or null when it is not one of the two authorized values. */
export function normalizeExecutionClass(value) {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return EXECUTION_CLASS_SET.has(text) ? text : null;
}

function requiresAuthorizationLedger(error) {
  return /no such (table|column)|does not exist|unknown column/i.test(String(error?.message || error));
}

function clean(value, max = 200) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, " ").trim();
  return text ? text.slice(0, max) : null;
}

function count(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

function timestamp(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  return Number.isFinite(Date.parse(value)) ? value : null;
}

function countersFrom(input = {}) {
  return {
    tasksClaimed: count(input.tasksClaimed),
    tasksCompleted: count(input.tasksCompleted),
    tasksFailed: count(input.tasksFailed),
    checkpointsSaved: count(input.checkpointsSaved),
    checkpointsFailed: count(input.checkpointsFailed),
    handoffsReconciled: count(input.handoffsReconciled),
    admissionsSwept: count(input.admissionsSwept)
  };
}

function summaryOf(row, authorization = null) {
  if (!row) return null;
  const recordedClass = normalizeExecutionClass(authorization?.execution_class);
  return {
    runId: row.run_id,
    lane: row.lane,
    owner: row.owner,
    startedAt: row.started_at || null,
    finishedAt: row.finished_at || null,
    outcome: TICK_OUTCOMES.includes(row.outcome) ? row.outcome : "incomplete",
    stage: row.stage || null,
    code: row.code || null,
    detail: row.detail || null,
    // Rows written before migration 0033 are still readable: they simply carry no authorization
    // record, and `authorizationRecorded` says so instead of guessing a class.
    executionClass: recordedClass || "unknown",
    trigger: authorization?.trigger || null,
    authorizationRecorded: Boolean(recordedClass),
    checkpointStore: row.checkpoint_store || null,
    counters: {
      tasksClaimed: Number(row.tasks_claimed || 0),
      tasksCompleted: Number(row.tasks_completed || 0),
      tasksFailed: Number(row.tasks_failed || 0),
      checkpointsSaved: Number(row.checkpoints_saved || 0),
      checkpointsFailed: Number(row.checkpoints_failed || 0),
      handoffsReconciled: Number(row.handoffs_reconciled || 0),
      admissionsSwept: Number(row.admissions_swept || 0)
    }
  };
}

/**
 * Row-query-backed ledger (deployment path: Cloudflare D1 over HTTP).
 */
export function createQueryTickRuns({ query, now = () => new Date().toISOString() } = {}) {
  if (typeof query !== "function") throw new TickRunConflict("a row query function is required");
  const all = async (sql, params = []) => {
    const result = await query(sql, params);
    return Array.isArray(result) ? result : [];
  };

  return {
    adapter: "d1",
    durable: true,
    table: "habitat_ax_tick_runs",

    /** Cheap existence probe: a missing 0028 (or 0033) table is reported, never assumed. */
    async verify() {
      await all("SELECT run_id FROM habitat_ax_tick_runs LIMIT 1");
      try {
        await all("SELECT run_id FROM " + TICK_AUTHORIZATION_TABLE + " LIMIT 1");
      } catch {
        return { ok: false, code: TICK_AUTHORIZATION_SCHEMA_CODE };
      }
      return { ok: true };
    },

    /**
     * Record the authorization class first, then open the run. If the class cannot be persisted the
     * run is never opened, so no execution can happen that the ledger cannot classify.
     */
    async begin({ runId, lane = "nexus_tick", owner = "nexus-tick", startedAt = now(), executionClass = "recurring", trigger = null } = {}) {
      const id = clean(runId, 120);
      const laneName = clean(lane, 40);
      if (!id || !laneName) throw new TickRunConflict("a tick run needs a runId and a lane");
      if (!TICK_LANES.includes(laneName)) throw new TickRunConflict("unknown tick lane: " + laneName);
      const cls = normalizeExecutionClass(executionClass);
      if (!cls) throw new TickRunConflict("an execution class of manual or recurring is required", "tick_execution_class_invalid");
      const at = timestamp(startedAt) || now();
      try {
        await all(
          "INSERT INTO " + TICK_AUTHORIZATION_TABLE + " (run_id, execution_class, trigger, started_at, created_at) " +
          "VALUES (?, ?, ?, ?, ?) ON CONFLICT (run_id) DO NOTHING RETURNING run_id",
          [id, cls, clean(trigger, 80), at, at]
        );
      } catch (error) {
        if (requiresAuthorizationLedger(error)) {
          throw new TickRunConflict("migration 0033 is required to record tick authorization", TICK_AUTHORIZATION_SCHEMA_CODE);
        }
        throw error;
      }
      const rows = await all(
        "INSERT INTO habitat_ax_tick_runs (run_id, lane, owner, started_at, outcome, created_at) " +
        "VALUES (?, ?, ?, ?, 'running', ?) ON CONFLICT (run_id) DO NOTHING RETURNING run_id",
        [id, laneName, clean(owner, 60) || "nexus-tick", at, at]
      );
      return { ok: true, runId: id, lane: laneName, startedAt: at, executionClass: cls, trigger: clean(trigger, 80), duplicate: rows.length === 0 };
    },

    async finish({ runId, outcome, finishedAt = now(), stage = null, code = null, detail = null, counters = {}, checkpointStore = null } = {}) {
      const id = clean(runId, 120);
      if (!id) throw new TickRunConflict("finish() needs a runId");
      if (!CLOSED_OUTCOMES.has(outcome)) throw new TickRunConflict("not a closing outcome: " + outcome);
      const counts = countersFrom(counters);
      const rows = await all(
        "UPDATE habitat_ax_tick_runs SET outcome = ?, finished_at = ?, stage = ?, code = ?, detail = ?, " +
        "tasks_claimed = ?, tasks_completed = ?, tasks_failed = ?, checkpoints_saved = ?, " +
        "checkpoints_failed = ?, handoffs_reconciled = ?, admissions_swept = ?, checkpoint_store = ? " +
        "WHERE run_id = ? AND outcome = 'running' RETURNING run_id",
        [
          outcome, timestamp(finishedAt) || now(), clean(stage, 40), clean(code, 60), clean(detail, 200),
          counts.tasksClaimed, counts.tasksCompleted, counts.tasksFailed, counts.checkpointsSaved,
          counts.checkpointsFailed, counts.handoffsReconciled, counts.admissionsSwept,
          clean(checkpointStore, 20), id
        ]
      );
      if (!rows.length) return { ok: false, code: "tick_run_not_open", runId: id };
      return { ok: true, runId: id, outcome };
    },

    async latest({ lane = "nexus_tick" } = {}) {
      const rows = await all(
        "SELECT run_id, lane, owner, started_at, finished_at, outcome, stage, code, detail, " +
        "tasks_claimed, tasks_completed, tasks_failed, checkpoints_saved, checkpoints_failed, " +
        "handoffs_reconciled, admissions_swept, checkpoint_store " +
        "FROM habitat_ax_tick_runs WHERE lane = ? ORDER BY started_at DESC, rowid DESC LIMIT 1",
        [clean(lane, 40) || "nexus_tick"]
      );
      const row = rows[0] || null;
      if (!row) return null;
      // The authorization read is deliberately separate and best-effort: a 0028-only database must
      // still answer recovery status honestly (executionClass "unknown") rather than go unreadable.
      let authorization = null;
      try {
        const found = await all(
          "SELECT run_id, execution_class, trigger, started_at FROM " + TICK_AUTHORIZATION_TABLE + " WHERE run_id = ? LIMIT 1",
          [row.run_id]
        );
        authorization = found[0] || null;
      } catch {
        authorization = null;
      }
      return summaryOf(row, authorization);
    },

    /**
     * Close runs whose process vanished. `maxAgeMs` should exceed the longest legitimate tick; a row
     * younger than that is still presumed live and is left alone.
     */
    async reapStale({ lane = "nexus_tick", maxAgeMs = 10 * 60 * 1000, finishedAt = now() } = {}) {
      const at = timestamp(finishedAt) || now();
      const cutoff = new Date(Date.parse(at) - Math.max(1, Number(maxAgeMs) || 0)).toISOString();
      const rows = await all(
        "UPDATE habitat_ax_tick_runs SET outcome = 'interrupted', finished_at = ?, stage = 'reaped', " +
        "code = 'tick_interrupted', detail = 'the process did not close this run' " +
        "WHERE lane = ? AND outcome = 'running' AND started_at < ? RETURNING run_id",
        [at, clean(lane, 40) || "nexus_tick", cutoff]
      );
      return { ok: true, reaped: rows.length, runIds: rows.map(row => row.run_id) };
    },

    /** Bounded retention: only diagnostics older than `keepDays` are removed. */
    async prune({ lane = "nexus_tick", keepDays = 30, nowIso = now() } = {}) {
      const at = timestamp(nowIso) || now();
      const cutoff = new Date(Date.parse(at) - Math.max(1, Number(keepDays) || 0) * 86_400_000).toISOString();
      const rows = await all(
        "DELETE FROM habitat_ax_tick_runs WHERE lane = ? AND started_at < ? RETURNING run_id",
        [clean(lane, 40) || "nexus_tick", cutoff]
      );
      // The authorization rows follow the runs they describe. A pre-0033 database keeps its old
      // behaviour: there is nothing to prune and the retention still succeeds.
      try {
        await all("DELETE FROM " + TICK_AUTHORIZATION_TABLE + " WHERE started_at < ?", [cutoff]);
      } catch {
        /* migration 0033 not applied: no authorization rows exist to prune */
      }
      return { ok: true, pruned: rows.length };
    }
  };
}

/**
 * In-memory ledger with the same contract. Used by tests and embedders; never the deployment path.
 */
export function createMemoryTickRuns({ now = () => new Date().toISOString() } = {}) {
  const rows = new Map();
  const authorizations = new Map();
  // Insertion order is the tie-breaker: two runs that start in the same millisecond must still read
  // back newest-first, exactly as the SQL "started_at DESC, rowid DESC" does.
  let sequence = 0;

  return {
    adapter: "memory",
    durable: false,
    table: "habitat_ax_tick_runs",

    async verify() {
      return { ok: true };
    },

    async begin({ runId, lane = "nexus_tick", owner = "nexus-tick", startedAt = now(), executionClass = "recurring", trigger = null } = {}) {
      const id = clean(runId, 120);
      const laneName = clean(lane, 40);
      if (!id || !laneName) throw new TickRunConflict("a tick run needs a runId and a lane");
      if (!TICK_LANES.includes(laneName)) throw new TickRunConflict("unknown tick lane: " + laneName);
      const cls = normalizeExecutionClass(executionClass);
      if (!cls) throw new TickRunConflict("an execution class of manual or recurring is required", "tick_execution_class_invalid");
      if (rows.has(id)) return { ok: true, runId: id, lane: laneName, startedAt: rows.get(id).started_at, executionClass: cls, duplicate: true };
      const at = timestamp(startedAt) || now();
      rows.set(id, {
        run_id: id, lane: laneName, owner: clean(owner, 60) || "nexus-tick", started_at: at,
        finished_at: null, outcome: "running", stage: null, code: null, detail: null,
        tasks_claimed: 0, tasks_completed: 0, tasks_failed: 0, checkpoints_saved: 0,
        checkpoints_failed: 0, handoffs_reconciled: 0, admissions_swept: 0,
        checkpoint_store: null, created_at: at, seq: (sequence += 1)
      });
      authorizations.set(id, { run_id: id, execution_class: cls, trigger: clean(trigger, 80), started_at: at, created_at: at });
      return { ok: true, runId: id, lane: laneName, startedAt: at, executionClass: cls, trigger: clean(trigger, 80), duplicate: false };
    },

    async finish({ runId, outcome, finishedAt = now(), stage = null, code = null, detail = null, counters = {}, checkpointStore = null } = {}) {
      const id = clean(runId, 120);
      if (!id) throw new TickRunConflict("finish() needs a runId");
      if (!CLOSED_OUTCOMES.has(outcome)) throw new TickRunConflict("not a closing outcome: " + outcome);
      const row = rows.get(id);
      if (!row || row.outcome !== "running") return { ok: false, code: "tick_run_not_open", runId: id };
      const counts = countersFrom(counters);
      Object.assign(row, {
        outcome, finished_at: timestamp(finishedAt) || now(), stage: clean(stage, 40),
        code: clean(code, 60), detail: clean(detail, 200),
        tasks_claimed: counts.tasksClaimed, tasks_completed: counts.tasksCompleted,
        tasks_failed: counts.tasksFailed, checkpoints_saved: counts.checkpointsSaved,
        checkpoints_failed: counts.checkpointsFailed, handoffs_reconciled: counts.handoffsReconciled,
        admissions_swept: counts.admissionsSwept, checkpoint_store: clean(checkpointStore, 20)
      });
      return { ok: true, runId: id, outcome };
    },

    async latest({ lane = "nexus_tick" } = {}) {
      const laneName = clean(lane, 40) || "nexus_tick";
      const candidates = [...rows.values()].filter(row => row.lane === laneName);
      candidates.sort((a, b) => (a.started_at < b.started_at ? 1 : a.started_at > b.started_at ? -1 : (b.seq || 0) - (a.seq || 0)));
      const row = candidates[0] || null;
      return row ? summaryOf(row, authorizations.get(row.run_id) || null) : null;
    },

    async reapStale({ lane = "nexus_tick", maxAgeMs = 10 * 60 * 1000, finishedAt = now() } = {}) {
      const at = timestamp(finishedAt) || now();
      const cutoff = new Date(Date.parse(at) - Math.max(1, Number(maxAgeMs) || 0)).toISOString();
      const reaped = [];
      for (const row of rows.values()) {
        if (row.lane !== (clean(lane, 40) || "nexus_tick")) continue;
        if (row.outcome !== "running") continue;
        if (!(row.started_at < cutoff)) continue;
        Object.assign(row, {
          outcome: "interrupted", finished_at: at, stage: "reaped",
          code: "tick_interrupted", detail: "the process did not close this run"
        });
        reaped.push(row.run_id);
      }
      return { ok: true, reaped: reaped.length, runIds: reaped };
    },

    async prune({ lane = "nexus_tick", keepDays = 30, nowIso = now() } = {}) {
      const at = timestamp(nowIso) || now();
      const cutoff = new Date(Date.parse(at) - Math.max(1, Number(keepDays) || 0) * 86_400_000).toISOString();
      let pruned = 0;
      for (const [id, row] of [...rows.entries()]) {
        if (row.lane !== (clean(lane, 40) || "nexus_tick")) continue;
        if (!(row.started_at < cutoff)) continue;
        rows.delete(id);
        authorizations.delete(id);
        pruned += 1;
      }
      return { ok: true, pruned };
    }
  };
}
