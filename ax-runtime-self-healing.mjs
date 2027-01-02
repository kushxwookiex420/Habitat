/**
 * Mission 073 — connect the self-healing engine to the Habitat runtime.
 *
 * The runtime already has one status collector, one durable incident store and one append-only
 * security audit log. This module is the adapter between them:
 *   - runtime status -> real subsystem observations (source and timestamp on every observation)
 *   - incidents -> evidence-based diagnoses -> deterministic repair proposals
 *   - one real low-risk repair path using the existing read-only D1 diagnostics probe
 *   - the existing security audit log as the self-healing audit sink
 *
 * It does not collect its own second copy of subsystem health and it does not own a timer. A scan
 * runs from the existing authenticated recovery scan route or an explicit runtime call.
 */

import { createSelfHealingService } from "./ax-self-healing.mjs";

export const RUNTIME_SELF_HEALING_SUBSYSTEMS = Object.freeze([
  "api",
  "database",
  "scheduler",
  "recovery",
  "nexus_worker",
  "missions",
  "task_queue",
  "workforce",
  "device_bridge",
  "provider_gateway",
  "integration"
]);

const SUBSYSTEM_OPERATION = Object.freeze({
  api: "system_status",
  database: "storage_readiness",
  scheduler: "bounded_tick",
  recovery: "recovery_tick",
  nexus_worker: "worker_readiness",
  missions: "mission_runtime",
  task_queue: "task_queue_read",
  workforce: "workforce_status",
  device_bridge: "device_checkin",
  provider_gateway: "provider_gateway_status",
  integration: "integration_gateway_status"
});

function clean(value, max = 240) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, " ").trim();
  return text ? text.slice(0, max) : null;
}

function safeRef(value, max = 200) {
  const text = clean(value, max);
  if (!text) return null;
  return text
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{12,}/g, "[redacted]");
}

function timestampOf(status) {
  const at = Date.parse(String(status?.generatedAt || ""));
  return Number.isFinite(at) ? new Date(at).toISOString() : new Date().toISOString();
}

function makeRefs(generatedAt, key, pairs) {
  const refs = ["source:/system/status#" + key, "status:" + generatedAt + ":observed=" + key];
  for (const [name, value] of pairs) {
    if (value === null || value === undefined || value === "") continue;
    const ref = safeRef("status:" + generatedAt + ":" + key + "." + name + "=" + String(value));
    if (ref) refs.push(ref);
  }
  return [...new Set(refs)];
}

function baseObservation(subsystem, key, status, extra = {}) {
  const generatedAt = timestampOf(status);
  return {
    subsystem,
    operation: SUBSYSTEM_OPERATION[subsystem] || "runtime_observation",
    observedAt: generatedAt,
    source: "/system/status#" + key,
    evidenceRefs: makeRefs(generatedAt, key, extra.refs || []),
    ...(extra.evidence ? { evidence: extra.evidence } : {}),
    ...(extra.state ? { state: extra.state } : {}),
    ...(extra.observed === false ? { observed: false } : {}),
    ...(extra.failure ? { failure: extra.failure } : {}),
    ...(extra.detail ? { detail: extra.detail } : {}),
    ...(extra.title ? { title: extra.title } : {}),
    ...(extra.severity ? { severity: extra.severity } : {}),
    ...(extra.healthyStep === true ? { healthy: true } : {})
  };
}

/**
 * Translate the existing `/system/status` document into observations for the self-healing engine.
 * Every value is copied from the status payload. A missing or stale section is UNKNOWN; an
 * intentionally disabled or unconfigured section is NOT_CONFIGURED; neither can become HEALTHY.
 */
export function runtimeObservationsFromStatus(status = {}) {
  const body = status && typeof status === "object" ? status : {};
  const components = body.components && typeof body.components === "object" ? body.components : {};
  const generatedAt = timestampOf(body);
  const observations = [];

  // 1. API and backend.
  {
    const backend = components.backend || null;
    const api = components.api || null;
    const backendState = clean(backend?.state, 40);
    const apiState = clean(api?.state, 40);
    const refs = [["backend.state", backendState], ["api.state", apiState], ["commit", body.commit], ["generatedAt", body.generatedAt]];
    if (!backend && !api) {
      observations.push(baseObservation("api", "api", body, { refs, observed: false }));
    } else if (backendState === "healthy" && apiState === "healthy") {
      observations.push(baseObservation("api", "api", body, {
        refs,
        state: "HEALTHY",
        evidence: { backend: backendState, api: apiState, routes: api?.routes || null }
      }));
    } else if (backendState === "healthy" && apiState === "partial") {
      observations.push(baseObservation("api", "api", body, {
        refs,
        state: "DEGRADED",
        failure: { code: "api_routes_partial", message: clean(api?.detail, 240) || "Some API routes are not mounted." },
        detail: clean(api?.detail, 240) || "Some API routes are not mounted."
      }));
    } else {
      observations.push(baseObservation("api", "api", body, {
        refs,
        state: "FAILED",
        failure: { code: "api_" + (backendState && backendState !== "healthy" ? backendState : apiState || "unavailable"), message: clean(backend?.detail || api?.detail, 240) || "API process did not report healthy." },
        detail: clean(backend?.detail || api?.detail, 240) || "API process did not report healthy."
      }));
    }
  }

  // 2. D1 storage.
  {
    const storage = components.storage || null;
    const state = clean(storage?.state, 40);
    const refs = [["storage.state", state], ["storage.durable", storage?.durable], ["storage.taskRepositoryReady", storage?.taskRepositoryReady], ["storage.adapter", storage?.adapter]];
    if (!storage) {
      observations.push(baseObservation("database", "storage", body, { refs, observed: false }));
    } else if (state === "ready" && storage.durable === true && storage.taskRepositoryReady === true) {
      observations.push(baseObservation("database", "storage", body, {
        refs,
        state: "HEALTHY",
        evidence: { state, durable: true, adapter: clean(storage.adapter, 40) }
      }));
    } else if (state === "not_configured" || state === "unconfigured") {
      observations.push(baseObservation("database", "storage", body, { refs, state: "NOT_CONFIGURED", evidence: { state } }));
    } else {
      observations.push(baseObservation("database", "storage", body, {
        refs,
        state: "FAILED",
        failure: { code: "dependency_unavailable", message: clean(storage.detail, 240) || "Durable D1 task storage is not ready." },
        detail: clean(storage.detail, 240) || "Durable D1 task storage is not ready."
      }));
    }
  }

  // 3. Scheduler.
  {
    const scheduler = components.scheduler || null;
    const state = clean(scheduler?.state, 40);
    const refs = [
      ["scheduler.state", state],
      ["scheduler.code", scheduler?.code],
      ["scheduler.lastTickOutcome", scheduler?.lastTickOutcome],
      ["scheduler.lastTickFinishedAt", scheduler?.lastTickFinishedAt],
      ["scheduler.lastRunDurationMs", scheduler?.lastRunDurationMs],
      ["scheduler.maxTickDurationMs", scheduler?.maxTickDurationMs],
      ["scheduler.missedTicks", scheduler?.missedTicks],
      ["scheduler.overrunBlocked", scheduler?.overrunBlocked],
      ["scheduler.acknowledgementRequired", scheduler?.acknowledgementRequired],
      ["scheduler.runtimeMounted", scheduler?.runtimeMounted],
      ["scheduler.fresh", scheduler?.fresh],
      ["scheduler.operational", scheduler?.operational]
    ];
    if (!scheduler) {
      observations.push(baseObservation("scheduler", "scheduler", body, { refs, observed: false }));
    } else if (state === "failed" || scheduler.failed === true) {
      observations.push(baseObservation("scheduler", "scheduler", body, {
        refs,
        state: "FAILED",
        failure: { code: clean(scheduler.code, 80) || "scheduler_failed", message: clean(scheduler.detail, 240) || "Scheduler is failed." },
        detail: clean(scheduler.detail, 240) || "Scheduler is failed."
      }));
    } else if (state === "not_configured" || state === "disabled" || scheduler.configured === false || scheduler.runtimeMounted === false && state !== "failed") {
      observations.push(baseObservation("scheduler", "scheduler", body, { refs, state: "NOT_CONFIGURED", evidence: { state, configured: scheduler.configured === true, runtimeMounted: scheduler.runtimeMounted === true } }));
    } else if (state === "degraded" || state === "paused" || state === "stopped" || state === "stale" || scheduler.stale === true) {
      observations.push(baseObservation("scheduler", "scheduler", body, {
        refs,
        state: "DEGRADED",
        failure: { code: clean(scheduler.code, 80) || "scheduler_" + (state || "stale"), message: clean(scheduler.detail, 240) || "Scheduler is " + (state || "stale") + "." },
        detail: clean(scheduler.detail, 240) || "Scheduler is " + (state || "stale") + "."
      }));
    } else if (state === "healthy" && scheduler.runtimeMounted === true && scheduler.operational === true && scheduler.fresh === true && scheduler.lastTickHealthy === true) {
      observations.push(baseObservation("scheduler", "scheduler", body, {
        refs,
        state: "HEALTHY",
        evidence: { state, lastTickOutcome: clean(scheduler.lastTickOutcome, 40), fresh: true, operational: true }
      }));
    } else if (state === "healthy") {
      observations.push(baseObservation("scheduler", "scheduler", body, {
        refs,
        state: "DEGRADED",
        failure: { code: "scheduler_health_unproven", message: clean(scheduler.detail, 240) || "Scheduler says healthy without current operational evidence." },
        detail: clean(scheduler.detail, 240) || "Scheduler says healthy without current operational evidence."
      }));
    } else {
      observations.push(baseObservation("scheduler", "scheduler", body, { refs, observed: false }));
    }
  }

  // 4. Recovery.
  {
    const recovery = components.recovery || null;
    const state = clean(recovery?.state, 40);
    const lastResult = clean(recovery?.lastResult, 40);
    const refs = [
      ["recovery.state", state],
      ["recovery.lastResult", lastResult],
      ["recovery.lastSuccessfulRunAt", recovery?.lastSuccessfulRunAt],
      ["recovery.lastRun.runId", recovery?.lastRun?.runId],
      ["recovery.lastRun.outcome", recovery?.lastRun?.outcome],
      ["recovery.lastRun.code", recovery?.lastRun?.code],
      ["recovery.lastRun.finishedAt", recovery?.lastRun?.finishedAt],
      ["recovery.mountedCount", recovery?.mountedCount]
    ];
    if (!recovery) {
      observations.push(baseObservation("recovery", "recovery", body, { refs, observed: false }));
    } else if ((state === "observed" || state === "healthy" || state === "ok") && lastResult !== "failed") {
      observations.push(baseObservation("recovery", "recovery", body, {
        refs,
        state: "HEALTHY",
        evidence: { state, lastResult, lastSuccessfulRunAt: recovery.lastSuccessfulRunAt || null, mountedCount: recovery.mountedCount ?? null }
      }));
    } else if (state === "degraded" || state === "stale" || state === "running") {
      observations.push(baseObservation("recovery", "recovery", body, {
        refs,
        state: "DEGRADED",
        failure: { code: clean(recovery?.lastRun?.code, 80) || clean(recovery?.lastFailure?.code, 80) || "recovery_" + (state || "degraded"), message: clean(recovery.detail, 240) || "Recovery is " + (state || "degraded") + "." },
        detail: clean(recovery.detail, 240) || "Recovery is " + (state || "degraded") + "."
      }));
    } else if (state === "failed" || state === "unavailable") {
      observations.push(baseObservation("recovery", "recovery", body, {
        refs,
        state: "FAILED",
        failure: { code: clean(recovery?.lastRun?.code, 80) || "recovery_failed", message: clean(recovery.detail, 240) || "Recovery failed." },
        detail: clean(recovery.detail, 240) || "Recovery failed."
      }));
    } else if (state === "not_mounted" || state === "not_configured") {
      observations.push(baseObservation("recovery", "recovery", body, { refs, state: "NOT_CONFIGURED", evidence: { state } }));
    } else {
      observations.push(baseObservation("recovery", "recovery", body, { refs, observed: false }));
    }
  }

  // 5. Nexus worker / executor.
  {
    const execution = components.workers?.execution || null;
    const state = clean(execution?.state, 40);
    const refs = [
      ["workers.execution.configured", execution?.configured],
      ["workers.execution.started", execution?.started],
      ["workers.execution.state", state],
      ["workers.execution.canExecute", execution?.canExecute],
      ["workers.execution.heartbeatVerified", execution?.heartbeatVerified],
      ["workers.execution.liveWorkers", execution?.liveWorkers]
    ];
    if (!execution) {
      observations.push(baseObservation("nexus_worker", "workers", body, { refs, observed: false }));
    } else if (execution.configured !== true) {
      observations.push(baseObservation("nexus_worker", "workers", body, { refs, state: "NOT_CONFIGURED", evidence: { state, configured: false } }));
    } else if (execution.started === true && execution.canExecute === true && execution.heartbeatVerified === true && state !== "failed") {
      observations.push(baseObservation("nexus_worker", "workers", body, {
        refs,
        state: "HEALTHY",
        evidence: { state, started: true, canExecute: true, heartbeatVerified: true, liveWorkers: execution.liveWorkers ?? null }
      }));
    } else {
      observations.push(baseObservation("nexus_worker", "workers", body, {
        refs,
        state: "DEGRADED",
        failure: { code: execution.started === true ? "nexus_worker_unverified" : "nexus_worker_not_started", message: clean(execution.detail, 240) || "Nexus worker is not executing verified work." },
        detail: clean(execution.detail, 240) || "Nexus worker is not executing verified work."
      }));
    }
  }

  // 6. Mission runtime.
  {
    const missions = components.missions || null;
    const state = clean(missions?.state, 40);
    const refs = [["missions.state", state], ["missions.enabled", missions?.enabled], ["missions.initialized", missions?.initialized], ["missions.running", missions?.running], ["missions.total", missions?.counts?.total]];
    if (!missions) {
      observations.push(baseObservation("missions", "missions", body, { refs, observed: false }));
    } else if (missions.enabled !== true && (state === "not_configured" || missions.initialized !== true)) {
      observations.push(baseObservation("missions", "missions", body, { refs, state: "NOT_CONFIGURED", evidence: { state, enabled: false, initialized: missions.initialized === true } }));
    } else if (state === "failed" || state === "unavailable" || missions.lastError) {
      observations.push(baseObservation("missions", "missions", body, {
        refs,
        state: "FAILED",
        failure: { code: "missions_" + (state || "failed"), message: clean(missions.lastError || missions.detail, 240) || "Mission runtime failed." },
        detail: clean(missions.lastError || missions.detail, 240) || "Mission runtime failed."
      }));
    } else if (missions.enabled === true && missions.initialized === true && state !== "failed" && state !== "unavailable") {
      observations.push(baseObservation("missions", "missions", body, {
        refs,
        state: "HEALTHY",
        evidence: { state, enabled: true, initialized: true, running: missions.running === true, total: missions.counts?.total ?? null }
      }));
    } else {
      observations.push(baseObservation("missions", "missions", body, { refs, state: "DEGRADED", failure: { code: "missions_unverified", message: clean(missions.detail, 240) || "Mission runtime is not initialized." }, detail: clean(missions.detail, 240) || "Mission runtime is not initialized." }));
    }
  }

  // 7. Task queue.
  {
    const tasks = components.tasks || null;
    const storage = components.storage || null;
    const refs = [["tasks.total", tasks?.total], ["tasks.queued", tasks?.queued], ["tasks.running", tasks?.running], ["tasks.failed", tasks?.failed], ["storage.taskRepositoryReady", storage?.taskRepositoryReady]];
    if (!tasks) {
      observations.push(baseObservation("task_queue", "tasks", body, { refs, observed: false }));
    } else if (storage && storage.taskRepositoryReady !== true) {
      // The queue is read through D1. When that dependency is not ready the queue state is
      // unobserved, not a second guessed failure of the same outage.
      observations.push(baseObservation("task_queue", "tasks", body, { refs, observed: false }));
    } else if (tasks.total !== undefined) {
      observations.push(baseObservation("task_queue", "tasks", body, {
        refs,
        state: "HEALTHY",
        evidence: { total: tasks.total ?? null, queued: tasks.queued ?? null, running: tasks.running ?? null, failed: tasks.failed ?? null, blocked: tasks.blocked ?? null }
      }));
    } else {
      observations.push(baseObservation("task_queue", "tasks", body, { refs, observed: false }));
    }
  }

  // 8. Workforce.
  {
    const workforce = components.workforce || null;
    const state = clean(workforce?.state, 40);
    const refs = [["workforce.state", state], ["workforce.enabled", workforce?.enabled], ["workforce.configured", workforce?.configured], ["workforce.initialized", workforce?.initialized], ["workforce.running", workforce?.running], ["workforce.verified", workforce?.verified], ["workforce.lastError", workforce?.lastError]];
    if (!workforce) {
      observations.push(baseObservation("workforce", "workforce", body, { refs, observed: false }));
    } else if (workforce.enabled !== true && (state === "not_configured" || workforce.configured !== true)) {
      observations.push(baseObservation("workforce", "workforce", body, { refs, state: "NOT_CONFIGURED", evidence: { state, enabled: false, configured: workforce.configured === true } }));
    } else if (workforce.lastError) {
      observations.push(baseObservation("workforce", "workforce", body, {
        refs,
        state: "FAILED",
        failure: { code: "workforce_failed", message: clean(workforce.lastError, 240) || "Workforce reported an error." },
        detail: clean(workforce.lastError, 240) || "Workforce reported an error."
      }));
    } else if (workforce.enabled === true && workforce.initialized === true && workforce.verified === true) {
      observations.push(baseObservation("workforce", "workforce", body, {
        refs,
        state: "HEALTHY",
        evidence: { state, enabled: true, initialized: true, verified: true, running: workforce.running === true }
      }));
    } else if (workforce.enabled === true && workforce.initialized === true) {
      observations.push(baseObservation("workforce", "workforce", body, {
        refs,
        state: "DEGRADED",
        failure: { code: "workforce_unverified", message: clean(workforce.detail, 240) || "Workforce is initialized but not verified." },
        detail: clean(workforce.detail, 240) || "Workforce is initialized but not verified."
      }));
    } else {
      observations.push(baseObservation("workforce", "workforce", body, { refs, observed: false }));
    }
  }

  // 9. Device bridge. A paired but stale phone is an unobserved bridge, not a failure and not health.
  {
    const device = components.device || null;
    const state = clean(device?.state, 40);
    const paired = Number(device?.paired || 0);
    const refs = [["device.state", state], ["device.paired", paired], ["device.recentlySeen", device?.recentlySeen], ["device.lastSeenAt", device?.lastSeenAt], ["device.lastSeenAgeSeconds", device?.lastSeenAgeSeconds]];
    if (!device) {
      observations.push(baseObservation("device_bridge", "device", body, { refs, observed: false }));
    } else if (state === "online" && device.recentlySeen === true && paired > 0) {
      observations.push(baseObservation("device_bridge", "device", body, {
        refs,
        state: "HEALTHY",
        evidence: { state, paired, recentlySeen: true, lastSeenAt: device.lastSeenAt || null }
      }));
    } else if (paired === 0 || state === "unpaired") {
      observations.push(baseObservation("device_bridge", "device", body, { refs, state: "NOT_CONFIGURED", evidence: { state, paired } }));
    } else {
      observations.push(baseObservation("device_bridge", "device", body, {
        refs,
        observed: false,
        evidence: { state: state || "unknown", paired, recentlySeen: device.recentlySeen === true, lastSeenAt: device.lastSeenAt || null }
      }));
    }
  }

  // 10. Provider gateway. Disabled execution or zero adapters is NOT_CONFIGURED, not FAILED.
  {
    const provider = components.providerGateway || null;
    const stage = clean(provider?.stage, 40);
    const durable = clean(provider?.durable, 40);
    const reasons = Array.isArray(provider?.reasons) ? provider.reasons.slice(0, 4).join(",") : null;
    const refs = [["providerGateway.ok", provider?.ok], ["providerGateway.stage", stage], ["providerGateway.durable", durable], ["providerGateway.executionEnabled", provider?.executionEnabled], ["providerGateway.reasons", reasons]];
    if (!provider || stage === "not_configured") {
      observations.push(baseObservation("provider_gateway", "providerGateway", body, { refs, state: "NOT_CONFIGURED", evidence: { stage: stage || "not_configured" } }));
    } else if (provider.ok === false || stage === "failed") {
      observations.push(baseObservation("provider_gateway", "providerGateway", body, {
        refs,
        state: "FAILED",
        failure: { code: "provider_gateway_failed", message: clean(reasons || "Provider gateway is not ready.", 240) || "Provider gateway is not ready." },
        detail: clean(reasons || "Provider gateway is not ready.", 240) || "Provider gateway is not ready."
      }));
    } else if (provider.executionEnabled !== true) {
      observations.push(baseObservation("provider_gateway", "providerGateway", body, { refs, state: "NOT_CONFIGURED", evidence: { stage, durable, executionEnabled: false, reasons } }));
    } else if (provider.ok === true && durable === "initialized") {
      observations.push(baseObservation("provider_gateway", "providerGateway", body, {
        refs,
        state: "HEALTHY",
        evidence: { stage, durable, executionEnabled: true }
      }));
    } else {
      observations.push(baseObservation("provider_gateway", "providerGateway", body, {
        refs,
        state: "DEGRADED",
        failure: { code: "provider_gateway_unverified", message: clean(reasons || "Provider gateway is not initialized.", 240) || "Provider gateway is not initialized." },
        detail: clean(reasons || "Provider gateway is not initialized.", 240) || "Provider gateway is not initialized."
      }));
    }
  }

  // 11. Business integrations. The gateway is the mounted integration surface; MCP Events is evidence.
  {
    const gateway = components.gateway || null;
    const mcp = components.mcpEvents || null;
    const state = clean(gateway?.state, 40);
    const refs = [["gateway.state", state], ["gateway.enabled", gateway?.enabled], ["gateway.repository", gateway?.repository], ["mcpEvents.state", mcp?.state], ["mcpEvents.configured", mcp?.configured]];
    if (!gateway) {
      observations.push(baseObservation("integration", "gateway", body, { refs, observed: false }));
    } else if (gateway.enabled === true && gateway.repository === true) {
      observations.push(baseObservation("integration", "gateway", body, {
        refs,
        state: "HEALTHY",
        evidence: { gateway: state, repository: true, mcpEvents: clean(mcp?.state, 40) }
      }));
    } else if (gateway.enabled === true && gateway.repository !== true) {
      observations.push(baseObservation("integration", "gateway", body, {
        refs,
        state: "FAILED",
        failure: { code: "integration_gateway_unconfigured", message: clean(gateway.detail, 240) || "Integration gateway is enabled but its storage is unavailable." },
        detail: clean(gateway.detail, 240) || "Integration gateway is enabled but its storage is unavailable."
      }));
    } else if (gateway.enabled !== true) {
      observations.push(baseObservation("integration", "gateway", body, { refs, state: "NOT_CONFIGURED", evidence: { gateway: state || "disabled", mcpEvents: clean(mcp?.state, 40) } }));
    } else {
      observations.push(baseObservation("integration", "gateway", body, { refs, observed: false }));
    }
  }

  return observations;
}

/**
 * Runtime coordinator. It owns one self-healing service around the existing incident service and
 * writes audit events through the existing security event log when that log is mounted.
 */
export function createRuntimeSelfHealing({
  incidents = null,
  securityEvents = null,
  diagnostics = null,
  statusProvider = null,
  now = () => new Date().toISOString(),
  log = console,
  policy = {}
} = {}) {
  if (!incidents || typeof incidents.record !== "function") {
    throw new Error("Runtime self-healing needs the existing incident service.");
  }

  const audit = securityEvents && typeof securityEvents.record === "function"
    ? async entry => {
        const failed = ["repair.failed", "repair.timeout", "repair.unverified", "repair.record_failed"].includes(entry.event);
        const outcome = entry.event === "repair.refused"
          ? "denied"
          : entry.event === "repair.started" || entry.event === "repair.verified"
            ? "allowed"
            : failed ? "failed" : "recorded";
        const severity = entry.code === "action_prohibited"
          ? "high"
          : entry.event === "repair.refused" || failed ? "medium" : "info";
        return securityEvents.record({
          category: "self_healing.action",
          severity,
          outcome,
          actor: entry.actor || "self-healing",
          correlationId: entry.incidentId || entry.proposalId || null,
          summary: [entry.event, entry.action || "none", entry.code || "ok"].join(" "),
          evidence: {
            at: entry.at,
            incidentId: entry.incidentId,
            proposalId: entry.proposalId,
            action: entry.action,
            authorization: entry.authorization,
            result: entry.result,
            code: entry.code,
            detail: entry.detail,
            evidenceRefs: entry.evidenceRefs || []
          }
        });
      }
    : null;

  const service = createSelfHealingService({
    incidents,
    audit,
    now,
    log,
    policy
  });

  // One real low-risk repair path: recheck the D1 dependency through the existing read-only
  // diagnostics probe. The action and its independent verifier perform two separate probes.
  if (typeof diagnostics === "function") {
    service.registerAction("recheck_dependency", {
      description: "Recheck the D1 dependency with the existing read-only diagnostics probe.",
      postcondition: "The D1 diagnostics probe reports database reachable on an independent second read.",
      timeoutMs: 8_000,
      maxAttempts: 2,
      containment: "Read-only database probe. No row is written or changed. Stop when the retry budget is exhausted.",
      estimatedCostUsd: 0,
      execute: async ({ proposal }) => {
        if (proposal?.subsystem !== "database") {
          return { ok: false, detail: "unsupported_dependency_target: recheck only supports the D1 database dependency" };
        }
        const report = await diagnostics();
        const status = report?.database?.status || "unknown";
        return {
          ok: status === "reachable",
          detail: "database diagnostics status=" + status,
          evidenceRefs: ["diagnostics:database:" + (report?.generatedAt || now())]
        };
      },
      verify: async ({ proposal }) => {
        if (proposal?.subsystem !== "database") {
          return { verified: false, detail: "unsupported_dependency_target" };
        }
        const report = await diagnostics();
        const status = report?.database?.status || "unknown";
        return {
          verified: status === "reachable",
          detail: "independent diagnostics status=" + status,
          evidenceRefs: ["diagnostics:database:" + (report?.generatedAt || now())]
        };
      }
    });
  }

  async function observeStatus(status, options = {}) {
    const observations = runtimeObservationsFromStatus(status);
    const results = [];
    for (const observation of observations) {
      const outcome = await service.observe({
        ...observation,
        ...(options.observedAt ? { observedAt: options.observedAt } : {})
      });
      results.push({
        subsystem: observation.subsystem,
        source: observation.source,
        observedAt: observation.observedAt,
        state: outcome.state || observation.state || "UNKNOWN",
        created: outcome.created === true,
        reopened: outcome.reopened === true,
        incidentId: outcome.incident?.id || null,
        diagnosis: outcome.diagnosis ? { category: outcome.diagnosis.category, observed: outcome.diagnosis.observed, reason: outcome.diagnosis.reason } : null
      });
    }
    return results;
  }

  async function view() {
    const [openListed, allListed] = await Promise.all([
      incidents.list({ status: "open", limit: 50 }),
      incidents.list({ status: null, limit: 50 })
    ]);
    const openIncidents = [];
    for (const incident of openListed.incidents || []) {
      const diagnosed = await service.diagnose(incident.id);
      openIncidents.push({
        ...incident,
        diagnosis: diagnosed.ok ? diagnosed.diagnosis : null,
        proposals: service.listProposals({ incidentId: incident.id }),
        attempts: Array.isArray(incident.recovery?.selfHealing?.attempts) ? incident.recovery.selfHealing.attempts.slice(-10) : []
      });
    }
    const history = (allListed.incidents || [])
      .filter(incident => incident.status !== "open")
      .map(incident => ({
        id: incident.id,
        kind: incident.kind,
        subsystem: incident.subsystem || null,
        title: incident.title,
        status: incident.status,
        resolvedAt: incident.resolvedAt || null,
        resolvedBy: incident.resolvedBy || null,
        regressionCount: Number(incident.regressionCount || 0),
        verification: incident.recovery?.verification || null,
        lastRecovery: incident.recovery ? {
          action: incident.recovery.action || null,
          resolvedAt: incident.recovery.resolvedAt || null,
          attempts: Array.isArray(incident.recovery.selfHealing?.attempts) ? incident.recovery.selfHealing.attempts.slice(-5) : []
        } : null
      }));
    const proposals = service.listProposals();
    const health = service.health();
    const blockers = [];
    for (const proposal of proposals) {
      if (proposal.requiresApproval && proposal.status === "proposed") {
        blockers.push({
          code: "owner_approval_required",
          incidentId: proposal.incidentId,
          proposalId: proposal.proposalId,
          action: proposal.intendedAction,
          message: "Owner approval is required for " + proposal.intendedAction + ". " + proposal.expectedResult.postcondition
        });
      } else if (proposal.status === "budget_exhausted") {
        blockers.push({
          code: "retry_budget_exhausted",
          incidentId: proposal.incidentId,
          proposalId: proposal.proposalId,
          action: proposal.intendedAction,
          message: "The bounded retry budget is exhausted; owner action is required."
        });
      }
    }
    return {
      ok: true,
      source: "runtime-self-healing",
      version: service.version,
      generatedAt: now(),
      watchedSubsystems: RUNTIME_SELF_HEALING_SUBSYSTEMS.slice(),
      observations: health.subsystems,
      counts: health.counts,
      openIncidents,
      proposals,
      history,
      blockers,
      audit: service.auditHistory(),
      allowedAutonomousActions: service.allowedAutonomousActions,
      policy: service.policy
    };
  }

  async function scan({ status = null, autoExecute = true, context = {} } = {}) {
    let document = status && typeof status === "object" ? status : null;
    if (!document) {
      if (typeof statusProvider !== "function") {
        return { ok: false, code: "status_provider_unavailable", error: "The runtime has no status provider for self-healing observations." };
      }
      document = await statusProvider();
    }
    const observations = await observeStatus(document);
    const listed = await incidents.list({ status: "open", limit: 50 });
    const proposals = [];
    for (const incident of listed.incidents || []) {
      const proposed = await service.proposeRepair(incident.id);
      if (!proposed.ok) {
        proposals.push({ incidentId: incident.id, ok: false, code: proposed.code || "proposal_failed" });
        continue;
      }
      let proposal = proposed.proposal;
      let execution = null;
      if (autoExecute === true && proposal.autonomous === true && proposal.status === "proposed") {
        const outcome = await service.executeRepair(proposal.proposalId, { actor: "runtime:self-healing", context });
        proposal = service.getProposal(proposal.proposalId) || proposal;
        execution = {
          ok: outcome.ok === true,
          code: outcome.code || null,
          result: outcome.attempt?.result || null,
          verification: outcome.attempt?.postcondition || outcome.verification || null,
          attemptId: outcome.attempt?.attemptId || null
        };
      }
      proposals.push({ ...proposal, execution });
    }
    return {
      ok: true,
      dryRun: autoExecute === false,
      status: {
        generatedAt: clean(document.generatedAt, 40) || null,
        commit: clean(document.commit, 80) || null,
        secretsExposed: document.secretsExposed === true
      },
      observations,
      proposals,
      view: await view()
    };
  }

  return Object.freeze({
    version: service.version,
    service,
    observeStatus,
    scan,
    view,
    getProposal: id => service.getProposal(id),
    executeProposal: (id, options = {}) => service.executeRepair(id, options),
    proposeRepair: (incidentId, options = {}) => service.proposeRepair(incidentId, options),
    observationsFromStatus: runtimeObservationsFromStatus
  });
}
