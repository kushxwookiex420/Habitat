/**
 * Compatibility adapter for scheduler unification.
 *
 * The bounded scheduler owns the durable tick ledger, the overlap lock and the failure threshold, but
 * its result vocabulary is not the one callers already depend on: unconfigured it answers
 * `code: "disabled"`, and the maintenance result of the legacy tick sits inside `result`. The four
 * AX<->Nexus integration tests pin the legacy contract, so the two cannot simply be swapped.
 *
 * This adapter is the single translation point: it drives the bounded scheduler, passes the legacy
 * tick's own return value through unchanged, adds bounded metadata, and never reports `ok: true` for
 * a tick that did not execute. Readiness is enabled on demand through `configure`, which is
 * scheduling permission only - it does not touch executor permission, the worker or recovery.
 */

export const SCHEDULER_COMPAT_VERSION = 1;

/** Mirrors the legacy scheduler's clamp: at most this many missed ticks are reported as such. */
export const MISSED_TICK_WINDOW = 144;

const FAILURE_CODES = new Set([
  "disabled", "stopped", "paused", "overlap", "tick_run_conflict", "lock_unavailable",
  "duration_exceeded", "failure_threshold", "tick_ledger_unavailable", "scheduler_not_configured"
]);

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {object} options
 * @param {object} options.bounded     the bounded scheduler ({ tick, status, configure })
 * @param {Function} options.legacy    () => legacy scheduler, used for status fields only
 * @param {boolean} [options.autoEnable] legacy fallback that persists scheduling permission. Off by
 *   default: a manual tick is allowed to run once through `oneShot`, without turning on the recurring
 *   schedule behind it.
 */
export function createSchedulerCompat({ bounded, legacy = null, autoEnable = false, intervalMs = 300_000, log = console } = {}) {
  if (!bounded || typeof bounded.tick !== "function" || typeof bounded.status !== "function") {
    throw new Error("scheduler compat requires a bounded scheduler with tick and status.");
  }

  async function enableScheduling() {
    if (!autoEnable || typeof bounded.configure !== "function") return false;
    try {
      await bounded.configure({ enabled: true, intervalMs });
      return true;
    } catch (error) {
      log.warn?.("SCHEDULER_COMPAT_CONFIGURE_FAILED " + String(error?.message || error).slice(0, 160));
      return false;
    }
  }

  /**
   * One tick. The bounded scheduler is authoritative; the legacy tick runs inside it as runOnce, so
   * there is still exactly one maintenance implementation.
   */
  async function tick({ trigger = "manual" } = {}) {
    // A manual tick is one bounded unit of work, not a request to enable recurring scheduling. The
    // bounded scheduler accepts `oneShot` for exactly this case, so the durable enabled flag stays
    // false and a later status read cannot misrepresent the schedule as active.
    let outcome = await bounded.tick({ trigger, oneShot: true });
    let configuredOnDemand = false;
    if (outcome?.ok === false && outcome.code === "disabled" && await enableScheduling()) {
      configuredOnDemand = true;
      outcome = await bounded.tick({ trigger, oneShot: true });
    }

    // The bounded scheduler owns the tick only where its durable ledger exists. Without migration
    // 0028 it refuses with `tick_ledger_unavailable`; falling back to the legacy scheduler keeps the
    // single maintenance implementation running, and the response says so instead of reporting a
    // bounded success that did not happen.
    let fallback = null;
    if (outcome?.ok === false && outcome.code === "tick_ledger_unavailable" && typeof legacy === "function") {
      const legacyScheduler = await Promise.resolve().then(legacy).catch(() => null);
      if (legacyScheduler && typeof legacyScheduler.tick === "function") {
        const legacyOutcome = await legacyScheduler.tick({ trigger });
        fallback = "legacy_tick_ledger_unavailable";
        return {
          ...(isObject(legacyOutcome) ? legacyOutcome : {}),
          ok: legacyOutcome?.ok === true,
          tickId: legacyOutcome?.tickId || null,
          trigger,
          ran: legacyOutcome?.ok === true,
          bounded: { version: SCHEDULER_COMPAT_VERSION, code: "tick_ledger_unavailable", degraded: true, fallback }
        };
      }
    }

    const inner = isObject(outcome?.result) ? outcome.result : null;
    const executed = outcome?.ok === true && outcome?.ran !== false;
    const base = inner ? { ...inner } : {};

    if (executed) {
      return {
        ...base,
        ok: true,
        tickId: outcome.runId || base.tickId || null,
        trigger,
        ran: true,
        // Bounded evidence is additive; nothing in `base` is rewritten.
        bounded: {
          version: SCHEDULER_COMPAT_VERSION,
          outcome: outcome.outcome || null,
          counters: outcome.counters || {},
          consecutiveFailures: Number(outcome.consecutiveFailures || 0),
          emergencyStop: outcome.emergencyStop === true,
          oneShot: true,
          configuredOnDemand,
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
      trigger,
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
        oneShot: true,
        configuredOnDemand
      }
    };
  }

  /**
   * Status keeps every legacy field callers read and adds the bounded view. `missedBeyondWindow` is
   * derived here from the bounded last-run timestamp and interval, so there is still one source of
   * truth for elapsed time.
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

  return { tick, status, enableScheduling, bounded };
}
