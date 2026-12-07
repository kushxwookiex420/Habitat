/**
 * One bounded advancement contract.
 *
 * The bounded scheduler already calls `missions.advance({ limit, signal, deadlineMs, runId })`.
 * This module implements exactly that contract by sequencing the authoritative collaborators that
 * already own their state:
 *
 *   mission engine recovery -> external work-order supervision -> optional mission-graph pass
 *
 * It is a coordinator, not a store, engine, scheduler or source of truth. Every transition remains
 * owned by the module that writes it:
 *
 * - mission leases, idempotency, dependency ordering and verification: ax-mission-engine.mjs
 * - work-order state, evidence gates and recovery bounds: ax-work-order.mjs / ax-operations.mjs
 * - mission-graph state and independent verification: ax-mission-graph-runtime.mjs
 *
 * Invariants:
 *  - work is capped by the caller's `limit` (never an unbounded scan-and-execute loop);
 *  - a dependency is advanced only by the engine/graph that verified its predecessor;
 *  - a work order with evidence is never reassigned; the supervisor escalates it and the
 *    escalation is written to the work-order event ledger before this contract returns;
 *  - a failed or unavailable lane is reported as BLOCKED/DEGRADED, never as healthy;
 *  - the contract is safe to call twice: every collaborator uses durable CAS/idempotency keys.
 */

export const ADVANCE_LIMITS = Object.freeze({
  maxLimit: 10,
  maxWorkOrderActions: 10
});

export const ADVANCE_STATUS = Object.freeze({
  HEALTHY: "HEALTHY",
  DEGRADED: "DEGRADED",
  BLOCKED: "BLOCKED",
  SKIPPED: "SKIPPED"
});

function clean(value, max = 200) {
  return String(value ?? "").trim().replace(/\s+/g, " ").slice(0, max);
}

function boundedLimit(value, fallback = 1) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(1, Math.min(ADVANCE_LIMITS.maxLimit, Math.floor(number)));
}

function aborted(signal) {
  return Boolean(signal && signal.aborted);
}

function expired(deadlineMs) {
  // null/undefined mean "no deadline"; Number(null) is 0, which would otherwise expire every call.
  if (deadlineMs === null || deadlineMs === undefined || deadlineMs === "") return false;
  const value = Number(deadlineMs);
  return Number.isFinite(value) && Date.now() >= value;
}

/**
 * @param {object} deps
 * @param {object} deps.missions            existing mission engine: advance({limit}); recover() is an alias
 * @param {object} [deps.workOrders]        adapter: scan() and recover({workOrderId})
 * @param {object} [deps.graph]             adapter: advance({limit, signal, deadlineMs, runId})
 * @param {function} [deps.now]
 * @param {object} [deps.log]
 */
export function createAdvanceLoop({
  missions,
  workOrders = null,
  graph = null,
  now = () => new Date().toISOString(),
  log = console
} = {}) {
  // `advance` is the authoritative engine contract; `recover` is kept only as a compatibility alias
  // for older embedders. The loop never introduces its own progression implementation.
  const missionAdvance = typeof missions?.advance === "function"
    ? missions.advance.bind(missions)
    : typeof missions?.recover === "function"
      ? missions.recover.bind(missions)
      : null;
  if (!missionAdvance) {
    throw new TypeError("An advance loop needs the existing mission engine with advance() (recover() is a compatibility alias).");
  }
  if (workOrders && (typeof workOrders.scan !== "function" || typeof workOrders.recover !== "function")) {
    throw new TypeError("Work-order advancement needs an adapter with scan() and recover().");
  }
  if (graph && typeof graph.advance !== "function") {
    throw new TypeError("Graph advancement needs an adapter with advance().");
  }

  async function advance({ limit = 1, signal = null, deadlineMs = null, runId = null } = {}) {
    const startedAt = Date.now();
    const take = boundedLimit(limit);
    const stopCode = () => aborted(signal) ? "advance_aborted" : expired(deadlineMs) ? "deadline_exceeded" : null;
    const stopped = () => stopCode() !== null;
    const degraded = [];
    const blocked = [];
    const escalations = [];
    const findings = [];

    if (aborted(signal)) {
      return {
        ok: false,
        status: ADVANCE_STATUS.BLOCKED,
        code: "advance_aborted",
        runId: runId ? clean(runId, 80) : null,
        limit: take,
        degraded,
        blocked: ["advance_aborted"],
        escalations,
        findings,
        durationMs: Date.now() - startedAt
      };
    }

    // ── 1. Mission engine: lease recovery, resumption, dependency-gated execution ─────────────
    let missionReport = null;
    if (stopped()) {
      blocked.push(stopCode());
    } else {
      try {
        missionReport = await missionAdvance({ limit: take, signal, deadlineMs, runId: runId ? clean(runId, 80) : null });
      } catch (error) {
        blocked.push("mission_recovery_failed");
        missionReport = {
          ok: false,
          code: "mission_recovery_failed",
          error: clean(error?.message || error, 200)
        };
        log.error?.("ADVANCE_MISSION_RECOVERY_FAILED", clean(error?.message || error, 160));
      }
      if (missionReport?.ok === false) {
        const code = clean(missionReport.code || "mission_recovery_failed", 80);
        if (!blocked.includes(code)) blocked.push(code);
      }
      if (missionReport?.interruptionEventDurable === false) {
        blocked.push("mission_interruption_event_not_durable");
      }
      if (missionReport?.blocked === true || missionReport?.statePersisted === false) {
        blocked.push("mission_state_not_durable");
      }
    }

    // ── 2. Work orders: scan, act only on provably safe recovery, persist escalations ────────
    let workOrderReport = null;
    if (!workOrders) {
      workOrderReport = { ready: false, code: "work_order_runtime_unavailable" };
      degraded.push("work_order_runtime_unavailable");
    } else if (stopped() || missionReport?.blocked === true || missionReport?.statePersisted === false) {
      const reason = stopCode() || clean(missionReport?.code || "mission_state_not_durable", 80);
      workOrderReport = { ready: true, skipped: true, code: reason, recoveries: [], escalations: [] };
      blocked.push(reason);
      degraded.push("work_order_scan_skipped_" + reason);
    } else {
      try {
        const scan = await workOrders.scan();
        if (scan?.ok !== true) {
          const code = clean(scan?.code || "work_order_scan_failed", 80);
          workOrderReport = { ready: false, code, scan, recoveries: [], escalations: [] };
          degraded.push(code);
        } else {
          findings.push(...(Array.isArray(scan.findings) ? scan.findings.slice(0, take) : []));
          const actions = (Array.isArray(scan.decisions) ? scan.decisions : [])
            .filter((decision) => decision?.action === "reassign" || decision?.action === "escalate")
            .slice(0, Math.min(take, ADVANCE_LIMITS.maxWorkOrderActions));
          const recoveries = [];
          const crashed = [];
          for (const decision of actions) {
            if (stopped()) {
              const reason = stopCode();
              crashed.push({ workOrderId: decision.workOrderId, code: reason });
              blocked.push(reason);
              break;
            }
            try {
              const recovered = await workOrders.recover({ workOrderId: decision.workOrderId });
              recoveries.push(recovered);
              if (recovered?.action === "escalate") {
                const event = {
                  kind: "work_order",
                  workOrderId: clean(decision.workOrderId, 80),
                  missionId: clean(decision.missionId, 80) || null,
                  reason: clean(recovered?.decision?.reason || decision.reason, 300) || null,
                  durable: recovered?.durable === true,
                  replay: recovered?.replay === true
                };
                escalations.push(event);
                // An escalation that was not written to the ledger is not an escalation; it is a
                // lost notification. Report it rather than letting the tick look healthy.
                if (!event.durable) degraded.push("work_order_escalation_not_durable:" + event.workOrderId);
              }
            } catch (error) {
              crashed.push({ workOrderId: clean(decision.workOrderId, 80), code: "work_order_recovery_failed" });
              degraded.push("work_order_recovery_failed");
              log.error?.("ADVANCE_WORK_ORDER_RECOVERY_FAILED", clean(error?.message || error, 160));
            }
          }
          workOrderReport = {
            ready: true,
            scan,
            decisions: actions.length,
            recoveries,
            escalations: escalations.filter((event) => event.kind === "work_order"),
            crashed
          };
        }
      } catch (error) {
        workOrderReport = { ready: false, code: "work_order_scan_failed", error: clean(error?.message || error, 200) };
        degraded.push("work_order_scan_failed");
        log.error?.("ADVANCE_WORK_ORDER_SCAN_FAILED", clean(error?.message || error, 160));
      }
    }

    // ── 3. Optional mission graph: its own repository, verifier and CAS progression ───────────
    let graphReport = null;
    if (!graph) {
      graphReport = { ready: false, code: "mission_graph_not_attached" };
    } else if (stopped() || missionReport?.blocked === true || missionReport?.statePersisted === false) {
      const reason = stopCode() || clean(missionReport?.code || "mission_state_not_durable", 80);
      graphReport = { ready: true, skipped: true, code: reason };
      blocked.push(reason);
      degraded.push("mission_graph_skipped_" + reason);
    } else {
      try {
        graphReport = await graph.advance({
          limit: take,
          signal,
          deadlineMs,
          runId: runId ? clean(runId, 80) : null
        });
        if (graphReport?.ok === false) {
          const code = clean(graphReport.code || "mission_graph_failed", 80);
          degraded.push(code);
        }
      } catch (error) {
        graphReport = { ok: false, code: "mission_graph_failed", error: clean(error?.message || error, 200) };
        degraded.push("mission_graph_failed");
        log.error?.("ADVANCE_MISSION_GRAPH_FAILED", clean(error?.message || error, 160));
      }
    }

    const finalStop = stopCode();
    if (finalStop && !blocked.includes(finalStop)) blocked.push(finalStop);

    const status = blocked.length
      ? ADVANCE_STATUS.BLOCKED
      : degraded.length
        ? ADVANCE_STATUS.DEGRADED
        : ADVANCE_STATUS.HEALTHY;

    return {
      ok: blocked.length === 0,
      status,
      code: blocked[0] || degraded[0] || null,
      runId: runId ? clean(runId, 80) : null,
      limit: take,
      missions: missionReport,
      workOrders: workOrderReport,
      graph: graphReport,
      escalations,
      findings,
      degraded: [...new Set(degraded)],
      blocked: [...new Set(blocked)],
      durationMs: Date.now() - startedAt,
      at: now()
    };
  }

  return Object.freeze({ advance });
}
