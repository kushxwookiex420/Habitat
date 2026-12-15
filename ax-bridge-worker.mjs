/**
 * Provider-neutral bridge worker runtime and adapter contract.
 *
 * The worker owns no provider logic. A provider adapter supplies only:
 *   - name
 *   - validateTask({ task, workerId, receipt }) -> { ok, code? }
 *   - execute({ task, workerId, receipt, context, reportProgress, reportBlocker,
 *               assertLeaseLive, readTask }) -> { ok, evidence } or { ok:false, ... }
 *
 * The runtime owns the durable sequence: deliver -> verify receipt -> acknowledge receipt ->
 * acknowledge execution start -> run adapter -> verify lease -> record authenticated completion.
 * Expired or superseded leases are refused before and after the adapter runs. Provider-specific
 * execution stays behind the adapter; no adapter is operational until a real execution test passes.
 */
import { randomUUID } from "node:crypto";
import { renewLease } from "./ax-task-deliveries.mjs";
import {
  acknowledgeExecutionStart,
  acknowledgeTask,
  completeTask,
  deliverExpectedTask,
  deliverNextTask,
  readTaskHistory,
  reportBlocker,
  reportProgress,
  sweepExpiredLeases,
  verifyTaskLease
} from "./ax-execution-bridge.mjs";

export function parseBridgeDirective(value) {
  const text = String(value || "").trim().replace(/^\/habitat-task\s*/i, "").trim();
  const [kind = "", ...rest] = text.split(/\s+/);
  return { kind, args: rest.join(" ").trim() };
}

/**
 * Harmless built-in probe adapter. It has no network, file, shell, deploy, database or spend side
 * effect. The local simulation flag is explicit so reports cannot mistake a simulation for staging
 * acceptance.
 */
export function createProbeAdapter({ now = () => new Date().toISOString(), simulated = false } = {}) {
  return {
    name: "bridge-probe",
    kind: "bridge.probe",
    validateTask({ task } = {}) {
      const parsed = parseBridgeDirective(task?.directive);
      if (parsed.kind !== "bridge.probe") return { ok: false, code: "unsupported_task_kind" };
      if (!/^[0-9a-f]{7,40}$/i.test(parsed.args)) return { ok: false, code: "probe_commit_missing" };
      if (task?.kind && String(task.kind) !== "bridge.probe") return { ok: false, code: "task_kind_mismatch" };
      return { ok: true, kind: parsed.kind, commit: parsed.args.toLowerCase() };
    },
    async execute({ task, workerId, reportProgress: progress, assertLeaseLive } = {}) {
      const before = await assertLeaseLive();
      if (!before?.ok) return { ok: false, retry: true, code: before?.code || "lease_not_live" };
      const first = await progress({ note: "bridge probe validated task identity and live lease" });
      if (!first?.ok) return { ok: false, retry: true, code: first?.code || "progress_refused" };
      const during = await assertLeaseLive();
      if (!during?.ok) return { ok: false, retry: true, code: during?.code || "lease_not_live" };
      const second = await progress({ note: "bridge probe completed without side effects" });
      if (!second?.ok) return { ok: false, retry: true, code: second?.code || "progress_refused" };
      return {
        ok: true,
        evidence: {
          kind: "bridge.probe",
          status: "completed",
          sideEffects: [],
          simulated: Boolean(simulated),
          checkedAt: now(),
          worker: String(workerId || "").slice(0, 40),
          task: String(task?.delivery_id || "").slice(0, 64)
        }
      };
    }
  };
}

export function createBridgeWorker({
  query, workerId, adapter, now = null, leaseMs = 30000, ackLeaseMs = 45000,
  renewEveryMs = 10000, autoSweep = true
} = {}) {
  if (typeof query !== "function") throw new Error("bridge worker needs a query function");
  if (!workerId) throw new Error("bridge worker needs an authenticated worker id");
  if (!adapter || !adapter.name || typeof adapter.execute !== "function") {
    throw new Error("bridge worker needs a provider adapter with a name and execute()");
  }

  const tick = async (options = {}) => {
    const currentNow = options.now !== undefined ? options.now : now;
    const taskId = options.taskId ? String(options.taskId) : null;
    if (autoSweep) {
      const swept = await sweepExpiredLeases({ query, now: currentNow });
      if (!swept.ok) return { ok: false, status: "recovering", code: swept.code || "sweep_failed", taskId: null };
    }
    const delivered = taskId
      ? await deliverExpectedTask({ query, taskId, owner: workerId, leaseMs, now: currentNow })
      : await deliverNextTask({ query, owner: workerId, leaseMs, now: currentNow });
    if (!delivered.ok) {
      if (delivered.code === "no_deliverable_task") return { ok: true, status: "idle", code: delivered.code };
      return { ok: false, status: delivered.code === "delivery_backoff" ? "waiting" : "recovering", code: delivered.code, taskId, retryAt: delivered.retryAt || null };
    }
    const id = String(delivered.taskId);
    const receipt = delivered.receipt;
    const context = { taskId: id, deliveryAttempt: delivered.deliveryAttempts, missionId: delivered.missionId || null };

    const before = await readTaskHistory({ query, taskId: id });
    if (!before.ok) return { ok: false, status: "recovering", code: before.code || "history_unavailable", taskId: id };
    if (String(before.task.delivery_id) !== id || before.task.state !== "delivered" ||
        String(before.task.lease_owner || "") !== String(workerId) || !before.lifecycle?.receipt_recorded) {
      return { ok: false, status: "recovering", code: "delivery_identity_mismatch", taskId: id };
    }

    if (typeof adapter.validateTask === "function") {
      let validation;
      try {
        validation = await adapter.validateTask({ task: before.task, workerId, receipt, history: before });
      } catch (error) {
        validation = { ok: false, code: error?.code || "task_validation_failed" };
      }
      if (!validation || validation.ok !== true) {
        return { ok: false, status: "rejected", code: validation?.code || "task_rejected", taskId: id };
      }
    }

    const acknowledged = await acknowledgeTask({
      query, taskId: id, owner: workerId, receipt, leaseMs: ackLeaseMs, now: currentNow
    });
    if (!acknowledged.ok) return { ok: false, status: "recovering", code: acknowledged.code || "acknowledgement_refused", taskId: id };

    const started = await acknowledgeExecutionStart({
      query, taskId: id, owner: workerId, receipt, now: currentNow
    });
    if (!started.ok) return { ok: false, status: "recovering", code: started.code || "start_refused", taskId: id };

    let leaseLost = false;
    let timer = null;
    if (renewEveryMs > 0) {
      timer = setInterval(async () => {
        try {
          const renewed = await renewLease({ query, taskId: id, owner: workerId, leaseMs, now: currentNow });
          if (!renewed || renewed.ok !== true) leaseLost = true;
        } catch { leaseLost = true; }
      }, Math.max(100, Number(renewEveryMs) || 10000));
      if (typeof timer.unref === "function") timer.unref();
    }
    const stopTimer = () => { if (timer) clearInterval(timer); timer = null; };

    const assertLeaseLive = async () => {
      if (leaseLost) return { ok: false, code: "lease_lost" };
      const verified = await verifyTaskLease({ query, taskId: id, owner: workerId, now: currentNow });
      if (!verified.ok) leaseLost = true;
      return verified;
    };
    const report = async ({ note, blocked = false } = {}) => {
      if (leaseLost) return { ok: false, code: "lease_lost" };
      const clean = String(note || "").trim().slice(0, 500) || "worker progress";
      const result = blocked
        ? await reportBlocker({ query, taskId: id, owner: workerId, note: clean, now: currentNow })
        : await reportProgress({ query, taskId: id, owner: workerId, note: clean, now: currentNow });
      if (!result.ok && ["lease_not_held", "lease_expired", "task_not_running", "mission_not_active"].includes(result.code)) {
        leaseLost = true;
      }
      return result;
    };

    let result;
    try {
      result = await adapter.execute({
        task: started.task || before.task,
        workerId,
        receipt,
        context,
        assertLeaseLive,
        readTask: () => readTaskHistory({ query, taskId: id }),
        reportProgress: async (arg) => report({ note: typeof arg === "string" ? arg : arg?.note }),
        reportBlocker: async (arg) => report({ note: typeof arg === "string" ? arg : arg?.note, blocked: true })
      });
    } catch (error) {
      stopTimer();
      const live = await verifyTaskLease({ query, taskId: id, owner: workerId, now: currentNow });
      if (!live.ok) return { ok: false, status: "recovering", code: live.code || "lease_lost", taskId: id };
      return { ok: false, status: "recovering", code: error?.code || "adapter_failed", taskId: id };
    }

    try {
      if (!result || result.ok !== true) {
        if (result?.blocker === true) {
          if (!result.blockerReported) {
            const blocked = await report({ note: result.reason || "adapter blocked", blocked: true });
            if (!blocked.ok) return { ok: false, status: "recovering", code: blocked.code || "blocker_not_recorded", taskId: id };
          }
          return { ok: false, status: "blocked", code: result.code || "adapter_blocked", taskId: id };
        }
        if (result?.retry === true) {
          return { ok: false, status: "recovering", code: result.code || "adapter_retry", taskId: id };
        }
        const live = await assertLeaseLive();
        if (!live.ok) return { ok: false, status: "recovering", code: live.code || "lease_lost", taskId: id };
        stopTimer();
        const failed = await completeTask({
          query, taskId: id, owner: workerId, state: "failed",
          evidence: String(result?.reason || result?.code || "adapter failed").slice(0, 480), now: currentNow
        });
        if (!failed.ok) return { ok: false, status: "recovering", code: failed.code || "completion_refused", taskId: id };
        return { ok: false, status: "failed", code: result?.code || "adapter_failed", taskId: id };
      }

      const live = await assertLeaseLive();
      if (!live.ok) return { ok: false, status: "recovering", code: live.code || "lease_lost", taskId: id };
      const evidence = result.evidence;
      if (evidence === null || evidence === undefined || evidence === "") {
        stopTimer();
        const failed = await completeTask({
          query, taskId: id, owner: workerId, state: "failed",
          evidence: "completion_evidence_missing", now: currentNow
        });
        if (!failed.ok) return { ok: false, status: "recovering", code: failed.code || "completion_refused", taskId: id };
        return { ok: false, status: "failed", code: "completion_evidence_missing", taskId: id };
      }
      stopTimer();
      const evidenceText = typeof evidence === "string" ? evidence : JSON.stringify(evidence);
      const completed = await completeTask({
        query, taskId: id, owner: workerId, state: "completed", evidence: evidenceText, now: currentNow
      });
      if (!completed.ok) return { ok: false, status: "recovering", code: completed.code || "completion_refused", taskId: id };
      const history = await readTaskHistory({ query, taskId: id });
      return {
        ok: true, status: "completed", taskId: id, receiptVerified: true,
        evidence: history.ok ? (history.task.evidence ?? evidence) : evidence,
        history: history.ok ? history : null
      };
    } finally {
      stopTimer();
    }
  };

  return { workerId, adapter: adapter.name, runOnce: tick, tick };
}

/**
 * Durable host worker over the authenticated gateway API. This is the activation surface for a
 * continuously running worker or a scheduled/queue-triggered worker: the process holds a client
 * token with tasks:write and never talks to the database directly. Provider-specific execution
 * stays inside the adapter; the HTTP lifecycle owns delivery, receipt acknowledgment, separate
 * execution start, progress, lease checks and authenticated completion (including mission advance).
 */
export function createHttpBridgeWorker({
  baseUrl, token, workerId, adapter, now = () => new Date().toISOString(),
  fetchImpl = fetch, nonce = () => randomUUID(), requestTimeoutMs = 15000
} = {}) {
  if (!baseUrl || !token) throw new Error("http bridge worker needs a gateway URL and client token");
  if (!workerId) throw new Error("http bridge worker needs an authenticated worker id");
  if (!adapter || !adapter.name || typeof adapter.execute !== "function") {
    throw new Error("http bridge worker needs a provider adapter with a name and execute()");
  }
  const base = String(baseUrl).replace(/\/+$/, "");

  const request = async (method, route, body = undefined) => {
    const at = Date.parse(now());
    if (!Number.isFinite(at)) return { ok: false, code: "worker_clock_invalid", status: 0 };
    const headers = {
      authorization: "Bearer " + token,
      "x-ax-nonce": String(nonce()),
      "x-ax-timestamp": String(at)
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    let response;
    try {
      response = await fetchImpl(base + route, {
        method, headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(Math.max(1000, Number(requestTimeoutMs) || 15000))
      });
    } catch {
      return { ok: false, code: "bridge_http_unavailable", status: 0 };
    }
    let parsed = null;
    try { parsed = await response.json(); } catch { parsed = null; }
    if (!response.ok || !parsed || parsed.ok !== true) {
      return {
        ok: false, status: response.status, code: parsed?.code || parsed?.error || "bridge_http_refused",
        state: parsed?.state || null, retryAt: parsed?.retryAt || null
      };
    }
    return { ...parsed, status: response.status };
  };

  const runOnce = async ({ taskId = null } = {}) => {
    const delivered = taskId
      ? await request("POST", "/ax/v1/tasks/" + encodeURIComponent(String(taskId)) + "/deliver", {})
      : await request("POST", "/ax/v1/tasks/next-delivery", {});
    if (!delivered.ok) {
      if (delivered.code === "no_deliverable_task") return { ok: true, status: "idle", code: delivered.code };
      return {
        ok: false, status: delivered.code === "delivery_backoff" ? "waiting" : "recovering",
        code: delivered.code, taskId: taskId ? String(taskId) : null, retryAt: delivered.retryAt || null
      };
    }
    const id = String(delivered.taskId);
    const receipt = delivered.receipt;
    // The gateway authenticates the client token; its client id is the lease owner and the only
    // identity authorized to acknowledge, start and complete. The local label never overrides it.
    const authenticatedWorkerId = String(delivered.leaseOwner || workerId);
    const basePath = "/ax/v1/tasks/" + encodeURIComponent(id);
    const context = { taskId: id, deliveryAttempt: delivered.deliveryAttempts, missionId: delivered.missionId || null };

    const before = await request("GET", basePath + "/history");
    if (!before.ok) return { ok: false, status: "recovering", code: before.code || "history_unavailable", taskId: id };
    if (String(before.task?.delivery_id) !== id || before.task?.state !== "delivered" ||
        String(before.task?.lease_owner || "") !== authenticatedWorkerId || !before.lifecycle?.receipt_recorded) {
      return { ok: false, status: "recovering", code: "delivery_identity_mismatch", taskId: id };
    }

    if (typeof adapter.validateTask === "function") {
      let validation;
      try {
        validation = await adapter.validateTask({ task: before.task, workerId: authenticatedWorkerId, receipt, history: before });
      } catch (error) {
        validation = { ok: false, code: error?.code || "task_validation_failed" };
      }
      if (!validation || validation.ok !== true) {
        return { ok: false, status: "rejected", code: validation?.code || "task_rejected", taskId: id };
      }
    }

    const acknowledged = await request("POST", basePath + "/acknowledge", { receipt });
    if (!acknowledged.ok) return { ok: false, status: "recovering", code: acknowledged.code || "acknowledgement_refused", taskId: id };
    const started = await request("POST", basePath + "/acknowledge-start", { receipt });
    if (!started.ok) return { ok: false, status: "recovering", code: started.code || "start_refused", taskId: id };

    const assertLeaseLive = async () => {
      const current = await request("GET", basePath + "/history");
      if (!current.ok) return { ok: false, code: current.code || "lease_check_failed" };
      const task = current.task || {};
      if (String(task.lease_owner || "") !== authenticatedWorkerId) return { ok: false, code: "lease_not_held", state: task.state };
      if (task.state !== "running") return { ok: false, code: "task_not_running", state: task.state };
      const at = Date.parse(now());
      if (!Number.isFinite(at) || !task.lease_expires_at || Date.parse(task.lease_expires_at) <= at) {
        return { ok: false, code: "lease_expired", state: task.state };
      }
      return { ok: true, state: task.state, leaseExpiresAt: task.lease_expires_at };
    };
    const report = async ({ note, blocked = false } = {}) => {
      const clean = String(note || "").trim().slice(0, 500) || "worker progress";
      return request("POST", basePath + "/progress", { note: clean, ...(blocked ? { blocked: true } : {}) });
    };

    let result;
    try {
      result = await adapter.execute({
        task: started.task || before.task, workerId: authenticatedWorkerId, receipt, context, assertLeaseLive,
        readTask: () => request("GET", basePath + "/history"),
        reportProgress: async (arg) => report({ note: typeof arg === "string" ? arg : arg?.note }),
        reportBlocker: async (arg) => report({ note: typeof arg === "string" ? arg : arg?.note, blocked: true })
      });
    } catch (error) {
      const live = await assertLeaseLive();
      if (!live.ok) return { ok: false, status: "recovering", code: live.code || "lease_lost", taskId: id };
      return { ok: false, status: "recovering", code: error?.code || "adapter_failed", taskId: id };
    }

    if (!result || result.ok !== true) {
      if (result?.blocker === true) {
        if (!result.blockerReported) {
          const blocked = await report({ note: result.reason || "adapter blocked", blocked: true });
          if (!blocked.ok) return { ok: false, status: "recovering", code: blocked.code || "blocker_not_recorded", taskId: id };
        }
        return { ok: false, status: "blocked", code: result.code || "adapter_blocked", taskId: id };
      }
      if (result?.retry === true) return { ok: false, status: "recovering", code: result.code || "adapter_retry", taskId: id };
      const live = await assertLeaseLive();
      if (!live.ok) return { ok: false, status: "recovering", code: live.code || "lease_lost", taskId: id };
      const failed = await request("POST", basePath + "/complete", {
        outcome: "failed",
        evidence: String(result?.reason || result?.code || "adapter failed").slice(0, 480)
      });
      if (!failed.ok && failed.code !== "task_not_completable") {
        return { ok: false, status: "recovering", code: failed.code || "completion_refused", taskId: id };
      }
      return { ok: false, status: "failed", code: result?.code || "adapter_failed", taskId: id };
    }

    const live = await assertLeaseLive();
    if (!live.ok) return { ok: false, status: "recovering", code: live.code || "lease_lost", taskId: id };
    const evidence = result.evidence;
    if (evidence === null || evidence === undefined || evidence === "") {
      return { ok: false, status: "recovering", code: "completion_evidence_missing", taskId: id };
    }
    const completed = await request("POST", basePath + "/complete", {
      outcome: "completed",
      evidence: typeof evidence === "string" ? evidence : evidence
    });
    if (!completed.ok) return { ok: false, status: "recovering", code: completed.code || "completion_refused", taskId: id };
    const history = await request("GET", basePath + "/history");
    return {
      ok: true, status: "completed", taskId: id, receiptVerified: true,
      missionId: completed.missionId || null, missionStatus: completed.missionStatus || null,
      evidence: history.ok ? (history.task?.evidence ?? evidence) : evidence,
      history: history.ok ? history : null
    };
  };

  return { workerId: String(workerId), adapter: adapter.name, runOnce, tick: runOnce };
}
