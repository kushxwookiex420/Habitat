import { sweepExpiredLeases } from "./ax-task-deliveries.mjs";

export const SWEEPER_FLAG = "HABITAT_TASK_SWEEPER_ENABLED";
export const SWEEPER_INTERVAL_ENV = "HABITAT_TASK_SWEEPER_INTERVAL_MS";
export const MIN_SWEEP_INTERVAL_MS = 5_000;
export const DEFAULT_SWEEP_INTERVAL_MS = 30_000;

export function sweeperEnabled(env = process.env) {
  return String(env[SWEEPER_FLAG] || "").trim().toLowerCase() === "true";
}

/** A configured interval must be a whole number of milliseconds at or above the safe minimum. */
export function resolveSweepInterval(value, min = MIN_SWEEP_INTERVAL_MS) {
  if (value === undefined || value === null || String(value).trim() === "") return { ok: true, intervalMs: DEFAULT_SWEEP_INTERVAL_MS };
  const parsed = Number(String(value).trim());
  if (!Number.isInteger(parsed)) return { ok: false, code: "sweep_interval_invalid" };
  if (parsed < min) return { ok: false, code: "sweep_interval_too_small", min };
  return { ok: true, intervalMs: parsed };
}

/**
 * Guarded recovery sweep. Disabled by default; one sweep at a time; every failure is logged as a
 * bounded code and swallowed so a missing table or a transient D1 error can never stop the server.
 *
 * When a `fenceCheck` is supplied, every sweep rechecks the durable fence before any query and
 * fails closed unless the fence is readable and explicitly enabled. No timer is created at
 * construction. `applyFence` is the only runtime path that starts the timer: it requires both the
 * configured env flag and an explicitly enabled, readable fence.
 */
export function createTaskSweeper({
  query, enabled = false, intervalMs = DEFAULT_SWEEP_INTERVAL_MS, sweep = sweepExpiredLeases,
  fenceCheck = null, log = console, now = () => Date.now()
} = {}) {
  let timer = null;
  let inFlight = false;
  let lastFence = null;
  let lastCheckAt = null;
  let lastRunAt = null;
  let lastResult = null;

  const isoNow = () => new Date(now()).toISOString();

  const recordFence = (observation) => {
    lastFence = {
      readable: observation?.readable === true,
      enabled: observation?.readable === true && observation?.enabled === true
    };
    return lastFence;
  };

  async function readFence() {
    lastCheckAt = isoNow();
    if (typeof fenceCheck !== "function") return { readable: true, enabled: true };
    try {
      const observation = await fenceCheck();
      return recordFence(observation);
    } catch {
      return recordFence({ readable: false, enabled: false });
    }
  }

  const status = () => {
    const fenceReadable = lastFence ? lastFence.readable === true : false;
    const fenceEnabled = lastFence ? lastFence.readable === true && lastFence.enabled === true : false;
    return {
      observed: true,
      source: "system_status",
      configuredEnabled: enabled === true,
      fenceReadable,
      fenceEnabled,
      effectiveEnabled: enabled === true && fenceReadable && fenceEnabled,
      timerRunning: timer !== null,
      inFlight,
      intervalMs,
      lastCheckAt,
      lastRunAt,
      lastResult
    };
  };

  const sweepOnce = async () => {
    if (!enabled) return { ok: true, skipped: "disabled" };
    if (typeof query !== "function") return { ok: false, code: "sweeper_storage_unavailable" };
    if (inFlight) return { ok: true, skipped: "overlap" };
    if (typeof fenceCheck === "function") {
      const fence = await readFence();
      // Recheck after the await: two callers can both pass the first check while the durable fence
      // read is in flight. Only one may enter the sweep.
      if (inFlight) return { ok: true, skipped: "overlap" };
      if (!fence.readable) {
        lastResult = { ok: false, skipped: "fence_unknown" };
        if (timer) { clearInterval(timer); timer = null; }
        return { ok: true, skipped: "fence_unknown" };
      }
      if (!fence.enabled) {
        lastResult = { ok: true, skipped: "fenced" };
        if (timer) { clearInterval(timer); timer = null; }
        return { ok: true, skipped: "fenced" };
      }
    }
    inFlight = true;
    try {
      const result = await sweep({ query, now: () => new Date(now()).toISOString() });
      lastRunAt = isoNow();
      lastResult = result;
      return result;
    } catch (error) {
      const code = String(error?.code || error?.message || "sweep_failed").slice(0, 80);
      log.warn?.("AX_TASK_SWEEPER_FAILED", code);
      lastResult = { ok: false, code: "sweep_failed" };
      return { ok: false, code: "sweep_failed" };
    } finally {
      inFlight = false;
    }
  };

  return {
    enabled,
    intervalMs,
    running: () => timer !== null,
    status,
    applyFence(observation) {
      const fence = recordFence(observation);
      if (enabled && fence.readable && fence.enabled) {
        this.start();
      } else {
        this.stop();
      }
      return status();
    },
    sweepOnce,
    start() {
      if (!enabled || timer) return this;
      if (typeof fenceCheck === "function" && !(lastFence && lastFence.readable === true && lastFence.enabled === true)) return this;
      timer = setInterval(() => { void sweepOnce(); }, intervalMs);
      timer.unref?.();
      return this;
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      return this;
    }
  };
}

/**
 * Fail-closed configuration: when the flag is on but the interval is invalid or below the safe
 * minimum, the sweeper stays off. Nothing is substituted and nothing is scheduled.
 */
export function resolveSweeperConfig(env = process.env) {
  const requested = sweeperEnabled(env);
  if (!requested) return { ok: true, enabled: false, intervalMs: DEFAULT_SWEEP_INTERVAL_MS };
  const interval = resolveSweepInterval(env[SWEEPER_INTERVAL_ENV]);
  if (!interval.ok) return { ok: false, enabled: false, code: interval.code, detail: interval };
  return { ok: true, enabled: true, intervalMs: interval.intervalMs };
}
