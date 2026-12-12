/**
 * Owner acceptance-test mode.
 *
 * A small set of safe scenarios the owner can trigger from the phone. Every scenario runs through the
 * real control plane / engine and every check is derived from a durable read *after* the action, never
 * from the request. All tasks it creates are tagged with an `acceptance:` idempotency key and an
 * `acceptance` requester, so reset can find them and nothing else.
 *
 * Boundaries: no network, no external action, no production writes by itself. It can submit work and
 * pause/stop/reset execution — actions the owner is authorized to perform — and it refuses an
 * emergency-stop drill while real (non-sandbox) work is running.
 */

import { randomUUID } from "node:crypto";

export const ACCEPTANCE_KEY_PREFIX = "acceptance:";
export const ACCEPTANCE_TASK_LIMIT = 200;

const TERMINAL = Object.freeze(["done", "failed", "cancelled"]);

export const ACCEPTANCE_SCENARIOS = Object.freeze([
  {
    id: "read_only_task",
    title: "Submit a harmless read-only task",
    description: "Submits runtime.health through the real engine, then reads the stored task and proves there is exactly one row for its idempotency key.",
    risk: "safe"
  },
  {
    id: "approval_required",
    title: "Park a consequential task for approval",
    description: "Creates a sandbox task classified consequential, requests owner approval, and proves the execution gate refuses it.",
    risk: "safe"
  },
  {
    id: "pause_resume",
    title: "Pause and resume execution",
    description: "Pauses the control plane, reads the durable state, resumes, and reads it again.",
    risk: "state_change"
  },
  {
    id: "inspect_task",
    title: "Inspect a sandbox task and its checkpoint",
    description: "Reads the most recent sandbox task and its durable checkpoint state, if one exists.",
    risk: "safe"
  },
  {
    id: "emergency_stop_reset",
    title: "Emergency stop then reset",
    description: "Refuses while real work is running; otherwise stops execution, verifies the stop, resets, and verifies running again.",
    risk: "state_change"
  }
]);

const SCENARIO_IDS = new Set(ACCEPTANCE_SCENARIOS.map(item => item.id));

function clean(value, max = 200) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function check(id, ok, detail) {
  return { id, ok: ok === true, detail: detail ? String(detail).slice(0, 240) : null };
}

/** A task this mode created. Nothing else is ever considered resettable. */
export function isSandboxTask(task = {}) {
  const key = String(task?.idempotencyKey || "");
  return key.startsWith(ACCEPTANCE_KEY_PREFIX) || task?.requestedBy === "acceptance";
}

function outcomeOf(value) {
  if (!value || typeof value !== "object") return null;
  if (value.task && typeof value.task === "object") return value.task;
  if (value.id && value.status) return value;
  return null;
}

export function createAcceptanceMode({
  controls = null,
  engine = null,
  taskRepository = null,
  checkpoints = null,
  now = () => new Date().toISOString(),
  idFactory = () => randomUUID(),
  limit = ACCEPTANCE_TASK_LIMIT
} = {}) {
  const runs = [];
  const maxTasks = Math.max(1, Math.min(500, Number(limit) || ACCEPTANCE_TASK_LIMIT));

  function requireDeps() {
    const missing = [];
    if (!controls || typeof controls.snapshot !== "function") missing.push("controls");
    if (!engine || typeof engine.submit !== "function" || typeof engine.list !== "function") missing.push("engine");
    if (!engine || typeof engine.get !== "function") missing.push("engine.get");
    if (!engine || typeof engine.cancel !== "function") missing.push("engine.cancel");
    return missing;
  }

  async function readTask(taskId) {
    if (!taskId) return null;
    try {
      return outcomeOf(await engine.get(taskId));
    } catch {
      return null;
    }
  }

  async function listTasks() {
    try {
      const listed = await engine.list({ limit: maxTasks });
      return Array.isArray(listed?.tasks) ? listed.tasks : Array.isArray(listed) ? listed : [];
    } catch {
      return [];
    }
  }

  async function scenarioReadOnlyTask() {
    const key = ACCEPTANCE_KEY_PREFIX + idFactory();
    const submitted = await engine.submit({
      objective: "Acceptance test: read-only runtime health",
      requestedBy: "acceptance",
      role: "ax",
      idempotencyKey: key,
      adapter: "runtime.health"
    });
    const task = outcomeOf(submitted);
    const taskId = task?.id || submitted?.taskId || null;
    const stored = await readTask(taskId);
    const duplicates = (await listTasks()).filter(item => item.idempotencyKey === key);
    const checks = [
      check("submitted", submitted?.ok === true, submitted?.code || null),
      check("stored", Boolean(stored), taskId ? "task " + taskId : "no task id"),
      check("adapter", stored?.adapter === "runtime.health", stored?.adapter || null),
      check("sandbox_tag", stored ? isSandboxTask(stored) : false, stored?.idempotencyKey || null),
      check("exactly_once", duplicates.length === 1, duplicates.length + " row(s) for the key")
    ];
    return {
      ok: true,
      taskId,
      passed: checks.every(item => item.ok),
      checks,
      observed: stored ? { status: stored.status, adapter: stored.adapter, attempts: stored.attempts ?? 0 } : null
    };
  }

  async function scenarioApprovalRequired() {
    if (!taskRepository || typeof taskRepository.create !== "function") {
      return { ok: false, code: "task_store_unavailable", error: "The acceptance mode needs a task repository." };
    }
    const key = ACCEPTANCE_KEY_PREFIX + idFactory();
    const at = now();
    const taskId = "cmd_accept_" + idFactory().replace(/-/g, "").slice(0, 16);
    const record = {
      id: taskId,
      objective: "Acceptance test: consequential work must wait for approval",
      requestedBy: "acceptance",
      role: "ax",
      status: "queued",
      adapter: "workload.repo_health",
      riskClass: "consequential_external",
      idempotencyKey: key,
      attempts: 0,
      createdAt: at,
      updatedAt: at,
      plan: [],
      approvals: [],
      history: []
    };
    let created = false;
    try {
      await taskRepository.create(record);
      created = true;
    } catch (error) {
      return { ok: false, code: "create_failed", error: clean(error?.message || error) };
    }
    const requested = typeof engine.requestApproval === "function"
      ? await engine.requestApproval({ taskId, reason: "Acceptance test: owner decision required", by: "acceptance" })
      : { ok: false, code: "approval_unavailable" };
    const stored = await readTask(taskId);
    const gate = typeof controls.gateTask === "function" ? await controls.gateTask({ task: stored, approvals: stored?.approvals }) : null;
    const checks = [
      check("created", created, taskId),
      check("approval_requested", requested?.ok === true, requested?.code || null),
      check("parked", stored?.status === "needs_approval", stored?.status || null),
      check("approval_state", (stored?.approvals || []).some(item => item.state === "requested"), String((stored?.approvals || []).length) + " approval(s)"),
      check("gate_refuses", gate?.ok === false && gate?.code === "approval_required", gate?.code || "gate did not refuse")
    ];
    return {
      ok: true,
      taskId,
      passed: checks.every(item => item.ok),
      checks,
      observed: { status: stored?.status ?? null, gate: gate?.code ?? null, riskClass: stored?.riskClass ?? null }
    };
  }

  async function scenarioPauseResume() {
    const before = await controls.snapshot();
    if (before?.ok === false) return { ok: false, code: before.code || "control_unavailable", error: "The control plane is unreadable." };
    if (before?.state !== "running") {
      return { ok: false, code: "invalid_state", error: "Pause/resume needs a running control plane; current state is " + String(before?.state || "unknown") + "." };
    }
    const paused = await controls.pause({ by: "owner", reason: "acceptance test" });
    const afterPause = await controls.snapshot();
    const resumed = await controls.resume({ by: "owner", reason: "acceptance test" });
    const afterResume = await controls.snapshot();
    const checks = [
      check("pause_applied", paused?.ok === true, paused?.code || null),
      check("state_paused", afterPause?.state === "paused", afterPause?.state || null),
      check("resume_applied", resumed?.ok === true, resumed?.code || null),
      check("state_running", afterResume?.state === "running", afterResume?.state || null)
    ];
    return {
      ok: true,
      taskId: null,
      passed: checks.every(item => item.ok),
      checks,
      observed: { before: before?.state ?? null, afterPause: afterPause?.state ?? null, afterResume: afterResume?.state ?? null }
    };
  }

  async function scenarioInspectTask() {
    const tasks = (await listTasks()).filter(isSandboxTask);
    if (!tasks.length) {
      return {
        ok: true,
        taskId: null,
        passed: false,
        checks: [check("sandbox_task", false, "run read_only_task or approval_required first")],
        observed: { count: 0 }
      };
    }
    const task = tasks[0];
    let checkpoint = null;
    if (checkpoints && typeof checkpoints.load === "function") {
      try { checkpoint = await checkpoints.load(String(task.id)); } catch { checkpoint = null; }
    }
    const terminal = TERMINAL.includes(String(task.status));
    const checks = [
      check("task_readable", Boolean(task.id), task.id),
      check("status_reported", typeof task.status === "string" && task.status.length > 0, task.status || null),
      check("checkpoint", checkpoint ? true : !terminal, checkpoint ? "step " + clean(checkpoint.step, 40) : "not created yet (task not terminal)")
    ];
    return {
      ok: true,
      taskId: task.id,
      passed: checks.every(item => item.ok),
      checks,
      observed: { status: task.status, attempts: task.attempts ?? null, checkpointStep: checkpoint?.step ?? null }
    };
  }

  async function scenarioEmergencyStopReset() {
    const tasks = await listTasks();
    const live = tasks.filter(item => item.status === "working" && !isSandboxTask(item));
    if (live.length) {
      return {
        ok: false,
        code: "live_work_present",
        error: "Refusing an emergency-stop drill while real work is running (" + live.length + " task(s)).",
        live: live.slice(0, 5).map(item => item.id)
      };
    }
    const stopped = await controls.emergencyStop({ by: "owner", reason: "acceptance drill" });
    const afterStop = await controls.snapshot();
    const reset = await controls.reset({ by: "owner", reason: "acceptance drill" });
    const afterReset = await controls.snapshot();
    const checks = [
      check("stop_applied", stopped?.ok === true, stopped?.code || null),
      check("state_stopped", afterStop?.state === "stopped", afterStop?.state || null),
      check("reset_applied", reset?.ok === true, reset?.code || null),
      check("state_running", afterReset?.state === "running", afterReset?.state || null)
    ];
    return {
      ok: true,
      taskId: null,
      passed: checks.every(item => item.ok),
      checks,
      observed: { afterStop: afterStop?.state ?? null, afterReset: afterReset?.state ?? null }
    };
  }

  const runners = {
    read_only_task: scenarioReadOnlyTask,
    approval_required: scenarioApprovalRequired,
    pause_resume: scenarioPauseResume,
    inspect_task: scenarioInspectTask,
    emergency_stop_reset: scenarioEmergencyStopReset
  };

  function scenarios() {
    return ACCEPTANCE_SCENARIOS.map(item => ({ ...item }));
  }

  function lastRuns({ limit: requested = 10 } = {}) {
    const bounded = Math.max(1, Math.min(25, Number(requested) || 10));
    return runs.slice(0, bounded).map(run => ({ ...run, checks: run.checks.map(item => ({ ...item })) }));
  }

  async function audit(event, detail, outcome) {
    if (!controls || typeof controls.audit !== "function") return;
    try {
      await controls.audit({ event, actor: "owner", subject: "acceptance", detail, outcome, dedupeKey: event + ":" + now() });
    } catch { /* the scenario result stands on its durable reads */ }
  }

  async function run({ scenario = "", actor = "owner" } = {}) {
    const id = clean(scenario, 40);
    if (!SCENARIO_IDS.has(id)) {
      return { ok: false, code: "invalid_scenario", error: "Unknown acceptance scenario." };
    }
    const missing = requireDeps();
    if (missing.length) {
      return { ok: false, code: "acceptance_unavailable", error: "Acceptance mode is not mounted: " + missing.join(", ") + "." };
    }
    const at = now();
    let result;
    try {
      result = await runners[id]();
    } catch (error) {
      result = { ok: false, code: "acceptance_failed", error: clean(error?.message || error) };
    }
    if (result?.ok === false) {
      await audit("acceptance.scenario_refused", id + ": " + (result.code || "refused"), "refused");
      return { ...result, scenario: id, actor: clean(actor, 60), at };
    }
    const record = {
      scenario: id,
      actor: clean(actor, 60),
      at,
      ok: true,
      passed: result.passed === true,
      checks: Array.isArray(result.checks) ? result.checks : []
    };
    runs.unshift(record);
    if (runs.length > 25) runs.length = 25;
    await audit("acceptance.scenario", id + (result.passed ? ": passed" : ": failed"), result.passed ? "passed" : "failed");
    return { ...result, scenario: id, actor: clean(actor, 60), at };
  }

  /**
   * Clean the sandbox. Cancels only non-terminal, unfenced, sandbox-tagged tasks; terminal sandbox
   * rows stay as history and the audit log is never touched.
   */
  async function reset({ actor = "owner" } = {}) {
    const missing = requireDeps();
    if (missing.length) {
      return { ok: false, code: "acceptance_unavailable", error: "Acceptance mode is not mounted: " + missing.join(", ") + "." };
    }
    const tasks = (await listTasks()).filter(isSandboxTask);
    let cancelled = 0;
    let keptWorking = 0;
    let keptTerminal = 0;
    for (const task of tasks) {
      if (TERMINAL.includes(String(task.status))) { keptTerminal += 1; continue; }
      if (task.status === "working" || task.fence) { keptWorking += 1; continue; }
      const outcome = await engine.cancel({ taskId: task.id, by: "acceptance", reason: "acceptance reset" });
      if (outcome?.ok) cancelled += 1;
      else keptWorking += 1;
    }
    await audit("acceptance.reset", "cancelled " + cancelled + ", kept " + keptWorking + " working, " + keptTerminal + " terminal", "reset");
    return {
      ok: true,
      actor: clean(actor, 60),
      removed: { cancelled, keptWorking, keptTerminal },
      audit: "untouched"
    };
  }

  return Object.freeze({ scenarios, run, reset, lastRuns });
}
