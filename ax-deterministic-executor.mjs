/**
 * One bounded, deterministic executor behind the existing authorised task path.
 *
 * It performs a single allowlisted repository read: no shell, no writes, no network, no model call.
 * The evidence carries a digest and size, never the file body, so a secret in a file cannot leak
 * through the result. Paths are resolved against the real repository root, so absolute paths,
 * traversal, and symlinks that escape the repository are rejected before any read happens.
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { claimTask, completeTask } from "./ax-task-deliveries.mjs";

export const DETERMINISTIC_OPERATIONS = Object.freeze({ "repo.read": "read" });
export const MAX_READ_BYTES = 64 * 1024;

export class ExecutorRejected extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "ExecutorRejected";
    this.code = code;
  }
}

export function resolveApprovedPath({ root, requested } = {}) {
  if (typeof requested !== "string" || !requested.trim()) throw new ExecutorRejected("path_required");
  if (requested.includes("\0")) throw new ExecutorRejected("path_invalid");
  if (path.isAbsolute(requested)) throw new ExecutorRejected("absolute_path_rejected");
  const realRoot = realpathSync(root);
  const candidate = path.resolve(realRoot, requested);
  let real;
  try {
    real = realpathSync(candidate);
  } catch {
    throw new ExecutorRejected("path_not_found");
  }
  const relative = path.relative(realRoot, real);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new ExecutorRejected("path_escapes_repository");
  }
  const stats = statSync(real);
  if (!stats.isFile()) throw new ExecutorRejected("not_a_regular_file");
  if (stats.size > MAX_READ_BYTES) throw new ExecutorRejected("file_too_large");
  return { absolute: real, relative: relative.split(path.sep).join("/"), bytes: stats.size };
}

export function executeDeterministic({ taskId, operation, requestedPath, root } = {}) {
  if (!Object.prototype.hasOwnProperty.call(DETERMINISTIC_OPERATIONS, operation)) {
    throw new ExecutorRejected("operation_not_allowlisted");
  }
  if (DETERMINISTIC_OPERATIONS[operation] !== "read") throw new ExecutorRejected("operation_not_implemented");
  const resolved = resolveApprovedPath({ root, requested: requestedPath });
  const digest = "sha256:" + createHash("sha256").update(readFileSync(resolved.absolute)).digest("hex");
  return {
    ok: true,
    taskId: String(taskId || ""),
    operation,
    path: resolved.relative,
    digest,
    bytes: resolved.bytes,
    evidence: operation + " " + resolved.relative + " " + digest + " bytes=" + resolved.bytes
  };
}

/**
 * Claim → execute → complete. A rejected or failed execution completes the task as `failed` with the
 * rejection code, so a bad request never leaves a lease held or a task stuck `running`.
 */
export async function runDeterministicTask({
  query, owner, taskId, operation, requestedPath, root, leaseMs = 120000, now = () => Date.now()
} = {}) {
  if (!owner) return { ok: false, code: "owner_required" };
  const claim = await claimTask({ query, taskId, owner, leaseMs, now });
  if (!claim.ok) return { ok: false, code: claim.code || "task_not_claimable", stage: "claim", state: claim.state };
  try {
    const result = executeDeterministic({ taskId: claim.taskId, operation, requestedPath, root });
    const done = await completeTask({
      query, taskId: claim.taskId, owner, state: "completed", evidence: result.evidence,
      now: () => new Date(Number(now())).toISOString()
    });
    if (!done.ok) return { ok: false, code: done.code || "task_not_completable", stage: "complete", state: done.state };
    return { ...result, attempts: claim.attempts, state: "completed" };
  } catch (error) {
    const code = error instanceof ExecutorRejected ? error.code : "execution_failed";
    await completeTask({
      query, taskId: claim.taskId, owner, state: "failed", evidence: "rejected: " + code,
      now: () => new Date(Number(now())).toISOString()
    });
    return { ok: false, code, stage: "execute", taskId: claim.taskId };
  }
}
