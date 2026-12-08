/**
 * Authoritative operational signals for the autonomous supervisor.
 *
 * Mission 071: the supervisor previously read `/system/status`, whose optional fields could be
 * absent or placeholder values. This reader reads the durable rows that already own each fact:
 * missions, mission events, workforce workers/leases/executions, access approvals, the tick ledger,
 * the scheduler policy row and paired device presence.
 *
 * Rules:
 *   - every query is explicitly bounded;
 *   - a missing table, failed query or absent row is `unavailable`/`unknown`, never healthy;
 *   - every classification carries the observation time and the durable source it came from;
 *   - mission history is never scanned without a bound: the latest event is a correlated indexed
 *     lookup for each of at most `missionLimit` missions.
 */

export const OPERATIONAL_STATES = Object.freeze([
  "healthy",
  "stalled",
  "blocked",
  "failed",
  "unknown",
  "unavailable"
]);

export const OPERATIONAL_LIMITS = Object.freeze({
  missionLimit: 50,
  leaseLimit: 100,
  workerLimit: 100,
  executionLimit: 50,
  eventLimit: 50,
  approvalLimit: 1,
  bridgeLimit: 50,
  missionStallMs: 15 * 60 * 1000,
  workerStaleMs: 180 * 1000,
  schedulerStaleMs: 10 * 60 * 1000,
  deviceStaleMs: 15 * 60 * 1000
});

function clean(value, max = 200) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text ? text.slice(0, max) : null;
}

function number(value, fallback = null) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function iso(value) {
  const parsed = typeof value === "number" ? value : Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function parse(value, fallback = null) {
  if (typeof value !== "string") return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

function rowsOf(result) {
  if (!result) return [];
  if (Array.isArray(result)) {
    if (result.length === 1 && Array.isArray(result[0]?.results)) return result[0].results;
    return result;
  }
  if (Array.isArray(result.results)) return result.results;
  if (Array.isArray(result.rows)) return result.rows;
  return [];
}

function bounded(value, fallback, max) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(Math.trunc(parsed), max) : fallback;
}

function entry(state, source, observedAt, evidence = {}, reason = null) {
  const normalized = OPERATIONAL_STATES.includes(state) ? state : "unknown";
  return { state: normalized, source, observedAt, reason: reason || normalized, evidence };
}

function worst(states = []) {
  const rank = { healthy: 0, unknown: 1, stalled: 2, blocked: 3, failed: 4, unavailable: 5 };
  let current = "healthy";
  for (const state of states) {
    if (!(state in rank)) continue;
    if (rank[state] > rank[current]) current = state;
  }
  return current;
}

function missionProgress(record, lastEventAt) {
  const candidates = [record?.updatedAt, record?.lastProgressAt, record?.startedAt, lastEventAt];
  let latest = null;
  for (const candidate of candidates) {
    const at = iso(candidate);
    if (at && (!latest || Date.parse(at) > Date.parse(latest))) latest = at;
  }
  return latest;
}

function missionClassification(mission, atMs, limits, lastEventAt) {
  const record = mission?.record || mission || {};
  const status = String(mission?.status || record?.status || "").toLowerCase();
  const tasks = Array.isArray(record?.tasks) ? record.tasks : [];
  const taskStates = tasks.map(task => String(task?.status || "").toLowerCase());
  const pendingAssignment = tasks.filter(task => task?.assignmentReleasePending?.assignmentId);
  const pendingLease = tasks.filter(task => task?.leaseReleasePending?.leaseId);
  const progressAt = missionProgress({ ...record, updatedAt: mission?.updatedAt || record?.updatedAt }, lastEventAt);
  const ageMs = progressAt ? Math.max(0, atMs - Date.parse(progressAt)) : null;
  const evidence = {
    missionId: mission?.id || record?.id || null,
    status: status || null,
    progressAt,
    ageMs,
    tasks: tasks.length,
    taskStates: taskStates.slice(0, 20),
    pendingAssignmentReleases: pendingAssignment.length,
    pendingLeaseReleases: pendingLease.length
  };
  if (status === "completed" || status === "rejected") return { state: "healthy", reason: "terminal_mission", evidence };
  if (status === "failed" || status === "verification_failed") return { state: "failed", reason: "mission_failed", evidence };
  if (status === "blocked" || status === "approval_required") return { state: "blocked", reason: "owner_or_dependency_required", evidence };
  if (pendingAssignment.length || pendingLease.length) return { state: "blocked", reason: "release_reconciliation_pending", evidence };
  if (taskStates.includes("failed")) return { state: "failed", reason: "mission_task_failed", evidence };
  if (taskStates.includes("blocked")) return { state: "blocked", reason: "mission_task_blocked", evidence };
  if (ageMs !== null && ageMs > limits.missionStallMs) return { state: "stalled", reason: "no_progress_within_threshold", evidence };
  if (["running", "planned", "pending", "intake"].includes(status)) {
    return { state: ageMs === null ? "unknown" : "healthy", reason: ageMs === null ? "no_progress_observation" : "progressing", evidence };
  }
  return { state: "unknown", reason: "mission_status_unrecognized", evidence };
}

/**
 * Durable reader. `query(sql, params)` must be the row-returning query used by the other D1
 * repositories. Tests use `node:sqlite` through the same contract.
 */
export function createOperationalSignalReader({
  query = null,
  now = () => new Date().toISOString(),
  limits = {}
} = {}) {
  const bounds = { ...OPERATIONAL_LIMITS, ...limits };
  const canQuery = typeof query === "function";

  async function safeQuery(sql, params = []) {
    if (!canQuery) return { ok: false, code: "operational_query_unavailable", rows: [] };
    try {
      return { ok: true, rows: rowsOf(await query(sql, params)), code: null };
    } catch (error) {
      return { ok: false, code: "operational_query_failed", error: clean(error?.message, 160), rows: [] };
    }
  }

  async function readMissions(observedAt) {
    const source = "habitat_ax_missions+habitat_ax_mission_events";
    const result = await safeQuery(
      "SELECT m.id, m.status, m.updated_at, m.record_json, " +
        "(SELECT e.at FROM habitat_ax_mission_events e WHERE e.mission_id = m.id ORDER BY e.seq DESC LIMIT 1) AS last_event_at, " +
        "(SELECT e.type FROM habitat_ax_mission_events e WHERE e.mission_id = m.id ORDER BY e.seq DESC LIMIT 1) AS last_event_type " +
        "FROM habitat_ax_missions m ORDER BY m.updated_at DESC LIMIT ?",
      [bounded(bounds.missionLimit, OPERATIONAL_LIMITS.missionLimit, 100)]
    );
    if (!result.ok) {
      return {
        state: entry("unavailable", source, observedAt, { code: result.code, error: result.error || null }),
        rows: [], signals: { enabled: null, checked: false, active: null, failed: null, blocked: null, stalled: null }
      };
    }
    const atMs = Date.parse(observedAt);
    const rows = result.rows.map(row => {
      const record = parse(row.record_json, null) || {};
      const mission = {
        id: row.id || record.id,
        status: row.status || record.status,
        updatedAt: row.updated_at || record.updatedAt || null,
        lastEventAt: row.last_event_at || null,
        lastEventType: row.last_event_type || null,
        record
      };
      mission.classification = missionClassification(mission, atMs, bounds, mission.lastEventAt);
      return mission;
    });
    const states = rows.map(row => row.classification.state);
    const active = rows.filter(row => ["running", "planned", "pending", "intake", "blocked", "approval_required"].includes(String(row.status).toLowerCase())).length;
    return {
      state: rows.length === 0 ? entry("unknown", source, observedAt, { total: 0 }, "no_mission_rows") : entry(worst(states), source, observedAt, { total: rows.length, active }),
      rows,
      signals: {
        enabled: true,
        checked: true,
        active,
        failed: rows.filter(row => row.classification.state === "failed").length,
        blocked: rows.filter(row => row.classification.state === "blocked").length,
        stalled: rows.filter(row => row.classification.state === "stalled").length
      }
    };
  }

  async function readLeases(observedAt) {
    const source = "habitat_ax_workforce_leases+habitat_ax_workforce_executions";
    const leaseLimit = bounded(bounds.leaseLimit, OPERATIONAL_LIMITS.leaseLimit, 200);
    const executionLimit = bounded(bounds.executionLimit, OPERATIONAL_LIMITS.executionLimit, 100);
    // Fetch one extra row as a bounded overflow probe. The extra row is never returned or acted on.
    const leasesResult = await safeQuery(
      "SELECT lease_id, task_id, mission_id, worker_id, state, attempt, acquired_at, renewed_at, expires_at " +
        "FROM habitat_ax_workforce_leases WHERE state IN ('active','uncertain') ORDER BY expires_at ASC LIMIT ?",
      [leaseLimit + 1]
    );
    if (!leasesResult.ok) {
      return {
        state: entry("unavailable", source, observedAt, { code: leasesResult.code, error: leasesResult.error || null, limit: leaseLimit }, "lease_query_unavailable"),
        rows: [], expired: [], uncertainLeases: [], executions: [],
        signals: { checked: false, available: false, state: "unavailable", active: null, expired: null, uncertain: null, executionQueryAvailable: null, truncated: null, inventoryComplete: null, limit: leaseLimit, executionTruncated: null, executionInventoryComplete: null, executionLimit }
      };
    }
    const leaseTruncated = leasesResult.rows.length > leaseLimit;
    const executionsResult = await safeQuery(
      "SELECT idempotency_key, mission_id, task_id, worker_id, lease_id, attempt, state, started_at, updated_at " +
        "FROM habitat_ax_workforce_executions WHERE state = 'uncertain' ORDER BY updated_at DESC LIMIT ?",
      [executionLimit + 1]
    );
    const executionTruncated = executionsResult.ok && executionsResult.rows.length > executionLimit;
    const atMs = Date.parse(observedAt);
    const rows = leasesResult.rows.slice(0, leaseLimit).map(row => ({
      leaseId: row.lease_id,
      taskId: row.task_id,
      missionId: row.mission_id,
      workerId: row.worker_id,
      state: row.state,
      attempt: number(row.attempt, 1),
      acquiredAt: row.acquired_at,
      renewedAt: row.renewed_at || null,
      expiresAt: row.expires_at,
      expired: row.state === "active" && iso(row.expires_at) !== null && Date.parse(row.expires_at) <= atMs
    }));
    const expired = rows.filter(row => row.expired);
    const uncertainLeases = rows.filter(row => row.state === "uncertain");
    const executions = executionsResult.ok ? executionsResult.rows.slice(0, executionLimit) : [];
    const uncertain = uncertainLeases.length + executions.length;
    // Uncertainty is an owner-attention condition, and an unreadable execution ledger removes our
    // ability to prove that no external operation is unsettled. Neither may collapse to healthy.
    let state = "healthy";
    let reason = "leases_current";
    if (!executionsResult.ok) {
      state = "unavailable";
      reason = "execution_query_unavailable";
    } else if (executionTruncated) {
      state = "unavailable";
      reason = "execution_inventory_truncated";
    } else if (uncertain > 0) {
      state = "blocked";
      reason = uncertainLeases.length ? "uncertain_lease" : "uncertain_execution";
    } else if (leaseTruncated) {
      state = "unavailable";
      reason = "lease_inventory_truncated";
    } else if (expired.length > 0) {
      state = "stalled";
      reason = "expired_lease_observed";
    }
    return {
      state: entry(state, source, observedAt, {
        active: rows.filter(row => row.state === "active").length,
        expired: expired.length,
        uncertainLeases: uncertainLeases.length,
        uncertainExecutions: executions.length,
        executionQuery: executionsResult.ok ? "ok" : executionsResult.code,
        executionTruncated,
        executionInventoryComplete: executionsResult.ok ? !executionTruncated : false,
        executionLimit,
        truncated: leaseTruncated,
        limit: leaseLimit
      }, reason),
      rows,
      expired,
      uncertainLeases,
      executions,
      signals: {
        checked: true,
        available: true,
        state,
        active: rows.filter(row => row.state === "active").length,
        expired: expired.length,
        uncertain,
        executionQueryAvailable: executionsResult.ok,
        truncated: leaseTruncated,
        inventoryComplete: !leaseTruncated,
        limit: leaseLimit,
        executionTruncated,
        executionInventoryComplete: executionsResult.ok ? !executionTruncated : false,
        executionLimit,
        uncertainExecutions: executions.length
      }
    };
  }

  async function readWorkers(observedAt) {
    const source = "habitat_ax_workforce_workers";
    const workerLimit = bounded(bounds.workerLimit, OPERATIONAL_LIMITS.workerLimit, 200);
    // One extra row detects a partial inventory without an unbounded scan.
    const result = await safeQuery(
      "SELECT worker_id, state, accepting, heartbeat_at, registered_at, record_json " +
        "FROM habitat_ax_workforce_workers ORDER BY heartbeat_at DESC LIMIT ?",
      [workerLimit + 1]
    );
    if (!result.ok) {
      return {
        state: entry("unavailable", source, observedAt, { code: result.code, error: result.error || null, limit: workerLimit }, "worker_query_unavailable"),
        rows: [],
        signals: { checked: false, available: false, total: null, truncated: null, inventoryComplete: null, limit: workerLimit }
      };
    }
    const workerTruncated = result.rows.length > workerLimit;
    const atMs = Date.parse(observedAt);
    const rows = result.rows.slice(0, workerLimit).map(row => {
      const state = String(row.state || "unknown").toLowerCase();
      const accepting = Number(row.accepting) !== 0;
      const heartbeatAt = iso(row.heartbeat_at);
      const ageMs = heartbeatAt ? Math.max(0, atMs - Date.parse(heartbeatAt)) : null;
      let classification = "healthy";
      let reason = "heartbeat_current";
      if (state === "deregistered") { classification = "unavailable"; reason = "deregistered"; }
      else if (state === "unavailable") { classification = "unavailable"; reason = "worker_unavailable"; }
      else if (state === "draining") { classification = "blocked"; reason = "worker_draining"; }
      else if (state === "stalled") { classification = "stalled"; reason = "worker_stalled"; }
      else if (!accepting) { classification = "blocked"; reason = "worker_not_accepting"; }
      else if (ageMs === null) { classification = "unknown"; reason = "no_heartbeat_observation"; }
      else if (ageMs > bounds.workerStaleMs) { classification = "stalled"; reason = "heartbeat_stale"; }
      return {
        workerId: row.worker_id,
        state,
        accepting,
        heartbeatAt,
        heartbeatAgeMs: ageMs,
        classification: entry(classification, source, observedAt, { workerId: row.worker_id, state, accepting, heartbeatAt, heartbeatAgeMs: ageMs }, reason)
      };
    });
    const states = rows.map(row => row.classification.state);
    return {
      state: rows.length === 0
        ? entry("unknown", source, observedAt, { total: 0, truncated: false, limit: workerLimit }, "no_worker_rows")
        : workerTruncated
          ? entry("unavailable", source, observedAt, { total: rows.length, accepting: rows.filter(row => row.accepting).length, truncated: true, limit: workerLimit }, "worker_inventory_truncated")
          : entry(worst(states), source, observedAt, { total: rows.length, accepting: rows.filter(row => row.accepting).length, truncated: false, limit: workerLimit }),
      rows,
      signals: {
        checked: true,
        available: true,
        total: rows.length,
        truncated: workerTruncated,
        inventoryComplete: !workerTruncated,
        limit: workerLimit
      }
    };
  }

  async function readApprovals(observedAt) {
    const source = "habitat_ax_access_requests";
    const result = await safeQuery(
      "SELECT COUNT(*) AS pending, MIN(updated_at) AS oldest_at FROM habitat_ax_access_requests WHERE status = 'pending' LIMIT 1"
    );
    if (!result.ok) {
      return {
        state: entry("unavailable", source, observedAt, { code: result.code, error: result.error || null }),
        pending: null, oldestAt: null,
        signals: { checked: false, pending: null, oldestAt: null }
      };
    }
    const row = result.rows[0] || {};
    const pending = number(row.pending, 0);
    return {
      state: entry(pending > 0 ? "blocked" : "healthy", source, observedAt, { pending, oldestAt: row.oldest_at || null }, pending > 0 ? "owner_approval_pending" : "no_pending_approvals"),
      pending,
      oldestAt: row.oldest_at || null,
      signals: { checked: true, pending, oldestAt: row.oldest_at || null }
    };
  }

  async function readScheduler(observedAt) {
    const source = "habitat_ax_tick_runs+habitat_ax_scheduler_state";
    const runResult = await safeQuery(
      "SELECT run_id, lane, owner, started_at, finished_at, outcome, stage, code, detail " +
        "FROM habitat_ax_tick_runs WHERE lane = 'nexus_tick' ORDER BY started_at DESC LIMIT 1"
    );
    const policyResult = await safeQuery(
      "SELECT enabled, interval_ms, consecutive_failures, lock_owner, lock_expires_at FROM habitat_ax_scheduler_state WHERE id = 'global' LIMIT 1"
    );
    if (!runResult.ok) {
      return {
        state: entry("unavailable", source, observedAt, { code: runResult.code, error: runResult.error || null }),
        lastRun: null,
        signals: { enabled: policyResult.ok ? Number(policyResult.rows[0]?.enabled) === 1 : null, fresh: null, lastRunAt: null, missedTicks: null }
      };
    }
    const run = runResult.rows[0] || null;
    const policy = policyResult.ok ? policyResult.rows[0] : null;
    const enabled = policy ? Number(policy.enabled) === 1 : null;
    const intervalMs = number(policy?.interval_ms, 300_000);
    const atMs = Date.parse(observedAt);
    const startedAt = iso(run?.started_at);
    const ageMs = startedAt ? Math.max(0, atMs - Date.parse(startedAt)) : null;
    const missedTicks = enabled === true && ageMs !== null ? Math.max(0, Math.floor(ageMs / intervalMs) - 1) : null;
    const fresh = enabled === true && ageMs !== null && ageMs <= intervalMs * 2.5 && run?.outcome === "ok";
    let classification = "unknown";
    let reason = "no_tick_observation";
    if (!policy) { classification = "unknown"; reason = "scheduler_policy_unavailable"; }
    else if (enabled !== true) { classification = "unknown"; reason = "scheduler_disabled"; }
    else if (!run) { classification = "unknown"; reason = "scheduler_never_ran"; }
    else if (run.outcome === "failed") { classification = "failed"; reason = "last_tick_failed"; }
    else if (run.outcome === "interrupted") { classification = "stalled"; reason = "last_tick_interrupted"; }
    else if (fresh) { classification = "healthy"; reason = "tick_fresh"; }
    else { classification = "stalled"; reason = "tick_stale"; }
    return {
      state: entry(classification, source, observedAt, {
        runId: run?.run_id || null,
        outcome: run?.outcome || null,
        code: run?.code || null,
        startedAt,
        ageMs,
        enabled,
        intervalMs,
        missedTicks
      }, reason),
      lastRun: run,
      signals: {
        enabled: enabled === true,
        checked: policy !== null,
        fresh,
        lastRunAt: startedAt,
        missedTicks,
        state: run?.outcome || null,
        consecutiveFailures: number(policy?.consecutive_failures, 0)
      }
    };
  }

  async function readBridge(observedAt) {
    const source = "habitat_paired_devices";
    const result = await safeQuery(
      "SELECT COUNT(*) AS paired, MAX(last_seen_at) AS last_seen_at FROM habitat_paired_devices WHERE revoked_at IS NULL LIMIT 1"
    );
    if (!result.ok) {
      return {
        state: entry("unavailable", source, observedAt, { code: result.code, error: result.error || null }),
        signals: { paired: null, recentlySeen: null, lastSeenAt: null }
      };
    }
    const row = result.rows[0] || {};
    const paired = number(row.paired, 0);
    const lastSeenAt = iso(row.last_seen_at);
    const ageMs = lastSeenAt ? Math.max(0, Date.parse(observedAt) - Date.parse(lastSeenAt)) : null;
    let classification = "unknown";
    let reason = "no_paired_device";
    if (paired > 0 && ageMs === null) { classification = "unknown"; reason = "no_device_presence_observation"; }
    else if (paired > 0 && ageMs > bounds.deviceStaleMs) { classification = "stalled"; reason = "device_presence_stale"; }
    else if (paired > 0) { classification = "healthy"; reason = "device_recently_seen"; }
    return {
      state: entry(classification, source, observedAt, { paired, lastSeenAt, ageMs }, reason),
      signals: { paired, recentlySeen: ageMs !== null && ageMs <= bounds.deviceStaleMs, lastSeenAt }
    };
  }

  async function collect() {
    const observedAt = iso(now()) || new Date().toISOString();
    const [missions, leases, workers, approvals, scheduler, bridge] = await Promise.all([
      readMissions(observedAt),
      readLeases(observedAt),
      readWorkers(observedAt),
      readApprovals(observedAt),
      readScheduler(observedAt),
      readBridge(observedAt)
    ]);

    const pendingAssignmentReleases = [];
    const pendingLeaseReleases = [];
    for (const mission of missions.rows) {
      for (const task of Array.isArray(mission.record?.tasks) ? mission.record.tasks : []) {
        if (task?.assignmentReleasePending?.assignmentId) {
          pendingAssignmentReleases.push({ missionId: mission.id, taskId: task.id, ...task.assignmentReleasePending });
        }
        if (task?.leaseReleasePending?.leaseId) {
          pendingLeaseReleases.push({ missionId: mission.id, taskId: task.id, ...task.leaseReleasePending });
        }
      }
    }

    return {
      ok: true,
      observedAt,
      source: "durable-store",
      missions,
      leases,
      workers,
      approvals,
      scheduler,
      bridge,
      pendingAssignmentReleases: pendingAssignmentReleases.slice(0, bounds.eventLimit),
      pendingLeaseReleases: pendingLeaseReleases.slice(0, bounds.eventLimit),
      signals: {
        missions: missions.signals,
        leases: leases.signals,
        scheduler: scheduler.signals,
        android: bridge.signals,
        approvals: approvals.signals
      },
      meta: {
        missions: { observedAt, source: missions.state.source, state: missions.state.state },
        leases: { observedAt, source: leases.state.source, state: leases.state.state },
        workers: { observedAt, source: workers.state.source, state: workers.state.state },
        approvals: { observedAt, source: approvals.state.source, state: approvals.state.state },
        scheduler: { observedAt, source: scheduler.state.source, state: scheduler.state.state },
        android_bridge: { observedAt, source: bridge.state.source, state: bridge.state.state }
      }
    };
  }

  return Object.freeze({
    collect,
    limits: bounds,
    available: canQuery
  });
}

/**
 * Safe expired-lease recovery. The only write is a conditional transition of an *expired* active
 * lease owned by the worker recorded on the observed row. It cannot release a live lease, a lease
 * whose owner changed, or another worker's lease. The outcome is then read back from storage.
 */
export function createDurableLeaseRecovery({ query, now = () => new Date().toISOString() } = {}) {
  if (typeof query !== "function") {
    return Object.freeze({
      available: false,
      async releaseExpired() { return { ok: false, verified: false, code: "lease_recovery_unavailable" }; }
    });
  }
  async function readLease(leaseId) {
    const rows = rowsOf(await query(
      "SELECT lease_id, task_id, mission_id, worker_id, state, expires_at, released_at FROM habitat_ax_workforce_leases WHERE lease_id = ? LIMIT 1",
      [String(leaseId)]
    ));
    return rows[0] || null;
  }
  return Object.freeze({
    available: true,
    async releaseExpired({ leaseId, workerId, expectedExpiresAt = null } = {}) {
      if (!leaseId || !workerId) return { ok: false, verified: false, code: "lease_target_invalid" };
      const at = now();
      const rows = rowsOf(await query(
        "UPDATE habitat_ax_workforce_leases SET state = 'expired', released_at = ?, reason = 'supervisor_expired_lease' " +
          "WHERE lease_id = ? AND worker_id = ? AND state = 'active' AND expires_at <= ? RETURNING lease_id",
        [at, String(leaseId), String(workerId), at]
      ));
      const current = await readLease(leaseId);
      const verified = Boolean(current && current.state !== "active");
      if (!rows.length) {
        return {
          ok: false,
          verified,
          code: current && current.state !== "active" ? "lease_already_closed" : "lease_not_expired_or_not_owned",
          lease: current
        };
      }
      return { ok: true, verified, code: verified ? null : "lease_verification_failed", lease: current };
    },
    async verify({ leaseId } = {}) {
      if (!leaseId) return { ok: false, verified: false, code: "lease_target_invalid" };
      const current = await readLease(leaseId);
      return { ok: Boolean(current), verified: Boolean(current && current.state !== "active"), lease: current };
    }
  });
}
