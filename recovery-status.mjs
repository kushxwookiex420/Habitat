// Read-only recovery and scheduler status.
//
// The gap this closes: Habitat had recovery modules, recovery tests and recovery mounts, and
// `/system/status` could not tell an operator which of those three had actually happened. A component
// that exists in the code was indistinguishable from one that ran and succeeded, so "recovery is
// available" was a claim, not an observation.
//
// Every field here is one of four honest states, and absence never means success:
//
//   implemented: true            the code is in this build (it runs anywhere, it is not proof of a run)
//   mounted: false               this process does not attach the component (the usual case: recovery
//                                runs in the one-shot tick entrypoint, not in the web process)
//   mounted, no run observed     "mounted_unverified" — nothing is claimed
//   observed, lastResult ok/fail what the last run reported, plus when
//
// Nothing here probes the network, writes storage or keeps a credential. Callers pass what they
// actually know; unknown stays unknown.

export const RECOVERY_CAPABILITIES = Object.freeze([
  { id: "handoffReconciliation", label: "Command handoff reconciliation", runsIn: "scripts/nexus-tick.mjs" },
  { id: "admissionSweep", label: "Admission sweep", runsIn: "scripts/nexus-tick.mjs" },
  { id: "checkpointPersistence", label: "Checkpoint persistence", runsIn: "scripts/nexus-tick.mjs (resume in nexus-runtime)" }
]);

const RESULTS = new Set(["ok", "failed"]);

function text(value, max = 200) {
  if (value === null || value === undefined) return null;
  const clean = String(value).replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, max) : null;
}

function timestamp(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  return Number.isFinite(Date.parse(value)) ? value : null;
}

/**
 * One capability's state. `available: false` is distinct from "not mounted": the component is wired
 * but its dependency (a table, a schema) is missing, which is an actionable deployment fact rather
 * than silence.
 */
function capability(spec, observed) {
  const source = observed && typeof observed === "object" ? observed : {};
  const mounted = source.mounted === true;
  const available = mounted && source.available !== false;
  const lastResult = RESULTS.has(source.lastResult) ? source.lastResult : null;
  const lastRunAt = timestamp(source.lastRunAt);
  const code = text(source.code, 60);

  let state;
  if (!mounted) state = "not_mounted";
  else if (!available) state = "unavailable";
  else if (lastResult) state = "observed";
  else state = "mounted_unverified";

  return {
    id: spec.id,
    label: spec.label,
    implemented: true,
    mounted,
    available,
    runsIn: text(source.runsIn, 80) || spec.runsIn,
    state,
    lastResult: state === "observed" ? lastResult : null,
    lastRunAt: state === "observed" ? lastRunAt : null,
    code,
    // Only what the caller supplied, trimmed. Never a statement, payload, token or database id.
    detail: text(source.detail, 200)
  };
}

export function buildRecoveryStatus(input = null) {
  const source = input && typeof input === "object" ? input : {};
  const capabilities = {};
  for (const spec of RECOVERY_CAPABILITIES) capabilities[spec.id] = capability(spec, source[spec.id]);

  const mounted = Object.values(capabilities).filter(item => item.mounted);
  const observed = Object.values(capabilities).filter(item => item.state === "observed");
  const failing = observed.filter(item => item.lastResult === "failed");
  const unavailable = Object.values(capabilities).filter(item => item.state === "unavailable");
  const lastSuccessfulRunAt = timestamp(source.lastSuccessfulRunAt);

  let state;
  if (!mounted.length) state = "not_mounted";
  else if (failing.length || unavailable.length) state = "degraded";
  else if (observed.length) state = "observed";
  else state = "mounted_unverified";

  return {
    state,
    // Implemented is always true: these modules ship together. It is reported next to `mounted` so a
    // reader cannot mistake "the code exists" for "this process runs it".
    implemented: true,
    mountedCount: mounted.length,
    observedCount: observed.length,
    lastSuccessfulRunAt,
    // A run timestamp is only a success record when the last observed result was not a failure.
    lastResult: observed.length ? (failing.length ? "failed" : "ok") : null,
    lastFailure: failing.length
      ? { capabilities: failing.map(item => item.id), code: failing[0].code || "recovery_failed", at: failing[0].lastRunAt }
      : null,
    capabilities,
    detail: state === "not_mounted"
      ? "Recovery runs in the one-shot tick entrypoint; this process does not mount it, so it reports no recovery result rather than assuming one."
      : state === "degraded"
        ? "A recovery component is unavailable or its last run failed."
        : state === "observed"
          ? "The last recovery run reported a result."
          : "Recovery is mounted but has not reported a run in this process."
  };
}

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);

function flagEnabled(value) {
  return TRUE_VALUES.has(String(value ?? "").trim().toLowerCase());
}

/**
 * Scheduler and executor are two different gates and are reported separately on purpose. A deployment
 * can tick every five minutes and still be forbidden to execute anything (which is exactly the
 * staging shape: scheduler on, `NEXUS_RUNTIME_ENABLED` off). Collapsing them into one "nexus enabled"
 * boolean is how a queued task looks healthy while nothing drains it.
 */
export function buildSchedulerStatus({ env = {}, observed = null } = {}) {
  const source = observed && typeof observed === "object" ? observed : {};
  const executorEnabled = flagEnabled(source.executorEnabled ?? env.NEXUS_RUNTIME_ENABLED);
  const configured = source.configured === true;
  const enabled = source.enabled === true;
  const lastRunAt = timestamp(source.lastRunAt);
  const lastStatus = ["ok", "failed", "skipped"].includes(source.lastStatus) ? source.lastStatus : null;
  const missedTicks = Number.isFinite(Number(source.missedTicks)) ? Number(source.missedTicks) : null;
  const staleQueue = Number.isFinite(Number(source.staleQueue)) ? Number(source.staleQueue) : null;

  let state;
  if (!configured) state = "not_configured";
  else if (!enabled) state = "disabled";
  else if (lastStatus === "failed") state = "failing";
  else if (lastRunAt) state = "running";
  else state = "enabled_never_ran";

  return {
    state,
    // `configured` means a scheduler exists for this deployment; `enabled` means it is switched on.
    configured,
    enabled,
    schedule: text(source.schedule, 60),
    lastRunAt,
    lastStatus,
    missedTicks,
    staleQueue,
    // Executor state is reported next to, never instead of, scheduler state.
    executorEnabled,
    executorDetail: executorEnabled
      ? "The executor gate is on; queued command objectives can claim and run."
      : "The executor gate is off; the scheduler may tick but no queued task will execute.",
    detail: state === "not_configured"
      ? "No scheduler is configured for this process, so no tick result is claimed."
      : state === "disabled"
        ? "A scheduler is configured but not enabled."
        : state === "failing"
          ? "The most recent scheduler tick failed."
          : state === "running"
            ? "The most recent scheduler tick is recorded."
            : "The scheduler is enabled but no run has been observed."
  };
}
