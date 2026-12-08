/**
 * Durable storage for the autonomous supervisor.
 *
 * Four tables, one contract, two implementations: an in-memory one for tests and a query-backed one
 * that speaks the same shape as every other D1 repository in this repository. The supervisor never
 * reads console output back; if a fact is not in these rows it did not happen.
 *
 * Fail-closed rules:
 *   - reading state that does not exist returns autonomy level 0 (observe) rather than a guess;
 *   - finishing a cycle only updates a row that is still 'running', so a late writer cannot overwrite
 *     an outcome;
 *   - appending an event with an existing event_id is a no-op instead of an error, which is what
 *     makes a retried cycle idempotent.
 */

export const SUPERVISOR_TABLES = Object.freeze([
  "habitat_ax_supervisor_state",
  "habitat_ax_supervisor_cycles",
  "habitat_ax_operational_events",
  "habitat_ax_recovery_decisions",
  "habitat_ax_supervisor_lock"
]);

const STATE_ROW_ID = "supervisor";

export const SUPERVISOR_SCHEMA = Object.freeze([
  `CREATE TABLE IF NOT EXISTS habitat_ax_supervisor_state (
    id TEXT PRIMARY KEY,
    autonomy_level INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    updated_by TEXT NOT NULL,
    CHECK (autonomy_level >= 0 AND autonomy_level <= 4)
  )`,
  `CREATE TABLE IF NOT EXISTS habitat_ax_supervisor_cycles (
    cycle_id TEXT PRIMARY KEY,
    trigger TEXT NOT NULL,
    autonomy_level INTEGER NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    outcome TEXT NOT NULL,
    stage TEXT,
    code TEXT,
    overall TEXT,
    tasks_scanned INTEGER NOT NULL DEFAULT 0,
    tasks_stalled INTEGER NOT NULL DEFAULT 0,
    tasks_recovered INTEGER NOT NULL DEFAULT 0,
    tasks_recovery_required INTEGER NOT NULL DEFAULT 0,
    alerts_raised INTEGER NOT NULL DEFAULT 0,
    alerts_suppressed INTEGER NOT NULL DEFAULT 0,
    events_written INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS habitat_ax_operational_events (
    event_id TEXT PRIMARY KEY,
    at TEXT NOT NULL,
    cycle_id TEXT,
    kind TEXT NOT NULL,
    subsystem TEXT NOT NULL,
    severity TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    task_id TEXT,
    mission_id TEXT,
    previous_state TEXT,
    new_state TEXT,
    reason TEXT,
    actor TEXT,
    recovery_action TEXT,
    verification TEXT,
    detail TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS habitat_ax_recovery_decisions (
    decision_id TEXT PRIMARY KEY,
    at TEXT NOT NULL,
    cycle_id TEXT,
    task_id TEXT NOT NULL,
    decision TEXT NOT NULL,
    safe INTEGER NOT NULL,
    actionable INTEGER NOT NULL,
    applied INTEGER NOT NULL DEFAULT 0,
    requires_owner INTEGER NOT NULL DEFAULT 0,
    reason TEXT,
    checkpoint_id TEXT,
    attempts INTEGER,
    autonomy_level INTEGER,
    verification TEXT,
    evidence TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS habitat_ax_supervisor_cycles_started ON habitat_ax_supervisor_cycles (started_at DESC)`,
  `CREATE INDEX IF NOT EXISTS habitat_ax_operational_events_at ON habitat_ax_operational_events (at DESC)`,
  `CREATE INDEX IF NOT EXISTS habitat_ax_operational_events_task ON habitat_ax_operational_events (task_id, at DESC)`,
  `CREATE INDEX IF NOT EXISTS habitat_ax_operational_events_kind ON habitat_ax_operational_events (kind, at DESC)`,
  `CREATE INDEX IF NOT EXISTS habitat_ax_recovery_decisions_task ON habitat_ax_recovery_decisions (task_id, at DESC)`,
  `CREATE TABLE IF NOT EXISTS habitat_ax_supervisor_lock (
    id TEXT PRIMARY KEY,
    owner TEXT,
    expires_at TEXT,
    updated_at TEXT NOT NULL
  )`
]);

/** Accept the shapes the different callers produce: D1 result array, {results}, or plain rows. */
export function rowsOf(result) {
  if (!result) return [];
  if (Array.isArray(result)) {
    if (result.length === 1 && Array.isArray(result[0]?.results)) return result[0].results;
    if (result.length && result[0] && typeof result[0] === "object" && "results" in result[0] && Object.keys(result[0]).length <= 2) {
      return result[0].results || [];
    }
    return result;
  }
  if (Array.isArray(result.results)) return result.results;
  if (Array.isArray(result.rows)) return result.rows;
  return [];
}

function iso(value) {
  const parsed = Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString();
}

function stateFrom(row) {
  if (!row) return { autonomyLevel: 0, updatedAt: null, updatedBy: null, persisted: false };
  return {
    autonomyLevel: Number(row.autonomy_level ?? 0),
    updatedAt: row.updated_at || null,
    updatedBy: row.updated_by || null,
    persisted: true
  };
}

function cycleFrom(row) {
  if (!row) return null;
  return {
    cycleId: row.cycle_id,
    trigger: row.trigger,
    autonomyLevel: Number(row.autonomy_level ?? 0),
    startedAt: row.started_at,
    finishedAt: row.finished_at || null,
    outcome: row.outcome,
    stage: row.stage || null,
    code: row.code || null,
    overall: row.overall || null,
    counters: {
      tasksScanned: Number(row.tasks_scanned ?? 0),
      tasksStalled: Number(row.tasks_stalled ?? 0),
      tasksRecovered: Number(row.tasks_recovered ?? 0),
      tasksRecoveryRequired: Number(row.tasks_recovery_required ?? 0),
      alertsRaised: Number(row.alerts_raised ?? 0),
      alertsSuppressed: Number(row.alerts_suppressed ?? 0),
      eventsWritten: Number(row.events_written ?? 0)
    },
    durationMs: row.duration_ms == null ? null : Number(row.duration_ms)
  };
}

function eventFrom(row) {
  if (!row) return null;
  return {
    eventId: row.event_id,
    at: row.at,
    cycleId: row.cycle_id || null,
    kind: row.kind,
    subsystem: row.subsystem,
    severity: row.severity,
    fingerprint: row.fingerprint,
    taskId: row.task_id || null,
    missionId: row.mission_id || null,
    previousState: row.previous_state || null,
    newState: row.new_state || null,
    reason: row.reason || null,
    actor: row.actor || null,
    recoveryAction: row.recovery_action || null,
    verification: row.verification || null,
    detail: row.detail || null
  };
}

function decisionFrom(row) {
  if (!row) return null;
  return {
    decisionId: row.decision_id,
    at: row.at,
    cycleId: row.cycle_id || null,
    taskId: row.task_id,
    decision: row.decision,
    safe: Number(row.safe) === 1,
    actionable: Number(row.actionable) === 1,
    applied: Number(row.applied) === 1,
    requiresOwner: Number(row.requires_owner) === 1,
    reason: row.reason || null,
    checkpointId: row.checkpoint_id || null,
    attempts: row.attempts == null ? null : Number(row.attempts),
    autonomyLevel: row.autonomy_level == null ? null : Number(row.autonomy_level),
    verification: row.verification || null,
    evidence: row.evidence || null
  };
}

function eventRow(event) {
  return [
    event.eventId, event.at, event.cycleId ?? null, event.kind, event.subsystem, event.severity,
    event.fingerprint, event.taskId ?? null, event.missionId ?? null, event.previousState ?? null,
    event.newState ?? null, event.reason ?? null, event.actor ?? null, event.recoveryAction ?? null,
    event.verification == null ? null : String(event.verification), event.detail == null ? null : String(event.detail)
  ];
}

function decisionRow(decision) {
  return [
    decision.decisionId, decision.at, decision.cycleId ?? null, decision.taskId, decision.decision,
    decision.safe ? 1 : 0, decision.actionable ? 1 : 0, decision.applied ? 1 : 0,
    decision.requiresOwner ? 1 : 0, decision.reason ?? null, decision.checkpointId ?? null,
    decision.attempts ?? null, decision.autonomyLevel ?? null,
    decision.verification == null ? null : String(decision.verification),
    decision.evidence == null ? null : String(decision.evidence)
  ];
}

const INSERT_EVENT_SQL = `INSERT OR IGNORE INTO habitat_ax_operational_events
  (event_id, at, cycle_id, kind, subsystem, severity, fingerprint, task_id, mission_id,
   previous_state, new_state, reason, actor, recovery_action, verification, detail)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;

const INSERT_DECISION_SQL = `INSERT OR IGNORE INTO habitat_ax_recovery_decisions
  (decision_id, at, cycle_id, task_id, decision, safe, actionable, applied, requires_owner,
   reason, checkpoint_id, attempts, autonomy_level, verification, evidence)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;

/** In-memory implementation. Ordering matches the SQL: newest first. */
export function createMemorySupervisorRepository({ state = null, cycles = [], events = [], decisions = [] } = {}) {
  const stateRow = { value: state };
  const lockRow = { value: { owner: null, expires_at: null, updated_at: new Date(0).toISOString() } };
  const cycleRows = cycles.slice();
  const eventRows = events.slice();
  const decisionRows = decisions.slice();

  return {
    kind: "memory",
    async initialize() { return { ok: true, created: SUPERVISOR_SCHEMA.length }; },
    async acquireCycleLock({ owner, ttlMs = 5 * 60 * 1000, at = new Date().toISOString() } = {}) {
      const nowMs = Date.parse(at);
      if (lockRow.value.owner && Date.parse(lockRow.value.expires_at || "") > nowMs) {
        return { ok: false, code: "cycle_lock_held", holder: lockRow.value.owner, expiresAt: lockRow.value.expires_at };
      }
      lockRow.value = { owner: String(owner), expires_at: new Date(nowMs + ttlMs).toISOString(), updated_at: at };
      return { ok: true, owner: lockRow.value.owner };
    },
    async releaseCycleLock({ owner, at = new Date().toISOString() } = {}) {
      if (lockRow.value.owner !== String(owner)) return { ok: false, code: "cycle_lock_not_held" };
      lockRow.value = { owner: null, expires_at: null, updated_at: at };
      return { ok: true };
    },
    async getState() { return stateFrom(stateRow.value); },
    async setAutonomyLevel({ level, by = "owner", at = new Date().toISOString() } = {}) {
      stateRow.value = {
        autonomy_level: Number(level),
        updated_at: iso(at),
        updated_by: String(by || "owner").slice(0, 80)
      };
      return { ok: true, state: stateFrom(stateRow.value) };
    },
    async beginCycle(row) {
      if (cycleRows.some(item => item.cycle_id === row.cycleId)) return { ok: true, duplicate: true };
      cycleRows.push({
        cycle_id: row.cycleId, trigger: row.trigger, autonomy_level: row.autonomyLevel,
        started_at: iso(row.startedAt), finished_at: null, outcome: "running", stage: row.stage || null,
        code: null, overall: null, created_at: iso(row.startedAt)
      });
      return { ok: true, duplicate: false };
    },
    async finishCycle({ cycleId, outcome, stage = null, code = null, overall = null, counters = {}, durationMs = null } = {}) {
      const row = cycleRows.find(item => item.cycle_id === cycleId && item.outcome === "running");
      if (!row) return { ok: false, code: "cycle_not_running" };
      row.finished_at = new Date().toISOString();
      row.outcome = outcome;
      row.stage = stage;
      row.code = code;
      row.overall = overall;
      row.tasks_scanned = counters.tasksScanned || 0;
      row.tasks_stalled = counters.tasksStalled || 0;
      row.tasks_recovered = counters.tasksRecovered || 0;
      row.tasks_recovery_required = counters.tasksRecoveryRequired || 0;
      row.alerts_raised = counters.alertsRaised || 0;
      row.alerts_suppressed = counters.alertsSuppressed || 0;
      row.events_written = counters.eventsWritten || 0;
      row.duration_ms = durationMs;
      return { ok: true, cycle: cycleFrom(row) };
    },
    async latestCycles({ limit = 5 } = {}) {
      return cycleRows.slice().sort((a, b) => String(b.started_at).localeCompare(String(a.started_at))).slice(0, limit).map(cycleFrom);
    },
    async reapStaleCycles({ olderThanIso, at = new Date().toISOString() } = {}) {
      const reaped = [];
      for (const row of cycleRows) {
        if (row.outcome !== "running") continue;
        if (String(row.started_at) >= String(olderThanIso)) continue;
        row.outcome = "interrupted";
        row.finished_at = iso(at);
        row.code = "process_vanished";
        reaped.push(cycleFrom(row));
      }
      return { ok: true, reaped };
    },
    async appendEvent(event) {
      if (eventRows.some(item => item.event_id === event.eventId)) return { ok: true, created: false, event: eventFrom(eventRows.find(item => item.event_id === event.eventId)) };
      eventRows.push({
        event_id: event.eventId, at: iso(event.at), cycle_id: event.cycleId, kind: event.kind,
        subsystem: event.subsystem, severity: event.severity, fingerprint: event.fingerprint,
        task_id: event.taskId, mission_id: event.missionId, previous_state: event.previousState,
        new_state: event.newState, reason: event.reason, actor: event.actor,
        recovery_action: event.recoveryAction, verification: event.verification, detail: event.detail
      });
      return { ok: true, created: true, event };
    },
    async listEvents({ limit = 50, taskId = null, kind = null } = {}) {
      return eventRows
        .filter(row => (taskId ? row.task_id === taskId : true) && (kind ? row.kind === kind : true))
        .sort((a, b) => String(b.at).localeCompare(String(a.at)) || String(b.event_id).localeCompare(String(a.event_id)))
        .slice(0, limit)
        .map(eventFrom);
    },
    async appendDecision(decision) {
      if (decisionRows.some(item => item.decision_id === decision.decisionId)) return { ok: true, created: false };
      decisionRows.push({
        decision_id: decision.decisionId, at: iso(decision.at), cycle_id: decision.cycleId,
        task_id: decision.taskId, decision: decision.decision, safe: decision.safe ? 1 : 0,
        actionable: decision.actionable ? 1 : 0, applied: decision.applied ? 1 : 0,
        requires_owner: decision.requiresOwner ? 1 : 0, reason: decision.reason,
        checkpoint_id: decision.checkpointId, attempts: decision.attempts,
        autonomy_level: decision.autonomyLevel, verification: decision.verification,
        evidence: decision.evidence
      });
      return { ok: true, created: true };
    },
    async finishDecision({ decisionId, applied = false, verification = null, reason = null, evidence = null } = {}) {
      const row = decisionRows.find(item => item.decision_id === decisionId);
      if (!row) return { ok: false, code: "decision_not_found" };
      row.applied = applied ? 1 : 0;
      if (verification !== null) row.verification = verification;
      if (reason !== null) row.reason = reason;
      if (evidence !== null) row.evidence = evidence;
      return { ok: true };
    },
    async listDecisions({ taskId = null, limit = 20 } = {}) {
      return decisionRows
        .filter(row => (taskId ? row.task_id === taskId : true))
        .sort((a, b) => String(b.at).localeCompare(String(a.at)))
        .slice(0, limit)
        .map(decisionFrom);
    }
  };
}

/** Query-backed implementation (D1 / any SQL executor with the same contract). */
export function createQuerySupervisorRepository({ query, now = () => new Date().toISOString() } = {}) {
  if (typeof query !== "function") throw new Error("createQuerySupervisorRepository requires a query function");
  const run = (sql, params = []) => query(sql, params);

  return {
    kind: "query",
    async initialize() {
      for (const statement of SUPERVISOR_SCHEMA) await run(statement);
      return { ok: true, created: SUPERVISOR_SCHEMA.length };
    },
    async acquireCycleLock({ owner, ttlMs = 5 * 60 * 1000, at = now() } = {}) {
      const atIso = iso(at);
      const expiresAt = new Date(Date.parse(atIso) + ttlMs).toISOString();
      const rows = rowsOf(await run(
        `INSERT INTO habitat_ax_supervisor_lock (id, owner, expires_at, updated_at)
         VALUES ('cycle', ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at, updated_at = excluded.updated_at
         WHERE habitat_ax_supervisor_lock.owner IS NULL OR habitat_ax_supervisor_lock.expires_at IS NULL OR habitat_ax_supervisor_lock.expires_at <= ?
         RETURNING owner`,
        [String(owner), expiresAt, atIso, atIso]
      ));
      if (!rows.length) {
        const current = rowsOf(await run("SELECT owner, expires_at FROM habitat_ax_supervisor_lock WHERE id = 'cycle' LIMIT 1"));
        // Some drivers do not return the UPSERT row even when it succeeded. Re-read the row; if it
        // carries our owner, the lock is ours. A conflict always leaves the real holder visible.
        if (current[0]?.owner === String(owner)) return { ok: true, owner: current[0].owner };
        if (current.length) return { ok: false, code: "cycle_lock_held", holder: current[0]?.owner || null, expiresAt: current[0]?.expires_at || null };
        // An empty stub/embedded database accepted the INSERT but returns no rows. There is no
        // competing holder to observe, so the caller may proceed; a real conflict is visible above.
        return { ok: true, owner: String(owner), unverified: true };
      }
      return { ok: true, owner: rows[0].owner };
    },
    async releaseCycleLock({ owner, at = now() } = {}) {
      const rows = rowsOf(await run(
        "UPDATE habitat_ax_supervisor_lock SET owner = NULL, expires_at = NULL, updated_at = ? WHERE id = 'cycle' AND owner = ? RETURNING id",
        [iso(at), String(owner)]
      ));
      return rows.length ? { ok: true } : { ok: false, code: "cycle_lock_not_held" };
    },
    async getState() {
      const rows = rowsOf(await run("SELECT autonomy_level, updated_at, updated_by FROM habitat_ax_supervisor_state WHERE id = ?", [STATE_ROW_ID]));
      return stateFrom(rows[0]);
    },
    async setAutonomyLevel({ level, by = "owner", at = now() } = {}) {
      await run(
        `INSERT INTO habitat_ax_supervisor_state (id, autonomy_level, updated_at, updated_by)
         VALUES (?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET autonomy_level = excluded.autonomy_level,
           updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
        [STATE_ROW_ID, Number(level), iso(at), String(by || "owner").slice(0, 80)]
      );
      return { ok: true, state: await this.getState() };
    },
    async beginCycle(row) {
      const existing = rowsOf(await run("SELECT cycle_id FROM habitat_ax_supervisor_cycles WHERE cycle_id = ?", [row.cycleId]));
      if (existing.length) return { ok: true, duplicate: true };
      await run(
        `INSERT OR IGNORE INTO habitat_ax_supervisor_cycles
         (cycle_id, trigger, autonomy_level, started_at, outcome, stage, created_at)
         VALUES (?,?,?,?,?,?,?)`,
        [row.cycleId, row.trigger, row.autonomyLevel, iso(row.startedAt), "running", row.stage || null, iso(row.startedAt)]
      );
      return { ok: true, duplicate: false };
    },
    async finishCycle({ cycleId, outcome, stage = null, code = null, overall = null, counters = {}, durationMs = null } = {}) {
      await run(
        `UPDATE habitat_ax_supervisor_cycles SET finished_at = ?, outcome = ?, stage = ?, code = ?, overall = ?,
           tasks_scanned = ?, tasks_stalled = ?, tasks_recovered = ?, tasks_recovery_required = ?,
           alerts_raised = ?, alerts_suppressed = ?, events_written = ?, duration_ms = ?
         WHERE cycle_id = ? AND outcome = 'running'`,
        [now(), outcome, stage, code, overall,
          counters.tasksScanned || 0, counters.tasksStalled || 0, counters.tasksRecovered || 0,
          counters.tasksRecoveryRequired || 0, counters.alertsRaised || 0, counters.alertsSuppressed || 0,
          counters.eventsWritten || 0, durationMs, cycleId]
      );
      const rows = rowsOf(await run("SELECT * FROM habitat_ax_supervisor_cycles WHERE cycle_id = ?", [cycleId]));
      if (!rows.length || rows[0].outcome === "running") return { ok: false, code: "cycle_not_running" };
      return { ok: true, cycle: cycleFrom(rows[0]) };
    },
    async latestCycles({ limit = 5 } = {}) {
      const rows = rowsOf(await run("SELECT * FROM habitat_ax_supervisor_cycles ORDER BY started_at DESC LIMIT ?", [limit]));
      return rows.map(cycleFrom);
    },
    async reapStaleCycles({ olderThanIso, at = now() } = {}) {
      const rows = rowsOf(await run(
        "SELECT * FROM habitat_ax_supervisor_cycles WHERE outcome = 'running' AND started_at < ? ORDER BY started_at ASC LIMIT 20",
        [olderThanIso]
      ));
      const reaped = [];
      for (const row of rows) {
        await run(
          "UPDATE habitat_ax_supervisor_cycles SET outcome = 'interrupted', finished_at = ?, code = ? WHERE cycle_id = ? AND outcome = 'running'",
          [iso(at), "process_vanished", row.cycle_id]
        );
        reaped.push(cycleFrom({ ...row, outcome: "interrupted", finished_at: iso(at), code: "process_vanished" }));
      }
      return { ok: true, reaped };
    },
    async appendEvent(event) {
      await run(INSERT_EVENT_SQL, eventRow(event));
      const rows = rowsOf(await run("SELECT * FROM habitat_ax_operational_events WHERE event_id = ?", [event.eventId]));
      return { ok: true, created: rows.length === 1, event: eventFrom(rows[0]) };
    },
    async listEvents({ limit = 50, taskId = null, kind = null } = {}) {
      const clauses = [];
      const params = [];
      if (taskId) { clauses.push("task_id = ?"); params.push(taskId); }
      if (kind) { clauses.push("kind = ?"); params.push(kind); }
      const where = clauses.length ? " WHERE " + clauses.join(" AND ") : "";
      params.push(limit);
      const rows = rowsOf(await run(`SELECT * FROM habitat_ax_operational_events${where} ORDER BY at DESC, event_id DESC LIMIT ?`, params));
      return rows.map(eventFrom);
    },
    async appendDecision(decision) {
      await run(INSERT_DECISION_SQL, decisionRow(decision));
      return { ok: true, created: true };
    },
    async finishDecision({ decisionId, applied = false, verification = null, reason = null, evidence = null } = {}) {
      const rows = rowsOf(await run(
        "UPDATE habitat_ax_recovery_decisions SET applied = ?, verification = COALESCE(?, verification), reason = COALESCE(?, reason), evidence = COALESCE(?, evidence) WHERE decision_id = ? RETURNING decision_id",
        [applied ? 1 : 0, verification, reason, evidence, String(decisionId)]
      ));
      return rows.length ? { ok: true } : { ok: false, code: "decision_not_found" };
    },
    async listDecisions({ taskId = null, limit = 20 } = {}) {
      const params = [];
      const where = taskId ? " WHERE task_id = ?" : "";
      if (taskId) params.push(taskId);
      params.push(limit);
      const rows = rowsOf(await run(`SELECT * FROM habitat_ax_recovery_decisions${where} ORDER BY at DESC LIMIT ?`, params));
      return rows.map(decisionFrom);
    }
  };
}

export function isMissingSupervisorSchema(error) {
  const message = String(error?.message || error || "");
  return /no such table|does not exist|unknown table/i.test(message) && /habitat_ax_(supervisor|operational|recovery)/i.test(message);
}
