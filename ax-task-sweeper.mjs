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
 */
export function createTaskSweeper({
  query, enabled = false, intervalMs = DEFAULT_SWEEP_INTERVAL_MS, sweep = sweepExpiredLeases,
  log = console, now = null
} = {}) {
  let timer = null;
  let inFlight = false;
  const sweepOnce = async () => {
    if (!enabled) return { ok: true, skipped: "disabled" };
    if (typeof query !== "function") return { ok: false, code: "sweeper_storage_unavailable" };
    if (inFlight) return { ok: true, skipped: "overlap" };
    inFlight = true;
    try {
      const result = await sweep({
        query,
        now: typeof now === "function" ? () => new Date(now()).toISOString() : undefined
      });
      return result;
    } catch (error) {
      const code = String(error?.code || error?.message || "sweep_failed").slice(0, 80);
      log.warn?.("AX_TASK_SWEEPER_FAILED", code);
      return { ok: false, code: "sweep_failed" };
    } finally {
      inFlight = false;
    }
  };
  return {
    enabled,
    intervalMs,
    running: () => timer !== null,
    sweepOnce,
    start() {
      if (!enabled || timer) return this;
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
