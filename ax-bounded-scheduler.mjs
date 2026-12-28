/**
 * Bounded autonomous scheduler.
 *
 * The scheduler is a *policy* wrapper around the existing one-shot tick. It owns no timer, starts no
 * interval and schedules nothing on its own: `tick()` is the only entry point, so nothing can begin
 * running because a process happened to boot. It reuses the durable tick-run ledger
 * (`ax-tick-run-repository.mjs`) for every execution record and the execution control plane for the
 * global state, so scheduler health is never a second opinion about the same facts.
 *
 * Where each fact lives (one source of truth per concept):
 *   - execution state, execution limits  -> the control plane (`controls.snapshot()` / `setLimits`)
 *   - scheduling policy (enabled, interval, failure streak, overlap lock) -> this module's durable
 *     settings row, because only the scheduler decides when it may run
 *   - what actually ran                   -> the tick-run ledger
 *
 * Safety properties this module is expected to hold:
 *   - disabled by default, and refusal is explicit (`disabled`)
 *   - never runs while paused or stopped (`paused` / `stopped`), and never runs after an emergency stop
 *   - two concurrent `tick()` calls cannot both execute (`overlap`), enforced by a durable conditional
 *     lease, not by a process-local flag
 *   - a previous run that exceeded `maxTickDurationMs` blocks the next start (`duration_exceeded`)
 *   - `failureThreshold` consecutive failures stop the system through the control plane
 *   - `status()` reports `unknown` rather than inventing health when a store cannot be read
 *
 * Nothing here deploys, migrates, spends, publishes or contacts an external service.
 */

import { randomUUID } from "node:crypto";
import { validateAcknowledgementProof } from "./ax-scheduler-overrun-ack.mjs";

export const SCHEDULER_DEFAULTS = Object.freeze({
  enabled: false,
  intervalMs: 300_000,
  maxTasksPerTick: 1,
  maxTickDurationMs: 60_000,
  failureThreshold: 5
});

export const SCHEDULER_BOUNDS = Object.freeze({
  intervalMs: Object.freeze({ min: 60_000, max: 3_600_000 }),
  maxTasksPerTick: Object.freeze({ min: 1, max: 25 }),
  maxTickDurationMs: Object.freeze({ min: 1_000, max: 300_000 }),
  failureThreshold: Object.freeze({ min: 1, max: 50 }),
  lockTtlMs: Object.freeze({ min: 30_000, max: 900_000 })
});

export const SCHEDULER_STATES = Object.freeze([
  "disabled",
  "paused",
  "stopped",
  "never_run",
  "healthy",
  "degraded",
  "stale",
  "failed",
  "unknown"
]);

import { executionRefusal } from "./ax-execution-controls.mjs";

export const SCHEDULER_STATE_TABLE = "habitat_ax_scheduler_state";

/**
 * Idempotent DDL, the same pattern the runtime uses for its heartbeat table. No migration file is
 * created or applied; this only runs against a database the caller already has credentials for.
 */
export const SCHEDULER_STATE_TABLE_SQL =
  "CREATE TABLE IF NOT EXISTS " + SCHEDULER_STATE_TABLE + " (" +
  "id TEXT PRIMARY KEY NOT NULL, " +
  "enabled INTEGER NOT NULL DEFAULT 0, " +
  "interval_ms INTEGER NOT NULL, " +
  "consecutive_failures INTEGER NOT NULL DEFAULT 0, " +
  "lock_owner TEXT, " +
  "lock_expires_at TEXT, " +
  "updated_at TEXT NOT NULL)";

/**
 * Ownership row, in its own additive table.
 *
 * The stopgap used to be two new columns. `ALTER TABLE ... ADD COLUMN` is not replayable, and this
 * repository's migration check runs every migration twice, so a column would break the harness (see
 * migration 0016, which chose a separate lease table for the same reason).
 *
 * This module does not create the table. `migrations/0033_ax_scheduler_fencing.sql` is the only
 * source of truth, applied by the reviewed runner after it has checked the target identity. Runtime
 * code only reads the row, so an un-migrated database fails closed instead of mutating its own schema.
 *
 * `fence` is the monotonic ownership token. It increments on every successful acquire, including a
 * takeover of an expired lease, so a superseded worker can prove it lost ownership by comparing it.
 */
export const SCHEDULER_LOCK_TABLE = "habitat_ax_scheduler_locks";

/**
 * Renewal and fencing.
 *
 * A finite lock TTL cannot prove no-overlap by itself: a tick that legitimately outlives its TTL
 * loses ownership while still working. Ownership is therefore renewable (`renew`), every successful
 * acquire increments a monotonic fencing token, and every commit carries that token. A worker whose
 * token is no longer current cannot renew, cannot release and cannot close its ledger row, so its
 * work becomes unobservable rather than authoritative.
 *
 * The token lives in the additive `habitat_ax_scheduler_locks` row, provisioned only by
 * `migrations/0033_ax_scheduler_fencing.sql`. Runtime code performs a read-only capability probe;
 * if the migration has not been applied, the scheduler refuses to tick with
 * `fencing_unavailable` instead of running unfenced.
 */

const MEMORY_STATE = Object.freeze({ id: "global" });

function clean(value, max = 200) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, " ").trim();
  return text ? text.slice(0, max) : null;
}

/**
 * Wait, bounded, for a promise to settle. Used after the tick deadline so the ledger is written
 * after the work it started has stopped. A promise that never settles is reported as unsettled;
 * it is never awaited without a bound.
 */
function settleWithin(promise, ms) {
  return new Promise(resolve => {
    let done = false;
    const finish = (settled, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ settled, value });
    };
    const timer = setTimeout(() => finish(false, null), Math.max(0, Number(ms) || 0));
    Promise.resolve(promise).then(
      value => finish(true, value),
      () => finish(true, null)
    );
  });
}

function boundedInteger(value, bounds, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number) || !Number.isInteger(number)) return { ok: false, code: "not_an_integer" };
  if (number < bounds.min || number > bounds.max) return { ok: false, code: "out_of_bounds" };
  return { ok: true, value: number === 0 && fallback !== undefined ? fallback : number };
}

function isoAt(value) {
  const ms = typeof value === "number" ? value : Date.parse(String(value || ""));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function rowToSettings(row) {
  if (!row) return { enabled: SCHEDULER_DEFAULTS.enabled, intervalMs: SCHEDULER_DEFAULTS.intervalMs, consecutiveFailures: 0 };
  return {
    enabled: Number(row.enabled) === 1,
    intervalMs: Number(row.interval_ms) || SCHEDULER_DEFAULTS.intervalMs,
    consecutiveFailures: Number(row.consecutive_failures) || 0
  };
}

/**
 * In-memory scheduler store with the same contract as the query store. Tests and embedders only.
 */
export function createMemorySchedulerStore() {
  let state = {
    id: MEMORY_STATE.id,
    enabled: 0,
    interval_ms: SCHEDULER_DEFAULTS.intervalMs,
    consecutive_failures: 0,
    lock_owner: null,
    lock_fence: 0,
    lock_expires_at: null,
    updated_at: new Date(0).toISOString()
  };
  return {
    adapter: "memory",
    durable: false,
    async fenceSupported() {
      return true;
    },
    async initialize() {
      return { ok: true };
    },
    async load() {
      return { ...state };
    },
    async saveSettings({ enabled, intervalMs, consecutiveFailures, nowIso }) {
      if (typeof enabled === "boolean") state.enabled = enabled ? 1 : 0;
      if (Number.isFinite(Number(intervalMs))) state.interval_ms = Number(intervalMs);
      if (Number.isFinite(Number(consecutiveFailures))) state.consecutive_failures = Number(consecutiveFailures);
      state.updated_at = nowIso;
      return { ok: true, row: { ...state } };
    },
    async acquire({ owner, ttlMs, nowMs }) {
      if (state.lock_owner) {
        const expires = Date.parse(state.lock_expires_at || "");
        if (Number.isFinite(expires) && expires > nowMs) {
          return { ok: false, code: "lock_held", holder: state.lock_owner, expiresAt: state.lock_expires_at };
        }
      }
      // One owner at a time, and a new token every time ownership changes hands. The token is what
      // makes a takeover observable to the previous holder.
      state.lock_fence = Number(state.lock_fence || 0) + 1;
      state.lock_owner = owner;
      state.lock_expires_at = new Date(nowMs + ttlMs).toISOString();
      return { ok: true, owner, fence: state.lock_fence };
    },
    async renew({ owner, fence, ttlMs, nowMs }) {
      if (!owner || state.lock_owner !== owner) return { ok: false, code: "lock_lost" };
      if (fence !== undefined && fence !== null && Number(state.lock_fence) !== Number(fence)) {
        return { ok: false, code: "lock_lost" };
      }
      // An expired lease cannot be renewed. Reviving it would let a worker that stopped renewing
      // keep authority that a second worker is already entitled to take.
      const expires = Date.parse(state.lock_expires_at || "");
      if (!Number.isFinite(expires) || expires <= nowMs) return { ok: false, code: "lease_expired" };
      state.lock_expires_at = new Date(nowMs + ttlMs).toISOString();
      return { ok: true, owner, fence: Number(state.lock_fence) };
    },
    async assertOwned({ owner, fence, nowMs }) {
      if (!owner || state.lock_owner !== owner) return { ok: false, code: "lock_lost" };
      if (Number(state.lock_fence) !== Number(fence)) return { ok: false, code: "lock_lost" };
      const expires = Date.parse(state.lock_expires_at || "");
      if (!Number.isFinite(expires) || expires <= nowMs) return { ok: false, code: "lease_expired" };
      return { ok: true, owner, fence: Number(state.lock_fence), expiresAt: state.lock_expires_at };
    },
    async release({ owner, fence }) {
      if (!owner || state.lock_owner !== owner) return { ok: false, code: "lock_lost" };
      if (fence !== undefined && fence !== null && Number(state.lock_fence) !== Number(fence)) {
        return { ok: false, code: "lock_lost" };
      }
      state.lock_owner = null;
      state.lock_expires_at = null;
      return { ok: true };
    },
    /** True while this owner's lease has not expired: the reaper must leave its run alone. */
    async ownerLive({ owner, nowMs }) {
      if (!owner || state.lock_owner !== owner) return false;
      const expires = Date.parse(state.lock_expires_at || "");
      return Number.isFinite(expires) && expires > nowMs;
    },
    async lock() {
      return { owner: state.lock_owner, fence: state.lock_fence, expires_at: state.lock_expires_at };
    }
  };
}

/**
 * Durable scheduler store over a row-shaped `query(sql, params)` function (D1 over HTTP).
 */
export function createQuerySchedulerStore({ query, now = () => new Date().toISOString() } = {}) {
  if (typeof query !== "function") throw new Error("The bounded scheduler needs a row query function.");
  const all = async (sql, params = []) => {
    const result = await query(sql, params);
    return Array.isArray(result) ? result : [];
  };
  let initialized = null;

  /**
   * Read-only capability probe. The ownership table is provisioned only by the replay-safe additive
   * migration `migrations/0033_ax_scheduler_fencing.sql`; this module never creates or alters a table
   * on a live database. A missing migration is reported, and the scheduler refuses to tick.
   */
  async function fenceSupported() {
    try {
      await all("SELECT fence FROM " + SCHEDULER_LOCK_TABLE + " WHERE id = 'global' LIMIT 1");
      return true;
    } catch {
      return false;
    }
  }

  async function readLock() {
    await initialize();
    const rows = await all(
      "SELECT owner, fence, expires_at, updated_at FROM " + SCHEDULER_LOCK_TABLE + " WHERE id = 'global' LIMIT 1"
    );
    return rows[0] || null;
  }

  async function initialize() {
    if (!initialized) {
      initialized = (async () => {
        await all(SCHEDULER_STATE_TABLE_SQL);
        await all(
          "INSERT INTO " + SCHEDULER_STATE_TABLE + " (id, enabled, interval_ms, consecutive_failures, updated_at) " +
          "VALUES ('global', 0, ?, 0, ?) ON CONFLICT (id) DO NOTHING",
          [SCHEDULER_DEFAULTS.intervalMs, now()]
        );
        return { ok: true };
      })().catch(error => {
        initialized = null;
        throw error;
      });
    }
    return initialized;
  }
  return {
    adapter: "d1",
    durable: true,
    initialize,
    fenceSupported,
    lock: readLock,
    async load() {
      await initialize();
      const rows = await all(
        "SELECT id, enabled, interval_ms, consecutive_failures, updated_at " +
        "FROM " + SCHEDULER_STATE_TABLE + " WHERE id = 'global' LIMIT 1"
      );
      return rows[0] || null;
    },
    async saveSettings({ enabled, intervalMs, consecutiveFailures, nowIso }) {
      await initialize();
      const current = (await this.load()) || {};
      const nextEnabled = typeof enabled === "boolean" ? (enabled ? 1 : 0) : Number(current.enabled) || 0;
      const nextInterval = Number.isFinite(Number(intervalMs)) ? Number(intervalMs) : Number(current.interval_ms) || SCHEDULER_DEFAULTS.intervalMs;
      const nextFailures = Number.isFinite(Number(consecutiveFailures)) ? Number(consecutiveFailures) : Number(current.consecutive_failures) || 0;
      const rows = await all(
        "UPDATE " + SCHEDULER_STATE_TABLE + " SET enabled = ?, interval_ms = ?, consecutive_failures = ?, updated_at = ? " +
        "WHERE id = 'global' RETURNING id",
        [nextEnabled, nextInterval, nextFailures, nowIso || now()]
      );
      if (!rows.length) return { ok: false, code: "scheduler_state_missing" };
      return { ok: true, row: await this.load() };
    },
    async acquire({ owner, ttlMs, nowMs }) {
      await initialize();
      const nowIso = new Date(nowMs).toISOString();
      const expires = new Date(nowMs + ttlMs).toISOString();
      // One conditional UPSERT is the whole decision. An unheld or expired row is taken and its fence
      // increments in the same statement; a still-valid row is left alone. There is no read-then-write
      // window, and the token cannot disagree with the ownership it describes.
      const rows = await all(
        "INSERT INTO " + SCHEDULER_LOCK_TABLE + " (id, owner, fence, expires_at, updated_at) " +
        "VALUES ('global', ?, 1, ?, ?) " +
        "ON CONFLICT (id) DO UPDATE SET owner = excluded.owner, " +
        "fence = " + SCHEDULER_LOCK_TABLE + ".fence + 1, " +
        "expires_at = excluded.expires_at, updated_at = excluded.updated_at " +
        "WHERE " + SCHEDULER_LOCK_TABLE + ".expires_at IS NULL OR " + SCHEDULER_LOCK_TABLE + ".expires_at <= ? " +
        "RETURNING owner, fence",
        [owner, expires, nowIso, nowIso]
      );
      if (!rows.length) {
        const current = await readLock();
        return { ok: false, code: "lock_held", holder: current?.owner || null, expiresAt: current?.expires_at || null };
      }
      return { ok: true, owner, fence: Number(rows[0].fence) };
    },
    async renew({ owner, fence, ttlMs, nowMs }) {
      const fenced = await fenceSupported();
      if (!fenced) return { ok: false, code: "fencing_unavailable" };
      const nowIso = new Date(nowMs).toISOString();
      const expires = new Date(nowMs + ttlMs).toISOString();
      // Renewal is accepted only while the lease it extends is still valid: a worker that stopped
      // renewing cannot revive its authority after the window closed.
      const rows = await all(
        "UPDATE " + SCHEDULER_LOCK_TABLE + " SET expires_at = ?, updated_at = ? " +
        "WHERE id = 'global' AND owner = ? AND fence = ? AND expires_at > ? RETURNING fence",
        [expires, nowIso, owner, fence, nowIso]
      );
      if (rows.length) return { ok: true, owner, fence: Number(rows[0].fence) };
      const current = await readLock();
      if (current && current.owner === owner && Number(current.fence) === Number(fence)) {
        return { ok: false, code: "lease_expired" };
      }
      return { ok: false, code: "lock_lost" };
    },
    async assertOwned({ owner, fence, nowMs }) {
      const fenced = await fenceSupported();
      if (!fenced) return { ok: false, code: "fencing_unavailable" };
      const current = await readLock();
      if (!current || !owner || current.owner !== owner) return { ok: false, code: "lock_lost" };
      if (Number(current.fence) !== Number(fence)) return { ok: false, code: "lock_lost" };
      const expires = Date.parse(current.expires_at || "");
      if (!Number.isFinite(expires) || expires <= nowMs) return { ok: false, code: "lease_expired" };
      return { ok: true, owner, fence: Number(current.fence), expiresAt: current.expires_at };
    },
    async release({ owner, fence }) {
      const fenced = await fenceSupported();
      if (!fenced) return { ok: false, code: "fencing_unavailable" };
      const rows = await all(
        "UPDATE " + SCHEDULER_LOCK_TABLE + " SET owner = NULL, expires_at = NULL, updated_at = ? " +
        "WHERE id = 'global' AND owner = ? AND fence = ? RETURNING fence",
        [now(), owner, fence]
      );
      return rows.length ? { ok: true } : { ok: false, code: "lock_lost" };
    },
    async ownerLive({ owner, nowMs }) {
      const lock = await readLock();
      if (!lock || !owner || lock.owner !== owner) return false;
      const expires = Date.parse(lock.expires_at || "");
      return Number.isFinite(expires) && expires > nowMs;
    }
  };
}

const TICK_RUN_OUTCOMES = new Set(["running", "ok", "failed", "interrupted", "incomplete"]);
const CLOSED_RUN_OUTCOMES = new Set(["ok", "failed", "interrupted", "incomplete"]);

/**
 * A ledger summary is trusted only when every field the tick lifecycle reads is present and valid.
 * `null` is handled by the caller as the one valid "empty ledger" answer.
 *
 * A closed run must carry a usable finishedAt: without it the overrun check has no duration to
 * compare and a malformed row could skip the acknowledgement gate. A running row may omit it.
 */
function isValidRunSummary(run) {
  if (!run || typeof run !== "object" || Array.isArray(run)) return false;
  if (typeof run.runId !== "string" || run.runId.trim() === "") return false;
  if (typeof run.lane !== "string" || run.lane.trim() === "") return false;
  if (!TICK_RUN_OUTCOMES.has(run.outcome)) return false;
  const started = Date.parse(String(run.startedAt || ""));
  if (!Number.isFinite(started)) return false;
  const hasFinished = run.finishedAt !== null && run.finishedAt !== undefined;
  const finished = hasFinished ? Date.parse(String(run.finishedAt)) : null;
  if (hasFinished && !Number.isFinite(finished)) return false;
  if (finished !== null && finished < started) return false;
  if (CLOSED_RUN_OUTCOMES.has(run.outcome) && !hasFinished) return false;
  return true;
}

function normalizeLimits(input = {}) {
  const source = input && typeof input === "object" ? input : {};
  return {
    maxTasksPerTick: Number.isInteger(Number(source.maxTasksPerTick)) && Number(source.maxTasksPerTick) > 0
      ? Math.min(Number(source.maxTasksPerTick), SCHEDULER_BOUNDS.maxTasksPerTick.max)
      : SCHEDULER_DEFAULTS.maxTasksPerTick,
    maxTickDurationMs: Number.isInteger(Number(source.maxTickDurationMs)) && Number(source.maxTickDurationMs) > 0
      ? Math.min(Number(source.maxTickDurationMs), SCHEDULER_BOUNDS.maxTickDurationMs.max)
      : SCHEDULER_DEFAULTS.maxTickDurationMs,
    failureThreshold: Number.isInteger(Number(source.failureThreshold)) && Number(source.failureThreshold) > 0
      ? Math.min(Number(source.failureThreshold), SCHEDULER_BOUNDS.failureThreshold.max)
      : SCHEDULER_DEFAULTS.failureThreshold
  };
}

/**
 * @param {object} options
 * @param {object} options.controls            execution control plane (required)
 * @param {object} options.tickRuns            tick-run ledger (required)
 * @param {Function} options.runOnce           the bounded unit of work; receives
 *                                             { runId, limits, deadlineMs, signal } and returns a
 *                                             report with optional counters
 * @param {object} [options.store]             durable scheduler store; memory when omitted
 * @param {Function} [options.now]
 * @param {Function} [options.nowMs]
 * @param {Function} [options.log]
 */
export function createBoundedScheduler({
  controls,
  tickRuns,
  runOnce,
  // Optional mission advancement ({ advance({limit, signal, deadlineMs, runId}) }). It runs inside the
  // same tick, after the bounded work and before the tick is closed, so it inherits the deadline, the
  // control-plane state and the overlap lock. The scheduler owns no mission state of its own.
  missions = null,
  store = null,
  now = () => new Date().toISOString(),
  nowMs = () => Date.now(),
  // How long the tick waits for in-flight work to stop after its deadline. The ledger is written
  // after that wait, so it can never say "interrupted" while the work it started is still running.
  settleGraceMs = 10_000,
  log = console
} = {}) {
  if (!controls || typeof controls.snapshot !== "function") {
    throw new Error("The bounded scheduler needs the execution control plane.");
  }
  if (!tickRuns || typeof tickRuns.begin !== "function" || typeof tickRuns.finish !== "function") {
    throw new Error("The bounded scheduler needs the durable tick-run ledger.");
  }
  if (typeof runOnce !== "function") {
    throw new Error("The bounded scheduler needs a bounded run callback.");
  }
  if (missions !== null && (typeof missions !== "object" || typeof missions.advance !== "function")) {
    throw new Error("The bounded scheduler accepts mission advancement only as an object with an advance() function.");
  }
  const schedulerStore = store || createMemorySchedulerStore();

  async function state() {
    const snapshot = await controls.snapshot();
    if (!snapshot || snapshot.ok === false) {
      return { ok: false, code: snapshot?.code || "control_unavailable" };
    }
    const row = await schedulerStore.load();
    const policy = rowToSettings(row);
    const limits = normalizeLimits(snapshot.limits || {});
    return { ok: true, control: snapshot, policy, limits };
  }

  async function status() {
    let facts;
    try {
      facts = await state();
    } catch (error) {
      log.warn?.("SCHEDULER_STATE_READ_FAILED " + clean(error?.message, 160));
      return { ok: false, code: "scheduler_state_unavailable", state: "unknown", enabled: false };
    }
    if (!facts.ok) return { ok: false, code: facts.code, state: "unknown", enabled: false };

    let lastRun = null;
    try {
      lastRun = typeof tickRuns.latest === "function" ? await tickRuns.latest({ lane: "nexus_tick" }) : null;
    } catch (error) {
      log.warn?.("SCHEDULER_TICK_LEDGER_READ_FAILED " + clean(error?.message, 160));
      return {
        ok: false,
        code: "tick_ledger_unavailable",
        state: "unknown",
        enabled: facts.policy.enabled,
        intervalMs: facts.policy.intervalMs,
        controlState: facts.control.state
      };
    }

    const at = nowMs();
    const startedAt = lastRun?.startedAt ? Date.parse(lastRun.startedAt) : NaN;
    const finishedAt = lastRun?.finishedAt ? Date.parse(lastRun.finishedAt) : NaN;
    const lastRunAgeMs = Number.isFinite(startedAt) ? Math.max(0, at - startedAt) : null;
    const lastRunDurationMs = Number.isFinite(startedAt) && Number.isFinite(finishedAt) ? Math.max(0, finishedAt - startedAt) : null;
    const intervalMs = facts.policy.intervalMs;
    // A missed tick is one full interval we expected and did not get. The first run is not "missed".
    const missedTicks = facts.policy.enabled && lastRunAgeMs !== null
      ? Math.max(0, Math.floor(lastRunAgeMs / intervalMs) - 1)
      : 0;
    const stale = facts.policy.enabled && lastRunAgeMs !== null && lastRunAgeMs > intervalMs * 2;
    const nextExpectedAt = Number.isFinite(startedAt) ? isoAt(startedAt + intervalMs) : null;

    let schedulerState;
    if (!facts.policy.enabled) schedulerState = "disabled";
    else if (facts.control.state === "stopped") schedulerState = "stopped";
    else if (facts.control.state === "paused") schedulerState = "paused";
    else if (facts.control.state !== "running") schedulerState = "control_state_unknown";
    else if (!lastRun) schedulerState = "never_run";
    else if (stale) schedulerState = "stale";
    else if (lastRun.outcome === "failed" || lastRun.outcome === "interrupted") schedulerState = "failed";
    else if (facts.policy.consecutiveFailures > 0) schedulerState = "degraded";
    else schedulerState = "healthy";

    return {
      ok: true,
      enabled: facts.policy.enabled,
      state: schedulerState,
      controlState: facts.control.state,
      intervalMs,
      maxTasksPerTick: facts.limits.maxTasksPerTick,
      maxTickDurationMs: facts.limits.maxTickDurationMs,
      failureThreshold: facts.limits.failureThreshold,
      consecutiveFailures: facts.policy.consecutiveFailures,
      lastRun,
      lastRunAgeMs,
      lastRunDurationMs,
      missedTicks,
      stale,
      nextExpectedAt,
      lock: (typeof schedulerStore.lock === "function"
        ? (await schedulerStore.lock())?.owner
        : (await schedulerStore.load())?.lock_owner) || null,
      limits: facts.limits
    };
  }

  /**
   * Mirror scheduler policy into the control row that cockpit readers use. The scheduler's own
   * policy store and tick ledger remain the execution authority. In strict mode a refused mirror
   * fails the caller; stop paths are best-effort because the safety write already happened.
   */
  async function mirrorPolicy(patch, { by = "owner", event = "scheduler.control_synced", strict = false } = {}) {
    if (!controls || typeof controls.setScheduler !== "function") return { ok: true, skipped: true };
    try {
      const mirrored = await controls.setScheduler(patch, { by, event });
      if (!mirrored || mirrored.ok === false) {
        const code = mirrored?.code || "scheduler_control_sync_failed";
        if (strict) return { ok: false, code };
        log.warn?.("SCHEDULER_CONTROL_SYNC_REFUSED " + clean(code, 60));
        return { ok: false, code };
      }
      return { ok: true };
    } catch (error) {
      const code = "scheduler_control_sync_failed";
      if (strict) return { ok: false, code, error: clean(error?.message, 160) };
      log.warn?.("SCHEDULER_CONTROL_SYNC_FAILED " + clean(error?.message, 160));
      return { ok: false, code };
    }
  }

  /** Split a patch: scheduling policy stays here, execution limits go to the control plane. */
  async function configure(patch = {}, { by = "owner" } = {}) {
    const input = patch && typeof patch === "object" ? patch : {};
    const problems = [];
    const policyPatch = {};
    const limitPatch = {};
    if (input.enabled !== undefined) {
      if (typeof input.enabled !== "boolean") problems.push("enabled must be a boolean");
      else policyPatch.enabled = input.enabled;
    }
    if (input.intervalMs !== undefined) {
      const check = boundedInteger(input.intervalMs, SCHEDULER_BOUNDS.intervalMs);
      if (!check.ok) problems.push("intervalMs must be an integer from 60000 to 3600000");
      else policyPatch.intervalMs = check.value;
    }
    for (const [key, bounds] of [
      ["maxTasksPerTick", SCHEDULER_BOUNDS.maxTasksPerTick],
      ["maxTickDurationMs", SCHEDULER_BOUNDS.maxTickDurationMs],
      ["failureThreshold", SCHEDULER_BOUNDS.failureThreshold]
    ]) {
      if (input[key] === undefined) continue;
      const check = boundedInteger(input[key], bounds);
      if (!check.ok) problems.push(key + " must be an integer from " + bounds.min + " to " + bounds.max);
      else limitPatch[key] = check.value;
    }
    if (problems.length) return { ok: false, code: "invalid_configuration", problems };

    // Enabling recurring execution is an owner decision, not a side effect of a maintenance call. The
    // policy row may only turn on while the authoritative control plane says running; otherwise the
    // configuration is refused and nothing is written.
    if (policyPatch.enabled === true) {
      let refusal = null;
      try {
        refusal = await executionRefusal(controls);
      } catch (error) {
        refusal = { code: "control_unavailable", state: null };
      }
      if (refusal) {
        return {
          ok: false,
          code: refusal.code || "control_unavailable",
          state: refusal.state ?? null,
          error: "Recurring scheduling needs an affirmatively running control plane."
        };
      }
    }
    if (Object.keys(policyPatch).length) {
      await schedulerStore.saveSettings({ ...policyPatch, nowIso: now() });
      const synced = await mirrorPolicy(policyPatch, { by, strict: true });
      if (synced.ok === false) return synced;
    }
    if (Object.keys(limitPatch).length) {
      if (typeof controls.setLimits !== "function") return { ok: false, code: "limits_not_supported" };
      const applied = await controls.setLimits(limitPatch, { by });
      if (!applied || applied.ok === false) return applied || { ok: false, code: "limit_update_failed" };
    }
    if (typeof controls.audit === "function") {
      await controls.audit({
        event: "scheduler.configured",
        actor: clean(by, 80) || "owner",
        subject: "scheduler",
        detail: clean(JSON.stringify({ ...policyPatch, ...limitPatch }), 240),
        outcome: "applied"
      });
    }
    return { ok: true, patch: { ...policyPatch, ...limitPatch }, status: await status() };
  }

  /**
   * Run at most one bounded unit of work.
   *
   * Every refusal is explicit and machine-readable. Nothing runs because a timer fired: this method
   * is called by an authorized trigger, and the system must be running, enabled and unlocked.
   */
  async function tick({ trigger = "manual", runId = null, acknowledgeOverrun = false, acknowledgedBy = null, overrunAcknowledgement = null } = {}) {
    // Monotonic, whole-tick timing. Wall-clock arithmetic is what let the previous overrun report
    // 60.658 s of ledger time for 71.572 s of real work; hrtime cannot be moved by a clock change.
    const entryMono = Number(process.hrtime.bigint());
    const phaseMs = { preflight: 0, maintenance: 0, mission: 0, run: 0, settle: 0, total: 0 };
    let facts;
    try {
      facts = await state();
    } catch (error) {
      log.warn?.("SCHEDULER_STATE_READ_FAILED " + clean(error?.message, 160));
      return { ok: false, ran: false, code: "scheduler_state_unavailable", trigger };
    }
    if (!facts.ok) return { ok: false, ran: false, code: facts.code, trigger };
    // Only an explicitly readable `running` control plane may execute. A snapshot with no state, or a
    // state this build does not know, is a refusal: an unknown control state is not permission.
    const controlState = facts.control?.state;
    if (controlState !== "running") {
      const code = controlState === "paused" || controlState === "stopped" ? controlState : "control_state_unknown";
      return { ok: false, ran: false, code, trigger, controlState: controlState === undefined ? null : controlState };
    }
    if (!facts.policy.enabled) return { ok: false, ran: false, code: "disabled", trigger };

    // Fencing preflight. An unfenced tick cannot prove that a superseded worker will not commit, so
    // it is refused rather than run with the weaker guarantee. Migration 0033 provisions the
    // ownership table; runtime only probes it read-only and fails closed when it is absent.
    let storeFenced = false;
    let ledgerFenced = false;
    try {
      // The ledger reads the same ownership table; both probes are read-only and require migration 0033.
      if (typeof schedulerStore.initialize === "function") await schedulerStore.initialize();
      storeFenced = typeof schedulerStore.fenceSupported === "function" ? (await schedulerStore.fenceSupported()) === true : false;
      ledgerFenced = typeof tickRuns.supportsFencing === "function"
        ? (await tickRuns.supportsFencing()) === true
        : tickRuns.fenceSupported === true;
    } catch (error) {
      log.warn?.("SCHEDULER_FENCE_PROBE_FAILED " + clean(error?.message, 160));
      storeFenced = false;
      ledgerFenced = false;
    }
    if (!storeFenced || !ledgerFenced) {
      return {
        ok: false,
        ran: false,
        code: "fencing_unavailable",
        trigger,
        ownershipTable: SCHEDULER_LOCK_TABLE,
        storeFenced,
        ledgerFenced
      };
    }

    // A ledger that cannot be read is not an empty ledger. The capability itself must exist before
    // anything is acquired or run; a missing reader is a structured refusal, never `null`.
    if (typeof tickRuns.latest !== "function") {
      log.warn?.("SCHEDULER_TICK_LEDGER_READ_UNAVAILABLE latest() is not callable");
      return { ok: false, ran: false, code: "tick_ledger_unavailable", trigger };
    }

    // A previous run that overran its own bound means the workload is not bounded in practice; refuse
    // to start another one until an operator has looked at it.
    let previous = null;
    try {
      previous = await tickRuns.latest({ lane: "nexus_tick" });
    } catch (error) {
      log.warn?.("SCHEDULER_TICK_LEDGER_READ_FAILED " + clean(error?.message, 160));
      return { ok: false, ran: false, code: "tick_ledger_unavailable", trigger };
    }
    // A ledger read that succeeds with something other than a complete run row (or null) is not
    // evidence that no tick is running. Only a valid `null` means "empty ledger"; a partial or
    // malformed summary refuses instead of being treated as a fresh start.
    if (previous !== null && !isValidRunSummary(previous)) {
      log.warn?.("SCHEDULER_TICK_LEDGER_MALFORMED");
      return { ok: false, ran: false, code: "tick_ledger_unavailable", trigger };
    }
    const previousStartedMs = previous?.startedAt ? Date.parse(previous.startedAt) : NaN;
    const previousFinishedMs = previous?.finishedAt ? Date.parse(previous.finishedAt) : NaN;
    const previousDuration = Number.isFinite(previousStartedMs) && Number.isFinite(previousFinishedMs)
      ? previousFinishedMs - previousStartedMs
      : NaN;
    const overrun = Number.isFinite(previousDuration) && previousDuration > facts.limits.maxTickDurationMs;
    // An acknowledgement flag is never a normal tick. Without a current overrun there is nothing to
    // acknowledge; with a current overrun the proof, actor and audit are all required before any run.
    if (acknowledgeOverrun === true && !overrun) {
      return {
        ok: false,
        ran: false,
        code: overrunAcknowledgement ? "overrun_ack_not_applicable" : "overrun_ack_owner_required",
        trigger,
        previousRunId: previous?.runId || null
      };
    }
    if (overrun) {
      // The overrun verdict stands until an operator allows the next run. Without this explicit,
      // audited acknowledgement one over-budget tick wedged the scheduler for good: every later tick
      // was refused for the same previous run, and no owner-triggered path existed to clear it.
      if (acknowledgeOverrun !== true) {
        if (typeof controls.audit === "function") {
          await controls.audit({
            event: "scheduler.duration_exceeded",
            actor: "bounded-scheduler",
            subject: "scheduler",
            detail: "previous run " + previousDuration + "ms exceeded " + facts.limits.maxTickDurationMs + "ms",
            outcome: "refused"
          });
        }
        return { ok: false, ran: false, code: "duration_exceeded", trigger, previousRunId: previous.runId };
      }
      // The route must supply a verified paired-owner identity. Never derive the audit actor
      // from the caller-controlled trigger or request body.
      const acknowledgementActor = clean(acknowledgedBy, 80);
      if (!acknowledgementActor || !acknowledgementActor.startsWith("owner:") || acknowledgementActor.length <= "owner:".length) {
        log.warn?.("SCHEDULER_OVERRUN_ACK_OWNER_REQUIRED");
        return { ok: false, ran: false, code: "overrun_ack_owner_required", trigger, previousRunId: previous.runId };
      }
      // Rebuild the expected statement from the scheduler's own fresh run row and limits. The route
      // already consumed the durable nonce; any mismatch here leaves it spent and refuses execution.
      const proof = validateAcknowledgementProof(overrunAcknowledgement, {
        acknowledgedBy: acknowledgementActor,
        previousRunId: previous.runId,
        previousStartedAt: previous.startedAt,
        previousFinishedAt: previous.finishedAt,
        maxTickDurationMs: facts.limits.maxTickDurationMs,
        nowMs: nowMs()
      });
      if (!proof.ok) {
        log.warn?.("SCHEDULER_OVERRUN_ACK_PROOF_REFUSED " + clean(proof.code, 80));
        return { ok: false, ran: false, code: proof.code || "overrun_ack_invalid", trigger, previousRunId: previous.runId };
      }
      // Fail closed: an absent, throwing, rejecting or non-affirmative audit must refuse before
      // any lock, ledger begin, or bounded work. A successful result must explicitly say ok:true.
      let acknowledgementAudit;
      try {
        if (typeof controls.audit !== "function") throw new Error("acknowledgement audit function is not configured");
        acknowledgementAudit = await controls.audit({
          event: "scheduler.duration_exceeded_acknowledged",
          actor: acknowledgementActor,
          subject: "scheduler",
          detail: "previous run " + previous.runId + " " + previousDuration + "ms exceeded " + facts.limits.maxTickDurationMs + "ms; the verified owner acknowledged it; ackKey=" + proof.ackKey + "; keyId=" + proof.keyId + "; ownerDeviceId=" + proof.ownerDeviceId,
          outcome: "allowed"
        });
      } catch (error) {
        log.warn?.("SCHEDULER_OVERRUN_ACK_AUDIT_FAILED " + clean(error?.message, 160));
        return { ok: false, ran: false, code: "overrun_ack_audit_failed", trigger, previousRunId: previous.runId };
      }
      if (!acknowledgementAudit || acknowledgementAudit.ok !== true) {
        log.warn?.("SCHEDULER_OVERRUN_ACK_AUDIT_FAILED " + clean(acknowledgementAudit?.code, 80));
        return { ok: false, ran: false, code: "overrun_ack_audit_failed", trigger, previousRunId: previous.runId };
      }
    }

    // The lock and the stale-run window must outlive the tick, not only its bound: after the deadline
    // the tick may still be settling in-flight work. A TTL equal to the bound expires exactly when
    // that settling starts, so a second tick could take the lock while the first is still closing its
    // ledger. Both windows therefore cover the bound plus the grace, never less.
    const graceMs = Math.max(0, Math.min(settleGraceMs, facts.limits.maxTickDurationMs));
    const holdMs = facts.limits.maxTickDurationMs + graceMs;

    const owner = "scheduler:" + randomUUID();
    let acquired;
    try {
      acquired = await schedulerStore.acquire({
        owner,
        ttlMs: Math.max(holdMs, SCHEDULER_BOUNDS.lockTtlMs.min),
        nowMs: nowMs()
      });
    } catch (error) {
      log.warn?.("SCHEDULER_LOCK_FAILED " + clean(error?.message, 160));
      return { ok: false, ran: false, code: "lock_unavailable", trigger };
    }
    if (!acquired.ok) {
      return { ok: false, ran: false, code: "overlap", trigger, holder: acquired.holder || null };
    }
    // The token this worker owns. Every later commit, renewal and release carries it, so a takeover
    // is visible as a refused write rather than as a silent double-commit.
    const fence = acquired.fence;
    phaseMs.preflight = Math.max(0, Math.round((Number(process.hrtime.bigint()) - entryMono) / 1e6));

    const id = clean(runId, 120) || "tick_" + randomUUID();
    const startedAt = now();
    const controller = new AbortController();
    let timer = null;
    let renewal = null;
    // Set only when ownership was actually lost (a refused renewal or a refused close). It is the one
    // fact that can never be reported as success.
    let lostReason = null;
    let outcome = "failed";
    let failureCode = null;
    let result = null;
    let missionReport = null;
    let counters = {};
    let deadlineAt = null;
    // null = no deadline fired; true = the work stopped inside the grace; false = it did not.
    let settledAfterDeadline = null;
    let closedCode = null;
    const monotonic = () => Number(process.hrtime.bigint());
    const tickStartedMono = monotonic();
    const stopRenewal = () => {
      if (renewal) {
        clearInterval(renewal);
        renewal = null;
      }
    };

    try {
      const begun = await tickRuns.begin({ runId: id, lane: "nexus_tick", owner, startedAt, fence });
      if (begun?.ok === false || begun?.duplicate) {
        return { ok: false, ran: false, code: begun?.duplicate ? "overlap" : "tick_run_conflict", trigger, runId: id };
      }

      // Stale-run maintenance belongs to the tick lifecycle, before any work is claimed: a row left
      // `running` by a dead process is not live work, and leaving it open would make the ledger lie
      // about what happened. A maintenance failure is recorded and fails the tick honestly rather
      // than being swallowed; nothing here can turn an unsuccessful tick into a successful one.
      let maintenance = { ok: true, reapedRunIds: [] };
      const maintenanceStartedMono = monotonic();
      if (typeof tickRuns.reapStale === "function") {
        try {
          const reaped = await tickRuns.reapStale({
            lane: "nexus_tick",
            maxAgeMs: holdMs,
            finishedAt: startedAt,
            // A run is only provably dead when its owner no longer holds an unexpired lease. Elapsed
            // TTL alone is not proof: the owner may have renewed after the row was written.
            isOwnerLive: async (ownerName) => {
              try {
                if (typeof schedulerStore.ownerLive === "function") {
                  return (await schedulerStore.ownerLive({ owner: ownerName, nowMs: nowMs() })) === true;
                }
                const row = await schedulerStore.load();
                if (!row || row.lock_owner !== ownerName) return false;
                const expires = Date.parse(row.lock_expires_at || "");
                return Number.isFinite(expires) && expires > nowMs();
              } catch {
                // Unreadable ownership is presumed live: the reaper must never kill work it cannot
                // prove dead.
                return true;
              }
            }
          });
          // The ledger answers { ok, reaped, runIds }; older callers returned a bare array. Both are
          // accepted so the ids are never silently dropped from the durable detail.
          const ids = Array.isArray(reaped)
            ? reaped.map(row => (typeof row === "string" ? row : row?.run_id || row?.runId))
            : Array.isArray(reaped?.runIds) ? reaped.runIds : [];
          maintenance = {
            ok: reaped?.ok !== false,
            reapedRunIds: ids.filter(Boolean).map(String).slice(0, 20)
          };
        } catch (error) {
          maintenance = { ok: false, reapedRunIds: [], code: "reap_failed", error: clean(error?.message, 160) };
          outcome = "failed";
          failureCode = "reap_failed";
          log.error?.("SCHEDULER_REAP_FAILED " + clean(error?.message, 160));
        }
      }

      // One absolute deadline for the whole tick, computed once and given to both the maintenance
      // pass and the mission advance. Recomputing it after maintenance handed the advance a fresh
      // window, which is how a tick could overrun while its own advance believed it had the full
      // bound left.
      phaseMs.maintenance = Math.max(0, Math.round((monotonic() - maintenanceStartedMono) / 1e6));
      deadlineAt = nowMs() + facts.limits.maxTickDurationMs;
      let inner = null;
      let loseLock = null;
      const lockLoss = new Promise((_, reject) => { loseLock = reject; });
      lockLoss.catch(() => null);
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error("scheduler tick exceeded " + facts.limits.maxTickDurationMs + "ms"));
        }, facts.limits.maxTickDurationMs);
      });

      // Renewal is what makes a long tick safe, not a bigger TTL. The lease is extended while the
      // tick is alive; a refused renewal means ownership is gone, so the work is aborted and its
      // result can never be committed.
      const renewEvery = Math.max(250, Math.min(Math.floor(holdMs / 3), 5_000));
      renewal = setInterval(() => {
        Promise.resolve()
          .then(() => schedulerStore.renew({ owner, fence, ttlMs: holdMs, nowMs: nowMs() }))
          .then(renewed => {
            if (renewed?.ok === true) return;
            lostReason = clean(renewed?.code, 60) || "lock_lost";
            controller.abort();
            stopRenewal();
            loseLock(new Error("lock lost"));
          })
          .catch(error => {
            lostReason = "lock_lost";
            log.warn?.("SCHEDULER_LOCK_RENEW_FAILED " + clean(error?.message, 160));
            controller.abort();
            stopRenewal();
            loseLock(new Error("lock lost"));
          });
      }, renewEvery);
      renewal.unref?.();

      inner = Promise.resolve().then(async () => {
        const report = await runOnce({
          runId: id,
          limits: facts.limits,
          deadlineMs: deadlineAt,
          signal: controller.signal,
          trigger,
          // Task-level writers can use this to refuse a write after ownership is gone. It is the
          // scheduler's own token, not the per-task lease the command engine issues.
          ownership: {
            owner,
            fence,
            assertOwned: (atMs = nowMs()) => schedulerStore.assertOwned({ owner, fence, nowMs: Number(atMs) })
          }
        });
        // A failed bounded run does not advance missions: the tick's own work did not complete, and
        // starting more work on top of a known failure hides it.
        if (!missions || report?.ok === false) return report;
        const missionStartedMono = monotonic();
        try {
          missionReport = await missions.advance({
            limit: Math.min(facts.limits.maxTasksPerTick, 10),
            signal: controller.signal,
            deadlineMs: deadlineAt,
            runId: id,
            ownership: {
              owner,
              fence,
              assertOwned: (atMs = nowMs()) => schedulerStore.assertOwned({ owner, fence, nowMs: Number(atMs) })
            }
          });
        } catch (error) {
          missionReport = { ok: false, code: "mission_pass_failed", error: clean(error?.message, 200) };
        } finally {
          // Mission advancement is measured separately from the bounded run it follows, so the
          // ledger can say which phase spent the bound.
          phaseMs.mission = Math.max(0, Math.round((monotonic() - missionStartedMono) / 1e6));
        }
        // A mission pass that could not even read its queue is a real fault, not "nothing to do".
        if (missionReport && missionReport.ok === false) {
          return { ...report, ok: false, code: missionReport.code || "mission_pass_failed", missions: missionReport };
        }
        return { ...report, missions: missionReport };
      });
      // The race may abandon this promise. Observe it so a later rejection is never unhandled.
      inner.catch(() => null);

      try {
        result = await Promise.race([inner, deadline, lockLoss]);
        const failed = result?.ok === false || lostReason !== null;
        outcome = failed ? "failed" : "ok";
        failureCode = lostReason || (failed ? clean(result?.code || result?.reason || "run_failed", 60) : null);
      } catch (error) {
        const timedOut = /exceeded/.test(String(error?.message || ""));
        if (lostReason !== null) {
          // Ownership is gone. Wait, bounded, for the work to notice and stop, but report the loss:
          // nothing this worker produces can be committed any more.
          const settled = await settleWithin(inner, graceMs);
          settledAfterDeadline = settled.settled;
          outcome = "failed";
          failureCode = "lock_lost";
        } else if (timedOut) {
          // The deadline rejects the race, not the work. Wait, bounded, for the work to stop before the
          // ledger is written and the lock is released. Without this the ledger could record
          // "interrupted" while the mission it started was still running and later completed.
          const settled = await settleWithin(inner, graceMs);
          settledAfterDeadline = settled.settled;
          if (settled.settled && settled.value && typeof settled.value === "object") {
            result = settled.value;
            missionReport = settled.value.missions || missionReport;
          }
          // Three different facts, three different codes:
          //   settled and the work reported success  -> exceeded the bound, nothing to recover
          //   settled and the work reported failure  -> exceeded the bound, recovery is needed
          //   never settled                          -> still live (or dead) work, recovery is needed
          const finishedCleanly = settled.settled === true && result &&
            typeof result === "object" && result.ok !== false;
          outcome = "interrupted";
          failureCode = finishedCleanly ? "duration_exceeded_settled" : "duration_exceeded_unsettled";
        } else {
          outcome = "failed";
          failureCode = "run_threw";
        }
        if (!result) result = { ok: false, code: failureCode, error: clean(error?.message, 200) };
      } finally {
        if (timer) clearTimeout(timer);
      }
      counters = {
        tasksClaimed: Number(result?.counters?.tasksClaimed || result?.tasksClaimed || 0),
        tasksCompleted: Number(result?.counters?.tasksCompleted || result?.tasksCompleted || 0),
        tasksFailed: Number(result?.counters?.tasksFailed || result?.tasksFailed || 0),
        checkpointsSaved: Number(result?.counters?.checkpointsSaved || 0),
        checkpointsFailed: Number(result?.counters?.checkpointsFailed || 0)
      };

      // The reaped ids and the maintenance verdict are durable on this run, so "what maintenance
      // changed" is answerable from the ledger instead of from logs.
      // An untouched tick records exactly the code it always did. Maintenance detail is appended only
      // when it actually reaped or failed, so existing ledger expectations stay stable.
      const maintenanceDetail = maintenance.ok
        ? (maintenance.reapedRunIds.length ? "reaped:" + maintenance.reapedRunIds.length + "(" + maintenance.reapedRunIds.join(",") + ")" : null)
        : "reap_failed";
      const missionDetail = missionReport && Number(missionReport.failed || 0) > 0
        ? "missions_failed:" + Number(missionReport.failed)
        : null;
      const missionAdvanced = missionReport && Number(missionReport.recovered || 0) > 0
        ? "missions_advanced:" + Number(missionReport.recovered)
        : null;
      // Delivery reconciliation rides in the mission pass. It is written to the durable tick ledger so
      // a stranded advancement or a reconciled permanent failure is observable after the fact, not
      // only in the response of the call that happened to fix it. A clear pass adds nothing.
      const deliveryRecovery = missionReport && typeof missionReport.deliveryRecovery === "object"
        ? missionReport.deliveryRecovery
        : null;
      const deliveryDetail = deliveryRecovery?.state === "stranded"
        ? "delivery_stranded:" + (Number(deliveryRecovery.stranded || 0) || Number(deliveryRecovery.failed || 0) || 1)
        : deliveryRecovery?.state === "recovered"
          ? "delivery_recovered:" + (Number(deliveryRecovery.advanced || 0) + Number(deliveryRecovery.failedMissions || 0))
          : deliveryRecovery?.state === "deferred"
            ? "delivery_deferred:" + Number(deliveryRecovery.deferred || 0)
            : null;
      // Reconciliation: says whether the work this tick started had stopped when the ledger closed.
      const settleDetail = settledAfterDeadline === true
        ? "settled_after_deadline"
        : settledAfterDeadline === false ? "unsettled" : null;
      // A maintenance failure decided earlier must not be undone by a successful runOnce: the tick
      // did not complete its own lifecycle, so it stays failed.
      if (!maintenance.ok) {
        outcome = "failed";
        failureCode = "reap_failed";
      }

      // Last ownership check, immediately before the commit. The fence makes this more than a
      // courtesy read: the ledger close below carries the same token.
      if (lostReason === null) {
        try {
          // Owner, fence AND an unexpired lease, in one read. A lease that lapsed cannot be revived
          // by the close: the work may already have been superseded.
          const owned = await schedulerStore.assertOwned({ owner, fence, nowMs: nowMs() });
          if (owned?.ok !== true) lostReason = clean(owned?.code, 60) || "lock_lost";
        } catch (error) {
          log.warn?.("SCHEDULER_FENCE_CHECK_FAILED " + clean(error?.message, 160));
          lostReason = "lock_lost";
        }
      }
      if (lostReason !== null) {
        outcome = "failed";
        // Keep the specific reason (lock_lost or lease_expired) instead of flattening both.
        failureCode = clean(lostReason, 60) || "lock_lost";
      }
      phaseMs.run = Math.max(0, Math.round((monotonic() - tickStartedMono) / 1e6));
      // Settlement is this final section, so it is measured before it is written. `total` is the
      // monotonic whole-tick figure that the overrun was previously unable to report honestly.
      phaseMs.settle = 0;
      phaseMs.total = Math.max(0, Math.round((monotonic() - entryMono) / 1e6));
      const timingDetail = "timings=pre:" + phaseMs.preflight + "ms,maint:" + phaseMs.maintenance +
        "ms,run:" + phaseMs.run + "ms,mission:" + phaseMs.mission + "ms,settle:" + phaseMs.settle +
        "ms,total:" + phaseMs.total + "ms";

      // A pristine ok tick keeps the exact ledger contract it always had (no detail). Phase timings
      // become durable as soon as the tick records anything at all, which is when they matter for
      // explaining duration; they are always returned to the caller and never rounded into a claim.
      const detailParts = [failureCode, maintenanceDetail, missionDetail, missionAdvanced, deliveryDetail, settleDetail, timingDetail].filter(Boolean);
      const detail = outcome === "ok" && detailParts.length === 1 ? null : (detailParts.join(";") || null);
      const closed = await tickRuns.finish({
        runId: id,
        outcome,
        stage: outcome === "ok" ? "complete" : "run",
        code: failureCode,
        detail,
        counters,
        checkpointStore: result?.checkpointStore || null,
        owner,
        fence
      });
      if (closed?.ok === false) {
        closedCode = clean(closed.code, 60) || "tick_run_not_open";
        log.warn?.("SCHEDULER_LEDGER_CLOSE_REFUSED " + closedCode);
        // A superseded worker's close was refused. Its outcome is never reported as ok.
        if (closedCode === "fence_mismatch") {
          lostReason = lostReason || "lock_lost";
          outcome = "failed";
          failureCode = "lock_lost";
        }
      }
    } catch (error) {
      failureCode = failureCode || "scheduler_error";
      outcome = "failed";
      log.error?.("SCHEDULER_TICK_FAILED " + clean(error?.message, 160));
    } finally {
      // Renewal must stop before any decision to release or retain, or an unsettled tick would renew
      // its own lock forever and no later tick could ever start.
      stopRenewal();
      if (settledAfterDeadline === false || lostReason !== null) {
        // The work did not stop inside the grace window, or ownership is gone. Keep the lock (a
        // superseded worker cannot release another's) so a second tick cannot start on top of a live
        // run; it expires by its own TTL and the next tick is refused until then.
        log.warn?.(lostReason !== null ? "SCHEDULER_LOCK_LOST" : "SCHEDULER_LOCK_RETAINED_UNSETTLED");
      } else {
        try {
          const released = await schedulerStore.release({ owner, fence });
          if (released?.ok === false) log.warn?.("SCHEDULER_UNLOCK_REFUSED " + clean(released.code, 60));
        } catch (error) {
          log.warn?.("SCHEDULER_UNLOCK_FAILED " + clean(error?.message, 160));
        }
      }
    }

    let failures = facts.policy.consecutiveFailures;
    let emergency = null;
    if (outcome === "ok") {
      failures = 0;
    } else {
      failures += 1;
      if (failures >= facts.limits.failureThreshold) {
        const reason = "scheduler reached its failure threshold (" + failures + "/" + facts.limits.failureThreshold + ")";
        if (typeof controls.emergencyStop === "function") {
          emergency = await controls.emergencyStop({ by: "bounded-scheduler", reason });
        }
        await schedulerStore.saveSettings({ enabled: false, consecutiveFailures: failures, nowIso: now() });
        await mirrorPolicy({ enabled: false, consecutiveFailures: failures }, { by: "bounded-scheduler" });
      }
    }
    await schedulerStore.saveSettings({ consecutiveFailures: failures, nowIso: now() });

    const thresholdReached = failures >= facts.limits.failureThreshold && outcome !== "ok";
    return {
      ok: outcome === "ok",
      ran: true,
      code: thresholdReached ? "failure_threshold" : (outcome === "ok" ? null : failureCode),
      runId: id,
      outcome,
      result,
      missions: missionReport,
      counters,
      deadlineAt,
      settled: settledAfterDeadline,
      fence,
      locked: lostReason === null && settledAfterDeadline !== false,
      lockLost: lostReason !== null ? lostReason : null,
      ledgerClose: closedCode,
      timings: { ...phaseMs },
      consecutiveFailures: failures,
      emergencyStop: emergency,
      trigger
    };
  }

  async function emergencyStop({ by = "owner", reason = "owner emergency stop" } = {}) {
    if (typeof controls.emergencyStop !== "function") return { ok: false, code: "emergency_stop_not_supported" };
    const stopped = await controls.emergencyStop({ by, reason });
    await schedulerStore.saveSettings({ enabled: false, nowIso: now() });
    await mirrorPolicy({ enabled: false }, { by });
    if (typeof controls.audit === "function") {
      await controls.audit({
        event: "scheduler.emergency_stop",
        actor: clean(by, 80) || "owner",
        subject: "scheduler",
        detail: clean(reason, 240),
        outcome: "stopped"
      });
    }
    return { ok: true, controls: stopped, status: await status() };
  }

  return Object.freeze({ status, configure, tick, emergencyStop, store: schedulerStore });
}
