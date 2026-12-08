/**
 * Compatibility adapter for scheduler unification.
 *
 * The bounded scheduler owns the durable tick ledger, the overlap lock and the failure threshold, but
 * its result vocabulary is not the one callers already depend on: unconfigured it answers
 * `code: "disabled"`, and the maintenance result of the legacy tick sits inside `result`. The four
 * AX<->Nexus integration tests pin the legacy contract, so the two cannot simply be swapped.
 *
 * Authorization (Mission 073-S). This adapter is the only place that translates an authenticated HTTP
 * caller into scheduler permission, and the translation is deliberately narrow:
 *
 *   - `authorization: "manual"`    one Ax command credential, exactly one bounded tick. The bounded
 *                                  scheduler receives `oneShot`, so the durable `enabled` flag stays
 *                                  false and recurrence is never armed as a side effect.
 *   - `authorization: "recurring"` the external scheduler credential. It receives no exception: the
 *                                  durable `enabled` gate applies exactly as before.
 *   - anything else                refused. There is no default, so a caller that forgets to state its
 *                                  authorization cannot silently obtain the manual exception.
 *
 * The authorization value comes from the credential that authenticated the request (see
 * `requireScheduler` in command-routes.mjs). It is never read from `trigger`, the route name or the
 * request body.
 *
 * Fail-closed execution record. Every executed tick must be classifiable in the durable ledger. When
 * the ledger or migration 0033 is unavailable there is NO fallback to the raw legacy scheduler: a
 * tick whose authorization cannot be recorded is refused instead of run, because an unrecorded
 * execution is indistinguishable from a recurring one that bypassed its gate.
 *
 * The adapter never reports `ok: true` for a tick that did not execute.
 */

export const SCHEDULER_COMPAT_VERSION = 2;

/** The only two authorization classes a tick may execute under. */
export const SCHEDULER_AUTHORIZATIONS = Object.freeze(["manual", "recurring"]);

/** Mirrors the legacy scheduler's clamp: at most this many missed ticks are reported as such. */
export const MISSED_TICK_WINDOW = 144;

const FAILURE_CODES = new Set([
  "disabled", "stopped", "paused", "overlap", "tick_run_conflict", "lock_unavailable",
  "duration_exceeded", "failure_threshold", "tick_ledger_unavailable", "scheduler_not_configured",
  "scheduler_authorization_required", "tick_run_authorization_schema_missing"
]);

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeAuthorization(value) {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return SCHEDULER_AUTHORIZATIONS.includes(text) ? text : null;
}

function cleanTrigger(value, fallback) {
  const text = String(value === null || value === undefined ? "" : value).replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 80) : fallback;
}

/**
 * @param {object} options
 * @param {object} options.bounded     the bounded scheduler ({ tick, status })
 * @param {Function} [options.legacy]  () => legacy scheduler, read for status fields only. It is never
 *   used to execute a tick: the legacy scheduler has no authorization class and no enabled gate.
 */
export function createSchedulerCompat({ bounded, legacy = null, intervalMs = 300_000, log = console } = {}) {
  if (!bounded || typeof bounded.tick !== "function" || typeof bounded.status !== "function") {
    throw new Error("scheduler compat requires a bounded scheduler with tick and status.");
  }

  /**
   * One tick. The bounded scheduler is authoritative; the legacy tick runs inside it as runOnce, so
   * there is still exactly one maintenance implementation.
   */
  async function tick({ trigger = "manual", authorization = null } = {}) {
    const executionClass = normalizeAuthorization(authorization);
    const label = cleanTrigger(trigger, executionClass === "manual" ? "manual" : "scheduled");

    // An unrecognized or absent authorization is refused before the scheduler is touched. This is the
    // fail-closed default: the manual exception is never inferred.
    if (!executionClass) {
      return {
        ok: false,
        ran: false,
        tickId: null,
        trigger: label,
        code: "scheduler_authorization_required",
        reason: "scheduler_authorization_required",
        bounded: {
          version: SCHEDULER_COMPAT_VERSION,
          code: "scheduler_authorization_required",
          executionClass: null,
          oneShot: false,
          authorizationRequired: true
        }
      };
    }

    // Only an explicitly manual authorization receives the one-shot exception. A recurring tick keeps
    // the durable `enabled` gate, which is the whole point of separating the two credentials.
    const oneShot = executionClass === "manual";
    const outcome = await bounded.tick({ trigger: label, oneShot, executionClass });

    const inner = isObject(outcome?.result) ? outcome.result : null;
    const executed = outcome?.ok === true && outcome?.ran !== false;
    const base = inner ? { ...inner } : {};

    if (executed) {
      return {
        ...base,
        ok: true,
        tickId: outcome.runId || base.tickId || null,
        trigger: label,
        ran: true,
        // Bounded evidence is additive; nothing in `base` is rewritten.
        bounded: {
          version: SCHEDULER_COMPAT_VERSION,
          outcome: outcome.outcome || null,
          counters: outcome.counters || {},
          consecutiveFailures: Number(outcome.consecutiveFailures || 0),
          emergencyStop: outcome.emergencyStop === true,
          oneShot,
          executionClass,
          // Preserve the bounded scheduler's same-tick supervision evidence at the HTTP boundary.
          // Without this field, callers could see ok:true while the observe pass remained invisible.
          supervision: outcome.supervision || null
        }
      };
    }

    const code = String(outcome?.code || (outcome?.ran === false ? "not_run" : "scheduler_failed"));
    return {
      ...base,
      ok: false,
      tickId: outcome?.runId || base.tickId || null,
      trigger: label,
      ran: outcome?.ran === true,
      code,
      reason: FAILURE_CODES.has(code) ? code : "scheduler_tick_failed",
      // A failure is reported as a failure. The inner result, when one exists, is preserved for
      // diagnosis rather than dropped or turned into a success.
      bounded: {
        version: SCHEDULER_COMPAT_VERSION,
        code,
        outcome: outcome?.outcome || null,
        counters: outcome?.counters || {},
        oneShot,
        executionClass,
        // The durable ledger could not record (or could not accept) this run. No work was performed
        // and there is no legacy fallback that would perform it unclassified.
        unrecorded: code === "tick_run_authorization_schema_missing" || code === "tick_ledger_unavailable"
      }
    };
  }

  /**
   * Status keeps every legacy field callers read and adds the bounded view. `missedBeyondWindow` is
   * derived here from the bounded last-run timestamp and interval, so there is still one source of
   * truth for elapsed time. `lastRun.executionClass` comes from the durable authorization row.
   */
  async function status() {
    const legacyStatus = typeof legacy === "function"
      ? await Promise.resolve().then(legacy).then(value => (value && typeof value.status === "function" ? value.status() : value)).catch(() => null)
      : null;
    const boundedStatus = await bounded.status();
    const interval = Number(boundedStatus?.intervalMs || intervalMs) || intervalMs;
    const startedMs = boundedStatus?.lastRun?.startedAt ? Date.parse(boundedStatus.lastRun.startedAt) : NaN;
    const missedRaw = Number.isFinite(startedMs) ? Math.max(0, Math.floor((Date.now() - startedMs) / interval) - 1) : null;
    // The legacy status surface reports at most MISSED_TICK_WINDOW missed ticks; the excess is the
    // operator's real signal that a window was lost, so it is reported, not folded into the count.
    const missedTicks = missedRaw === null ? 0 : Math.min(MISSED_TICK_WINDOW, missedRaw);
    return {
      ...(isObject(legacyStatus) ? legacyStatus : {}),
      ok: boundedStatus?.ok !== false,
      enabled: boundedStatus?.enabled === true,
      state: boundedStatus?.state || "unknown",
      intervalMs: interval,
      missedTicks,
      missedBeyondWindow: missedRaw === null ? null : Math.max(0, missedRaw - MISSED_TICK_WINDOW),
      lastRun: boundedStatus?.lastRun || null,
      bounded: boundedStatus
    };
  }

  return { tick, status, bounded };
}
