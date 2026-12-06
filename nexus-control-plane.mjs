/**
 * Execution-boundary glue between the Nexus worker and the durable execution control plane.
 *
 * These helpers exist so `nexus-runtime.mjs` keeps the control integration out of its main body and
 * stays inside the `repo.inspect` read bound. They hold no state: every decision still belongs to
 * `ax-execution-controls.mjs`, and every write below is the same fenced/conditional task transition
 * the worker already used for approval parking.
 */

export const NEXUS_QUEUE_COUNTS_SQL =
  // Two bounded counts for the control plane's claim gate. Nothing here mutates a row.
  "SELECT SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued, " +
  "SUM(CASE WHEN status = 'working' THEN 1 ELSE 0 END) AS working FROM habitat_command_tasks";

/** Queue depth and live work, from the same table the claim statement uses. */
export async function readQueueCounts(query) {
  const rows = await query(NEXUS_QUEUE_COUNTS_SQL, []);
  const row = rows?.[0]?.results?.[0] || {};
  return { queueSize: Number(row.queued || 0), runningCount: Number(row.working || 0) };
}

/** The live per-attempt ceiling: the smaller of the configured bound and the durable limit. */
export async function attemptTimeoutFor(controls, configuredMs) {
  if (!controls) return configuredMs;
  try {
    const snapshot = await controls.snapshot();
    const limit = Number(snapshot?.ok === false ? null : snapshot?.limits?.maxTaskDurationMs);
    return Number.isFinite(limit) && limit > 0 ? Math.min(configuredMs, limit) : configuredMs;
  } catch {
    return configuredMs;
  }
}

/**
 * Apply the control plane's task decision immediately before an adapter would run.
 *
 * Returns `{ ok: true }` when the task may proceed. Otherwise nothing runs: a stop leaves the task
 * fenced and recoverable (recovery is frozen while stopped), and any other refusal parks the task at
 * `needs_approval` with its fence released so the owner's decision route can reach it.
 */
export async function applyRiskGate({ controls, repository, workerId, task, now, log = console }) {
  if (!controls) return { ok: true };
  const decision = await controls.gateTask({ task, approvals: task.approvals });
  if (!decision || decision.ok !== false) return { ok: true };

  if (decision.code === "stopped") {
    try {
      await controls.audit({
        event: "task.blocked_by_stop",
        actor: workerId,
        subject: String(task.id),
        detail: "claimed task was not started",
        outcome: "blocked",
        dedupeKey: "blocked_by_stop:" + task.id
      });
    } catch { /* the refusal stands even if the audit write fails */ }
    return { ok: false, reason: "stopped" };
  }

  const parked = {
    ...task,
    status: "needs_approval",
    updatedAt: now(),
    approvalRequirement: {
      code: decision.code || "approval_required",
      riskClass: decision.riskClass || null,
      requestedAt: now(),
      source: "execution_controls"
    }
  };
  // Parking always releases the fence, exactly like an approval request, so the owner's decision
  // route can reach the task instead of seeing a worker-owned row.
  delete parked.fence;
  delete parked.claimedBy;
  delete parked.leaseUntil;
  try {
    if (!task.fence) await repository.update(task.id, parked);
    else if (typeof repository.transition === "function") {
      await repository.transition(task.id, {
        expect: { status: "working", fence: task.fence, claimedBy: workerId },
        next: parked
      });
    } else {
      await repository.update(task.id, parked);
    }
    await controls.audit({
      event: "task.approval_required",
      actor: workerId,
      subject: String(task.id),
      detail: decision.code || "approval_required",
      outcome: "parked",
      dedupeKey: "approval_required:" + task.id + ":" + (decision.code || "approval_required")
    });
  } catch (error) {
    log.warn?.("NEXUS_WORKER: could not park task for approval: " + String(error?.message || error));
  }
  const reason = decision.code === "approval_rejected" || decision.code === "approval_expired"
    ? decision.code
    : "approval_pending";
  return { ok: false, reason };
}
