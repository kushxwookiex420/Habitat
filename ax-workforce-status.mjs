/**
 * Workforce section of `/system/status`.
 *
 * The five words are kept apart on purpose. "Enabled" is an operator decision, "initialized" is a
 * hydration fact, "running" means the scheduler actually used the workforce since boot, and "verified"
 * means an independent verifier produced a recorded result. None of them is inferred from another.
 *
 * Input is the runtime's own `status()`; nothing here reaches the database or the network.
 */

export function summarizeWorkforce(input, leases = null) {
  // Keep the lease evidence shape present even when the higher-level workforce runtime
  // is absent. This distinguishes "not attached" from a missing status field.
  const leaseStatus = leases && typeof leases === "object" ? {
    attached: leases.attached === true,
    ready: leases.ready === true,
    enforced: leases.enforced === true,
    migration: String(leases.migration || "unknown").slice(0, 40),
    liveness: leases.liveness && typeof leases.liveness === "object" ? {
      timerRunning: leases.liveness.timerRunning === true,
      intervalMs: Number.isFinite(Number(leases.liveness.intervalMs)) ? Math.max(0, Number(leases.liveness.intervalMs)) : null,
      beats: Number.isFinite(Number(leases.liveness.beats)) ? Math.max(0, Number(leases.liveness.beats)) : 0,
      lastBeatAt: typeof leases.liveness.lastBeatAt === "string" ? leases.liveness.lastBeatAt : null,
      lastError: leases.liveness.lastError ? "heartbeat_failed" : null
    } : null
  } : {
    attached: false,
    ready: null,
    enforced: false,
    migration: null,
    liveness: null
  };
  if (!input || typeof input !== "object") {
    return {
      state: "not_configured",
      flag: "HABITAT_WORKFORCE_ENABLED",
      enabled: false,
      configured: false,
      initialized: false,
      running: false,
      verified: false,
      leases: leaseStatus,
      detail: "No workforce runtime is attached to this process."
    };
  }
  const counts = input.counts || {};
  return {
    state: input.state || "not_configured",
    flag: input.flag || "HABITAT_WORKFORCE_ENABLED",
    enabled: input.enabled === true,
    configured: input.configured === true,
    initialized: input.initialized === true,
    running: input.running === true,
    verified: input.verified === true,
    migration: {
      version: input.migration?.version || "0010_ax_workforce",
      ready: input.migration?.ready ?? null,
      missing: Array.isArray(input.migration?.missing) ? input.migration.missing.slice(0, 8) : [],
      appliedByRuntime: false
    },
    recoveredAssignments: Number(input.recoveredAssignments || 0),
    counts: {
      agents: Number(counts.agents || 0),
      assignments: Number(counts.assignments || 0),
      active: Number(counts.active || 0),
      results: Number(counts.results || 0),
      verified: Number(counts.verified || 0),
      approvalRequired: Number(counts.approvalRequired || 0)
    },
    steps: Number(input.steps || 0),
    lastStepAt: input.lastStepAt || null,
    lastError: input.lastError || null,
    nexusRuntimeEnabled: input.nexusRuntimeEnabled === true,
    leases: leaseStatus,
    detail: input.detail || "No detail reported."
  };
}
