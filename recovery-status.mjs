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
 * Capability evidence from the process that wrote the latest durable run.
 *
 * The web process does not mount handoff reconciliation, admission sweeping or checkpoint
 * persistence; the one-shot tick does. A run owned by `nexus-tick` is therefore positive evidence
 * that the tick entrypoint mounted all three. The checkpoint store field is the only durable
 * per-capability availability fact in the ledger, so a missing store is unavailable, not assumed.
 */
export function recoveryCapabilitiesFromRun(run = null) {
  const row = run && typeof run === "object" ? run : null;
  if (!row || row.owner !== "nexus-tick" || !RUN_OUTCOMES.has(row.outcome)) return {};
  const at = timestamp(row.finishedAt) || timestamp(row.startedAt);
  if (!at) return {};
  const common = {
    mounted: true,
    runsIn: "scripts/nexus-tick.mjs",
    detail: "Mounted in the one-shot tick that wrote the latest durable run."
  };
  const store = typeof row.checkpointStore === "string" && row.checkpointStore.trim()
    ? row.checkpointStore.trim().slice(0, 20)
    : null;
  return {
    handoffReconciliation: { ...common },
    admissionSweep: { ...common },
    checkpointPersistence: store
      ? { ...common, available: true, detail: "Mounted with the " + store + " checkpoint store." }
      : {
          ...common,
          available: false,
          code: "checkpoint_store_unavailable",
          detail: "The tick ran without a checkpoint store; persistence is not available."
        }
  };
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

// Recovery has no fixed interval of its own: it runs inside whatever tick invokes it. A durable run
// older than this is not current, whatever its recorded outcome. Callers may supply `staleAfterMs`
// (the scheduler does) so one deployment-wide rule governs both surfaces.
const DEFAULT_RUN_FRESH_MS = 15 * 60 * 1000;
const RUN_OUTCOMES = new Set(["ok", "failed", "interrupted", "incomplete", "running"]);

function runSummary(run, { nowMs, staleAfterMs }) {
  if (!run || typeof run !== "object") return null;
  const startedAt = timestamp(run.startedAt);
  const finishedAt = timestamp(run.finishedAt);
  const reportedOutcome = RUN_OUTCOMES.has(run.outcome) ? run.outcome : "incomplete";
  const closed = ["ok", "failed", "interrupted", "incomplete"].includes(reportedOutcome);
  // A closed outcome without a durable end is not a completed run. Treat it as incomplete rather
  // than letting a start-only row claim success.
  const completionValid = startedAt !== null && finishedAt !== null && Date.parse(finishedAt) >= Date.parse(startedAt);
  const outcome = closed && !completionValid ? "incomplete" : reportedOutcome;
  const at = finishedAt || startedAt;
  const ageMs = at ? Math.max(0, Number(nowMs) - Date.parse(at)) : null;
  const fresh = ageMs === null ? null : ageMs <= staleAfterMs;
  const counters = run.counters && typeof run.counters === "object"
    ? Object.fromEntries(Object.entries(run.counters).slice(0, 12).map(([key, value]) => [key, countOrNull(value)]))
    : null;
  return {
    runId: text(run.runId, 120),
    outcome,
    startedAt,
    finishedAt,
    // `fresh: false` is the whole point: a recorded success from hours ago is history, not health.
    ageMs,
    fresh,
    code: text(run.code, 60),
    detail: text(run.detail, 200),
    counters
  };
}

/**
 * Recovery status from a durable run record, not from the web process's own mounts.
 *
 * A record is only `observed` while it is recent. Older-than-window is `stale`; a recorded failure,
 * interruption or incomplete close is `degraded`; an unreadable store is `unavailable`. None of those
 * is ever reported as healthy, and `not_mounted` still means what it did: nothing ran here and no
 * durable run exists to speak for it.
 */
export function buildRecoveryStatus(input = null, { nowMs = Date.now() } = {}) {
  const source = input && typeof input === "object" ? input : {};
  const derived = recoveryCapabilitiesFromRun(source.run);
  const capabilities = {};
  for (const spec of RECOVERY_CAPABILITIES) {
    capabilities[spec.id] = capability(spec, source[spec.id] !== undefined ? source[spec.id] : derived[spec.id]);
  }

  const mounted = Object.values(capabilities).filter(item => item.mounted);
  const observed = Object.values(capabilities).filter(item => item.state === "observed");
  const failing = observed.filter(item => item.lastResult === "failed");
  const unavailable = Object.values(capabilities).filter(item => item.state === "unavailable");

  const staleAfterMs = positiveNumber(source.staleAfterMs) || DEFAULT_RUN_FRESH_MS;
  const lastRun = runSummary(source.run, { nowMs, staleAfterMs });
  const runOutcome = lastRun?.outcome || null;
  const runFailed = runOutcome === "failed" || runOutcome === "interrupted" || runOutcome === "incomplete";
  const runOk = runOutcome === "ok" && lastRun.fresh === true;
  const runStale = (runOutcome === "ok" || runOutcome === "running") && lastRun.fresh === false;
  const runRunning = runOutcome === "running" && lastRun.fresh === true;
  const lastSuccessfulRunAt = timestamp(source.lastSuccessfulRunAt)
    || (runOutcome === "ok" ? lastRun.finishedAt : null);

  let state;
  if (source.ok === false) state = "unavailable";
  // A closed run older than the window is stale before it is anything else. Its capabilities can
  // still be unavailable, but the dominant fact is that no current evidence exists.
  else if (runStale) state = "stale";
  else if (runFailed || failing.length || unavailable.length) state = "degraded";
  else if (runOk) state = "observed";
  else if (runRunning) state = "running";
  else if (!mounted.length) state = "not_mounted";
  else if (observed.length) state = "observed";
  else state = "mounted_unverified";

  const detail = source.ok === false
    ? "No durable recovery run could be read, so no recovery result is claimed."
    : state === "degraded"
      ? (runFailed
        ? "The last durable recovery run ended " + runOutcome + "; recovery is not treated as healthy."
        : "A recovery component is unavailable or its last run failed.")
      : state === "stale"
        ? "The last recovery run is older than the freshness window; it is history, not current health."
        : state === "running"
          ? "A recovery run is in progress; it has not reported a result yet."
          : state === "observed"
            ? "The last durable recovery run completed within the freshness window."
            : state === "not_mounted"
              ? "Recovery runs in the one-shot tick entrypoint; this process does not mount it, so it reports no recovery result rather than assuming one."
              : "Recovery is mounted but has not reported a run in this process.";

  return {
    state,
    // Implemented is always true: these modules ship together. It is reported next to `mounted` so a
    // reader cannot mistake "the code exists" for "this process runs it".
    implemented: true,
    mountedCount: mounted.length,
    observedCount: observed.length,
    lastSuccessfulRunAt,
    lastRun,
    staleAfterMs,
    // A run timestamp is only a success record when the last observed result was not a failure.
    lastResult: runOutcome
      ? (runOutcome === "ok" ? "ok" : runOutcome === "running" ? null : "failed")
      : observed.length ? (failing.length ? "failed" : "ok") : null,
    lastFailure: runFailed
      ? { capabilities: [], code: lastRun.code || "recovery_run_failed", at: lastRun.finishedAt || lastRun.startedAt }
      : failing.length
        ? { capabilities: failing.map(item => item.id), code: failing[0].code || "recovery_failed", at: failing[0].lastRunAt }
        : null,
    capabilities,
    detail
  };
}

function flagEnabled(value) {
  // Match activation-readiness.mjs: only a normalized literal "true" enables the executor.
  // Values such as 1/yes/on are set-but-not-true and must never make the cockpit overstate readiness.
  return String(value ?? "").trim().toLowerCase() === "true";
}

// The scheduler's own contract owns the interval and the freshness multiplier; these defaults mirror
// `ax-scheduler.mjs` so a caller that omits them still gets the same rule instead of a second, weaker
// opinion. They never override a value the scheduler reported.
const DEFAULT_TICK_INTERVAL_MS = 60_000;
const FRESHNESS_MULTIPLIER = 2.5;
const SCHEDULER_STATES = new Set(["healthy", "stale", "degraded", "failed", "running", "never_run", "disabled", "paused", "stopped", "control_state_unknown"]);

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
  // The bounded scheduler is the authoritative recurring scheduler. Older deployments also expose
  // a legacy scheduler record; it must not override a newer bounded disabled/healthy/stale verdict.
  const bounded = (inner.bounded && typeof inner.bounded === "object" ? inner.bounded : null)
    || (input.bounded && typeof input.bounded === "object" ? input.bounded : null);
  if (bounded) {
    const lastRun = bounded.lastRun && typeof bounded.lastRun === "object" ? bounded.lastRun : null;
    const outcome = String(lastRun?.outcome || "").toLowerCase();
    const startedMs = Date.parse(String(lastRun?.startedAt || ""));
    const finishedMs = Date.parse(String(lastRun?.finishedAt || ""));
    const durationMs = Number.isFinite(startedMs) && Number.isFinite(finishedMs) ? Math.max(0, finishedMs - startedMs) : null;
    const maxDurationMs = positiveNumber(bounded.maxTickDurationMs);
    const overrunBlocked = bounded.overrunBlocked === true ||
      (durationMs !== null && maxDurationMs !== null && durationMs > maxDurationMs);
    return {
      ok: input.ok !== false && bounded.ok !== false,
      configured: true,
      enabled: bounded.enabled === true,
      // Mounting is a process fact, not a policy fact. The bridge supplies it separately.
      runtimeMounted: input.runtimeMounted === true,
      tickIntervalMs: positiveNumber(bounded.intervalMs) || DEFAULT_TICK_INTERVAL_MS,
      lastRunAt: timestamp(lastRun?.finishedAt || lastRun?.startedAt),
      lastStatus: outcome === "ok" ? "ok" : ["failed", "interrupted", "incomplete"].includes(outcome) ? "failed" : null,
      // Preserve the closed outcome so an interrupted or incomplete run is not mistaken for activity.
      lastTickOutcome: outcome || null,
      lastTickFinishedAt: timestamp(lastRun?.finishedAt),
      lastRunDurationMs: durationMs,
      maxTickDurationMs: maxDurationMs,
      overrunBlocked,
      acknowledgementRequired: overrunBlocked,
      missedTicks: countOrNull(bounded.missedTicks),
      // The bounded ledger exposes the latest run, not a lifetime count.
      tickCount: null,
      failures: countOrNull(bounded.consecutiveFailures),
      reportedState: SCHEDULER_STATES.has(bounded.state) ? bounded.state : null,
      code: text(bounded.code || lastRun?.code, 60)
    };
  }
  return {
    ...inner,
    ok: input.ok !== false,
    runtimeMounted: input.runtimeMounted === true,
    lastTickOutcome: ["ok", "failed"].includes(inner.lastStatus) ? inner.lastStatus : null,
    lastTickFinishedAt: timestamp(inner.lastSuccessAt),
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
export function buildSchedulerStatus({ env = {}, observed = null, execution = null, nowMs = Date.now() } = {}) {
  const executorEnabled = flagEnabled(env.NEXUS_RUNTIME_ENABLED);
  const source = schedulerObservation(observed);
  // `executorEnabled` is the environment gate. `executorAvailable` is the observed ability to
  // execute, so a gate that is on over an unmounted executor is not reported as available.
  const executorAvailable = execution && typeof execution === "object"
    ? execution.canExecute === true
    : null;
  const executorDetail = executorAvailable === true
    ? "The executor is mounted and can claim queued command tasks."
    : executorAvailable === false
      ? "The executor is not available; queued command tasks will not run."
      : executorEnabled
        ? "The executor gate is on, but this process did not report executor availability."
        : "The executor gate is off; the scheduler may tick but no queued task will execute.";

  if (!source) {
    return {
      state: "not_configured",
      configured: false,
      enabled: false,
      enabledByPolicy: false,
      runtimeMounted: false,
      activelyTicking: false,
      lastTickHealthy: false,
      lastTickOutcome: null,
      lastTickFinishedAt: null,
      lastRunDurationMs: null,
      maxTickDurationMs: null,
      overrunBlocked: false,
      acknowledgementRequired: false,
      stale: false,
      failed: false,
      operational: false,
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
      executorAvailable,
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
      enabledByPolicy: false,
      runtimeMounted: false,
      activelyTicking: false,
      lastTickHealthy: false,
      lastTickOutcome: null,
      lastTickFinishedAt: null,
      lastRunDurationMs: null,
      maxTickDurationMs: null,
      overrunBlocked: false,
      acknowledgementRequired: false,
      stale: false,
      failed: false,
      operational: false,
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
      executorAvailable,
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
      enabled: source.enabled === true,
      enabledByPolicy: source.enabled === true,
      runtimeMounted: source.runtimeMounted === true,
      activelyTicking: false,
      lastTickHealthy: false,
      lastTickOutcome: source.lastTickOutcome || null,
      lastTickFinishedAt: source.lastTickFinishedAt || null,
      lastRunDurationMs: countOrNull(source.lastRunDurationMs),
      maxTickDurationMs: positiveNumber(source.maxTickDurationMs),
      overrunBlocked: source.overrunBlocked === true,
      acknowledgementRequired: source.acknowledgementRequired === true,
      stale: false,
      failed: true,
      operational: false,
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
      executorAvailable,
      executorDetail,
      detail: "The scheduler store could not be read, so no tick result is claimed."
    };
  }

  // `configured` means a scheduler exists for this deployment; `enabled` means it is switched on.
  // A mounted contract that does not say otherwise is enabled: its ticks are triggered externally (a
  // cron job or workflow), not by a flag this process owns.
  const configured = source.configured !== false;
  const enabled = source.enabled === undefined ? true : source.enabled === true;
  const runtimeMounted = source.runtimeMounted === true;
  const intervalMs = positiveNumber(source.tickIntervalMs) || DEFAULT_TICK_INTERVAL_MS;
  const staleAfterMs = Math.round(intervalMs * FRESHNESS_MULTIPLIER);
  const lastRunAt = timestamp(source.lastRunAt ?? source.lastSuccessAt);
  const lastStartAt = timestamp(source.lastStartAt);
  const lastStatus = ["ok", "failed", "skipped"].includes(source.lastStatus) ? source.lastStatus : null;
  const lastTickOutcome = source.lastTickOutcome || null;
  const lastTickFinishedAt = timestamp(source.lastTickFinishedAt);
  const lastRunDurationMs = countOrNull(source.lastRunDurationMs);
  const maxTickDurationMs = positiveNumber(source.maxTickDurationMs);
  const overrunBlocked = source.overrunBlocked === true ||
    (lastRunDurationMs !== null && maxTickDurationMs !== null && lastRunDurationMs > maxTickDurationMs);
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
  else if (source.reportedState === "stopped" || source.reportedState === "paused") state = source.reportedState;
  // A control plane whose state cannot be read is not permission and not health.
  else if (source.reportedState === "control_state_unknown") state = "unavailable";
  else if (lastStatus === "failed" || source.reportedState === "failed" || overrunBlocked) state = "failed";
  else if (!everRan) state = "never_run";
  // The freshness gate comes before degraded: a recorded success that is too old is stale even when
  // the record says "healthy" and even when it also missed ticks, so a scheduler that stopped hours
  // ago is reported as not-current rather than merely behind.
  else if (!fresh || source.reportedState === "stale") state = "stale";
  else if (lastTickOutcome === "running" || source.reportedState === "running") state = "running";
  else if ((missedTicks !== null && missedTicks > 1) || source.reportedState === "degraded") state = "degraded";
  else state = "healthy";

  // Freshness and failure are independent facts. A failed old tick is stale as well as failed, and an
  // intentionally disabled scheduler with old history is neither a current tick nor a stale alarm.
  const stale = everRan && fresh === false && !["disabled", "paused", "stopped"].includes(state);
  const failed = state === "failed" || state === "unavailable" || ["interrupted", "incomplete"].includes(lastTickOutcome);
  const lastTickHealthy = lastStatus === "ok" && fresh === true && !overrunBlocked;
  const activelyTicking = source.activelyTicking === true || (lastTickOutcome === "running" && fresh === true);
  const operational = state === "healthy" && runtimeMounted && !stale && !failed;

  return {
    state,
    configured,
    enabled,
    enabledByPolicy: enabled,
    runtimeMounted,
    activelyTicking,
    lastTickHealthy,
    lastTickOutcome,
    lastTickFinishedAt,
    lastRunDurationMs,
    maxTickDurationMs,
    overrunBlocked,
    acknowledgementRequired: overrunBlocked || source.acknowledgementRequired === true,
    stale,
    failed,
    operational,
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
    code: state === "failed"
      ? text(source.code, 60) || (overrunBlocked ? "duration_exceeded_acknowledgement_required" : null)
      : state === "unavailable" ? text(source.code, 60) || "scheduler_unavailable" : null,
    // Executor state is reported next to, never instead of, scheduler state.
    executorEnabled,
    executorAvailable,
    executorDetail,
    detail: state === "not_configured"
      ? "No scheduler is configured for this process, so no tick result is claimed."
      : state === "disabled"
        ? "A scheduler is configured but not enabled."
        : state === "failed"
          ? (overrunBlocked
            ? "The most recent tick exceeded its bound; the next start needs an explicit owner acknowledgement."
            : "The most recent scheduler tick failed.")
          : state === "running"
            ? "A tick is in progress. It has start evidence but no completion evidence yet, so it is not health."
            : state === "unavailable"
              ? "The scheduler's control state could not be read, so no health is claimed."
              : state === "never_run"
            ? "The scheduler is configured but no tick has ever been recorded."
            : state === "degraded"
              ? "The scheduler has missed more than one expected tick."
              : state === "stale"
                ? "The last successful tick is older than the freshness window, so it is not current health."
                : "The last successful tick is recent and no failure is recorded."
  };
}
