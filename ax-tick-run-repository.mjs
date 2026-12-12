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
/**
 * The scheduler's additive ownership table. It is created by `ax-bounded-scheduler.mjs` with the same
 * idempotent `CREATE TABLE IF NOT EXISTS` it already uses for its state row; this ledger never
 * creates it. A fenced close is accepted only while this row still carries the caller's token.
 */
export const TICK_FENCE_TABLE = "habitat_ax_scheduler_locks";
export const TICK_OUTCOMES = Object.freeze(["running", "ok", "failed", "interrupted", "incomplete"]);
const CLOSED_OUTCOMES = new Set(["ok", "failed", "interrupted", "incomplete"]);
/**
 * Per-capability lifecycle evidence. The run row says a tick started; these facts say whether each
 * recovery capability was actually reached, and what it answered. Absent evidence is no evidence:
 * a reader must never promote `owner` or a zero counter into "mounted".
 *
 * The table is created by migration 0035. This ledger only reads and writes rows: it never creates
 * or alters schema, because a tick is an execution path and DDL there is an unreviewed migration.
 */
export const CAPABILITY_EVIDENCE_TABLE = "habitat_ax_tick_run_capabilities";
export const CAPABILITY_IDS = Object.freeze(["handoffReconciliation", "admissionSweep", "checkpointPersistence"]);
export const CAPABILITY_STATES = Object.freeze(["not_attempted", "mounted", "unavailable", "failed"]);
const CAPABILITY_WRITE_STATES = new Set(["ok", "failed", "not_attempted"]);
const CAPABILITY_RESULTS = new Set(["ok", "failed"]);
const MAX_EVIDENCE_BYTES = 2_000;

/** Bounded, allow-listed evidence. Unknown fields and oversized text are dropped, never stored. */
export function boundedCapabilities(input = {}) {
  const source = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const bounded = {};
  for (const id of CAPABILITY_IDS) {
    const entry = source[id];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (!CAPABILITY_STATES.includes(entry.state)) continue;
    const record = { state: entry.state };
    if (timestamp(entry.at)) record.at = entry.at;
    if (clean(entry.code, 60)) record.code = clean(entry.code, 60);
    if (CAPABILITY_RESULTS.has(entry.lastResult)) record.lastResult = entry.lastResult;
    if (clean(entry.store, 20)) record.store = clean(entry.store, 20);
    if (CAPABILITY_WRITE_STATES.has(entry.writes)) record.writes = entry.writes;
    // Work actually performed, separately from "the call returned ok". Zero is a fact, not a gap.
    if (entry.work !== null && entry.work !== undefined && Number.isFinite(Number(entry.work)) && Number(entry.work) >= 0) {
      record.work = Math.floor(Number(entry.work));
    }
    if (entry.scanned !== null && entry.scanned !== undefined && Number.isFinite(Number(entry.scanned)) && Number(entry.scanned) >= 0) {
      record.scanned = Math.floor(Number(entry.scanned));
    }
    bounded[id] = record;
  }
  return bounded;
}

/** A stored evidence value, or null. A malformed value gives no fact instead of a wrong one. */
export function parseCapabilityEvidence(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  let parsed = null;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  const evidence = boundedCapabilities(parsed);
  return Object.keys(evidence).length ? evidence : null;
}

export class TickRunConflict extends Error {
  constructor(message) {
    super(message);
    this.code = "tick_run_conflict";
  }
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

function summaryOf(row) {
  if (!row) return null;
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
    checkpointStore: row.checkpoint_store || null,
    // Filled by `latest()`: the run row alone proves no capability was mounted.
    capabilities: null,
    capabilityEvidence: null,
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
 *
 * Fencing: `supportsFencing()` probes the scheduler's ownership table, `begin()` records the owning
 * worker's token and `finish()` refuses to close a row unless that token is still the current lock.
 * A worker whose lease was taken over therefore cannot commit its result. The table is created by
 * the scheduler store, never here; without it a fenced close returns `fencing_unavailable`.
 */
export function createQueryTickRuns({ query, now = () => new Date().toISOString() } = {}) {
  if (typeof query !== "function") throw new TickRunConflict("a row query function is required");
  const all = async (sql, params = []) => {
    const result = await query(sql, params);
    // A malformed answer is not an empty result. Treating it as [] would let an unreadable ledger or
    // ownership probe look like a clean, empty database and downgrade the fence to "no rows".
    if (!Array.isArray(result)) {
      throw new TickRunConflict("the tick-run query returned a malformed response (expected an array of rows)");
    }
    return result;
  };
  /**
   * Evidence for one run. This ledger never creates or alters schema: the table arrives with
   * migration 0035. Until that migration is applied the read fails, and the answer is
   * `unavailable` — a missing store is never reported as "the run recorded nothing".
   */
  async function capabilityEvidenceFor(runId) {
    let rows;
    try {
      rows = await all(
        "SELECT capabilities_json FROM " + CAPABILITY_EVIDENCE_TABLE + " WHERE run_id = ? LIMIT 1",
        [runId]
      );
    } catch {
      return { state: "unavailable", evidence: null };
    }
    if (!rows.length) return { state: "missing", evidence: null };
    const evidence = parseCapabilityEvidence(rows[0].capabilities_json);
    return evidence ? { state: "ok", evidence } : { state: "malformed", evidence: null };
  }

  let fenceProbe = null;
  async function supportsFencing() {
    if (fenceProbe === true) return true;
    try {
      await all("SELECT fence FROM " + TICK_FENCE_TABLE + " WHERE id = 'global' LIMIT 1");
      fenceProbe = true;
    } catch {
      // Not cached: this repository never creates a table, so a missing ownership table must be
      // reported again to a later caller instead of becoming a permanent no.
      fenceProbe = false;
    }
    return fenceProbe === true;
  }

  return {
    adapter: "d1",
    durable: true,
    table: "habitat_ax_tick_runs",
    supportsFencing,

    /** Cheap existence probe: a missing 0028 table is reported, never assumed. */
    async verify() {
      await all("SELECT run_id FROM habitat_ax_tick_runs LIMIT 1");
      return { ok: true };
    },

    async begin({ runId, lane = "nexus_tick", owner = "nexus-tick", startedAt = now(), fence = null } = {}) {
      const id = clean(runId, 120);
      const laneName = clean(lane, 40);
      if (!id || !laneName) throw new TickRunConflict("a tick run needs a runId and a lane");
      if (!TICK_LANES.includes(laneName)) throw new TickRunConflict("unknown tick lane: " + laneName);
      const at = timestamp(startedAt) || now();
      const fenced = fence === null || fence === undefined ? null : Number(fence);
      if (fenced !== null) {
        if (!Number.isInteger(fenced) || fenced <= 0) throw new TickRunConflict("a fence must be a positive integer");
        if (!(await supportsFencing())) return { ok: false, code: "fencing_unavailable", runId: id };
      }
      const rows = await all(
        "INSERT INTO habitat_ax_tick_runs (run_id, lane, owner, started_at, outcome, created_at) " +
        "VALUES (?, ?, ?, ?, 'running', ?) ON CONFLICT (run_id) DO NOTHING RETURNING run_id",
        [id, laneName, clean(owner, 60) || "nexus-tick", at, at]
      );
      return { ok: true, runId: id, lane: laneName, startedAt: at, duplicate: rows.length === 0, fence: fenced };
    },

    async finish({ runId, outcome, finishedAt = now(), stage = null, code = null, detail = null, counters = {}, checkpointStore = null, owner = null, fence = null } = {}) {
      const id = clean(runId, 120);
      if (!id) throw new TickRunConflict("finish() needs a runId");
      if (!CLOSED_OUTCOMES.has(outcome)) throw new TickRunConflict("not a closing outcome: " + outcome);
      const fenced = fence === null || fence === undefined ? null : Number(fence);
      if (fenced !== null && !(await supportsFencing())) return { ok: false, code: "fencing_unavailable", runId: id };
      const counts = countersFrom(counters);
      const at = timestamp(finishedAt) || now();
      const rows = fenced === null
        ? await all(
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
        )
        : await all(
          "UPDATE habitat_ax_tick_runs SET outcome = ?, finished_at = ?, stage = ?, code = ?, detail = ?, " +
          "tasks_claimed = ?, tasks_completed = ?, tasks_failed = ?, checkpoints_saved = ?, " +
          "checkpoints_failed = ?, handoffs_reconciled = ?, admissions_swept = ?, checkpoint_store = ? " +
          "WHERE run_id = ? AND outcome = 'running' AND EXISTS (SELECT 1 FROM " + TICK_FENCE_TABLE +
          " WHERE " + TICK_FENCE_TABLE + ".id = 'global' AND " + TICK_FENCE_TABLE + ".fence = ?" +
          (owner === null ? "" : " AND " + TICK_FENCE_TABLE + ".owner = ? AND " + TICK_FENCE_TABLE + ".expires_at > ?") +
          ") RETURNING run_id",
          [
            outcome, at, clean(stage, 40), clean(code, 60), clean(detail, 200),
            counts.tasksClaimed, counts.tasksCompleted, counts.tasksFailed, counts.checkpointsSaved,
            counts.checkpointsFailed, counts.handoffsReconciled, counts.admissionsSwept,
            clean(checkpointStore, 20), id, fenced,
            ...(owner === null ? [] : [clean(owner, 80), at])
          ]
        );
      if (!rows.length) {
        // Distinguish "already closed" from "a superseded worker tried to close it". Both refuse the
        // write; only the second is a loss of ownership, and the caller must not report it as ok.
        if (fenced === null) return { ok: false, code: "tick_run_not_open", runId: id };
        const closed = await all("SELECT outcome FROM habitat_ax_tick_runs WHERE run_id = ? LIMIT 1", [id]);
        if (!closed.length) return { ok: false, code: "tick_run_not_open", runId: id };
        if (closed[0].outcome !== "running") return { ok: false, code: "tick_run_not_open", runId: id };
        return { ok: false, code: "fence_mismatch", runId: id };
      }
      return { ok: true, runId: id, outcome, fence: fenced };
    },

    /**
     * Persist the bounded per-capability lifecycle evidence for one run. Written by the tick at the
     * point each capability is reached, so a later crash still leaves the evidence that already
     * happened. Only a run row that exists is annotated; an orphan write is refused.
     */
    async recordCapabilities({ runId, capabilities = {}, recordedAt = now() } = {}) {
      const id = clean(runId, 120);
      if (!id) throw new TickRunConflict("recordCapabilities() needs a runId");
      const evidence = boundedCapabilities(capabilities);
      const payload = JSON.stringify(evidence);
      if (payload.length > MAX_EVIDENCE_BYTES) throw new TickRunConflict("capability evidence is too large");
      const at = timestamp(recordedAt) || now();
      // No provisioning here. If 0035 is not applied the insert fails, and that failure is reported
      // as no evidence: a schema is never created or changed from the tick path.
      try {
        const rows = await all(
          "INSERT INTO " + CAPABILITY_EVIDENCE_TABLE + " (run_id, capabilities_json, updated_at) " +
          "SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM habitat_ax_tick_runs WHERE run_id = ?) " +
          "ON CONFLICT (run_id) DO UPDATE SET capabilities_json = excluded.capabilities_json, " +
          "updated_at = excluded.updated_at RETURNING run_id",
          [id, payload, at, id]
        );
        return rows.length
          ? { ok: true, runId: id, recorded: true }
          : { ok: false, runId: id, recorded: false, code: "tick_run_missing" };
      } catch (error) {
        return {
          ok: false,
          runId: id,
          recorded: false,
          code: /no such table/i.test(String(error?.message || error))
            ? "capability_evidence_table_unavailable"
            : "capability_evidence_write_failed"
        };
      }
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
      // Only a genuine row may become a summary. A row without the fields the lifecycle reads is a
      // malformed ledger answer, not an empty one, so it must throw rather than map to null/partial.
      if (row !== null && (typeof row !== "object" || Array.isArray(row))) {
        throw new TickRunConflict("the latest tick run row is malformed");
      }
      if (row !== null && (typeof row.run_id !== "string" || row.run_id.trim() === "")) {
        throw new TickRunConflict("the latest tick run row has no run id");
      }
      if (row !== null && !Number.isFinite(Date.parse(String(row.started_at || "")))) {
        throw new TickRunConflict("the latest tick run row has no usable start time");
      }
      const summary = summaryOf(row);
      if (summary !== null) {
        const stored = await capabilityEvidenceFor(row.run_id);
        summary.capabilities = stored.evidence;
        // "ok" | "missing" | "unavailable" | "malformed": a reader must tell an empty record from
        // a store it could not read, because only the first one is a fact about the tick.
        summary.capabilityEvidence = stored.state;
      }
      return summary;
    },

    /**
     * Close runs whose process vanished. `maxAgeMs` should exceed the longest legitimate tick; a row
     * younger than that is still presumed live and is left alone.
     */
    async reapStale({ lane = "nexus_tick", maxAgeMs = 10 * 60 * 1000, finishedAt = now(), isOwnerLive = null } = {}) {
      const at = timestamp(finishedAt) || now();
      const cutoff = new Date(Date.parse(at) - Math.max(1, Number(maxAgeMs) || 0)).toISOString();
      const laneName = clean(lane, 40) || "nexus_tick";
      if (typeof isOwnerLive !== "function") {
        const rows = await all(
          "UPDATE habitat_ax_tick_runs SET outcome = 'interrupted', finished_at = ?, stage = 'reaped', " +
          "code = 'tick_interrupted', detail = 'the process did not close this run' " +
          "WHERE lane = ? AND outcome = 'running' AND started_at < ? RETURNING run_id",
          [at, laneName, cutoff]
        );
        return { ok: true, reaped: rows.length, runIds: rows.map(row => row.run_id) };
      }
      // Ownership-aware reaping: only rows whose owner can be shown dead are closed. A live lease
      // means the work may still be running even though its own start time is older than the window.
      const candidates = await all(
        "SELECT run_id, owner FROM habitat_ax_tick_runs WHERE lane = ? AND outcome = 'running' " +
        "AND started_at < ? ORDER BY started_at ASC LIMIT 100",
        [laneName, cutoff]
      );
      const reaped = [];
      for (const candidate of candidates) {
        let live = true;
        try {
          live = (await isOwnerLive(candidate.owner)) === true;
        } catch {
          live = true;
        }
        if (live) continue;
        const rows = await all(
          "UPDATE habitat_ax_tick_runs SET outcome = 'interrupted', finished_at = ?, stage = 'reaped', " +
          "code = 'tick_interrupted', detail = 'the process did not close this run' " +
          "WHERE run_id = ? AND outcome = 'running' RETURNING run_id",
          [at, candidate.run_id]
        );
        if (rows.length) reaped.push(candidate.run_id);
      }
      return { ok: true, reaped: reaped.length, runIds: reaped };
    },

    /** Bounded retention: only diagnostics older than `keepDays` are removed. */
    async prune({ lane = "nexus_tick", keepDays = 30, nowIso = now() } = {}) {
      const at = timestamp(nowIso) || now();
      const cutoff = new Date(Date.parse(at) - Math.max(1, Number(keepDays) || 0) * 86_400_000).toISOString();
      const laneName = clean(lane, 40) || "nexus_tick";
      // Evidence first: it belongs to the runs that are about to go, and the same predicate selects
      // them, so a retained run keeps its evidence. A database without 0035 has nothing to delete.
      let prunedEvidence = 0;
      try {
        const evidenceRows = await all(
          "DELETE FROM " + CAPABILITY_EVIDENCE_TABLE + " WHERE run_id IN (" +
          "SELECT run_id FROM habitat_ax_tick_runs WHERE lane = ? AND started_at < ?) RETURNING run_id",
          [laneName, cutoff]
        );
        prunedEvidence = evidenceRows.length;
      } catch {
        prunedEvidence = null;
      }
      const rows = await all(
        "DELETE FROM habitat_ax_tick_runs WHERE lane = ? AND started_at < ? RETURNING run_id",
        [laneName, cutoff]
      );
      return { ok: true, pruned: rows.length, prunedEvidence };
    }
  };
}

/**
 * In-memory ledger with the same contract. Used by tests and embedders; never the deployment path.
 */
export function createMemoryTickRuns({ now = () => new Date().toISOString() } = {}) {
  const rows = new Map();
  const evidenceByRun = new Map();

  return {
    adapter: "memory",
    durable: false,
    table: "habitat_ax_tick_runs",

    async verify() {
      return { ok: true };
    },

    async supportsFencing() {
      return true;
    },

    async begin({ runId, lane = "nexus_tick", owner = "nexus-tick", startedAt = now(), fence = null } = {}) {
      const id = clean(runId, 120);
      const laneName = clean(lane, 40);
      if (!id || !laneName) throw new TickRunConflict("a tick run needs a runId and a lane");
      if (!TICK_LANES.includes(laneName)) throw new TickRunConflict("unknown tick lane: " + laneName);
      if (rows.has(id)) return { ok: true, runId: id, lane: laneName, startedAt: rows.get(id).started_at, duplicate: true };
      const at = timestamp(startedAt) || now();
      const token = fence === null || fence === undefined ? null : Number(fence);
      rows.set(id, {
        run_id: id, lane: laneName, owner: clean(owner, 60) || "nexus-tick", started_at: at,
        finished_at: null, outcome: "running", stage: null, code: null, detail: null,
        tasks_claimed: 0, tasks_completed: 0, tasks_failed: 0, checkpoints_saved: 0,
        checkpoints_failed: 0, handoffs_reconciled: 0, admissions_swept: 0,
        checkpoint_store: null, created_at: at, fence: token
      });
      return { ok: true, runId: id, lane: laneName, startedAt: at, duplicate: false, fence: token };
    },

    async finish({ runId, outcome, finishedAt = now(), stage = null, code = null, detail = null, counters = {}, checkpointStore = null, owner = null, fence = null } = {}) {
      const id = clean(runId, 120);
      if (!id) throw new TickRunConflict("finish() needs a runId");
      if (!CLOSED_OUTCOMES.has(outcome)) throw new TickRunConflict("not a closing outcome: " + outcome);
      const token = fence === null || fence === undefined ? null : Number(fence);
      const row = rows.get(id);
      if (row && owner !== null && row.owner !== clean(owner, 60)) {
        return { ok: false, code: "fence_mismatch", runId: id };
      }
      if (!row || row.outcome !== "running") return { ok: false, code: token === null ? "tick_run_not_open" : "fence_mismatch", runId: id };
      if (token !== null && Number(row.fence) !== token) return { ok: false, code: "fence_mismatch", runId: id };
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

    async recordCapabilities({ runId, capabilities = {}, recordedAt = now() } = {}) {
      const id = clean(runId, 120);
      if (!id) throw new TickRunConflict("recordCapabilities() needs a runId");
      if (!rows.has(id)) return { ok: false, runId: id, recorded: false, code: "tick_run_missing" };
      const evidence = boundedCapabilities(capabilities);
      if (JSON.stringify(evidence).length > MAX_EVIDENCE_BYTES) throw new TickRunConflict("capability evidence is too large");
      evidenceByRun.set(id, { evidence, at: timestamp(recordedAt) || now() });
      return { ok: true, runId: id, recorded: true };
    },

    async latest({ lane = "nexus_tick" } = {}) {
      const laneName = clean(lane, 40) || "nexus_tick";
      const candidates = [...rows.values()].filter(row => row.lane === laneName);
      candidates.sort((a, b) => (a.started_at < b.started_at ? 1 : a.started_at > b.started_at ? -1 : 0));
      const summary = summaryOf(candidates[0] || null);
      if (summary !== null) {
        const stored = evidenceByRun.get(summary.runId);
        summary.capabilities = stored ? parseCapabilityEvidence(JSON.stringify(stored.evidence)) : null;
        summary.capabilityEvidence = summary.capabilities ? "ok" : "missing";
      }
      return summary;
    },

    async reapStale({ lane = "nexus_tick", maxAgeMs = 10 * 60 * 1000, finishedAt = now(), isOwnerLive = null } = {}) {
      const at = timestamp(finishedAt) || now();
      const cutoff = new Date(Date.parse(at) - Math.max(1, Number(maxAgeMs) || 0)).toISOString();
      const reaped = [];
      for (const row of rows.values()) {
        if (row.lane !== (clean(lane, 40) || "nexus_tick")) continue;
        if (row.outcome !== "running") continue;
        if (!(row.started_at < cutoff)) continue;
        if (typeof isOwnerLive === "function") {
          let live = true;
          try { live = (await isOwnerLive(row.owner)) === true; } catch { live = true; }
          if (live) continue;
        }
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
      let prunedEvidence = 0;
      for (const [id, row] of [...rows.entries()]) {
        if (row.lane !== (clean(lane, 40) || "nexus_tick")) continue;
        if (!(row.started_at < cutoff)) continue;
        rows.delete(id);
        if (evidenceByRun.delete(id)) prunedEvidence += 1;
        pruned += 1;
      }
      return { ok: true, pruned, prunedEvidence };
    }
  };
}
