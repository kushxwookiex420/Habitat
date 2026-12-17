/**
 * AX execution runtime: one coordinator, provider-neutral adapters, durable checkpoints.
 *
 * The mechanisms below were described to this repository in Mission 030 and are implemented here
 * independently, in JavaScript, against Habitat’s existing ledger. No external source file was
 * fetched, copied or adapted, so no third-party copyright or MIT notice applies to this file.
 *
 * - wake coordinator: idempotency key, coalescing, one active run per agent, fair order.
 * - adapter contract: invoke / status / cancel / validate with typed errors and no fallback.
 * - checkpoints: thread id, checkpoint id, parent id, ordered steps, resume without repetition.
 * - tools: allowlisted scopes, owner approval for consequential actions.
 * - watchdog: verifies the ledger lease, never the adapter’s claim.
 */
import { claimNextTask, claimTask, completeTask, readTask, recordProgress, renewLease, startTask, sweepExpiredLeases, taskBridgeSchemaState, taskMissionActive } from "./ax-task-deliveries.mjs";
import { resolveLeaseClock } from "./ax-lease-clock.mjs";

export const RUN_STATES = ["queued", "admitted", "running", "waiting", "approval_required", "blocked", "recovering", "completed", "failed", "timed_out", "cancelled"];

export class RuntimeUnavailable extends Error { constructor(message) { super(message); this.code = "runtime_unavailable"; } }
export class RuntimeAuthError extends Error { constructor(message) { super(message); this.code = "runtime_auth"; } }
export class RuntimeTimeout extends Error { constructor(message) { super(message); this.code = "runtime_timeout"; } }
export class ActionRejected extends Error { constructor(message) { super(message); this.code = "action_rejected"; } }

const CLOCK_FAILURE_CODES = Object.freeze(["clock_unavailable", "clock_invalid", "clock_rollback", "clock_high_water_missing"]);
function isClockFailure(code) { return CLOCK_FAILURE_CODES.includes(code); }

/* ---------------------------- wake coordinator ---------------------------- */

/** One coordinator for every wake source. Keys are stable, so a repeated wake coalesces. */
export function createWakeCoordinator({ now = () => new Date().toISOString() } = {}) {
  const intents = new Map();
  return {
    /** Returns the same intent id for a repeated key; never creates a second wake. */
    admit({ source, key, agentId }) {
      if (!source || !key || !agentId) throw new ActionRejected("wake needs source, key and agentId");
      const id = source + ":" + agentId + ":" + key;
      const existing = intents.get(id);
      if (existing) return { ...existing, duplicate: true };
      const intent = { id, source, agentId, key, at: now(), state: "admitted" };
      intents.set(id, intent);
      return { ...intent, duplicate: false };
    },
    pending() { return [...intents.values()]; },
    /** One active execution per agent unless the agent is explicitly configured for more. */
    capacity(agentId, { maxConcurrent = 1 } = {}) {
      const active = [...intents.values()].filter((i) => i.agentId === agentId && i.state === "running").length;
      return active < maxConcurrent;
    }
  };
}

/* ------------------------------- adapters -------------------------------- */

/** Provider-neutral contract: invoke, status, cancel. No silent fallback, ever. */
export function createAdapter({ name, configured = false, invoke, status, cancel, capabilities = [] } = {}) {
  if (!name) throw new ActionRejected("adapter needs a name");
  return {
    name,
    capabilities,
    validate() {
      if (!configured) throw new RuntimeUnavailable("adapter " + name + " is not configured");
      return true;
    },
    async invoke(context) { this.validate(); return invoke(context); },
    async status(run) { this.validate(); return status ? status(run) : { state: "unknown" }; },
    async cancel(run) { this.validate(); return cancel ? cancel(run) : { state: "cancelled" } }
  };
}

/** HTTP adapter for a runtime that exposes a documented endpoint. Unconfigured by default. */
export function createHttpAdapter({ name, url, token, fetchImpl = globalThis.fetch } = {}) {
  return createAdapter({
    name: name || "http",
    configured: Boolean(url),
    capabilities: ["invoke", "status", "cancel"],
    async invoke(context) {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
        body: JSON.stringify({ context })
      });
      if (response.status === 401 || response.status === 403) throw new RuntimeAuthError("runtime rejected the credential");
      if (!response.ok) throw new RuntimeUnavailable("runtime responded " + response.status);
      return response.json();
    }
  });
}

/** Local process adapter. It starts nothing: a local agent runtime is unavailable until configured. */
export function createLocalAdapter({ name = "local", executable } = {}) {
  return createAdapter({ name, configured: false, capabilities: [] });
}

/* ------------------------------ checkpoints ------------------------------ */

/** In-memory checkpoint store with the same contract a D1 store would implement. */
export function createMemoryCheckpoints() {
  const threads = new Map();
  const latest = (threadId) => {
    const list = threads.get(threadId) || [];
    return list.length ? list[list.length - 1] : null;
  };
  return {
    async save({ threadId, checkpointId, parentId, owner = "runtime", state, step, payload = {} }) {
      const list = threads.get(threadId) || [];
      const current = latest(threadId);
      if (current && current.owner !== owner) return { ok: false, code: "checkpoint_conflict" };
      if (list.some((item) => item.checkpointId === checkpointId)) return { ok: true, duplicate: true };
      list.push({ checkpointId, parentId: parentId || null, owner, state, step, payload, at: new Date().toISOString() });
      threads.set(threadId, list);
      return { ok: true, duplicate: false };
    },
    async load(threadId) {
      const current = latest(threadId);
      return current ? { ...current, steps: (threads.get(threadId) || []).length } : null;
    },
    async history(threadId) { return [...(threads.get(threadId) || [])]; },
    async transfer({ threadId, fromOwner, toOwner }) {
      const current = latest(threadId);
      if (!current) return { ok: false, code: "checkpoint_missing" };
      if (current.owner !== fromOwner) return { ok: false, code: "checkpoint_conflict" };
      const list = threads.get(threadId) || [];
      list.push({ checkpointId: threadId + ":transfer:" + Date.now(), parentId: current.checkpointId, owner: toOwner, state: current.state, step: "transfer", payload: {}, at: new Date().toISOString() });
      threads.set(threadId, list);
      return { ok: true, owner: toOwner };
    }
  };
}

/* --------------------------------- tools --------------------------------- */

export const TOOL_SCOPES = { "repo.read": "read", "ci.read": "read", "queue.inspect": "read", "ci.status": "read", "task.write": "write", "deploy": "consequential" };

/** Allowlisted tools only; consequential tools require explicit owner approval in the task. */
export async function executeTool({ tool, args, approved = false, handlers = {} }) {
  if (!Object.prototype.hasOwnProperty.call(TOOL_SCOPES, tool)) throw new ActionRejected("tool not allowlisted: " + tool);
  const scope = TOOL_SCOPES[tool];
  if (scope === "consequential" && !approved) throw new ActionRejected("tool " + tool + " needs owner approval");
  const handler = handlers[tool];
  if (!handler) throw new ActionRejected("tool " + tool + " has no handler");
  return handler(args);
}

/* -------------------------------- watchdog -------------------------------- */

/** Verifies the ledger, not the adapter's claim: a task is only abandoned if its lease is really gone. */
export async function verifyRun({ query, taskId, now = null }) {
  const read = await readTask({ query, taskId });
  if (!read.ok) return { ok: false, code: "task_not_found" };
  const clock = await resolveLeaseClock({ run: (sql, params = []) => query(sql, params), now });
  if (!clock.ok) return { ok: false, code: clock.code || "clock_unavailable" };
  const task = read.task;
  if (task.state === "running" && task.mission_id !== null && task.mission_id !== undefined) {
    const mission = await taskMissionActive({ query, missionId: task.mission_id });
    if (!mission.ok) return { ok: false, code: "mission_not_active", state: task.state };
  }
  const leaseLive = task.lease_expires_at && Date.parse(task.lease_expires_at) > clock.ms;
  if (task.state === "running" && !leaseLive) return { ok: false, code: "lease_expired", state: task.state };
  return { ok: true, state: task.state, attempts: Number(task.attempts || 0) };
}

/* ------------------------------- execution -------------------------------- */

/**
 * WAKE → ADMIT → CLAIM → LOAD CHECKPOINT → INVOKE → ACTION → TOOL → OBSERVATION → SAVE → VERIFY → COMPLETE
 * One bounded tick. Every exit is a recorded ledger state; success needs verified evidence.
 */
export async function executeOnce({
  query, coordinator, agentId, adapter, checkpoints, wakeKey, toolHandlers = {}, approvedTools = [],
  workerId, now = null, leaseNow = undefined, timeoutMs = 20000, approve = false,
  renewEveryMs = 5000, renewLeaseFn = renewLease, claimTaskId = null, stopAfterObserve = false, finishOwned = false, leaseMs = null, resumeOwned = false
} = {}) {
  const wallNow = typeof now === "function"
    ? now
    : (now === null || now === undefined ? () => new Date().toISOString() : () => String(now));
  const leaseClock = leaseNow !== undefined ? leaseNow : now;
  const wake = coordinator
    ? coordinator.admit({ source: "runtime", key: wakeKey || workerId, agentId })
    : { id: workerId, duplicate: false };
  if (coordinator && !coordinator.capacity(agentId)) return { ok: true, status: "waiting", code: "agent_busy", wake: wake.id };
  // Migration 0038 activates the strict delivery lifecycle. The legacy runtime must not infer
  // delivery from a claim or report idle while bridge work is waiting; bridge workers use the
  // explicit delivered -> acknowledged -> running operations in ax-execution-bridge.mjs.
  const schema = await taskBridgeSchemaState(query);
  if (!schema.ok) {
    return { ok: false, status: "recovering", code: "bridge_schema_unavailable", uncertain: true, retryable: true, detail: "schema_probe_unavailable", taskId: claimTaskId || null };
  }
  if (schema.state === "incomplete") {
    return { ok: false, status: "recovering", code: "bridge_schema_incomplete", retryable: false, taskId: claimTaskId || null };
  }
  if (schema.state === "present") {
    return { ok: false, status: "recovering", code: "bridge_worker_required", taskId: claimTaskId || null };
  }

  const leaseArgs = leaseMs ? { leaseMs } : {};
  let claim;
  if (finishOwned || resumeOwned) {
    // Finishing work this worker already owns: verify the lease, never re-claim it.
    const current = await readTask({ query, taskId: claimTaskId });
    if (!current.ok) return { ok: false, status: "not_owner", code: "task_not_found", taskId: claimTaskId };
    if (current.task.lease_owner !== workerId) return { ok: false, status: "not_owner", code: "lease_not_owned", taskId: claimTaskId };
    const clock = await resolveLeaseClock({ run: (sql, params = []) => query(sql, params), now: leaseClock ?? null });
    if (!clock.ok) return { ok: false, status: "recovering", code: clock.code || "clock_unavailable", taskId: claimTaskId };
    const leaseLive = current.task.lease_expires_at && Date.parse(current.task.lease_expires_at) > clock.ms;
    if (current.task.state !== "running") return { ok: false, status: "not_owner", code: "task_not_running", taskId: claimTaskId };
    if (!leaseLive) return { ok: false, status: "not_owner", code: "lease_expired", taskId: claimTaskId };
    if (resumeOwned && current.task.mission_id !== null && current.task.mission_id !== undefined) {
      const mission = await taskMissionActive({ query, missionId: current.task.mission_id });
      if (!mission.ok) return { ok: false, status: "recovering", code: "mission_not_active", taskId: claimTaskId };
    }
    claim = { ok: true, taskId: current.task.delivery_id || claimTaskId };
  } else if (claimTaskId) {
    claim = await claimTask({ query, taskId: claimTaskId, owner: workerId, now: leaseClock, ...leaseArgs });
  } else {
    claim = await claimNextTask({ query, owner: workerId, now: leaseClock, ...leaseArgs });
  }
  if (!claim.ok && !claimTaskId && claim.code === "no_claimable_task") {
    await sweepExpiredLeases({ query, now: leaseClock });
    claim = await claimNextTask({ query, owner: workerId, now: leaseClock, ...(leaseMs ? { leaseMs } : {}) });
  }
  if (!claim.ok && !claimTaskId) {
    // A clock failure is not an empty queue. Never report idle/success when the lease clock could
    // not prove that no work is eligible.
    if (isClockFailure(claim.code)) return { ok: false, status: "recovering", code: claim.code, taskId: null };
    return { ok: true, status: "idle", code: claim.code || "no_claimable_task" };
  }
  if (!claim.ok && claimTaskId) return { ok: false, status: "not_owner", code: claim.code || "task_not_claimable", taskId: claimTaskId };
  const threadId = claim.taskId;
  const { taskId } = claim;

  // claim-next is a durable receipt acknowledgment, not an execution start. The runtime must
  // prove the same lease owner still holds a live lease before it invokes any adapter.
  if (!claimTaskId && !finishOwned && !resumeOwned) {
    const started = await startTask({ query, taskId, owner: workerId, now: leaseClock });
    if (!started.ok) return { ok: false, status: "not_owner", code: started.code || "task_not_startable", taskId };
  }

  // Renew the lease while work is in flight. A failed renewal marks the execution lost, and every
  // later write is refused before it can touch the ledger or the checkpoint store.
  let leaseLost = false;
  const renewTimer = setInterval(async () => {
    try {
      const renewed = await renewLeaseFn({ query, taskId, owner: workerId, now: leaseClock });
      if (!renewed || renewed.ok === false) leaseLost = true;
    } catch { leaseLost = true; }
  }, Math.max(100, Number(renewEveryMs) || 5000));
  if (typeof renewTimer.unref === "function") renewTimer.unref();
  const stopRenewal = () => clearInterval(renewTimer);
  try {

  const freeze = async (state, note) => {
    stopRenewal();
    if (leaseLost) return { ok: false, status: "recovering", code: "lease_lost", taskId };
    const recorded = state === "blocked" || state === "approval_required"
      ? await recordProgress({ query, taskId, owner: workerId, state: "blocked", note, now: leaseClock })
      : await completeTask({ query, taskId, owner: workerId, state: state === "cancelled" ? "failed" : state, evidence: note, now: leaseClock });
    if (!recorded || recorded.ok !== true) {
      return { ok: false, status: "recovering", code: isClockFailure(recorded?.code) ? recorded.code : "lease_expired", taskId };
    }
    return { ok: false, status: state, code: note.split(":")[0], taskId };
  };

  try {
    adapter.validate();
  } catch (error) {
    return freeze("blocked", error.code + ": " + error.message);
  }

  let checkpoint = await checkpoints.load(threadId);
  if (checkpoint && checkpoint.owner !== workerId && typeof checkpoints.transfer === "function") {
    // A reclaimed lease carries its thread with it; ownership follows the ledger, never the caller.
    await checkpoints.transfer({ threadId, fromOwner: checkpoint.owner, toOwner: workerId });
    checkpoint = await checkpoints.load(threadId);
  }
  const completed = new Set((checkpoint && checkpoint.state && checkpoint.state.completed) || []);
  await checkpoints.save({ threadId, owner: workerId, checkpointId: threadId + ":start", parentId: checkpoint ? checkpoint.checkpointId : null, state: { completed: [...completed] }, step: "load" });

  // Re-verify the ledger lease under the authoritative clock immediately before each side effect.
  // A lease can expire while an adapter is in flight, so the earlier claim/start check is not enough
  // to authorize a tool. The tool handler never runs for a stale owner.
  const assertLeaseLive = async () => {
    if (leaseLost) return { ok: false, code: "lease_lost" };
    const clock = await resolveLeaseClock({ run: (sql, params = []) => query(sql, params), now: leaseClock ?? null });
    if (!clock.ok) return { ok: false, code: clock.code || "clock_unavailable" };
    const latest = await readTask({ query, taskId });
    if (!latest.ok) return { ok: false, code: "task_not_found" };
    if (latest.task.mission_id !== null && latest.task.mission_id !== undefined) {
      const mission = await taskMissionActive({ query, missionId: latest.task.mission_id });
      if (!mission.ok) return { ok: false, code: "mission_not_active", state: latest.task.state };
    }
    const live = latest.task.state === "running" &&
      latest.task.lease_owner === workerId &&
      latest.task.lease_expires_at &&
      Date.parse(latest.task.lease_expires_at) > clock.ms;
    return live ? { ok: true } : { ok: false, code: "lease_expired", state: latest.task.state };
  };

  if (finishOwned) {
    stopRenewal();
    const recovered = "runtime " + adapter.name + " resumed " + threadId + " at " + wallNow() + ": " + JSON.stringify(checkpoint ? checkpoint.state : {});
    const finished = await completeTask({ query, taskId, owner: workerId, state: "completed", evidence: recovered, now: leaseClock });
    if (!finished.ok) return { ok: false, status: "recovering", code: finished.code || "completion_refused", taskId };
    const confirm = await readTask({ query, taskId });
    return { ok: true, status: "completed", taskId, evidence: recovered, resumed: true, confirmed: confirm.ok && confirm.task.state === "completed" };
  }

  let outcome;
  let timeoutTimer = null;
  try {
    const beforeInvoke = await assertLeaseLive();
    if (!beforeInvoke.ok) { stopRenewal(); return { ok: false, status: "recovering", code: beforeInvoke.code, taskId }; }
    outcome = await Promise.race([
      adapter.invoke({ taskId, threadId, checkpoint }),
      new Promise((_, reject) => { timeoutTimer = setTimeout(() => reject(new RuntimeTimeout("adapter invocation timed out")), timeoutMs); })
    ]);
  } catch (error) {
    if (error && (error.code === "runtime_timeout" || error instanceof RuntimeTimeout)) return freeze("timed_out", "runtime_timeout: " + error.message);
    return freeze("failed", (error.code || "adapter_failed") + ": " + error.message);
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
  }

  // The adapter may have run while the lease expired. Verify before recording any action or
  // checkpoint for a stale owner.
  const afterInvoke = await assertLeaseLive();
  if (!afterInvoke.ok) { stopRenewal(); return { ok: false, status: "recovering", code: afterInvoke.code, taskId }; }

  const action = outcome && outcome.action;
  if (!action || !action.tool) {
    await checkpoints.save({ threadId, owner: workerId, checkpointId: threadId + ":action", parentId: threadId + ":start", state: { completed: [...completed] }, step: "action" });
    return freeze("blocked", "approval_required: adapter returned no executable action");
  }

  const beforeTool = await assertLeaseLive();
  if (!beforeTool.ok) { stopRenewal(); return { ok: false, status: "recovering", code: beforeTool.code, taskId }; }

  const approval = approve || approvedTools.includes(action.tool);
  let observation;
  try {
    observation = await executeTool({ tool: action.tool, args: action.args || {}, approved: approval, handlers: toolHandlers });
  } catch (error) {
    if (error instanceof ActionRejected && /approval/.test(error.message)) return freeze("approval_required", "approval_required: " + error.message);
    return freeze("failed", "action_rejected: " + error.message);
  }

  const afterTool = await assertLeaseLive();
  if (!afterTool.ok) { stopRenewal(); return { ok: false, status: "recovering", code: afterTool.code, taskId }; }

  completed.add(action.tool);
  const checkpointId = threadId + ":obs:" + completed.size;
  await checkpoints.save({ threadId, owner: workerId, checkpointId, parentId: threadId + ":action", state: { completed: [...completed], observation }, step: "observation" });
  const progressed = await recordProgress({ query, taskId, owner: workerId, note: "tool " + action.tool + " observed", now: leaseClock });
  if (!progressed.ok) { stopRenewal(); return { ok: false, status: "recovering", code: progressed.code || "lease_expired", taskId }; }
  if (stopAfterObserve) { stopRenewal(); return { ok: true, status: "running", taskId, checkpointId, evidence: String((outcome && outcome.evidence) || ""), paused: true }; }

  const evidence = "runtime " + adapter.name + " tool " + action.tool + " at " + wallNow() + ": " + String(outcome.evidence || JSON.stringify(observation)).slice(0, 200);
  const verified = await verifyRun({ query, taskId, now: leaseClock });
  if (!verified.ok) return { ok: false, status: "recovering", code: verified.code, taskId };

  stopRenewal();
  const done = await completeTask({ query, taskId, owner: workerId, state: "completed", evidence, now: leaseClock });
  if (!done.ok) return { ok: false, status: "recovering", code: done.code || "completion_refused", taskId };
  const read = await readTask({ query, taskId });
  const confirmed = read.ok && read.task.state === "completed" && String(read.task.last_error || "").includes("tool " + action.tool);
  return confirmed ? { ok: true, status: "completed", taskId, evidence, checkpointId } : { ok: false, status: "recovering", code: "readback_mismatch", taskId };
  } finally { stopRenewal(); }
}


/** Resume: steps already recorded as completed are never re-executed. */
export async function resume({ checkpoints, threadId, steps }) {
  const checkpoint = await checkpoints.load(threadId);
  const completed = new Set((checkpoint && checkpoint.state && checkpoint.state.completed) || []);
  return { checkpoint, pending: steps.filter((step) => !completed.has(step)) };
}
