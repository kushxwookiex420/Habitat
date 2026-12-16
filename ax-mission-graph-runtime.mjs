/**
 * Mission graph runtime: dependency-aware progression, command-engine reconciliation and independent
 * verification.
 *
 * Division of authority, deliberately unchanged from the existing modules:
 *  - `habitat_ax_missions` stays the authoritative mission aggregate. This module only changes its
 *    status, and only through `createMissionRepository.save(record, expectedVersion)`, so a racing
 *    writer loses the compare-and-swap instead of being overwritten.
 *  - `universal-command-engine` stays authoritative for task identity, claim, lease, fence and
 *    completion. This module submits command tasks with a deterministic idempotency key, links them to
 *    graph rows, and reads their outcome. It never claims, leases or completes a command task itself.
 *  - Verification stays independent: a command task marked `done` is not trusted. The separate verifier
 *    re-derives the artifact from its bytes, its evidence digest is recomputed for the command task and
 *    attempt, and only then does the graph task become `verified`.
 *
 * The runtime executes nothing. A worker claims and runs the command tasks; this module is the
 * mission-level progression that decides what is eligible and what counts as done.
 */
import { evidenceDigest, normalizeState } from "./universal-command-engine.mjs";
import { INDEPENDENT_VERIFIER_ID } from "./ax-task-verifier.mjs";
import { MISSION_STATUSES, isActiveMissionStatus, isCanonicalMissionStatus } from "./ax-mission-transition-policy.mjs";
import { objectiveDigest } from "./ax-mission-graph.mjs";
import { CONTAINED_ARTIFACT_ADAPTER } from "./ax-artifact-adapter.mjs";

export const TERMINAL_GRAPH_STATES = Object.freeze(["verified", "failed", "blocked", "cancelled"]);

export class MissionGraphRuntimeError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = "MissionGraphRuntimeError";
  }
}

function refusal(code, detail = {}) {
  return { ok: false, code, ...detail };
}

/** The idempotency key that makes a reconcile pass and a restart adopt the same command task. */
export function commandKeyFor(missionId, taskKey) {
  return "mission-task:" + String(missionId) + ":" + String(taskKey);
}

export function createMissionGraphRuntime({
  graph,
  missions,
  commands,
  verifier,
  adapter = CONTAINED_ARTIFACT_ADAPTER,
  adapterFor = null,
  inputFor = null,
  now = () => new Date().toISOString(),
  maxTasks = 4,
  log = console
} = {}) {
  for (const [name, value] of [["graph", graph], ["missions", missions], ["commands", commands], ["verifier", verifier]]) {
    if (!value || typeof value !== "object") throw new Error("The mission graph runtime needs a " + name + " collaborator.");
  }
  if (typeof graph.transitionTask !== "function") throw new Error("The mission graph repository needs transitionTask().");
  if (adapterFor !== null && typeof adapterFor !== "function") throw new Error("adapterFor must be a function returning an adapter name.");
  if (inputFor !== null && typeof inputFor !== "function") throw new Error("inputFor must be a function returning adapter input.");
  const limitPerAdvance = Math.max(1, Math.min(8, Number(maxTasks) || 1));

  async function event(missionId, type, payload) {
    if (typeof missions.appendEvent !== "function") return;
    try {
      await missions.appendEvent(missionId, type, payload);
    } catch (error) {
      // The graph row is already durable; a broken event sink must not undo a proven transition.
      log.warn?.("MISSION_GRAPH_EVENT_FAILED", String(error?.message || error).slice(0, 160));
    }
  }

  /**
   * Reconcile one graph task with its command task. Returns a description of what the row became; the
   * actual state write is a compare-and-set, so a concurrent pass that already moved the row wins.
   */
  async function reconcile(graphTask, missionId) {
    if (!graphTask.commandTaskId) {
      return { task: graphTask, commandStatus: null, failureKind: null, changed: false, verified: false };
    }
    const loaded = await commands.get(graphTask.commandTaskId);
    if (!loaded.ok) {
      if (graphTask.state === "failed") {
        return { task: graphTask, commandStatus: "missing", failureKind: "execution", changed: false, verified: false };
      }
      const moved = await graph.transitionTask({
        missionId, missionTaskId: graphTask.missionTaskId, from: graphTask.state, to: "failed"
      });
      if (moved.changed) await event(missionId, "mission.task.failed", { taskKey: graphTask.taskKey, code: "command_task_missing" });
      return {
        task: moved.task || graphTask,
        commandStatus: "missing",
        failureKind: "execution",
        changed: moved.changed,
        verified: false
      };
    }

    const command = loaded.task;
    const status = normalizeState(command.status);
    const base = { task: graphTask, commandStatus: status, command, failureKind: null, changed: false, verified: false };

    // A failed graph row is terminal; its failure kind is re-derived from the command outcome so a
    // restart classifies the mission status the same way the first pass did.
    if (["failed", "cancelled", "verified"].includes(graphTask.state)) {
      if (graphTask.state === "failed") {
        return { ...base, failureKind: status === "done" ? "verification" : "execution" };
      }
      return base;
    }

    if (status === "done") {
      const verdict = await verifyOutcome(command, graphTask);
      if (verdict.ok) {
        const moved = await graph.transitionTask({
          missionId, missionTaskId: graphTask.missionTaskId, from: graphTask.state, to: "verified"
        });
        if (moved.changed) {
          await event(missionId, "mission.task.verified", {
            taskKey: graphTask.taskKey,
            commandTaskId: command.id,
            verifierId: verdict.verifierId,
            checks: verdict.checks,
            evidenceDigest: command.result.evidenceDigest,
            reason: verdict.reason
          });
        }
        return { ...base, task: moved.task || { ...graphTask, state: "verified" }, changed: moved.changed, verified: moved.changed, failureKind: null };
      }
      const moved = await graph.transitionTask({
        missionId, missionTaskId: graphTask.missionTaskId, from: graphTask.state, to: "failed"
      });
      if (moved.changed) {
        await event(missionId, "mission.task.verification_failed", {
          taskKey: graphTask.taskKey, commandTaskId: command.id, code: verdict.code, reason: verdict.reason || null
        });
      }
      return { ...base, task: moved.task || { ...graphTask, state: "failed" }, changed: moved.changed, failureKind: "verification" };
    }

    const mapped = status === "needs_approval" ? "awaiting_approval" : status;
    if (mapped === graphTask.state) return base;
    if (mapped === "failed" || mapped === "cancelled") {
      const moved = await graph.transitionTask({
        missionId, missionTaskId: graphTask.missionTaskId, from: graphTask.state, to: mapped
      });
      if (moved.changed) await event(missionId, "mission.task." + mapped, { taskKey: graphTask.taskKey, code: command.error || null });
      return { ...base, task: moved.task || { ...graphTask, state: mapped }, changed: moved.changed, failureKind: mapped === "failed" ? "execution" : null };
    }
    const moved = await graph.transitionTask({
      missionId, missionTaskId: graphTask.missionTaskId, from: graphTask.state, to: mapped
    });
    return { ...base, task: moved.task || { ...graphTask, state: mapped }, changed: moved.changed };
  }

  /**
   * Independent verification. The worker's own completion is not evidence: the evidence digest must
   * recompute for this command task and attempt, and the separate verifier must re-derive the artifact.
   */
  async function verifyOutcome(command, graphTask) {
    if (String(graphTask.verification || "independent") !== "independent") {
      return { ok: false, code: "verification_unsupported", reason: "graph task requires " + graphTask.verification };
    }
    const result = command.result;
    if (!result || !Array.isArray(result.evidence) || result.evidence.length === 0) {
      return { ok: false, code: "evidence_missing", reason: "the command task closed without evidence" };
    }
    const recomputed = evidenceDigest(command.id, result.attempt, result.evidence);
    if (recomputed !== result.evidenceDigest) {
      return { ok: false, code: "evidence_digest_mismatch", reason: "the stored evidence does not belong to this task and attempt" };
    }
    const verdict = await verifier.verify({
      task: { id: command.id, objective: command.objective },
      adapterName: command.adapter,
      result
    });
    if (verdict.verified !== true) {
      return { ok: false, code: "verification_failed", reason: verdict.reason || "independent verification refused the evidence" };
    }
    if (verdict.verifierId !== INDEPENDENT_VERIFIER_ID) {
      return { ok: false, code: "verifier_not_independent", reason: "verifier identity was " + String(verdict.verifierId) };
    }
    return { ok: true, verifierId: verdict.verifierId, checks: (verdict.checks || []).length, reason: verdict.reason || "verified" };
  }

  /**
   * Which adapter and input a graph task gets. Routing is configuration, not mission data: admission
   * still validates the graph, and the engine still validates every adapter name and input schema. A
   * mission can therefore mix contained artifacts with approved provider tasks per task key.
   */
  function executionFor(graphTask, missionId, objective) {
    const selected = adapterFor ? adapterFor({ graphTask, missionId, objective }) : adapter;
    const name = String(selected || "").trim();
    if (!name) throw new Error("no adapter selected for mission task " + graphTask.taskKey);
    const input = inputFor
      ? inputFor({ graphTask, missionId, objective })
      : { name: "result.txt", content: "mission " + missionId + " task " + graphTask.taskKey + " verified output\n" };
    return { adapter: name, input };
  }

  /** Submit the command task for one graph task, or adopt the one a previous pass already submitted. */
  async function submit(graphTask, missionId, objective) {
    let execution;
    try {
      execution = executionFor(graphTask, missionId, objective);
    } catch (error) {
      const moved = await graph.transitionTask({
        missionId, missionTaskId: graphTask.missionTaskId, from: graphTask.state, to: "failed"
      });
      if (moved.changed) await event(missionId, "mission.task.submit_failed", { taskKey: graphTask.taskKey, code: "execution_invalid" });
      return { ok: false, code: "execution_invalid", error: String(error?.message || error).slice(0, 200), task: moved.task || { ...graphTask, state: "failed" } };
    }
    const result = await commands.submit({
      objective: String(objective).slice(0, 2000),
      requestedBy: "mission-graph:" + missionId,
      role: "ax",
      adapter: execution.adapter,
      input: execution.input,
      idempotencyKey: commandKeyFor(missionId, graphTask.taskKey)
    });
    if (!result.ok) {
      const moved = await graph.transitionTask({
        missionId, missionTaskId: graphTask.missionTaskId, from: graphTask.state, to: "failed"
      });
      if (moved.changed) await event(missionId, "mission.task.submit_failed", { taskKey: graphTask.taskKey, code: result.code || "submit_failed" });
      return { ok: false, code: result.code || "submit_failed", task: moved.task || { ...graphTask, state: "failed" } };
    }
    const commandTaskId = result.task.id;
    const moved = await graph.transitionTask({
      missionId, missionTaskId: graphTask.missionTaskId, from: graphTask.state, to: "queued", commandTaskId
    });
    if (moved.changed) {
      await event(missionId, "mission.task.queued", {
        taskKey: graphTask.taskKey, commandTaskId, replayed: result.replayed === true
      });
    }
    return { ok: true, replayed: result.replayed === true, commandTaskId, task: moved.task || { ...graphTask, state: "queued", commandTaskId } };
  }

  function deriveStatus(entries, current) {
    if (entries.length === 0) return "planned";
    const failed = entries.filter(entry => entry.state === "failed");
    if (failed.length) {
      return failed.every(entry => entry.failureKind === "verification") ? "verification_failed" : "failed";
    }
    if (entries.some(entry => entry.state === "cancelled")) return "failed";
    if (entries.some(entry => entry.state === "blocked")) return "blocked";
    if (entries.some(entry => entry.state === "awaiting_approval")) return "approval_required";
    if (entries.every(entry => entry.state === "verified")) return "completed";
    if (current === "planned" && entries.every(entry => entry.state === "planned")) return "planned";
    return "running";
  }

  /**
   * One progression pass. Persists every graph transition it observes or causes, then writes the mission
   * status through the aggregate's compare-and-swap. Repeating the call on unchanged durable state is a
   * no-op: no second command task, no second verification, no version bump.
   */
  async function advance(missionId, { maxTasks: perPass } = {}) {
    const id = String(missionId || "").trim();
    if (!id) return refusal("mission_id_required");
    const graphState = await graph.get(id);
    if (!graphState) return refusal("graph_not_admitted", { missionId: id });
    const loaded = await missions.get(id);
    if (!loaded) return refusal("mission_missing", { missionId: id });
    const record = loaded.record;

    // One mission authority means one task list. A record that already carries the mission engine's own
    // tasks would be double-driven, so it is refused rather than silently given a second task set.
    if (Array.isArray(record.tasks) && record.tasks.length > 0) {
      return refusal("mission_owned_by_engine", { missionId: id, message: "this mission record already carries executed tasks" });
    }
    if (objectiveDigest(record.objective) !== graphState.objectiveDigest) {
      return refusal("objective_mismatch", { missionId: id });
    }
    if (!isCanonicalMissionStatus(record.status)) {
      return refusal("status_invalid", { missionId: id, status: record.status, version: loaded.version });
    }
    const terminalMission = ["completed", "rejected"].includes(record.status);
    if (terminalMission) {
      return { ok: true, missionId: id, skipped: true, status: record.status, submitted: 0, verified: 0, transitions: 0, version: loaded.version };
    }
    // Mission 191: a blocked, failed, verification_failed or otherwise inactive mission is never
    // advanced by the graph runtime. Refuse before reconciling or submitting any graph task.
    if (!isActiveMissionStatus(record.status)) {
      return refusal("mission_not_active", { missionId: id, status: record.status, version: loaded.version });
    }

    const began = await graph.tasks(id);
    const entries = [];
    let transitions = 0;
    for (const graphTask of began) {
      const reconciled = await reconcile(graphTask, id);
      entries.push({
        missionTaskId: reconciled.task.missionTaskId,
        taskKey: reconciled.task.taskKey,
        state: reconciled.task.state,
        commandTaskId: reconciled.task.commandTaskId,
        commandStatus: reconciled.commandStatus,
        failureKind: reconciled.failureKind
      });
      if (reconciled.changed) transitions += 1;
    }

    let submitted = 0;
    let perPassLimit = Math.max(1, Math.min(8, Number(perPass) || limitPerAdvance));
    const byKey = new Map(entries.map(entry => [entry.taskKey, entry]));
    for (const entry of entries) {
      if (submitted >= perPassLimit) break;
      if (entry.state !== "planned") continue;
      const graphTask = (await graph.tasks(id)).find(task => task.missionTaskId === entry.missionTaskId) || null;
      if (!graphTask) continue;
      const deps = graphTask.dependsOn || [];
      const blocked = deps.some(dep => {
        const state = byKey.get(dep)?.state;
        return state === "failed" || state === "blocked" || state === "cancelled";
      });
      if (blocked) {
        const moved = await graph.transitionTask({
          missionId: id, missionTaskId: graphTask.missionTaskId, from: "planned", to: "blocked"
        });
        if (moved.changed) {
          transitions += 1;
          await event(id, "mission.task.blocked", { taskKey: graphTask.taskKey, code: "dependency_failed" });
          entry.state = "blocked";
        }
        continue;
      }
      const ready = deps.every(dep => byKey.get(dep)?.state === "verified");
      if (!ready) continue;
      const outcome = await submit(graphTask, id, record.objective);
      if (outcome.ok) {
        submitted += 1;
        transitions += 1;
        entry.state = "queued";
        entry.commandTaskId = outcome.commandTaskId;
      } else {
        transitions += 1;
        entry.state = "failed";
        entry.failureKind = "execution";
      }
    }

    const finalTasks = await graph.tasks(id);
    const finalEntries = finalTasks.map(task => {
      const known = entries.find(entry => entry.missionTaskId === task.missionTaskId);
      return {
        taskKey: task.taskKey,
        state: task.state,
        commandTaskId: task.commandTaskId,
        commandStatus: known?.commandStatus ?? null,
        failureKind: task.state === "failed" ? (known?.failureKind ?? null) : null
      };
    });
    const nextStatus = deriveStatus(finalEntries, record.status);
    let version = loaded.version;
    let statusChanged = false;
    if (nextStatus !== record.status) {
      if (!MISSION_STATUSES.includes(nextStatus)) return refusal("status_invalid", { status: nextStatus });
      if (typeof missions.transition !== "function") return refusal("mission_transition_unavailable", { missionId: id });
      const saved = await missions.transition({ ...record, status: nextStatus }, loaded.version, {
        type: "execute",
        actor: "mission-graph",
        reason: "graph_status_derived",
        evidence: { tasks: finalEntries.length, verified: finalEntries.filter(entry => entry.state === "verified").length },
        event: nextStatus === "completed"
          ? { type: "mission.completed", payload: { tasks: finalEntries.length, graph: true } }
          : null
      });
      if (!saved.ok) {
        // The graph rows are already persisted; the caller sees the conflict and retries. Nothing was
        // overwritten and no second command task was created.
        return refusal(saved.code || "mission_version_conflict", { missionId: id, current: saved.current || null, persistedStatus: nextStatus });
      }
      version = saved.version;
      statusChanged = true;
      await event(id, "mission.graph.status", { from: record.status, to: nextStatus, version });
    }

    const verified = finalEntries.filter(entry => entry.state === "verified").length;
    return {
      ok: true,
      missionId: id,
      status: nextStatus,
      previousStatus: record.status,
      statusChanged,
      version,
      submitted,
      verified,
      transitions,
      total: finalEntries.length,
      tasks: finalEntries,
      complete: nextStatus === "completed"
    };
  }

  /**
   * Process-restart path: resume every mission this runtime is responsible for that is not terminal.
   * Because all progress is durable, a resumed process adopts existing command tasks instead of
   * submitting new ones.
   */
  async function resume({ limit = 10, statuses = ["planned", "running", "blocked", "failed", "verification_failed"] } = {}) {
    const seen = new Set();
    const results = [];
    for (const status of statuses) {
      const records = await missions.list({ status, limit });
      for (const record of records) {
        if (seen.has(record.id)) continue;
        seen.add(record.id);
        if (!(await graph.get(record.id))) continue;
        results.push(await advance(record.id));
      }
    }
    return { ok: true, resumed: results.length, results };
  }

  /**
   * Cancel a mission: stop every task that is still open, and mark the aggregate terminal.
   *
   * Ownership is respected. A command task carrying a live worker fence is refused, because only the
   * worker/lease path may stop work that may already have a side effect. Cancelling an already-cancelled
   * mission is a replay; cancelling a completed one is a skipped no-op. The aggregate has no `cancelled`
   * status, so the terminal status is `failed` with a `mission.graph.cancelled` audit event naming the
   * actor and reason.
   */
  async function cancel(missionId, { reason = "cancelled by owner", by = "owner" } = {}) {
    const id = String(missionId || "").trim();
    if (!id) return refusal("mission_id_required");
    const graphState = await graph.get(id);
    if (!graphState) return refusal("graph_not_admitted", { missionId: id });
    const loaded = await missions.get(id);
    if (!loaded) return refusal("mission_missing", { missionId: id });
    const record = loaded.record;
    if (["completed", "rejected"].includes(record.status)) {
      return { ok: true, skipped: true, replay: true, missionId: id, status: record.status, reason: "mission_terminal" };
    }
    if (!isCanonicalMissionStatus(record.status)) return refusal("status_invalid", { missionId: id, status: record.status });
    if (record.status === "failed") {
      // Cancellation is idempotent only when the graph already shows the stopped terminal shape.
      // A plain failed mission with open or failed tasks cannot be replayed as a cancellation.
      const existing = await graph.tasks(id);
      if (existing.length > 0 && existing.some(task => task.state === "cancelled") &&
          existing.every(task => ["cancelled", "failed", "verified"].includes(task.state))) {
        return { ok: true, skipped: true, replay: true, cancelled: 0, missionId: id, status: record.status, version: loaded.version, reason: "mission_cancelled_replay" };
      }
    }
    if (!isActiveMissionStatus(record.status)) return refusal("mission_not_active", { missionId: id, status: record.status });

    const open = (await graph.tasks(id)).filter(task => !TERMINAL_GRAPH_STATES.includes(task.state));
    const cancellable = [];
    const refused = [];
    for (const task of open) {
      if (task.commandTaskId) {
        const loadedCommand = await commands.get(task.commandTaskId);
        if (loadedCommand.ok) {
          const status = normalizeState(loadedCommand.task.status);
          if (status === "working" && loadedCommand.task.fence) {
            refused.push({ taskKey: task.taskKey, code: "command_claim_required" });
            continue;
          }
          if (["queued", "working", "needs_approval"].includes(status)) {
            const stopped = await commands.cancel({ taskId: task.commandTaskId, by, reason });
            if (stopped.ok === false && stopped.code !== "invalid_transition") {
              refused.push({ taskKey: task.taskKey, code: stopped.code || "command_cancel_failed" });
              continue;
            }
          }
        }
      }
      cancellable.push(task);
    }
    if (refused.length) {
      return refusal("cancel_refused", {
        missionId: id,
        refused,
        message: "live work is owned by a worker claim; let it finish or stop it through the lease path before cancelling the mission"
      });
    }
    if (cancellable.length === 0) {
      return { ok: true, replay: true, missionId: id, status: record.status, cancelled: 0, reason: "no_open_tasks" };
    }

    let cancelled = 0;
    for (const task of cancellable) {
      const moved = await graph.transitionTask({
        missionId: id, missionTaskId: task.missionTaskId, from: task.state, to: "cancelled"
      });
      if (moved.changed) {
        cancelled += 1;
        await event(id, "mission.task.cancelled", { taskKey: task.taskKey, by, reason: String(reason).slice(0, 200) });
      }
    }
    const terminal = "failed";
    let version = loaded.version;
    if (record.status !== terminal) {
      if (typeof missions.transition !== "function") return refusal("mission_transition_unavailable", { missionId: id });
      const saved = await missions.transition({ ...record, status: terminal }, loaded.version, {
        type: "execute", actor: "mission-graph", reason: "cancelled",
        evidence: { cancelled, by: String(by || "owner").slice(0, 120), reason: String(reason || "").slice(0, 200) }
      });
      if (!saved.ok) return refusal(saved.code || "mission_version_conflict", { missionId: id, persisted: cancelled });
      version = saved.version;
    }
    await event(id, "mission.graph.cancelled", {
      by, reason: String(reason).slice(0, 200), cancelled, version
    });
    return { ok: true, replay: false, missionId: id, status: terminal, cancelled, version };
  }

  return Object.freeze({
    advance,
    resume,
    cancel,
    deriveStatus,
    commandKeyFor,
    states: TERMINAL_GRAPH_STATES,
    graphTaskStates: Object.freeze(["planned", "queued", "working", "awaiting_approval", "verified", "failed", "blocked", "cancelled"])
  });
}
