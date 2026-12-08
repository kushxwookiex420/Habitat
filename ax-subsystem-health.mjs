/**
 * Subsystem health evaluation for the autonomous supervisor.
 *
 * Why this exists: the supervisor previously had findings (a list of things that looked wrong) but
 * no vocabulary for "how is this subsystem doing". A finding that was never evaluated looked the
 * same as a healthy one, which is how a status page ends up claiming everything is fine while the
 * worker is dead. Every subsystem therefore gets an explicit state, and the states are ordered so
 * the worst one wins.
 *
 * The rules that matter more than any single check:
 *   - UNKNOWN is never reported as HEALTHY. A block that was not observed is UNKNOWN, because a
 *     missing observation is not evidence of health.
 *   - Precedence is UNAVAILABLE > REQUIRES_OWNER_ACTION > DEGRADED > UNKNOWN > HEALTHY.
 *   - Missing schema is UNAVAILABLE, never DEGRADED: execution against a partial schema is unsafe,
 *     not slow.
 *   - An emergency stop raises every subsystem that would perform work to REQUIRES_OWNER_ACTION,
 *     but never hides a higher-severity UNAVAILABLE behind it.
 *
 * Pure by construction: no I/O, no timers, no randomness. `options.now` makes the age comparisons
 * deterministic in tests.
 */

export const HEALTH_STATES = Object.freeze([
  "HEALTHY",
  "DEGRADED",
  "UNAVAILABLE",
  "UNKNOWN",
  "REQUIRES_OWNER_ACTION"
]);

export const SUBSYSTEMS = Object.freeze([
  "api",
  "database",
  "schema",
  "gateway",
  "nexus_worker",
  "task_queue",
  "heartbeat",
  "leases",
  "missions",
  "scheduler",
  "android_bridge",
  "integration",
  "approvals"
]);

const LABELS = Object.freeze({
  api: "Habitat API",
  database: "Database",
  schema: "Database schema",
  gateway: "AX gateway",
  nexus_worker: "Nexus worker",
  task_queue: "Task queue",
  heartbeat: "Heartbeat",
  leases: "Worker leases",
  missions: "Missions",
  scheduler: "Scheduler",
  android_bridge: "Android bridge",
  integration: "Integration channels",
  approvals: "Owner approvals"
});

/** Higher rank is worse. This single table is the precedence rule, used in one place. */
const RANK = Object.freeze({
  HEALTHY: 0,
  UNKNOWN: 1,
  DEGRADED: 2,
  REQUIRES_OWNER_ACTION: 3,
  UNAVAILABLE: 4
});

/** Subsystems that would perform work, and are therefore stopped by an emergency stop. */
const WORK_SUBSYSTEMS = Object.freeze(["nexus_worker", "task_queue", "leases", "missions", "scheduler"]);

const DEFAULTS = Object.freeze({
  apiSlowMs: 5000,
  heartbeatStaleMs: 180000,
  queueMax: 50,
  queueAgeMs: 3600000,
  androidOwnerAction: false
});

function nowMsOf(now) {
  if (typeof now === "number" && Number.isFinite(now)) return now;
  if (typeof now === "string") {
    const parsed = Date.parse(now);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function atOf(now) {
  return new Date(nowMsOf(now)).toISOString();
}

function ageOf(iso, nowMs) {
  const parsed = Date.parse(String(iso || ""));
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, nowMs - parsed);
}

function entry(id, state, reason, evidence = {}, threshold = null) {
  if (!HEALTH_STATES.includes(state)) throw new Error("unknown health state: " + state);
  if (typeof reason !== "string" || !reason) throw new Error("a health entry needs a reason: " + id);
  return { id, label: LABELS[id], state, reason, evidence, threshold };
}

function unknown(id, reason = "not_checked", evidence = {}, threshold = null) {
  return entry(id, "UNKNOWN", reason, evidence, threshold);
}

/** `options` is merged with the defaults so a caller can tune one threshold without restating all. */
function settings(options = {}) {
  const merged = {};
  for (const key of Object.keys(DEFAULTS)) {
    merged[key] = options[key] === undefined ? DEFAULTS[key] : options[key];
  }
  return merged;
}

function evaluateApi(signals, config, nowMs) {
  const block = signals.api;
  if (!block) return unknown("api");
  if (block.checked === false) return unknown("api", "not_checked", { checked: false });
  if (block.reachable === false) {
    return entry("api", "UNAVAILABLE", "unreachable", {
      httpStatus: block.httpStatus ?? null,
      latencyMs: block.latencyMs ?? null
    });
  }
  if (block.reachable !== true) return unknown("api", "no_reachability_observation", { checked: block.checked ?? null });
  const latency = Number(block.latencyMs);
  const evidence = { httpStatus: block.httpStatus ?? null, latencyMs: Number.isFinite(latency) ? latency : null };
  if (Number.isFinite(latency) && latency > config.apiSlowMs) {
    return entry("api", "DEGRADED", "slow_response", evidence, { apiSlowMs: config.apiSlowMs });
  }
  return entry("api", "HEALTHY", "reachable", evidence, { apiSlowMs: config.apiSlowMs });
}

function evaluateDatabase(signals) {
  const block = signals.database;
  if (!block) return unknown("database");
  if (block.configured === false) {
    return entry("database", "UNAVAILABLE", "not_configured", { configured: false });
  }
  if (block.ready === false) {
    return entry("database", "UNAVAILABLE", "not_ready", { configured: block.configured ?? null, error: block.error || null });
  }
  if (block.ready === true) {
    return entry("database", "HEALTHY", "ready", { configured: block.configured ?? null, ready: true });
  }
  return unknown("database", "no_readiness_observation", { configured: block.configured ?? null });
}

function evaluateSchema(signals) {
  const block = signals.schema;
  if (!block || block.checked !== true) return unknown("schema", "not_checked", { checked: block?.checked ?? null });
  if (!Array.isArray(block.missing)) {
    return unknown("schema", "no_schema_observation", { checked: true, required: block.required ?? null });
  }
  if (block.missing.length > 0) {
    // Missing schema means execution is unsafe. It is never reported as merely degraded.
    return entry("schema", "UNAVAILABLE", "schema_incomplete", {
      missingCount: block.missing.length,
      missing: block.missing.slice(0, 10),
      required: block.required ?? null
    });
  }
  return entry("schema", "HEALTHY", "schema_complete", { missingCount: 0, required: block.required ?? null });
}

function evaluateGateway(signals) {
  const block = signals.gateway;
  if (!block) return unknown("gateway");
  if (block.enabled === false) {
    return entry("gateway", "DEGRADED", "disabled", { enabled: false, lastError: block.lastError || null });
  }
  if (block.enabled !== true) return unknown("gateway", "no_enablement_observation", { enabled: block.enabled ?? null });
  if (block.repository === false) {
    return entry("gateway", "UNAVAILABLE", "repository_unavailable", { enabled: true, repository: false, lastError: block.lastError || null });
  }
  if (block.repository !== true) return unknown("gateway", "no_repository_observation", { enabled: true });
  return entry("gateway", "HEALTHY", "enabled", { enabled: true, repository: true });
}

function evaluateNexusWorker(signals, config, nowMs) {
  const block = signals.nexus;
  if (!block) return unknown("nexus_worker");
  if (block.runtimeEnabled === false) {
    return entry("nexus_worker", "DEGRADED", "runtime_disabled", { runtimeEnabled: false, workerMounted: block.workerMounted ?? null });
  }
  if (block.runtimeEnabled !== true) return unknown("nexus_worker", "no_runtime_observation", { runtimeEnabled: block.runtimeEnabled ?? null });
  const live = Number(block.liveWorkers);
  if (Number.isFinite(live) && live === 0) {
    return entry("nexus_worker", "UNAVAILABLE", "no_live_worker", { runtimeEnabled: true, liveWorkers: 0, lastHeartbeatAt: block.lastHeartbeatAt || null });
  }
  const age = ageOf(block.lastHeartbeatAt, nowMs);
  if (age === null) {
    return unknown("nexus_worker", "no_heartbeat_observation", { runtimeEnabled: true, liveWorkers: Number.isFinite(live) ? live : null });
  }
  if (age > config.heartbeatStaleMs) {
    return entry("nexus_worker", "DEGRADED", "heartbeat_stale", { ageMs: age, lastHeartbeatAt: block.lastHeartbeatAt }, { heartbeatStaleMs: config.heartbeatStaleMs });
  }
  return entry("nexus_worker", "HEALTHY", "worker_live", { ageMs: age, liveWorkers: Number.isFinite(live) ? live : null }, { heartbeatStaleMs: config.heartbeatStaleMs });
}

function evaluateTaskQueue(signals, config, nowMs) {
  const block = signals.queue;
  if (!block) return unknown("task_queue");
  const observed = block.queued !== undefined || block.stalled !== undefined || block.oldestQueuedAt !== undefined || block.total !== undefined;
  if (!observed) return unknown("task_queue", "no_queue_observation", {});
  const evidence = { total: block.total ?? null, queued: block.queued ?? null, stalled: block.stalled ?? null };
  if (Number(block.stalled) > 0) {
    return entry("task_queue", "DEGRADED", "stalled_tasks", evidence, { stalledMax: 0 });
  }
  if (Number(block.queued) > config.queueMax) {
    return entry("task_queue", "DEGRADED", "queue_saturated", evidence, { queueMax: config.queueMax });
  }
  const age = ageOf(block.oldestQueuedAt, nowMs);
  if (age !== null && age > config.queueAgeMs) {
    return entry("task_queue", "DEGRADED", "queue_aged", { ...evidence, oldestAgeMs: age }, { queueAgeMs: config.queueAgeMs });
  }
  return entry("task_queue", "HEALTHY", "queue_clear", evidence, { queueMax: config.queueMax, queueAgeMs: config.queueAgeMs });
}

function evaluateHeartbeat(signals, config) {
  const block = signals.heartbeat;
  if (!block) return unknown("heartbeat");
  if (block.configured === false) return unknown("heartbeat", "not_configured", { configured: false });
  const age = Number(block.ageMs);
  if (!Number.isFinite(age)) return unknown("heartbeat", "no_age_observation", { configured: block.configured ?? null });
  const evidence = { ageMs: age, lastBeatAt: block.lastBeatAt || null };
  if (age > config.heartbeatStaleMs) {
    return entry("heartbeat", "DEGRADED", "stale", evidence, { heartbeatStaleMs: config.heartbeatStaleMs });
  }
  return entry("heartbeat", "HEALTHY", "beating", evidence, { heartbeatStaleMs: config.heartbeatStaleMs });
}

function validLeaseCount(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function evaluateLeases(signals) {
  const block = signals.leases;
  if (!block) return unknown("leases");
  if (block.checked !== true) {
    if (block.state === "unavailable") return entry("leases", "UNAVAILABLE", "lease_observation_unavailable", { checked: false });
    return unknown("leases", "not_checked", { checked: block.checked ?? null });
  }

  // Complete affirmative evidence is required. Missing/null/malformed counters are not zero, and a
  // healthy lease inventory cannot be inferred from a partial observation.
  if (!validLeaseCount(block.expired)) {
    return unknown("leases", "no_valid_expired_count", { checked: true, expired: block.expired ?? null });
  }
  if (!validLeaseCount(block.uncertain)) {
    return unknown("leases", "no_valid_uncertain_count", { checked: true, uncertain: block.uncertain ?? null });
  }
  const expired = block.expired;
  const uncertain = block.uncertain;
  if (uncertain > 0) {
    return entry("leases", "REQUIRES_OWNER_ACTION", "uncertain_outcome_requires_owner", {
      uncertain,
      expired,
      executionQueryAvailable: block.executionQueryAvailable ?? null,
      truncated: block.truncated ?? null
    }, { uncertainMax: 0 });
  }
  if (block.state === "unavailable") {
    return entry("leases", "UNAVAILABLE", "lease_observation_unavailable", {
      checked: true,
      executionQueryAvailable: block.executionQueryAvailable ?? null
    });
  }
  // The execution ledger is the only durable proof that no external operation is unsettled. If it
  // cannot be read, lease health is unknowable and must not be reported as healthy.
  if (block.executionQueryAvailable === false) {
    return entry("leases", "UNAVAILABLE", "execution_observation_unavailable", { checked: true });
  }
  if (block.executionQueryAvailable !== true) {
    return unknown("leases", "execution_observation_missing", { checked: true, executionQueryAvailable: block.executionQueryAvailable ?? null });
  }
  if (block.executionTruncated === true || block.executionInventoryComplete === false) {
    return entry("leases", "UNAVAILABLE", "execution_inventory_truncated", {
      expired, uncertain, executionTruncated: true, executionInventoryComplete: false
    });
  }
  // A complete execution inventory must be stated, not inferred from a missing truncation flag.
  // Without that affirmative evidence an unseen uncertain execution cannot be ruled out.
  if (block.executionInventoryComplete !== true) {
    return unknown("leases", "execution_inventory_completeness_missing", {
      checked: true, executionInventoryComplete: block.executionInventoryComplete ?? null
    });
  }
  if (block.truncated === true || block.inventoryComplete === false) {
    return entry("leases", "UNAVAILABLE", "lease_inventory_truncated", {
      expired, uncertain, truncated: true, inventoryComplete: false
    });
  }
  // The same rule applies to the lease inventory: only an explicit complete observation counts.
  if (block.inventoryComplete !== true) {
    return unknown("leases", "lease_inventory_completeness_missing", {
      checked: true, inventoryComplete: block.inventoryComplete ?? null
    });
  }
  if (expired > 0) {
    return entry("leases", "DEGRADED", "expired_leases", { expired }, { expiredMax: 0 });
  }
  return entry("leases", "HEALTHY", "no_expired_leases", {
    expired: 0, uncertain: 0, executionQueryAvailable: true,
    inventoryComplete: true, executionInventoryComplete: true
  }, { expiredMax: 0, uncertainMax: 0 });
}

function evaluateMissions(signals) {
  const block = signals.missions;
  if (!block) return unknown("missions");
  if (block.enabled === false) return entry("missions", "DEGRADED", "disabled", { enabled: false, active: block.active ?? null });
  if (block.enabled !== true) return unknown("missions", "no_enablement_observation", { enabled: block.enabled ?? null });
  const failed = Number(block.failed);
  const evidence = { enabled: true, active: block.active ?? null, failed: Number.isFinite(failed) ? failed : null };
  if (Number.isFinite(failed) && failed > 0) {
    return entry("missions", "DEGRADED", "failed_missions", evidence, { failedMax: 0 });
  }
  return entry("missions", "HEALTHY", "missions_clear", evidence, { failedMax: 0 });
}

function evaluateScheduler(signals) {
  const block = signals.scheduler;
  if (!block) return unknown("scheduler");
  if (block.enabled === false) return entry("scheduler", "DEGRADED", "disabled", { enabled: false, missedTicks: block.missedTicks ?? null });
  if (block.enabled !== true) return unknown("scheduler", "no_enablement_observation", { enabled: block.enabled ?? null });
  if (block.fresh === false) {
    return entry("scheduler", "DEGRADED", "stale", { enabled: true, fresh: false, lastRunAt: block.lastRunAt || null, missedTicks: block.missedTicks ?? null });
  }
  if (block.fresh !== true) return unknown("scheduler", "no_freshness_observation", { enabled: true, lastRunAt: block.lastRunAt || null });
  return entry("scheduler", "HEALTHY", "fresh", { enabled: true, fresh: true, lastRunAt: block.lastRunAt || null });
}

function evaluateAndroid(signals, config) {
  const block = signals.android;
  if (!block) return unknown("android_bridge");
  const paired = Number(block.paired);
  if (!Number.isFinite(paired)) return unknown("android_bridge", "no_pairing_observation", { paired: null });
  const evidence = { paired, recentlySeen: block.recentlySeen ?? null, lastSeenAt: block.lastSeenAt || null };
  if (paired === 0) {
    return entry("android_bridge", "DEGRADED", "not_paired", evidence, { pairedMin: 1 });
  }
  if (block.recentlySeen === false) {
    // A phone that is paired but silent is either asleep or broken. Only the owner can tell, and
    // only when the deployment says so; otherwise it is a degradation, not an emergency.
    const state = config.androidOwnerAction ? "REQUIRES_OWNER_ACTION" : "DEGRADED";
    return entry("android_bridge", state, "offline", evidence, { androidOwnerAction: config.androidOwnerAction });
  }
  if (block.recentlySeen !== true) return unknown("android_bridge", "no_presence_observation", evidence);
  return entry("android_bridge", "HEALTHY", "connected", evidence);
}

function evaluateIntegration(signals) {
  const block = signals.integration;
  if (!block) return unknown("integration");
  const channels = Array.isArray(block.channels) ? block.channels : null;
  const evidence = {
    mcpEventsEnabled: block.mcpEventsEnabled ?? null,
    channelCount: channels ? channels.length : null
  };
  if (block.mcpEventsEnabled === false && (!channels || channels.length === 0)) {
    return unknown("integration", "not_configured", evidence);
  }
  const unavailable = (channels || []).filter(channel => channel && channel.state === "unavailable");
  if (unavailable.length > 0) {
    return entry("integration", "DEGRADED", "channel_unavailable", {
      ...evidence,
      unavailable: unavailable.map(channel => channel.name || "unnamed").slice(0, 10)
    });
  }
  if (block.mcpEventsEnabled === true || (channels && channels.length > 0)) {
    return entry("integration", "HEALTHY", "channels_available", evidence);
  }
  return unknown("integration", "not_configured", evidence);
}

function evaluateApprovals(signals) {
  const block = signals.approvals;
  if (!block) return unknown("approvals");
  const pending = Number(block.pending);
  if (!Number.isFinite(pending)) return unknown("approvals", "no_approval_observation", { pending: null });
  if (pending > 0) {
    return entry("approvals", "REQUIRES_OWNER_ACTION", "approval_pending", { pending, oldestAt: block.oldestAt || null }, { pendingMax: 0 });
  }
  return entry("approvals", "HEALTHY", "no_pending_approvals", { pending: 0 }, { pendingMax: 0 });
}

/**
 * Evaluate every subsystem. The order of the returned array always matches SUBSYSTEMS, so a status
 * page has a stable layout and a diff between two cycles is meaningful.
 */
export function evaluateSubsystemHealth(signals = {}, options = {}) {
  const config = settings(options);
  const nowMs = nowMsOf(options.now);
  const source = signals && typeof signals === "object" ? signals : {};

  const entries = [
    evaluateApi(source, config, nowMs),
    evaluateDatabase(source),
    evaluateSchema(source),
    evaluateGateway(source),
    evaluateNexusWorker(source, config, nowMs),
    evaluateTaskQueue(source, config, nowMs),
    evaluateHeartbeat(source, config),
    evaluateLeases(source),
    evaluateMissions(source),
    evaluateScheduler(source),
    evaluateAndroid(source, config),
    evaluateIntegration(source),
    evaluateApprovals(source)
  ];

  // An emergency stop stops work. It does not erase a more severe availability failure, and it
  // never lets a subsystem that would do work look healthy while execution is halted.
  const stopped = source.controls && source.controls.state === "stopped";
  const applied = entries.map(item => {
    if (!stopped || !WORK_SUBSYSTEMS.includes(item.id)) return item;
    if (RANK[item.state] >= RANK.REQUIRES_OWNER_ACTION) return item;
    return { ...item, state: "REQUIRES_OWNER_ACTION", reason: "emergency_stop", evidence: { ...item.evidence, controls: "stopped" } };
  });

  let overall = "HEALTHY";
  for (const item of applied) {
    if (RANK[item.state] > RANK[overall]) overall = item.state;
  }

  return {
    at: atOf(options.now),
    overall,
    ownerActionRequired: applied.some(item => item.state === "REQUIRES_OWNER_ACTION"),
    subsystems: applied
  };
}

/** Convenience for callers that only need the worst state of a subset. */
export function worstState(states = []) {
  let worst = "HEALTHY";
  for (const state of states) {
    if (!HEALTH_STATES.includes(state)) continue;
    if (RANK[state] > RANK[worst]) worst = state;
  }
  return worst;
}
