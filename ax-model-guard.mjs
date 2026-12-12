/**
 * Bounded model execution.
 *
 * AUTH-001 P0: a route that can spend money must have a caller budget, not only a credential.
 * This gate is deliberately process-local and honest about it: with several instances the effective
 * ceiling multiplies, and `status()` reports that instead of implying a global cap. The durable
 * spend ledger stays in the provider/accounting layer.
 *
 * It bounds three separate things because they fail differently:
 *   - concurrency: protects the instance from one caller driving many model calls at once;
 *   - request rate: protects against a fast loop of small calls;
 *   - daily budget: protects against slow, sustained spend that never trips either of the above.
 *
 * A refused acquisition never starts a provider call.
 */

const DEFAULTS = Object.freeze({
  maxConcurrent: 2,
  rateMax: 60,
  windowMs: 60_000,
  dailyBudget: 500
});

function positive(value, fallback, floor = 1) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.max(floor, Math.floor(parsed)) : fallback;
}

export function createModelGate({ env = process.env, now = () => Date.now() } = {}) {
  const limits = Object.freeze({
    maxConcurrent: positive(env.AX_MODEL_MAX_CONCURRENT, DEFAULTS.maxConcurrent),
    rateMax: positive(env.AX_MODEL_RATE_MAX, DEFAULTS.rateMax),
    windowMs: positive(env.AX_MODEL_RATE_WINDOW_MS, DEFAULTS.windowMs, 1000),
    dailyBudget: positive(env.AX_MODEL_DAILY_BUDGET, DEFAULTS.dailyBudget)
  });

  let inFlight = 0;
  let budgetDay = null;
  let spentToday = 0;
  const buckets = new Map();

  function dayKey(at) {
    return new Date(at).toISOString().slice(0, 10);
  }

  function rollBudget(at) {
    const key = dayKey(at);
    if (budgetDay !== key) {
      budgetDay = key;
      spentToday = 0;
    }
  }

  /**
   * @param {{actor?: string, route?: string}} request
   * @returns {{ok: true, release: () => void} | {ok: false, status: number, code: string, retryAfterMs?: number, limit?: number}}
   */
  function acquire({ actor = "anonymous", route = "model" } = {}) {
    const at = now();
    rollBudget(at);

    if (spentToday >= limits.dailyBudget) {
      return { ok: false, status: 429, code: "model_budget_exhausted", limit: limits.dailyBudget };
    }
    if (inFlight >= limits.maxConcurrent) {
      return { ok: false, status: 429, code: "model_concurrency_limited", limit: limits.maxConcurrent };
    }

    const key = String(actor || "anonymous");
    const bucket = buckets.get(key);
    if (!bucket || at - bucket.start >= limits.windowMs) {
      buckets.set(key, { start: at, count: 1 });
    } else {
      bucket.count += 1;
      if (bucket.count > limits.rateMax) {
        return {
          ok: false,
          status: 429,
          code: "model_rate_limited",
          limit: limits.rateMax,
          retryAfterMs: Math.max(0, limits.windowMs - (at - bucket.start))
        };
      }
    }

    inFlight += 1;
    spentToday += 1;
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        inFlight = Math.max(0, inFlight - 1);
      }
    };
  }

  /**
   * Wrap a handler's model work. The slot is released in `finally`, including on a thrown error, so a
   * provider failure cannot leak capacity.
   */
  async function run({ actor, route }, work) {
    const slot = acquire({ actor, route });
    if (!slot.ok) {
      const error = new Error(slot.code);
      error.code = slot.code;
      error.status = slot.status;
      error.retryAfterMs = slot.retryAfterMs;
      error.limit = slot.limit;
      throw error;
    }
    try {
      return await work();
    } finally {
      slot.release();
    }
  }

  function status() {
    return {
      ok: true,
      limits: { ...limits },
      inFlight,
      spentToday,
      day: budgetDay,
      scope: "process-local",
      note: "Limits are enforced per process; several instances multiply the effective ceiling. A refused slot never starts a provider call."
    };
  }

  return Object.freeze({ acquire, run, status, limits });
}

/** A plain send for a refused slot. Never a provider call, never a task write. */
export function sendModelRefusal(res, refusal = {}) {
  if (refusal.retryAfterMs) res.setHeader("retry-after", String(Math.ceil(refusal.retryAfterMs / 1000)));
  return res.status(refusal.status || 429).json({
    ok: false,
    code: refusal.code || "model_capacity_limited",
    error: refusal.code === "model_budget_exhausted"
      ? "The daily model budget for this process is exhausted. No provider call was made."
      : refusal.code === "model_rate_limited"
        ? "Too many model requests for this credential in the current window. No provider call was made."
        : "The model concurrency limit for this process is reached. No provider call was made.",
    limit: refusal.limit ?? null
  });
}
