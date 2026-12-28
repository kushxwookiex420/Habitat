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
  "duration_exceeded", "failure_threshold", "tick_ledger_unavailable", "scheduler_not_configured",
  "scheduler_unavailable", "scheduler_protocol_error",
  "overrun_ack_required", "overrun_ack_malformed", "overrun_ack_invalid_time", "overrun_ack_expired",
  "overrun_ack_invalid_nonce", "overrun_ack_invalid", "overrun_ack_invalid_key", "overrun_ack_replayed",
  "overrun_ack_replay_unavailable", "overrun_ack_binding_mismatch", "overrun_ack_not_applicable",
  "overrun_ack_owner_required", "overrun_ack_audit_failed", "overrun_ack_route_required",
  "overrun_ack_claim_required", "overrun_ack_claim_invalid", "overrun_ack_claim_invalid_time",
  "overrun_ack_claim_unavailable"
]);

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {object} options
 * @param {object} options.bounded     the bounded scheduler ({ tick, status, configure })
 * @param {Function} options.legacy    () => legacy scheduler, read-only status fields only. The
 *        legacy tick is never called: without the durable ledger there is no fence, so execution
 *        must be refused instead of falling back to an unfenced scheduler.
 * @param {boolean} [options.autoEnable] opt in to on-demand enabling. Off by default: a manual tick
 *        must never turn recurring scheduling on.
 * @param {Function} [options.authorizeEnable] explicit owner authorization for enabling. Without it,
 *        enabling is refused even when autoEnable is true.
 */
export function createSchedulerCompat({ bounded, legacy = null, autoEnable = false, authorizeEnable = null, intervalMs = 300_000, log = console } = {}) {
  if (!bounded || typeof bounded.tick !== "function" || typeof bounded.status !== "function") {
    throw new Error("scheduler compat requires a bounded scheduler with tick and status.");
  }

  async function enableScheduling() {
    if (!autoEnable || typeof bounded.configure !== "function") return false;
    // Separate, explicit owner authorization is required. A tick carrying a trigger string is not one.
    if (typeof authorizeEnable !== "function") return false;
    let authorized = false;
    try {
      authorized = (await authorizeEnable({ intervalMs })) === true;
    } catch (error) {
      authorized = false;
    }
    if (!authorized) return false;
    try {
      await bounded.configure({ enabled: true, intervalMs });
      return true;
    } catch (error) {
      log.warn?.("SCHEDULER_COMPAT_CONFIGURE_FAILED " + String(error?.message || error).slice(0, 160));
      return false;
    }
  }

  /**
   * Drive the bounded scheduler exactly once and reject a missing or malformed answer. A scheduler
   * that throws or returns something that is not an object cannot prove it ran a fenced tick, so
   * the caller gets a structured refusal instead of an unexamined value.
   */
  async function drive(options) {
    let outcome;
    try {
      outcome = await bounded.tick(options);
    } catch (error) {
      log.warn?.("SCHEDULER_TICK_DRIVE_FAILED " + String(error?.message || error).slice(0, 160));
      return { ok: false, ran: false, code: "scheduler_unavailable" };
    }
    if (!isObject(outcome)) {
      log.warn?.("SCHEDULER_TICK_MALFORMED_OUTCOME");
      return { ok: false, ran: false, code: "scheduler_protocol_error" };
    }
    return outcome;
  }

  /**
   * One tick. The bounded scheduler is authoritative; the legacy tick runs inside it as runOnce, so
   * there is still exactly one maintenance implementation.
   */
  async function tick({ trigger = "manual", runId = null, claimedAcknowledgement = null } = {}) {
    // Forward only the bounded scheduler's durably claimed acknowledgement contract. The claimed
    // object is opaque here: compat never logs, parses or augments it, and never creates a proof.
    const forwarded = { trigger, runId, claimedAcknowledgement };
    let outcome = await drive(forwarded);
    let configuredOnDemand = false;
    if (outcome?.ok === false && outcome.code === "disabled" && await enableScheduling()) {
      configuredOnDemand = true;
      outcome = await drive(forwarded);
    }

    // The bounded scheduler owns the tick only where its durable ledger exists. Without migration
    // 0028 it refuses with `tick_ledger_unavailable`. There is deliberately no fallback: the legacy
    // tick path has no fence, so running it here would let an unreadable ledger turn into an
    // unfenced tick. The refusal is returned before any maintenance or mission work starts.
    if (outcome?.ok === false && outcome.code === "tick_ledger_unavailable") {
      log.warn?.("SCHEDULER_REFUSED_TICK_LEDGER_UNAVAILABLE");
      return {
        ok: false,
        ran: false,
        tickId: null,
        trigger,
        code: "tick_ledger_unavailable",
        reason: "tick_ledger_unavailable",
        error: "The scheduler refused to run: the durable tick ledger is unavailable. Fenced execution requires it, and the unfenced legacy path is disabled.",
        bounded: { version: SCHEDULER_COMPAT_VERSION, code: "tick_ledger_unavailable", degraded: false, fallback: null }
      };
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
          configuredOnDemand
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
    // A closed run is measured from its completion; only a running row has no finish yet.
    const reference = boundedStatus?.lastRun?.finishedAt || boundedStatus?.lastRun?.startedAt;
    const referenceMs = reference ? Date.parse(reference) : NaN;
    const missedRaw = Number.isFinite(referenceMs) ? Math.max(0, Math.floor((Date.now() - referenceMs) / interval) - 1) : null;
    // The legacy status surface reports at most MISSED_TICK_WINDOW missed ticks; the excess is the
    // operator's real signal that a window was lost, so it is reported, not folded into the count.
    const missedTicks = missedRaw === null ? 0 : Math.min(MISSED_TICK_WINDOW, missedRaw);

    // The bounded scheduler's older status projection can label a fresh running row "healthy" and
    // an incomplete row healthy. The compatibility surface is what callers actually read, so it
    // preserves the durable outcome and the blocking overrun instead of repeating that verdict.
    const lastRun = boundedStatus?.lastRun || null;
    const outcome = String(lastRun?.outcome || "").toLowerCase();
    const reportedState = boundedStatus?.state || "unknown";
    const startedMs = lastRun?.startedAt ? Date.parse(lastRun.startedAt) : NaN;
    const finishedMs = lastRun?.finishedAt ? Date.parse(lastRun.finishedAt) : NaN;
    const lastRunDurationMs = Number.isFinite(startedMs) && Number.isFinite(finishedMs)
      ? Math.max(0, finishedMs - startedMs)
      : null;
    const maxTickDurationMs = Number(
      boundedStatus?.maxTickDurationMs ?? boundedStatus?.limits?.maxTickDurationMs
    ) || null;
    const overrunBlocked = lastRunDurationMs !== null && maxTickDurationMs !== null &&
      lastRunDurationMs > maxTickDurationMs;
    let state = reportedState;
    if (!["disabled", "paused", "stopped"].includes(reportedState)) {
      if (outcome === "running") state = "running";
      else if (["failed", "interrupted", "incomplete"].includes(outcome) || overrunBlocked) state = "failed";
    }
    const boundedView = {
      ...(isObject(boundedStatus) ? boundedStatus : {}),
      state,
      lastRun,
      lastRunDurationMs,
      maxTickDurationMs,
      overrunBlocked,
      acknowledgementRequired: overrunBlocked
    };
    return {
      ...(isObject(legacyStatus) ? legacyStatus : {}),
      ok: boundedStatus?.ok !== false,
      enabled: boundedStatus?.enabled === true,
      state,
      intervalMs: interval,
      missedTicks,
      missedBeyondWindow: missedRaw === null ? null : Math.max(0, missedRaw - MISSED_TICK_WINDOW),
      lastRun,
      lastRunDurationMs,
      maxTickDurationMs,
      overrunBlocked,
      acknowledgementRequired: overrunBlocked,
      bounded: boundedView
    };
  }

  return { tick, status, enableScheduling, bounded };
}
