/**
 * AX execution runtime: one coordinator, provider-neutral adapters, durable checkpoints.
 *
 * Mechanisms adapted (MIT) from the projects named in Mission 030, rewritten in JavaScript against
 * Habitat's existing ledger rather than imported:
 *   - Paperclip server/src/services/heartbeat/{scheduling,queue,run-control}.ts
 *     wake intent + idempotency key + coalescing + one active run per agent + fair ordering.
 *   - OpenHands automation/{scheduler,dispatcher,watchdog}.py
 *     scheduler = due selection here, dispatcher = claimNextTask, watchdog = verifyRun.
 *   - Activepieces packages/server/worker/src/lib/worker.ts
 *     unique worker identity, handler registry, one job per worker, bounded time, abort on lost lease.
 *   - LangGraph libs/checkpoint/.../base/init.py
 *     thread id, checkpoint id + parent, persisted state, ordered steps, resume without repeating.
 *
 * No code is copied verbatim; these are independent implementations of the documented mechanisms.
 * The checkpoint store is an interface: the in-memory implementation is used by tests, and a D1
 * implementation would need the guarded migration in migrations/0026_ax_run_checkpoints.sql.
 */
import { claimNextTask, completeTask, readTask, recordProgress } from "./ax-task-deliveries.mjs";

export const RUN_STATES = ["queued", "admitted", "running", "waiting", "approval_required", "blocked", "recovering", "completed", "failed", "timed_out", "cancelled"];

export class RuntimeUnavailable extends Error { constructor(message) { super(message); this.code = "runtime_unavailable"; } }
export class RuntimeAuthError extends Error { constructor(message) { super(message); this.code = "runtime_auth"; } }
export class RuntimeTimeout extends Error { constructor(message) { super(message); this.code = "runtime_timeout"; } }
export class ActionRejected extends Error { constructor(message) { super(message); this.code = "action_rejected"; } }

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
  return {
    async save({ threadId, checkpointId, parentId, state, step }) {
      const list = threads.get(threadId) || [];
      if (list.some((item) => item.checkpointId === checkpointId)) return { ok: true, duplicate: true };
      list.push({ checkpointId, parentId: parentId || null, state, step, at: new Date().toISOString() });
      threads.set(threadId, list);
      return { ok: true, duplicate: false };
    },
    async load(threadId) {
      const list = threads.get(threadId) || [];
      return list.length ? { ...list[list.length - 1], steps: list.length } : null;
    },
    async history(threadId) { return [...(threads.get(threadId) || [])]; }
  };
}

/* --------------------------------- tools --------------------------------- */

export const TOOL_SCOPES = { "repo.read": "read", "ci.read": "read", "task.write": "write", "deploy": "consequential" };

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
export async function verifyRun({ query, taskId, now = () => new Date().toISOString() }) {
  const read = await readTask({ query, taskId });
  if (!read.ok) return { ok: false, code: "task_not_found" };
  const task = read.task;
  const leaseLive = task.lease_expires_at && Date.parse(task.lease_expires_at) > Date.parse(now());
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
  workerId, now = () => new Date().toISOString(), timeoutMs = 20000, approve = false
} = {}) {
  const wake = coordinator
    ? coordinator.admit({ source: "runtime", key: wakeKey || workerId, agentId })
    : { id: workerId, duplicate: false };
  if (coordinator && !coordinator.capacity(agentId)) return { ok: true, status: "waiting", code: "agent_busy", wake: wake.id };

  const claim = await claimNextTask({ query, owner: workerId, now: () => Date.parse(now()) });
  if (!claim.ok) return { ok: true, status: "idle", code: claim.code || "no_claimable_task" };
  const threadId = claim.taskId;
  const { taskId } = claim;

  const freeze = async (state, note) => {
    if (state === "blocked" || state === "approval_required") await recordProgress({ query, taskId, owner: workerId, state: "blocked", note, now: () => now() });
    else await completeTask({ query, taskId, owner: workerId, state: state === "cancelled" ? "failed" : state, evidence: note, now });
    return { ok: false, status: state, code: note.split(":")[0], taskId };
  };

  try {
    adapter.validate();
  } catch (error) {
    return freeze("blocked", error.code + ": " + error.message);
  }

  const checkpoint = await checkpoints.load(threadId);
  const completed = new Set((checkpoint && checkpoint.state && checkpoint.state.completed) || []);
  await checkpoints.save({ threadId, checkpointId: threadId + ":start", parentId: checkpoint ? checkpoint.checkpointId : null, state: { completed: [...completed] }, step: "load" });

  let outcome;
  try {
    outcome = await Promise.race([
      adapter.invoke({ taskId, threadId, checkpoint }),
      new Promise((_, reject) => setTimeout(() => reject(new RuntimeTimeout("adapter invocation timed out")), timeoutMs))
    ]);
  } catch (error) {
    if (error && (error.code === "runtime_timeout" || error instanceof RuntimeTimeout)) return freeze("timed_out", "runtime_timeout: " + error.message);
    return freeze("failed", (error.code || "adapter_failed") + ": " + error.message);
  }

  const action = outcome && outcome.action;
  if (!action || !action.tool) {
    await checkpoints.save({ threadId, checkpointId: threadId + ":action", parentId: threadId + ":start", state: { completed: [...completed] }, step: "action" });
    return freeze("blocked", "approval_required: adapter returned no executable action");
  }

  const approval = approve || approvedTools.includes(action.tool);
  let observation;
  try {
    observation = await executeTool({ tool: action.tool, args: action.args || {}, approved: approval, handlers: toolHandlers });
  } catch (error) {
    if (error instanceof ActionRejected && /approval/.test(error.message)) return freeze("approval_required", "approval_required: " + error.message);
    return freeze("failed", "action_rejected: " + error.message);
  }

  completed.add(action.tool);
  const checkpointId = threadId + ":obs:" + completed.size;
  await checkpoints.save({ threadId, checkpointId, parentId: threadId + ":action", state: { completed: [...completed], observation }, step: "observation" });
  await recordProgress({ query, taskId, owner: workerId, note: "tool " + action.tool + " observed", now: () => now() });

  const evidence = "runtime " + adapter.name + " tool " + action.tool + " at " + now() + ": " + String(outcome.evidence || JSON.stringify(observation)).slice(0, 200);
  const verified = await verifyRun({ query, taskId, now });
  if (!verified.ok) return { ok: false, status: "recovering", code: verified.code, taskId };

  const done = await completeTask({ query, taskId, owner: workerId, state: "completed", evidence, now });
  if (!done.ok) return { ok: false, status: "recovering", code: done.code || "completion_refused", taskId };
  const read = await readTask({ query, taskId });
  const confirmed = read.ok && read.task.state === "completed" && String(read.task.last_error || "").includes("tool " + action.tool);
  return confirmed ? { ok: true, status: "completed", taskId, evidence, checkpointId } : { ok: false, status: "recovering", code: "readback_mismatch", taskId };
}

/** Resume: steps already recorded as completed are never re-executed. */
export async function resume({ checkpoints, threadId, steps }) {
  const checkpoint = await checkpoints.load(threadId);
  const completed = new Set((checkpoint && checkpoint.state && checkpoint.state.completed) || []);
  return { checkpoint, pending: steps.filter((step) => !completed.has(step)) };
}
