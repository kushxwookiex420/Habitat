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

// The scheduler's own contract owns the interval and the freshness multiplier; these defaults mirror
// `ax-scheduler.mjs` so a caller that omits them still gets the same rule instead of a second, weaker
// opinion. They never override a value the scheduler reported.
const DEFAULT_TICK_INTERVAL_MS = 60_000;
const FRESHNESS_MULTIPLIER = 2.5;
const SCHEDULER_STATES = new Set(["healthy", "stale", "degraded", "failed", "never_run"]);

function positiveNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function countOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/**
 * Accept either the scheduler service's own answer (`{ ok, scheduler: {...} }`) or a flat observation.
 * The service's verdict (`status`, `healthy`, `missedTicks`, `tickIntervalMs`) is carried through as
 * the scheduler's own judgement; this layer never re-derives it from different assumptions.
 */
function schedulerObservation(input) {
  if (!input || typeof input !== "object") return null;
  const inner = input.scheduler && typeof input.scheduler === "object" ? input.scheduler : input;
  return {
    ...inner,
    ok: input.ok !== false,
    reportedState: SCHEDULER_STATES.has(inner.status) ? inner.status : null
  };
}

/**
 * Scheduler and executor are two different gates and are reported separately on purpose. A deployment
 * can tick every five minutes and still be forbidden to execute anything (which is exactly the
 * staging shape: scheduler ticking, `NEXUS_RUNTIME_ENABLED` off). Collapsing them into one "nexus
 * enabled" boolean is how a queued task looks healthy while nothing drains it.
 *
 * The freshness rule is what makes `healthy` mean *now*: a successful tick older than 2.5 intervals is
 * `stale`, never `healthy`, whatever an older record carries. A run that never happened is
 * `never_run`; a store that cannot be read is `unavailable`; neither is reported as health.
 */
export function buildSchedulerStatus({ env = {}, observed = null, nowMs = Date.now() } = {}) {
  const executorEnabled = flagEnabled(env.NEXUS_RUNTIME_ENABLED);
  const source = schedulerObservation(observed);
  const executorDetail = executorEnabled
    ? "The executor gate is on; queued command objectives can claim and run."
    : "The executor gate is off; the scheduler may tick but no queued task will execute.";

  if (!source) {
    return {
      state: "not_configured",
      configured: false,
      enabled: false,
      schedule: null,
      lastRunAt: null,
      lastStatus: null,
      ageMs: null,
      fresh: null,
      staleAfterMs: null,
      tickIntervalMs: null,
      missedTicks: null,
      staleQueue: null,
      nextExpectedAt: null,
      tickCount: null,
      failures: null,
      serviceState: null,
      code: null,
      executorEnabled,
      executorDetail,
      detail: "No scheduler is configured for this process, so no tick result is claimed."
    };
  }

  if (!source.ok && source.code === "scheduler_not_configured") {
    // No store exists at all. That is a deployment fact, not a broken scheduler.
    return {
      state: "not_configured",
      configured: false,
      enabled: false,
      schedule: null,
      lastRunAt: null,
      lastStatus: null,
      ageMs: null,
      fresh: null,
      staleAfterMs: null,
      tickIntervalMs: null,
      missedTicks: null,
      staleQueue: null,
      nextExpectedAt: null,
      tickCount: null,
      failures: null,
      serviceState: null,
      code: null,
      executorEnabled,
      executorDetail,
      detail: "No scheduler is configured for this process, so no tick result is claimed."
    };
  }

  if (!source.ok) {
    // The scheduler is configured but its durable record could not be read. No timestamp is claimed:
    // an unreadable store is not evidence of either a healthy or an unhealthy tick.
    return {
      state: "unavailable",
      configured: source.configured !== false,
      enabled: source.enabled === undefined ? true : source.enabled === true,
      schedule: text(source.schedule, 60),
      lastRunAt: null,
      lastStatus: null,
      ageMs: null,
      fresh: null,
      staleAfterMs: null,
      tickIntervalMs: null,
      missedTicks: null,
      staleQueue: null,
      nextExpectedAt: null,
      tickCount: null,
      failures: null,
      serviceState: null,
      code: text(source.code, 60) || "scheduler_status_unavailable",
      executorEnabled,
      executorDetail,
      detail: "The scheduler store could not be read, so no tick result is claimed."
    };
  }

  // `configured` means a scheduler exists for this deployment; `enabled` means it is switched on.
  // A mounted contract that does not say otherwise is enabled: its ticks are triggered externally (a
  // cron job or workflow), not by a flag this process owns.
  const configured = source.configured !== false;
  const enabled = source.enabled === undefined ? true : source.enabled === true;
  const intervalMs = positiveNumber(source.tickIntervalMs) || DEFAULT_TICK_INTERVAL_MS;
  const staleAfterMs = Math.round(intervalMs * FRESHNESS_MULTIPLIER);
  const lastRunAt = timestamp(source.lastRunAt ?? source.lastSuccessAt);
  const lastStartAt = timestamp(source.lastStartAt);
  const lastStatus = ["ok", "failed", "skipped"].includes(source.lastStatus) ? source.lastStatus : null;
  const ageMs = lastRunAt === null ? null : Math.max(0, nowMs - Date.parse(lastRunAt));
  const fresh = ageMs !== null && ageMs <= staleAfterMs;
  const missedTicks = countOrNull(source.missedTicks);
  const staleQueue = countOrNull(source.staleQueue);
  const tickCount = countOrNull(source.tickCount);
  const failures = countOrNull(source.failures);
  const everRan = Boolean(lastRunAt || lastStartAt || (tickCount !== null && tickCount > 0));

  let state;
  if (!configured) state = "not_configured";
  else if (!enabled) state = "disabled";
  else if (lastStatus === "failed" || source.reportedState === "failed") state = "failed";
  else if (!everRan) state = "never_run";
  // The freshness gate comes before degraded: a recorded success that is too old is stale even when
  // the record says "healthy" and even when it also missed ticks, so a scheduler that stopped hours
  // ago is reported as not-current rather than merely behind.
  else if (!fresh || source.reportedState === "stale") state = "stale";
  else if ((missedTicks !== null && missedTicks > 1) || source.reportedState === "degraded") state = "degraded";
  else state = "healthy";

  return {
    state,
    configured,
    enabled,
    schedule: text(source.schedule, 60),
    // Only a success timestamp is a run record. An in-flight start is reflected in the state, never
    // presented as a completed run.
    lastRunAt,
    lastStatus,
    ageMs,
    fresh: lastRunAt === null ? null : fresh,
    staleAfterMs,
    tickIntervalMs: intervalMs,
    missedTicks,
    staleQueue,
    nextExpectedAt: lastRunAt === null ? null : new Date(Date.parse(lastRunAt) + intervalMs).toISOString(),
    tickCount,
    failures,
    serviceState: source.reportedState,
    code: state === "failed" ? text(source.code, 60) : null,
    // Executor state is reported next to, never instead of, scheduler state.
    executorEnabled,
    executorDetail,
    detail: state === "not_configured"
      ? "No scheduler is configured for this process, so no tick result is claimed."
      : state === "disabled"
        ? "A scheduler is configured but not enabled."
        : state === "failed"
          ? "The most recent scheduler tick failed."
          : state === "never_run"
            ? "The scheduler is configured but no tick has ever been recorded."
            : state === "degraded"
              ? "The scheduler has missed more than one expected tick."
              : state === "stale"
                ? "The last successful tick is older than the freshness window, so it is not current health."
                : "The last successful tick is recent and no failure is recorded."
  };
}
