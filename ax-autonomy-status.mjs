/**
 * Authoritative autonomy status model.
 *
 * Habitat has many capable modules, but a module being present, configured or mounted is not proof
 * that it is working. This model exists to stop those facts from collapsing into "operational". Every
 * subsystem is evaluated through the same ordered stages:
 *
 *   configured -> mounted -> running -> healthy -> degraded/blocked/stale/recovering/failed -> verified
 *
 * Only HEALTHY and VERIFIED are operational. A healthy or verified claim without observable evidence
 * is downgraded to BLOCKED; a verified claim without verifier identity and evidence digest is also
 * refused. Missing observations are UNKNOWN, never healthy.
 *
 * The module is pure: no I/O, no environment reads, no clock beyond the injected value. Callers supply
 * observations that other modules already collected, so this model cannot invent state.
 */

export const AUTONOMY_STATUS_VERSION = 1;

/** The required vocabulary. UNKNOWN is additional: absence of evidence is not a stage. */
export const AUTONOMY_STATES = Object.freeze([
  "CONFIGURED",
  "MOUNTED",
  "RUNNING",
  "HEALTHY",
  "DEGRADED",
  "BLOCKED",
  "STALE",
  "RECOVERING",
  "FAILED",
  "VERIFIED",
  "UNKNOWN"
]);

export const AUTONOMY_SUBSYSTEMS = Object.freeze([
  "api",
  "database",
  "artifact_store",
  "artifact_verifier",
  "scheduler",
  "nexus_worker",
  "task_queue",
  "mission_runtime",
  "workforce",
  "provider_gateway",
  "recovery",
  "device_bridge",
  "cockpit"
]);

const LABELS = Object.freeze({
  api: "Habitat API",
  database: "D1 persistence",
  artifact_store: "Artifact storage",
  artifact_verifier: "Independent verifier",
  scheduler: "Scheduler",
  nexus_worker: "Nexus worker",
  task_queue: "Task queue",
  mission_runtime: "Mission runtime",
  workforce: "Workforce",
  provider_gateway: "Provider gateway",
  recovery: "Recovery engine",
  device_bridge: "Device bridge",
  cockpit: "Owner cockpit"
});

/** Subsystems that must be healthy/verified before the autonomy loop can be called operational. */
export const REQUIRED_FOR_AUTONOMY = Object.freeze([
  "api",
  "database",
  "artifact_store",
  "artifact_verifier",
  "scheduler",
  "nexus_worker",
  "task_queue",
  "mission_runtime",
  "workforce",
  "recovery"
]);

/** The twelve-step loop from the mission contract, in execution order. */
export const AUTONOMY_LOOP = Object.freeze([
  "receive_mission",
  "structure_objectives",
  "resolve_dependencies",
  "assign_work",
  "check_permissions",
  "execute_work",
  "persist_outputs",
  "verify_independently",
  "retry_recoverable",
  "escalate_unresolved",
  "checkpoint_outcome",
  "resume_after_restart",
  "notify_owner"
]);

const LOOP_LABELS = Object.freeze({
  receive_mission: "Receive mission",
  structure_objectives: "Structure objectives",
  resolve_dependencies: "Resolve dependencies",
  assign_work: "Assign work",
  check_permissions: "Check permissions and budget",
  execute_work: "Execute permitted work",
  persist_outputs: "Persist outputs and evidence",
  verify_independently: "Verify independently",
  retry_recoverable: "Retry recoverable failures",
  escalate_unresolved: "Escalate unresolved failures",
  checkpoint_outcome: "Checkpoint outcome",
  resume_after_restart: "Resume after restart",
  notify_owner: "Notify owner only when needed"
});

/**
 * Overall precedence is worst-first. A capability that is running is not healthier than one that is
 * unknown, so RUNNING ranks below UNKNOWN: one missing observation keeps the overall model honest.
 */
const STATE_RANK = Object.freeze({
  VERIFIED: 0,
  HEALTHY: 1,
  RUNNING: 2,
  MOUNTED: 3,
  CONFIGURED: 4,
  UNKNOWN: 5,
  RECOVERING: 6,
  DEGRADED: 7,
  STALE: 8,
  BLOCKED: 9,
  FAILED: 10
});

const OPERATIONAL_STATES = new Set(["HEALTHY", "VERIFIED"]);

function objectOrNull(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function hasEvidence(evidence) {
  const value = objectOrNull(evidence);
  return Boolean(value && Object.keys(value).length > 0);
}

function verificationEvidence(verification) {
  const value = objectOrNull(verification);
  if (!value) return null;
  const verifierId = String(value.verifierId || "").trim();
  const evidenceDigest = String(value.evidenceDigest || "").trim();
  if (!verifierId || !evidenceDigest) return null;
  return { verifierId, evidenceDigest, verifiedAt: value.verifiedAt || null };
}

function result(id, state, reason, facts, evidence, verification = null, requiresOwner = false) {
  if (!AUTONOMY_STATES.includes(state)) throw new Error("unknown autonomy state: " + state);
  return {
    id,
    label: LABELS[id] || id,
    state,
    operational: OPERATIONAL_STATES.has(state),
    configured: facts.configured === true,
    mounted: facts.mounted === true,
    running: facts.running === true,
    healthy: facts.healthy === true,
    requiresOwner: requiresOwner === true,
    reason,
    evidence: objectOrNull(evidence) || {},
    verification
  };
}

/**
 * Evaluate one subsystem observation.
 *
 * `facts` are independent observations, never inferred from one another. `evidence` must be present
 * for a healthy or verified claim. `verification` must name an independent verifier and the digest of
 * the evidence it verified.
 */
function evaluateFacts(id, facts = {}) {
  const observation = objectOrNull(facts) || {};
  const evidence = objectOrNull(observation.evidence) || {};
  const verification = verificationEvidence(observation.verification);
  const requiresOwner = observation.requiresOwner === true;

  if (observation.failed === true) {
    return result(id, "FAILED", observation.reason || "failed", observation, evidence, verification, requiresOwner);
  }
  if (observation.blocked === true) {
    return result(id, "BLOCKED", observation.reason || "blocked", observation, evidence, verification, requiresOwner || observation.approvalRequired === true);
  }
  if (observation.stale === true) {
    return result(id, "STALE", observation.reason || "stale", observation, evidence, verification, requiresOwner);
  }
  if (observation.recovering === true) {
    return result(id, "RECOVERING", observation.reason || "recovering", observation, evidence, verification, requiresOwner);
  }
  if (observation.degraded === true) {
    return result(id, "DEGRADED", observation.reason || "degraded", observation, evidence, verification, requiresOwner);
  }
  if (observation.healthy === false && observation.configured === true) {
    return result(id, "DEGRADED", observation.reason || "reported_unhealthy", observation, evidence, verification, requiresOwner);
  }
  if (observation.verified === true) {
    if (!verification) {
      return result(id, "BLOCKED", "verification_evidence_missing", observation, evidence, null, requiresOwner);
    }
    if (!hasEvidence(evidence)) {
      return result(id, "BLOCKED", "evidence_missing", observation, null, verification, requiresOwner);
    }
    return result(id, "VERIFIED", observation.reason || "verified", observation, evidence, verification, requiresOwner);
  }
  if (observation.healthy === true) {
    // Health without an observed fact is an assertion, not a status.
    if (!hasEvidence(evidence)) {
      return result(id, "BLOCKED", "evidence_missing", observation, null, null, requiresOwner);
    }
    return result(id, "HEALTHY", observation.reason || "healthy", observation, evidence, null, requiresOwner);
  }
  if (observation.running === true) {
    if (!hasEvidence(evidence)) {
      return result(id, "BLOCKED", "evidence_missing", observation, null, null, requiresOwner);
    }
    return result(id, "RUNNING", observation.reason || "running", observation, evidence, null, requiresOwner);
  }
  if (observation.mounted === true) {
    return result(id, "MOUNTED", observation.reason || "mounted", observation, evidence, null, requiresOwner);
  }
  if (observation.configured === true) {
    return result(id, "CONFIGURED", observation.reason || "configured", observation, evidence, null, requiresOwner);
  }
  return result(id, "UNKNOWN", observation.reason || "not_observed", observation, evidence, null, requiresOwner);
}

/** Evaluate one known subsystem. Unknown ids are refused rather than silently rendered. */
export function evaluateSubsystem(id, facts = {}) {
  if (!AUTONOMY_SUBSYSTEMS.includes(id)) throw new Error("unknown autonomy subsystem: " + id);
  return evaluateFacts(id, facts);
}

function worstState(states) {
  let worst = "VERIFIED";
  for (const state of states) {
    if ((STATE_RANK[state] ?? 99) > (STATE_RANK[worst] ?? -1)) worst = state;
  }
  return worst;
}

function loopEntry(id, facts = {}) {
  const state = evaluateFacts("mission_runtime", facts);
  return {
    id,
    label: LOOP_LABELS[id] || id,
    state: state.state,
    operational: state.operational,
    reason: state.reason,
    evidence: state.evidence,
    verification: state.verification
  };
}

/**
 * Build the one authoritative model.
 *
 * @param {object} input
 * @param {object} [input.observations]  subsystem id -> staged facts
 * @param {object} [input.loop]          loop step id -> staged facts
 * @param {string|number} [input.now]
 */
export function evaluateAutonomyStatus({ observations = {}, loop = {}, now = null } = {}) {
  const supplied = objectOrNull(observations) || {};
  const subsystems = AUTONOMY_SUBSYSTEMS.map(id => evaluateSubsystem(id, supplied[id] || {}));
  const byId = new Map(subsystems.map(item => [item.id, item]));
  const required = REQUIRED_FOR_AUTONOMY.map(id => byId.get(id));
  // Optional surfaces (device, cockpit, provider gateway) are reported but do not decide whether the
  // autonomy core is operational. A disabled provider must not make a healthy deterministic core
  // look broken, and an unpaired phone must remain an owner action rather than a core failure.
  const overall = worstState(required.map(item => item.state));
  const operational = required.every(item => item.operational);
  const verified = required.length > 0 && required.every(item => item.state === "VERIFIED");
  const ownerActionRequired = subsystems.some(item => item.requiresOwner);
  const blockers = subsystems
    .filter(item => !item.operational)
    .map(item => ({ id: item.id, state: item.state, reason: item.reason }));

  const suppliedLoop = objectOrNull(loop) || {};
  const steps = AUTONOMY_LOOP.map(id => loopEntry(id, suppliedLoop[id] || {}));
  const loopOperational = steps.every(item => item.operational);
  const loopVerified = steps.every(item => item.state === "VERIFIED");

  const generated = now == null ? new Date().toISOString() : (typeof now === "number" ? new Date(now).toISOString() : String(now));
  return {
    ok: true,
    version: AUTONOMY_STATUS_VERSION,
    generatedAt: generated,
    overall,
    // Operational requires every core subsystem to be healthy or verified. Configured, mounted and
    // running alone can never satisfy it.
    operational,
    verified,
    ownerActionRequired,
    blockers,
    subsystems,
    loop: {
      steps,
      operational: loopOperational,
      verified: loopVerified,
      completed: steps.filter(item => item.state === "VERIFIED").length,
      total: steps.length
    }
  };
}

/**
 * Map the existing `/system/status` payload into staged observations.
 *
 * This is a translation layer, not a second collector. Every value is copied from the status payload
 * or from an explicit extra supplied by the caller. Unknown inputs stay unknown.
 */
export function observationsFromSystemStatus(status = {}, extras = {}) {
  const body = objectOrNull(status) || {};
  const components = objectOrNull(body.components) || {};
  const storage = objectOrNull(components.storage);
  const workers = objectOrNull(components.workers);
  const execution = objectOrNull(workers?.execution);
  const scheduler = objectOrNull(components.scheduler);
  const missions = objectOrNull(components.missions);
  const workforce = objectOrNull(components.workforce);
  const recovery = objectOrNull(components.recovery);
  const provider = objectOrNull(components.providerGateway);
  const device = objectOrNull(components.device);
  const tasks = objectOrNull(components.tasks);
  const extrasObject = objectOrNull(extras) || {};

  const observations = {
    api: {
      configured: true,
      mounted: true,
      running: true,
      healthy: body.ok === true,
      evidence: { generatedAt: body.generatedAt || null, commit: body.commit || null }
    },
    database: storage ? {
      configured: storage.state !== "unconfigured" && storage.state !== "not_configured",
      mounted: storage.taskRepositoryReady === true,
      running: storage.taskRepositoryReady === true,
      healthy: storage.state === "ready" && storage.durable === true ? true : undefined,
      degraded: storage.state === "degraded",
      evidence: { state: storage.state || null, adapter: storage.adapter || null, durable: storage.durable === true }
    } : {},
    scheduler: scheduler && scheduler.state !== "not_configured" ? (() => {
      // `configured` is a policy record. It is not proof that this process mounted the scheduler.
      // Missing mount evidence is not confirmed. Only an explicit true from the live bridge is a
      // mount claim; a legacy payload that omits the field stays unmounted in this projection.
      const runtimeMounted = scheduler.runtimeMounted === true;
      const activelyTicking = scheduler.activelyTicking === true;
      // Health also needs mount evidence. A legacy "healthy" state without the explicit field is
      // not promoted to operational.
      const operational = runtimeMounted && (scheduler.operational === true ||
        (scheduler.operational === undefined && scheduler.state === "healthy"));
      return {
        configured: scheduler.configured === true,
        mounted: runtimeMounted,
        // Only an observed in-flight tick is "running". A stale or merely healthy history is not.
        running: activelyTicking,
        healthy: operational ? true : undefined,
        failed: scheduler.failed === true || scheduler.state === "failed" || scheduler.state === "unavailable",
        stale: scheduler.stale === true || scheduler.state === "stale",
        degraded: scheduler.state === "degraded",
        operational,
        reason: scheduler.state || null,
        evidence: {
          state: scheduler.state || null,
          enabled: scheduler.enabled === true,
          enabledByPolicy: scheduler.enabledByPolicy === true,
          runtimeMounted,
          activelyTicking,
          lastTickHealthy: scheduler.lastTickHealthy === true,
          lastTickOutcome: scheduler.lastTickOutcome || null,
          operational,
          executorAvailable: scheduler.executorAvailable === true,
          lastRunAt: scheduler.lastRunAt || null,
          missedTicks: scheduler.missedTicks ?? null,
          fresh: scheduler.fresh ?? null
        }
      };
    })() : {},
    nexus_worker: execution ? {
      configured: execution.configured === true,
      mounted: execution.configured === true,
      running: execution.started === true && execution.canExecute === true,
      // Live /system/status exposes heartbeatVerified at the execution level; older
      // fixtures and callers may still provide the nested heartbeat shape.
      healthy: execution.canExecute === true && (execution.heartbeatVerified === true || execution.heartbeat?.verified === true) ? true : undefined,
      stale: (execution.heartbeatVerified === true || execution.heartbeat?.verified === true) &&
        Number(execution.heartbeat?.lastHeartbeatAgeSeconds) > 180,
      requiresOwner: execution.canExecute !== true,
      reason: execution.reason || null,
      evidence: {
        configured: execution.configured === true,
        started: execution.started === true,
        canExecute: execution.canExecute === true,
        heartbeatVerified: execution.heartbeatVerified === true || execution.heartbeat?.verified === true
      }
    } : {},
    task_queue: tasks ? {
      configured: true,
      mounted: true,
      running: Number(tasks.queued || 0) > 0,
      healthy: extrasObject.queue?.ok !== false,
      stale: extrasObject.queue?.stale === true,
      degraded: extrasObject.queue?.stalled > 0,
      evidence: {
        total: tasks.total ?? null,
        queued: tasks.queued ?? null,
        stalled: extrasObject.queue?.stalled ?? null,
        stale: extrasObject.queue?.stale === true
      }
    } : {},
    mission_runtime: missions ? {
      configured: missions.configured === true,
      mounted: missions.initialized === true,
      running: missions.running === true,
      // Mission counts are historical outcomes, not the health of the runtime process.
      // A failed old mission must remain visible in counts without making an initialized engine FAILED.
      healthy: missions.enabled === true && missions.initialized === true &&
        !["failed", "unavailable"].includes(String(missions.state || "").toLowerCase()) &&
        !missions.lastError ? true : undefined,
      failed: ["failed", "unavailable"].includes(String(missions.state || "").toLowerCase()) || Boolean(missions.lastError),
      evidence: {
        enabled: missions.enabled === true,
        initialized: missions.initialized === true,
        running: missions.running === true,
        counts: missions.counts || null
      }
    } : {},
    workforce: workforce ? {
      configured: workforce.configured === true,
      mounted: workforce.initialized === true,
      running: workforce.running === true,
      healthy: workforce.verified === true ? true : undefined,
      degraded: workforce.initialized === true && workforce.lastError != null,
      reason: workforce.lastError ? "workforce_error" : workforce.state || null,
      evidence: {
        state: workforce.state || null,
        initialized: workforce.initialized === true,
        enabled: workforce.enabled === true,
        running: workforce.running === true,
        verified: workforce.verified === true
      }
    } : {},
    provider_gateway: provider ? {
      configured: provider.stage !== "not_configured",
      mounted: provider.durable === "initialized",
      running: provider.executionEnabled === true,
      reason: provider.executionEnabled === true ? "execution_enabled" : "execution_disabled_by_owner",
      evidence: {
        stage: provider.stage || null,
        durable: provider.durable || null,
        executionEnabled: provider.executionEnabled === true
      }
    } : {},
    recovery: recovery ? {
      configured: recovery.state !== "not_mounted" && recovery.state !== "unavailable",
      mounted: recovery.state !== "not_mounted" && recovery.state !== "unavailable",
      running: recovery.state === "running",
      healthy: recovery.state === "observed",
      recovering: recovery.state === "running",
      degraded: recovery.state === "degraded",
      stale: recovery.state === "stale",
      failed: recovery.state === "unavailable",
      reason: recovery.state || null,
      evidence: {
        state: recovery.state || null,
        mountedCount: recovery.mountedCount ?? null,
        observedCount: recovery.observedCount ?? null,
        lastRunAt: recovery.lastSuccessfulRunAt || null,
        lastResult: recovery.lastResult || null
      }
    } : {},
    device_bridge: device ? {
      configured: Number(device.paired || 0) > 0,
      mounted: Number(device.paired || 0) > 0,
      running: device.state === "online",
      healthy: device.state === "online",
      stale: device.state === "stale",
      degraded: device.state === "paired_offline",
      requiresOwner: device.state === "unpaired",
      reason: device.state || null,
      evidence: {
        state: device.state || null,
        paired: device.paired ?? null,
        lastSeenAt: device.lastSeenAt || null
      }
    } : {},
    cockpit: extrasObject.cockpit || {},
    artifact_store: extrasObject.artifactStore || {},
    artifact_verifier: extrasObject.artifactVerifier || {}
  };

  return observations;
}

/**
 * Artifact and verifier observations from the provider runtime's redacted status. A verified schema
 * and readable counts prove the store is ready; neither is evidence that an artifact was verified.
 */
export function artifactObservationsFromProviderStatus(provider = {}, missionArtifacts = null) {
  const value = objectOrNull(provider) || {};
  const artifacts = objectOrNull(value.artifacts) || {};
  const verifier = objectOrNull(value.verifier) || {};
  const mission = objectOrNull(missionArtifacts) || {};
  const missionReady = mission.ready === true && mission.durable === true;
  const providerReady = artifacts.durable === "initialized" && artifacts.schema?.verified === true;
  const artifactStore = providerReady
    ? {
      configured: true,
      mounted: true,
      running: true,
      healthy: true,
      evidence: {
        source: "provider-runtime",
        durable: artifacts.durable,
        schemaVerified: artifacts.schema?.verified === true,
        migration: artifacts.schema?.migration || null,
        counts: artifacts.counts || null
      }
    }
    : missionReady
      ? {
        configured: true,
        mounted: true,
        running: true,
        healthy: true,
        evidence: {
          source: "mission-runtime",
          backend: mission.backend || null,
          durable: mission.durable === true,
          migration: mission.migration || null
        }
      }
      : { configured: false, reason: mission.schema?.missing?.length || artifacts.schema?.missing?.length ? "artifact_schema_missing" : "artifact_store_not_initialized" };
  const artifactVerifier = verifier.ready === true
    ? {
      configured: true,
      mounted: true,
      running: true,
      healthy: true,
      evidence: { source: "provider-runtime", mode: verifier.mode || null, verifierId: verifier.verifierId || null }
    }
    : missionReady
      ? {
        configured: true,
        mounted: true,
        running: true,
        healthy: true,
        evidence: { source: "mission-runtime", mode: "durable-artifacts", verifierId: "verifier:durable-artifacts", migration: mission.migration || null }
      }
      : { configured: false, reason: "verifier_unavailable" };
  return { artifactStore, artifactVerifier };
}

/**
 * Cockpit observation from the real cockpit composition probe.
 *
 * The public //system/autonomy route must report what the cockpit actually did, not assume it.
 * An ok payload is healthy; a mounted but failed composition is FAILED; an unmounted route is not
 * observed. No payload data beyond the route, version and timestamp is copied into the model.
 */
export function cockpitObservationFromProbe(probe = null) {
  const value = objectOrNull(probe);
  if (!value) return {};
  if (value.mounted === false) {
    return {
      configured: false,
      mounted: false,
      reason: value.code || "cockpit_not_mounted",
      evidence: { route: "/ax/command/cockpit", mounted: false }
    };
  }
  if (value.ok !== true || value.observed !== true) {
    return {
      configured: true,
      mounted: true,
      failed: true,
      reason: value.code || "cockpit_unavailable",
      evidence: { route: "/ax/command/cockpit" }
    };
  }
  return {
    configured: true,
    mounted: true,
    running: true,
    healthy: true,
    evidence: {
      route: "/ax/command/cockpit",
      generatedAt: value.generatedAt || null,
      version: value.version ?? null
    }
  };
}

/**
 * Build the model directly from a system status payload. Kept as a convenience so the server cannot
 * accidentally pass raw component objects where staged observations are required.
 */
export function autonomyFromSystemStatus(status = {}, extras = {}, now = null) {
  return evaluateAutonomyStatus({ observations: observationsFromSystemStatus(status, extras), now });
}
