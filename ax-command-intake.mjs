/**
 * Intake -> command-task bridge.
 *
 * A GitHub `/habitat-task` directive already proves who asked (an immutable actor id on an
 * allowlisted issue of an allowlisted repository). It still only writes a delivery row, so the
 * NEXUS command queue never sees it. This module turns one accepted delivery into one typed
 * command task, without merging the two ledgers:
 *
 *   habitat_ax_task_deliveries : the intake receipt (queued -> acknowledged)
 *   habitat_command_tasks      : the execution record owned by the universal engine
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

/**
 * Queue exactly one command task for one accepted delivery.
 *
 * The delivery state is advanced to `acknowledged` only after the engine wrote (or replayed) the
 * task. A delivery that another worker already claimed is refused: the delivery worker owns that
 * row, and this bridge must not start a second execution lane behind it.
 */
export async function bridgeDeliveryToCommand({ query, engine, taskId, deliveryId, now = () => new Date().toISOString() } = {}) {
  if (!engine || typeof engine.submit !== "function") return { ok: false, code: "command_engine_unavailable" };
  if (!deliveryId) return { ok: false, code: "delivery_id_required" };

  const delivered = await readTask({ query, taskId });
  if (!delivered.ok) return { ok: false, code: delivered.code || "task_not_found" };
  if (!["queued", "acknowledged"].includes(String(delivered.task.state))) {
    return { ok: false, code: "delivery_not_bridgeable", state: delivered.task.state };
  }

  const parsed = parseCommandDirective(delivered.task.directive);
  if (!parsed.ok) return parsed;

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
    // A missing command table during a partial deployment is reported, not hidden. The delivery
    // stays queued so a later replay can bridge it once storage exists.
    return { ok: false, code: "command_store_unavailable", error: String(error?.message || error).slice(0, 200) };
  }
  if (!submitted?.ok) {
    return { ok: false, code: submitted?.code || "command_submit_failed", detail: submitted?.error || null };
  }

  const commandTaskId = submitted.task?.id || commandTaskIdForDelivery(deliveryId);
  try {
    await query(
      "UPDATE habitat_ax_task_deliveries SET state = 'acknowledged', updated_at = ? " +
      "WHERE delivery_id = ? AND state = 'queued'",
      [now(), String(taskId)]
    );
  } catch (error) {
    // The command task exists and is idempotent; a failed acknowledgement is retryable and must not
    // turn a queued task into an error for the caller.
    return { ok: true, commandTaskId, state: submitted.task?.status || "queued", replayed: submitted.replayed === true, acknowledged: false, error: String(error?.message || error).slice(0, 200) };
  }

  return {
    ok: true,
    commandTaskId,
    state: submitted.task?.status || "queued",
    replayed: submitted.replayed === true,
    acknowledged: true
  };
}
