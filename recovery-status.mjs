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
 * Per-capability lifecycle states the tick writes at the point it reaches each capability.
 * `not_attempted` is a fact, not a missing value: it says the run ended before that step.
 */
export const CAPABILITY_LIFECYCLE_STATES = Object.freeze(["not_attempted", "mounted", "unavailable", "failed"]);
const CAPABILITY_WRITES = new Set(["ok", "failed", "not_attempted"]);
const CAPABILITY_RUNS_IN = "scripts/nexus-tick.mjs";

/**
 * One capability's evidence, as the tick recorded it.
 *
 * The run row proves that the one-shot entrypoint started. It does not prove that handoff
 * reconciliation, the admission sweep or the checkpoint store was reached: the tick writes its row
 * before any of them, and each can fail on its own. So only the recorded per-capability fact is
 * used, and a capability with no fact is not mounted. A zero counter is never evidence either.
 *
 * `mounted` is reserved for a recorded successful mount. An unavailable dependency or a failed
 * invocation is attempted, not mounted, and never raises `mountedCount`.
 */
const EVIDENCE_CODES = Object.freeze({
  missing: ["capability_evidence_missing", "The durable run recorded no lifecycle evidence for this capability, so it is not claimed."],
  unavailable: ["capability_evidence_unavailable", "The capability evidence store could not be read, so no mount is claimed."],
  malformed: ["capability_evidence_malformed", "The stored capability evidence could not be read as evidence, so no mount is claimed."]
});

function notMounted(code, detail, at) {
  return {
    attempted: false,
    mounted: false,
    available: false,
    invoked: false,
    work: null,
    lifecycle: "not_mounted",
    runsIn: CAPABILITY_RUNS_IN,
    lastRunAt: at,
    code,
    detail
  };
}

function workOf(entry) {
  if (!entry || entry.work === null || entry.work === undefined) return null;
  const number = Number(entry.work);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : null;
}

function capabilityEvidence(spec, raw, runAt, evidenceState = "ok") {
  const entry = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
  const state = entry && CAPABILITY_LIFECYCLE_STATES.includes(entry.state) ? entry.state : null;
  const at = timestamp(entry?.at) || runAt;
  const code = text(entry?.code, 60);
  const work = workOf(entry);
  if (!entry || state === null) {
    const fallback = EVIDENCE_CODES[evidenceState] || EVIDENCE_CODES.missing;
    return notMounted(fallback[0], fallback[1], at);
  }
  if (state === "not_attempted") {
    return {
      ...notMounted(code || "capability_not_attempted", "The tick ended before this capability was reached.", at),
      lifecycle: "not_attempted"
    };
  }
  if (state === "unavailable") {
    return {
      attempted: true,
      mounted: false,
      available: false,
      invoked: false,
      work,
      lifecycle: "unavailable",
      runsIn: CAPABILITY_RUNS_IN,
      lastRunAt: at,
      code: code || "capability_unavailable",
      detail: "The capability was invoked but its dependency was not available, so it reports no result."
    };
  }
  if (state === "failed") {
    return {
      attempted: true,
      mounted: false,
      available: false,
      invoked: true,
      work,
      lifecycle: "failed",
      lastResult: "failed",
      runsIn: CAPABILITY_RUNS_IN,
      lastRunAt: at,
      code: code || "capability_failed",
      detail: "The capability was invoked and reported a failure."
    };
  }
  // mounted. For checkpoint persistence the store being mounted is separate from a write that
  // actually succeeded, so only a recorded write result is a result.
  const writes = CAPABILITY_WRITES.has(entry.writes) ? entry.writes : null;
  const store = text(entry.store, 20);
  if (spec.id === "checkpointPersistence" && !store) {
    return {
      attempted: true,
      mounted: false,
      available: false,
      invoked: false,
      work,
      lifecycle: "unavailable",
      runsIn: CAPABILITY_RUNS_IN,
      lastRunAt: at,
      code: code || "checkpoint_store_unavailable",
      detail: "Mounted without a checkpoint store; persistence is not available."
    };
  }
  const recorded = RESULTS.has(entry.lastResult) ? entry.lastResult : null;
  const lastResult = writes === "failed" ? "failed" : writes === "ok" ? "ok" : recorded;
  if (lastResult === "failed") {
    return {
      attempted: true,
      mounted: false,
      available: false,
      invoked: true,
      work,
      lifecycle: "failed",
      lastResult: "failed",
      runsIn: CAPABILITY_RUNS_IN,
      lastRunAt: at,
      code: code || "capability_failed",
      detail: "The capability was invoked and reported a failure."
    };
  }
  // A successful call that changed nothing is an invocation, not completed recovery work. A mount
  // with no result at all (no checkpoint write attempted) stays unverified, not "no work".
  const lifecycle = lastResult === null ? "mounted_unverified" : work === 0 ? "invoked_no_work" : "observed";
  return {
    attempted: true,
    mounted: true,
    available: true,
    invoked: true,
    work,
    lifecycle,
    lastResult,
    runsIn: CAPABILITY_RUNS_IN,
    lastRunAt: at,
    code,
    detail: spec.id === "checkpointPersistence"
      ? "Mounted with the " + store + " checkpoint store" +
        (writes === "ok" ? "; a checkpoint write succeeded."
          : writes === "failed" ? "; a checkpoint write failed."
            : "; no checkpoint write was attempted in this run.")
      : work === 0
        ? "Invoked successfully; this run found no work for it."
        : "Invoked in the one-shot tick that wrote the latest durable run."
  };
}

/**
 * Capability evidence from the durable run record itself.
 *
 * Only a `nexus-tick` row in a known outcome is considered, because only that entrypoint mounts these
 * components. Within such a row, each capability is read from its own recorded lifecycle state. A row
 * written by an older build has no evidence at all, and every capability is then reported as not
 * mounted with code `capability_evidence_missing`.
 */
export function recoveryCapabilitiesFromRun(run = null) {
  const row = run && typeof run === "object" ? run : null;
  if (!row || row.owner !== "nexus-tick" || !RUN_OUTCOMES.has(row.outcome)) return {};
  const at = timestamp(row.finishedAt) || timestamp(row.startedAt);
  if (!at) return {};
  const evidence = row.capabilities && typeof row.capabilities === "object" && !Array.isArray(row.capabilities)
    ? row.capabilities
    : {};
  // "ok" | "missing" | "unavailable" | "malformed". An unreadable store is reported as such, not
  // as a run that recorded nothing.
  const evidenceState = typeof row.capabilityEvidence === "string" ? row.capabilityEvidence : "ok";
  const capabilities = {};
  for (const spec of RECOVERY_CAPABILITIES) {
    capabilities[spec.id] = capabilityEvidence(spec, evidence[spec.id], at, evidenceState);
  }
  return capabilities;
}

const CAPABILITY_OUTPUT_STATES = new Set([
  "not_mounted", "not_attempted", "unavailable", "failed", "invoked_no_work", "observed", "mounted_unverified"
]);

function capability(spec, observed) {
  const source = observed && typeof observed === "object" ? observed : {};
  const lifecycle = CAPABILITY_OUTPUT_STATES.has(source.lifecycle) ? source.lifecycle : null;
  // A lifecycle fact outranks the older mounted/available pair. `failed` and `unavailable` are never
  // mounted, whatever a caller or an older projector put in those fields.
  const claimedMounted = source.mounted === true;
  const mounted = lifecycle !== null
    ? lifecycle === "mounted_unverified" || lifecycle === "observed" || lifecycle === "invoked_no_work"
    : claimedMounted;
  const available = mounted && source.available !== false;
  const lastResult = RESULTS.has(source.lastResult) ? source.lastResult : null;
  const lastRunAt = timestamp(source.lastRunAt);
  const code = text(source.code, 60);
  const attempted = source.attempted === true || mounted || lifecycle === "failed" || lifecycle === "unavailable";
  const invoked = source.invoked === true || lifecycle === "failed";
  const work = Number(source.work) >= 0 && source.work !== null && source.work !== undefined && Number.isFinite(Number(source.work))
    ? Math.floor(Number(source.work))
    : null;

  let state;
  if (lifecycle) state = lifecycle;
  else if (!mounted) state = "not_mounted";
  else if (!available) state = "unavailable";
  else if (lastResult === "failed") state = "failed";
  else if (lastResult) state = "observed";
  else state = "mounted_unverified";

  const resolvedMounted = mounted && state !== "failed" && state !== "unavailable";
  const resolvedAvailable = resolvedMounted && available && state !== "failed";

  return {
    id: spec.id,
    label: spec.label,
    implemented: true,
    attempted,
    mounted: resolvedMounted,
    available: resolvedAvailable,
    invoked,
    work,
    runsIn: text(source.runsIn, 80) || spec.runsIn,
    state,
    lastResult: state === "observed" || state === "invoked_no_work" ? lastResult : state === "failed" ? "failed" : null,
    lastRunAt: ["observed", "invoked_no_work", "failed", "unavailable"].includes(state) ? lastRunAt : null,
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
  // The durable run record outranks a caller's claim. A caller can observe a component in this
  // process, but it cannot upgrade a run whose record says otherwise: otherwise a stale projector
  // in another module could report a mount the durable record never proved.
  const authoritative = Object.keys(derived).length > 0;
  const capabilities = {};
  for (const spec of RECOVERY_CAPABILITIES) {
    const observed = authoritative
      ? derived[spec.id]
      : (source[spec.id] !== undefined ? source[spec.id] : derived[spec.id]);
    capabilities[spec.id] = capability(spec, observed);
  }

  const mounted = Object.values(capabilities).filter(item => item.mounted);
  const observed = Object.values(capabilities).filter(item => item.state === "observed");
  const idle = Object.values(capabilities).filter(item => item.state === "invoked_no_work");
  const attempted = Object.values(capabilities).filter(item => item.attempted);
  const failing = Object.values(capabilities).filter(item => item.state === "failed");
  const unavailable = Object.values(capabilities).filter(item => item.state === "unavailable");

  const staleAfterMs = positiveNumber(source.staleAfterMs) || DEFAULT_RUN_FRESH_MS;
  const lastRun = runSummary(source.run, { nowMs, staleAfterMs });
  const runOutcome = lastRun?.outcome || null;
  const runFailed = runOutcome === "failed" || runOutcome === "interrupted" || runOutcome === "incomplete";
  const runOk = runOutcome === "ok" && lastRun.fresh === true;
  const runStale = (runOutcome === "ok" || runOutcome === "running") && lastRun.fresh === false;
  const runRunning = runOutcome === "running" && lastRun.fresh === true;
  // A successful run that proves no capability was mounted is not recovery health. The entrypoint
  // ran; nothing says handoff, admission or checkpoint persistence was reached or worked.
  const unproven = runOk && mounted.length === 0;
  // Why no mount is claimed: a missing record, an unreadable store or unreadable evidence.
  const evidenceCode = Object.values(capabilities).map(item => item.code).find(Boolean) || "capability_evidence_missing";
  const lastSuccessfulRunAt = unproven
    ? null
    : timestamp(source.lastSuccessfulRunAt) || (runOutcome === "ok" ? lastRun.finishedAt : null);

  let state;
  if (source.ok === false) state = "unavailable";
  // A closed run older than the window is stale before it is anything else. Its capabilities can
  // still be unavailable, but the dominant fact is that no current evidence exists.
  else if (runStale) state = "stale";
  else if (runFailed || failing.length || unavailable.length || unproven) state = "degraded";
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
        : unproven
          ? "The last durable run completed but recorded no capability lifecycle evidence, so no recovery mount is claimed."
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
    // Attempted includes failed and unavailable mounts: a component that was reached and did not
    // work is not "not mounted", and it is not "mounted" either.
    attemptedCount: attempted.length,
    invokedNoWorkCount: idle.length,
    workPerformed: Object.fromEntries(Object.values(capabilities).map(item => [item.id, item.work])),
    lastSuccessfulRunAt,
    lastRun,
    staleAfterMs,
    // A run timestamp is only a success record when neither the run nor a mounted capability failed.
    lastResult: runOutcome
      ? (runOutcome === "ok"
        ? (failing.length ? "failed" : unproven ? null : "ok")
        : runOutcome === "running" ? null : "failed")
      : failing.length ? "failed" : observed.length ? "ok" : null,
    lastFailure: runFailed
      ? { capabilities: [], code: lastRun.code || "recovery_run_failed", at: lastRun.finishedAt || lastRun.startedAt }
      : unproven
        ? { capabilities: [], code: evidenceCode, at: lastRun.finishedAt || lastRun.startedAt }
        : failing.length || unavailable.length
          ? {
            capabilities: (failing.length ? failing : unavailable).map(item => item.id),
            code: (failing[0] || unavailable[0]).code || "recovery_failed",
            at: (failing[0] || unavailable[0]).lastRunAt
          }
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
