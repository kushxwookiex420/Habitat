/**
 * Intake -> command-task bridge.
 *
 * A GitHub `/habitat-task` directive already proves who asked (an immutable actor id on an
 * allowlisted issue of an allowlisted repository). It still only writes a delivery row, so the
 * NEXUS command queue never sees it. This module turns one accepted delivery into one typed
 * command task, without merging the two ledgers:
 *
 *   habitat_ax_task_deliveries : the intake receipt (queued -> dispatched)
 *   habitat_command_tasks      : the execution record owned by the universal engine
 *
 * Handoff is an atomic reservation, not a read-then-write. One conditional UPDATE moves the
 * delivery to `dispatched` and stamps the command lane as its owner; both legacy claim paths
 * (`claimTask`, `claimNextTask`) exclude that state, so exactly one execution lane can own a
 * delivery. A crashed handoff keeps the reservation and is recovered by replay or by
 * `reconcileCommandHandoffs`; the command write is idempotent, so recovery cannot duplicate it.
 *
 * The only directive shape bridged is explicit and bounded:
 *
 *   /habitat-task command adapter=repo.inspect path=nexus-runtime.mjs -- Inspect the runtime
 *
 * Everything else (including the existing `queue.inspect` / `ci.status` directives) is left to the
 * delivery worker. The adapter and its input come from the directive fields, never from the
 * objective text, and the engine validates both again before writing a row.
 *
 * Idempotency is derived from the GitHub delivery id, so a redelivered webhook computes the same
 * `cmd_` id and the engine returns the original task instead of creating a second one.
 */
import { readTask } from "./ax-task-deliveries.mjs";
import { resolveLeaseClock } from "./ax-lease-clock.mjs";
import { taskIdForKey } from "./universal-command-engine.mjs";

export const COMMAND_DIRECTIVE = "command";
export const COMMAND_DIRECTIVE_ADAPTERS = Object.freeze(["repo.inspect", "task.inspect", "runtime.health"]);
const DIRECTIVE_FIELDS = Object.freeze(["adapter", "path", "dir", "taskId"]);

export function idempotencyKeyForDelivery(deliveryId) {
  return "github:" + String(deliveryId || "");
}

/** The deterministic command-task id for one delivery. Callers can recompute the link at any time. */
export function commandTaskIdForDelivery(deliveryId) {
  return taskIdForKey(idempotencyKeyForDelivery(deliveryId));
}

/**
 * Parse only the explicit command form. Task text is data: a directive that does not start with
 * `command`, has an unknown field or names an adapter outside the read-only allowlist is refused
 * here and never reaches the engine.
 */
export function parseCommandDirective(directive) {
  const text = String(directive || "").trim();
  if (!text) return { ok: false, code: "directive_empty" };
  const parts = text.split(/\s+/);
  if (parts[0].toLowerCase() !== COMMAND_DIRECTIVE) return { ok: false, code: "directive_not_command" };

  const separator = parts.indexOf("--");
  if (separator === -1) return { ok: false, code: "objective_separator_missing" };
  const objective = parts.slice(separator + 1).join(" ").trim();
  if (objective.length < 3) return { ok: false, code: "objective_required" };
  if (objective.length > 2000) return { ok: false, code: "objective_too_long" };

  const fields = {};
  for (const token of parts.slice(1, separator)) {
    const index = token.indexOf("=");
    if (index <= 0) return { ok: false, code: "directive_field_malformed" };
    const key = token.slice(0, index);
    const value = token.slice(index + 1);
    if (!DIRECTIVE_FIELDS.includes(key)) return { ok: false, code: "directive_field_not_allowed" };
    if (Object.prototype.hasOwnProperty.call(fields, key)) return { ok: false, code: "directive_field_duplicate" };
    if (!value) return { ok: false, code: "directive_field_empty" };
    fields[key] = value;
  }

  const adapter = fields.adapter;
  if (!adapter) return { ok: false, code: "adapter_required" };
  if (!COMMAND_DIRECTIVE_ADAPTERS.includes(adapter)) return { ok: false, code: "adapter_not_allowed" };

  const input = {};
  if (adapter === "repo.inspect") {
    if (Boolean(fields.path) === Boolean(fields.dir)) return { ok: false, code: "repo_path_required" };
    if (fields.taskId) return { ok: false, code: "directive_field_not_allowed" };
    input[fields.path ? "path" : "dir"] = fields.path || fields.dir;
  } else if (adapter === "task.inspect") {
    if (fields.path || fields.dir) return { ok: false, code: "directive_field_not_allowed" };
    if (fields.taskId) input.taskId = fields.taskId;
  } else if (fields.path || fields.dir || fields.taskId) {
    return { ok: false, code: "directive_field_not_allowed" };
  }

  return { ok: true, adapter, input: Object.keys(input).length ? input : null, objective };
}

export const DELIVERY_STATE_DISPATCHED = "dispatched";
export const DELIVERY_LANE = "lane:command";
export const HANDOFF_LEASE_MS = 60_000;

async function handoffClock(query, now) {
  return resolveLeaseClock({ run: (sql, params = []) => query(sql, params), now });
}

function handoffWindow(clock, leaseMs) {
  const ttl = Math.max(1000, Number(leaseMs) || HANDOFF_LEASE_MS);
  return { at: clock.iso, until: new Date(clock.ms + ttl).toISOString() };
}

/**
 * Atomically reserve one delivery for the command lane.
 *
 * The UPDATE is the ownership decision: a `queued`/`acknowledged` row with no live lease (or this
 * lane's own expired reservation) becomes `dispatched` with the command lane stamped as owner. The
 * affected-row result is authoritative. `dispatched` is excluded by both legacy claim paths, so a
 * concurrent legacy claim loses this race instead of executing the delivery twice.
 */
export async function reserveDeliveryForCommand({ query, deliveryId, now = null, leaseMs = HANDOFF_LEASE_MS } = {}) {
  if (!deliveryId) return { ok: false, code: "delivery_id_required" };
  const clock = await handoffClock(query, now);
  if (!clock.ok) return { ok: false, code: clock.code || "clock_unavailable" };
  const { at, until } = handoffWindow(clock, leaseMs);
  const reserved = await query(
    "UPDATE habitat_ax_task_deliveries SET state = ?, lease_owner = ?, lease_expires_at = ?, " +
    "attempts = attempts + 1, updated_at = ? WHERE delivery_id = ? AND (" +
    "(state IN ('queued', 'acknowledged') AND (lease_expires_at IS NULL OR lease_expires_at <= ?)) " +
    "OR (state = ? AND lease_owner = ? AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?)" +
    ") RETURNING delivery_id, state, attempts",
    [DELIVERY_STATE_DISPATCHED, DELIVERY_LANE, until, at, String(deliveryId),
      at, DELIVERY_STATE_DISPATCHED, DELIVERY_LANE, at]
  );
  if (Array.isArray(reserved) && reserved.length === 1) {
    return { ok: true, reserved: true, state: DELIVERY_STATE_DISPATCHED, attempts: Number(reserved[0].attempts || 0) };
  }

  const current = await readTask({ query, taskId: deliveryId });
  if (!current.ok) return { ok: false, code: current.code || "task_not_found" };
  if (current.task.state === DELIVERY_STATE_DISPATCHED && current.task.lease_owner === DELIVERY_LANE) {
    // Another handoff attempt (or a completed one) owns this delivery. The command write is
    // idempotent, so continuing cannot create a second task.
    return { ok: true, reserved: false, alreadyOwned: true, state: DELIVERY_STATE_DISPATCHED, attempts: Number(current.task.attempts || 0) };
  }
  return { ok: false, code: "delivery_not_bridgeable", state: current.task.state };
}

/** Release the handoff lease while keeping the delivery owned by the command lane. */
export async function finalizeCommandHandoff({ query, deliveryId, now = null } = {}) {
  const clock = await handoffClock(query, now);
  if (!clock.ok) return false;
  const finished = await query(
    "UPDATE habitat_ax_task_deliveries SET lease_expires_at = NULL, updated_at = ? " +
    "WHERE delivery_id = ? AND state = ? AND lease_owner = ? RETURNING delivery_id",
    [clock.iso, String(deliveryId), DELIVERY_STATE_DISPATCHED, DELIVERY_LANE]
  );
  return Array.isArray(finished) && finished.length === 1;
}

/**
 * Queue exactly one command task for one accepted delivery.
 *
 * Order matters: parse, reserve, submit, finalize. A crash before the reservation writes nothing; a
 * crash after it leaves a recoverable reservation (replay or reconciliation re-runs the same
 * idempotent submit); a crash after the submit replays the original task instead of creating a
 * second one. A legacy worker that already claimed the delivery is refused, never pre-empted.
 */
export async function bridgeDeliveryToCommand({ query, engine, taskId, deliveryId, now = null, leaseMs = HANDOFF_LEASE_MS } = {}) {
  if (!engine || typeof engine.submit !== "function") return { ok: false, code: "command_engine_unavailable" };
  if (!deliveryId) return { ok: false, code: "delivery_id_required" };

  const delivered = await readTask({ query, taskId });
  if (!delivered.ok) return { ok: false, code: delivered.code || "task_not_found" };

  const parsed = parseCommandDirective(delivered.task.directive);
  if (!parsed.ok) return parsed;

  const reservation = await reserveDeliveryForCommand({ query, deliveryId: taskId, now, leaseMs });
  if (!reservation.ok) return reservation;

  let submitted;
  try {
    submitted = await engine.submit({
      objective: parsed.objective,
      requestedBy: ("github:" + String(delivered.task.actor_id || "unknown")).slice(0, 120),
      role: "ax",
      idempotencyKey: idempotencyKeyForDelivery(deliveryId),
      adapter: parsed.adapter,
      input: parsed.input
    });
  } catch (error) {
    // The reservation is durable and recoverable; a missing command table during a partial
    // deployment is reported, not hidden, and never releases the delivery to the legacy worker.
    return { ok: false, code: "command_store_unavailable", reserved: true, error: String(error?.message || error).slice(0, 200) };
  }
  if (!submitted?.ok) {
    return { ok: false, code: submitted?.code || "command_submit_failed", reserved: true, detail: submitted?.error || null };
  }

  const commandTaskId = submitted.task?.id || commandTaskIdForDelivery(deliveryId);
  const finalized = await finalizeCommandHandoff({ query, deliveryId: taskId, now });
  if (!finalized) {
    // The task exists and is idempotent; the next replay repairs the handoff row.
    return { ok: false, code: "handoff_finalize_failed", commandTaskId, reserved: true };
  }

  return {
    ok: true,
    commandTaskId,
    state: submitted.task?.status || "queued",
    replayed: submitted.replayed === true,
    dispatched: true,
    attempts: reservation.attempts
  };
}

/**
 * Recover handoffs whose reservation lease expired (a crashed worker). Each row is re-run through
 * the same idempotent bridge, so a handoff that already wrote its task replays it and one that did
 * not writes it now. Nothing is scheduled by this function; a caller decides when to reconcile.
 */
export async function reconcileCommandHandoffs({ query, engine, limit = 20, now = null, leaseMs = HANDOFF_LEASE_MS } = {}) {
  if (!engine || typeof engine.submit !== "function") return { ok: false, code: "command_engine_unavailable" };
  const clock = await handoffClock(query, now);
  if (!clock.ok) return { ok: false, code: clock.code || "clock_unavailable", attempted: 0, recovered: 0, results: [] };
  const at = clock.iso;
  const size = Math.max(1, Math.min(100, Math.floor(Number(limit)) || 20));
  // A stranded delivery is not only one whose lease expired. A row that reached `dispatched` and then
  // lost its lease (the process died between the state write and the lease write, or a lease column was
  // cleared) matched neither branch below, so it was invisible to every sweep and stayed dispatched
  // forever while reporting a clean tick. A missing lease is treated as stale once the row has not moved
  // for one lease window, which is the same threshold an expired lease uses, so a delivery that is
  // genuinely mid-dispatch is never stolen.
  const missingLeaseStaleBefore = new Date(Math.max(0, Date.parse(at) - Math.max(1_000, Number(leaseMs) || HANDOFF_LEASE_MS))).toISOString();
  const rows = await query(
    "SELECT delivery_id, github_delivery_id, lease_expires_at FROM habitat_ax_task_deliveries " +
    "WHERE state = ? AND lease_owner = ? AND (" +
    "(lease_expires_at IS NOT NULL AND lease_expires_at <= ?) OR " +
    "(lease_expires_at IS NULL AND updated_at <= ?)) " +
    "ORDER BY updated_at ASC LIMIT ?",
    [DELIVERY_STATE_DISPATCHED, DELIVERY_LANE, at, missingLeaseStaleBefore, size]
  );
  const results = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const outcome = await bridgeDeliveryToCommand({
      query, engine, taskId: row.delivery_id, deliveryId: row.github_delivery_id, now, leaseMs
    });
    // Reported per row so a stranded delivery is visible in the tick output, not merged into a total.
    results.push({ deliveryId: row.delivery_id, stranded: row.lease_expires_at ? "lease_expired" : "lease_missing", ...outcome });
  }
  return {
    ok: true,
    attempted: results.length,
    recovered: results.filter(entry => entry.ok).length,
    strandedWithoutLease: results.filter(entry => entry.stranded === "lease_missing").length,
    results
  };
}
