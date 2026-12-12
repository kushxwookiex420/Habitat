/**
 * Operations — the seam between the mission engine and the external work-order protocol.
 *
 * Milestone 001 gave Habitat durable missions and a supervisor. Milestone 002 gave it work orders that a
 * worker outside the process can execute and that AX can verify against GitHub. Neither alone is continuous:
 * a mission's executors run in-process, so a verified work order never advanced a mission, and a stalled
 * assignment never reached the supervisor.
 *
 * This module joins them without a second task system. A mission keeps its own id, tasks, criteria and
 * approvals; a work order carries `missionTaskId` and reports back through `attachExternalOutcome`, which
 * re-derives the mission status with the engine's existing rules.
 *
 * The supervisor half is deliberately conservative: only work that provably produced no external effect is
 * recovered. Once evidence exists, the outcome may already be real, so it is escalated, never retried.
 */

export const WORK_ORDER_SUPERVISOR_ACTIONS = Object.freeze(["reassign", "escalate", "none"]);

const TERMINAL_ORDER = Object.freeze(["completed", "cancelled", "failed"]);

function clean(value, max = 200) {
  return String(value ?? "").trim().replace(/\s+/g, " ").slice(0, max);
}

function list(value) {
  return Array.isArray(value) ? value : value == null ? [] : [value];
}

/**
 * @param {object} deps
 * @param {object} deps.missions  the existing mission engine (intake, list, get, attachExternalOutcome)
 * @param {object} deps.orders    the existing work-order store
 * @param {function} [deps.now]
 */
export function createOperationsCoordinator({ missions, orders, now = () => new Date().toISOString() } = {}) {
  if (!missions || typeof missions.attachExternalOutcome !== "function") {
    throw new TypeError("missions engine with attachExternalOutcome is required");
  }
  if (!orders || typeof orders.create !== "function") throw new TypeError("work-order store is required");

  async function missionOrders(missionId) {
    const rows = await orders.list({ limit: 200 });
    return (rows || []).filter(row => row.missionId === missionId);
  }

  /**
   * Create a work order for one mission task and assign it. The pair `(missionId, taskId)` is the
   * idempotency key, so re-running intake after a restart resumes the same order instead of opening a
   * second one for the same task.
   */
  async function link({ missionId, taskId, objective, repo, baseBranch, allowedPaths, workerId, project, dependencies, permissions } = {}) {
    if (!missionId || !taskId) return { ok: false, code: "mission_and_task_required" };
    const created = await orders.create({
      missionId,
      missionTaskId: taskId,
      objective,
      repo,
      baseBranch,
      allowedPaths,
      dependencies,
      permissions,
      project,
      idempotencyKey: missionId + ":" + taskId
    });
    if (!created.ok) return created;
    const order = created.workOrder;
    if (TERMINAL_ORDER.includes(order.status)) return { ok: true, replayed: created.replayed, workOrder: order, assigned: false };
    if (!workerId) return { ok: true, workOrder: order, assigned: false };
    if (order.status === "needs_approval") return { ok: true, workOrder: order, assigned: false, code: "approval_required" };
    const assigned = await orders.assign({ id: order.id, workerId, by: "habitat" });
    if (!assigned.ok) return assigned;
    return { ok: true, replayed: created.replayed, workOrder: assigned.workOrder, assigned: true };
  }

  /**
   * Intake: one objective becomes one mission, and each named task can become one work order. Nothing is
   * created twice: `missions.intake` is idempotent on its own key and `link` on (mission, task).
   */
  async function intake(spec = {}, options = {}) {
    const planned = await missions.intake(spec, options);
    if (!planned.ok) return planned;
    const mission = planned.mission || (planned.missionId ? (await missions.get(planned.missionId))?.record : null);
    if (!mission) return { ok: false, code: "mission_not_readable" };
    const links = list(spec.workOrders);
    const created = [];
    for (const item of links) {
      const taskId = clean(item.taskId, 40) || (mission.tasks?.[0]?.id ?? "t2");
      const task = (mission.tasks || []).find(candidate => candidate.id === taskId);
      if (!task) return { ok: false, code: "task_not_found", taskId, missionId: mission.id };
      const linked = await link({
        missionId: mission.id,
        taskId,
        objective: clean(item.objective, 1000) || mission.objective + " — " + task.title,
        repo: item.repo,
        baseBranch: item.baseBranch,
        allowedPaths: item.allowedPaths,
        workerId: item.workerId,
        project: item.project,
        dependencies: item.dependencies,
        permissions: item.permissions
      });
      if (!linked.ok) return linked;
      created.push(linked.workOrder);
    }
    return { ok: true, missionId: mission.id, mission, workOrders: created };
  }

  /**
   * Project a verified, completed work order onto its mission task. Refuses anything short of an
   * independently verified completion; replays return the same mission instead of re-applying.
   */
  async function applyVerification({ orderId, by = "ax" } = {}) {
    const order = await orders.get(clean(orderId, 80));
    if (!order) return { ok: false, code: "work_order_not_found" };
    if (order.status !== "completed") return { ok: false, code: "work_order_not_completed", status: order.status };
    if (order.verification?.verdict !== "verified") return { ok: false, code: "work_order_not_verified" };
    const taskId = clean(order.checkpoint?.missionTaskId, 40);
    if (!taskId) return { ok: false, code: "mission_task_missing" };
    const evidence = order.evidence || {};
    const projected = await missions.attachExternalOutcome({
      missionId: order.missionId,
      taskId,
      status: "completed",
      evidence: [
        { kind: "work_order", id: order.id, commitSha: evidence.commitSha, branch: evidence.branch, prUrl: evidence.prUrl },
        { kind: "tests", tests: evidence.tests || [] }
      ],
      verifierEvidence: order.verification?.checks || [],
      verifierAgentId: order.verification?.verifiedBy || "worker-verifier",
      tests: evidence.tests?.[0] || null,
      by
    });
    if (!projected.ok) return projected;
    return {
      ok: true,
      replay: projected.replay === true,
      orderId: order.id,
      missionId: order.missionId,
      missionStatus: projected.missionStatus,
      taskId
    };
  }

  /**
   * One status view for the cockpit and the owner. Counts are derived from the two durable stores, never
   * from a cached counter, so a restart cannot show a stale number.
   */
  async function status() {
    const missionRows = (await missions.list({ limit: 500 })) || [];
    const orderRows = (await orders.list({ limit: 500 })) || [];
    const countBy = (rows, key) => rows.reduce((out, row) => {
      const value = clean(row[key], 40) || "unknown";
      out[value] = (out[value] || 0) + 1;
      return out;
    }, {});
    const pendingApprovals = missionRows.reduce((total, row) => total + (row.approvals || []).filter(item => item.status === "pending").length, 0);
    return {
      at: now(),
      missions: { total: missionRows.length, byStatus: countBy(missionRows, "status") },
      workOrders: { total: orderRows.length, byStatus: countBy(orderRows, "status") },
      pendingApprovals,
      needsAttention: orderRows.filter(row => ["needs_approval", "blocked", "failed"].includes(row.status)).length + pendingApprovals
    };
  }

  return Object.freeze({ intake, link, applyVerification, missionOrders, status });
}

/**
 * Active supervision of the work-order layer.
 *
 * `scan` classifies, `recover` acts. The split matters: a scan is cheap and safe to run on every tick, while
 * a recovery changes state and has to be justified by the evidence — or absence of it.
 */
export function createWorkOrderSupervisor({ orders, now = () => new Date().toISOString(), staleMs = 20 * 60 * 1000, maxRecoveries = 1 } = {}) {
  if (!orders || typeof orders.list !== "function") throw new TypeError("work-order store is required");

  const ageMs = row => {
    const stamp = row.updatedAt || row.createdAt || now();
    const value = Date.parse(stamp);
    return Number.isFinite(value) ? Date.parse(now()) - value : 0;
  };
  const recoveries = row => Number(row.checkpoint?.recoveries || 0);
  const hasEvidence = row => Boolean(row.evidence && (row.evidence.commitSha || (row.evidence.tests || []).length));

  /** Classify every non-terminal order. Findings are stable: the same condition yields the same fingerprint. */
  async function scan() {
    const rows = (await orders.list({ limit: 500 })) || [];
    const findings = [];
    const decisions = [];
    for (const row of rows) {
      const stale = ageMs(row) > staleMs;
      const base = { workOrderId: row.id, missionId: row.missionId, status: row.status, workerId: row.workerId, ageMs: ageMs(row) };
      if (row.status === "needs_approval") {
        findings.push({ ...base, kind: "approval_pending", severity: "warning", fingerprint: row.id + ":approval" });
        decisions.push({ ...base, action: "none", reason: "awaiting owner decision" });
        continue;
      }
      if (row.status === "failed") {
        findings.push({ ...base, kind: "work_order_failed", severity: "error", fingerprint: row.id + ":failed" });
        decisions.push({ ...base, action: "escalate", reason: "verification or execution failed; a human decides the next attempt" });
        continue;
      }
      if (row.status === "blocked") {
        findings.push({ ...base, kind: "work_order_blocked", severity: "warning", fingerprint: row.id + ":blocked" });
        decisions.push({ ...base, action: "escalate", reason: "blocked by its worker; the blocker is not actionable automatically" });
        continue;
      }
      if (!stale || TERMINAL_ORDER.includes(row.status)) continue;

      if (row.status === "assigned" && !hasEvidence(row)) {
        findings.push({ ...base, kind: "stalled_assignment", severity: "warning", fingerprint: row.id + ":stalled" });
        if (recoveries(row) >= maxRecoveries) {
          decisions.push({ ...base, action: "escalate", reason: "recovery limit reached (" + maxRecoveries + ")" });
        } else {
          decisions.push({ ...base, action: "reassign", reason: "never acknowledged and no evidence exists, so no external effect can be duplicated" });
        }
        continue;
      }
      if (hasEvidence(row)) {
        // Evidence exists: the push or PR may already be real. Retrying could duplicate it.
        findings.push({ ...base, kind: "stalled_verification", severity: "error", fingerprint: row.id + ":verify" });
        decisions.push({ ...base, action: "escalate", reason: "evidence exists; outcome may be real, retry would risk a duplicate external effect" });
        continue;
      }
      findings.push({ ...base, kind: "stalled_execution", severity: "warning", fingerprint: row.id + ":running" });
      decisions.push({ ...base, action: "escalate", reason: "acknowledged and stale with no evidence; whether work started is uncertain" });
    }
    return {
      ok: true,
      at: now(),
      scanned: rows.length,
      findings,
      decisions,
      counts: {
        active: rows.filter(row => ["approved", "assigned", "acknowledged", "running", "submitted", "verified"].includes(row.status)).length,
        queued: rows.filter(row => ["created", "approved"].includes(row.status)).length,
        completed: rows.filter(row => row.status === "completed").length,
        failed: rows.filter(row => row.status === "failed").length,
        blocked: rows.filter(row => row.status === "blocked").length,
        needsApproval: rows.filter(row => row.status === "needs_approval").length
      }
    };
  }

  /**
   * Apply only the decisions that cannot duplicate an external effect. Anything else is returned as an
   * escalation for a human; `recover` never retries uncertain work.
   */
  async function recover({ workOrderId } = {}) {
    const report = await scan();
    const decision = report.decisions.find(item => item.workOrderId === clean(workOrderId, 80));
    if (!decision) return { ok: false, code: "decision_not_found" };
    if (decision.action === "none") return { ok: true, action: "none", decision };
    if (decision.action === "escalate") {
      // The escalation must outlive this process before any notification is attempted. Re-reading
      // history keeps repeated bounded ticks from appending the same escalation forever.
      let durable = false;
      let replay = false;
      if (typeof orders.recordEvent === "function") {
        try {
          const existing = typeof orders.history === "function" ? await orders.history(decision.workOrderId) : [];
          replay = (existing || []).some((entry) => entry.type === "escalated" && entry.detail?.reason === decision.reason);
          if (!replay) {
            const written = await orders.recordEvent(decision.workOrderId, "escalated", "ax-supervisor", {
              reason: decision.reason,
              status: decision.status,
              fingerprint: decision.fingerprint || null
            });
            durable = written?.ok === true;
          } else {
            durable = true;
          }
        } catch (error) {
          durable = false;
        }
      }
      return { ok: true, action: "escalate", decision, escalated: true, durable, replay };
    }
    const order = await orders.get(decision.workOrderId);
    if (!order) return { ok: false, code: "work_order_not_found" };
    // Re-check the safety condition at the moment of acting, not when the scan ran.
    if (hasEvidence(order)) return { ok: true, action: "escalate", escalated: true, reason: "evidence appeared after the scan" };
    if (!order.workerId) return { ok: false, code: "worker_missing" };
    const assigned = await orders.assign({
      id: order.id,
      workerId: order.workerId,
      by: "ax-supervisor",
      recovery: recoveries(order) + 1
    });
    if (!assigned.ok) return assigned;
    return { ok: true, action: "reassign", decision, workOrder: assigned.workOrder, recoveries: recoveries(order) + 1 };
  }

  return Object.freeze({ scan, recover });
}
