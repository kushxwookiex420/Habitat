import { createHash, randomUUID } from "node:crypto";
import { getRole } from "./agent-roles.mjs";
import { derivePriority } from "./ax-priority-policy.mjs";
import { AGENT_PROVIDER_ADAPTER } from "./ax-provider-command-adapter.mjs";

/**
 * The universal command engine.
 *
 * One objective comes in; the engine records it durably, plans it against the role and tool
 * registries, pauses for owner approval when a step needs it, and only marks a task done when the
 * caller supplies evidence for the claim. A task that produced nothing verifiable cannot be closed
 * as done: it stays working, goes to needs_approval, or fails with an error.
 *
 * Lifecycle: queued -> working -> needs_approval -> working -> done | failed
 * Retry returns a failed task to queued and is capped, so a broken objective cannot loop forever.
 */
export const TASK_STATES = Object.freeze(["queued", "working", "needs_approval", "done", "failed", "cancelled"]);
export const TERMINAL_STATES = Object.freeze(["done", "failed", "cancelled"]);

/**
 * Adapters a submission may name. `agent.provider` is the one execution adapter: its work happens
 * through the provider gateway, but identity, claiming, fencing and completion remain the engine's.
 * The read-only names stay first: existing callers cannot silently acquire execution rights.
 */
export const SUBMIT_ADAPTER_NAMES = Object.freeze([
  "repo.inspect",
  "task.inspect",
  "runtime.health",
  "contained.artifact",
  AGENT_PROVIDER_ADAPTER
]);

/**
 * The id a submission with this idempotency key will receive. Exported so a caller can persist the
 * id BEFORE submitting, which is what makes recovery adopt the existing task instead of creating a
 * second one.
 */
export function taskIdForKey(key) {
  return "cmd_" + createHash("sha256").update(String(key), "utf8").digest("hex").slice(0, 24);
}

/**
 * Evidence is only meaningful for one task at one attempt. The digest is written by the engine when
 * it closes a task and recomputed by any verifier, so edited, copied or stale evidence fails.
 */
export function evidenceDigest(taskId, attempt, evidence) {
  const material = [String(taskId), String(Math.max(0, Number(attempt) || 0)), ...(evidence || []).map(String)].join("\n");
  return "sha256:" + createHash("sha256").update(material, "utf8").digest("hex");
}

// Records written by the older worker-task routes still read correctly.
const LEGACY_STATES = Object.freeze({
  planned: "queued",
  delegated: "working",
  running: "working",
  interrupted: "failed",
  completed: "done",
  verified: "done"
});

export function normalizeState(value) {
  const state = String(value || "").trim().toLowerCase();
  if (TASK_STATES.includes(state)) return state;
  return LEGACY_STATES[state] || "queued";
}

function failure(code, error, extra = {}) {
  return { ok: false, code, error, ...extra };
}

export function createUniversalCommandEngine({
  repository,
  registry,
  now = () => new Date().toISOString(),
  newId = () => "cmd_" + randomUUID(),
  maxAttempts = 3,
  // An owner decision is a decision about a specific moment. A parked task whose approval was never
  // decided must not become executable days later, so an approval older than this fails the task
  // instead of staying live forever. 0 disables expiry deliberately, for tests and dry runs only.
  approvalTtlMs = 24 * 60 * 60 * 1000
} = {}) {
  if (!repository || typeof repository.get !== "function") throw new Error("The command engine needs a task repository.");
  if (!registry || typeof registry.get !== "function") throw new Error("The command engine needs a tool registry.");

  function history(task) {
    return Array.isArray(task.statusHistory) ? task.statusHistory : [];
  }

  function transition(task, to, { by = "system", reason = null } = {}) {
    const at = now();
    const from = normalizeState(task.status);
    task.status = to;
    task.updatedAt = at;
    task.statusHistory = [...history(task).slice(-49), { from, to, at, by, reason }];
    return task;
  }

  async function save(task, to, meta) {
    transition(task, to, meta);
    const stored = await repository.update(task.id, task);
    return stored || task;
  }

  /**
   * Fenced save: one conditional compare-and-set on the current claim (status working + fence +
   * claimedBy). A mismatch writes nothing and is reported as stale. Only completion and failure
   * use this; every other transition keeps the legacy unconditional save.
   */
  async function saveFenced(task, to, meta, claim) {
    // Both fields are mandatory. A claim without them could otherwise match a fence-less working
    // record (NULL IS NULL) and authorize a write it has no right to.
    const fence = typeof claim?.fence === "string" ? claim.fence.trim() : "";
    const workerId = typeof claim?.workerId === "string" ? claim.workerId.trim() : "";
    if (!fence || !workerId) {
      return { invalidClaim: true };
    }
    if (typeof repository.transition !== "function") {
      return { unsupported: true };
    }
    transition(task, to, meta);
    const stored = await repository.transition(task.id, {
      expect: { status: "working", fence, claimedBy: workerId },
      next: task
    });
    return stored ? { stored } : { stale: true, taskId: task.id };
  }

  /** Stale/unsupported results are reported without writing anything. */
  async function fencedFailure(saved) {
    if (saved.invalidClaim) {
      return failure("invalid_claim", "A fenced transition requires a non-empty claim.fence and claim.workerId.");
    }
    if (saved.unsupported) {
      return failure("fencing_unsupported", "This repository cannot enforce a fenced transition; refusing to write.");
    }
    if (saved.stale) {
      // Report the state the row is actually in now, not the state the caller expected.
      const current = await repository.get(saved.taskId);
      return failure("stale_claim", "This task is owned by a newer claim; the transition was not applied.", {
        status: current ? normalizeState(current.status) : "unknown"
      });
    }
    return null;
  }

  /**
   * Binds an approval to the task it was requested for, the action it authorizes and the objective the
   * owner was shown. A record edited after the request no longer matches and cannot be decided.
   */
  function approvalBinding(task, action) {
    const material = [String(task?.id ?? ""), String(action ?? ""), String(task?.objective ?? "")].join("\n");
    return "sha256:" + createHash("sha256").update(material, "utf8").digest("hex");
  }

  function approvalExpiry(at) {
    const ttl = Number(approvalTtlMs);
    if (!Number.isFinite(ttl) || ttl <= 0) return null;
    const atMs = Date.parse(at);
    if (!Number.isFinite(atMs)) return null;
    return new Date(atMs + ttl).toISOString();
  }

  async function load(id) {
    if (!id) return null;
    const task = await repository.get(String(id));
    if (!task) return null;
    return { ...task, status: normalizeState(task.status) };
  }

  /**
   * Ownership refusal for every non-fenced mutation path. A record that carries a worker fence may
   * only be changed by that worker's fenced claim, so plan/checkpoint/approval/retry cannot disturb
   * a live execution even when called in-process rather than through the Ax routes.
   */
  function ownershipRefusal(task, claim) {
    if (!claim && task.fence) {
      return failure("claim_required", "This task is owned by an active worker claim; only the fenced worker path may change it.", { status: task.status });
    }
    return null;
  }

  const SUBMIT_ADAPTERS = SUBMIT_ADAPTER_NAMES;

function validateAdapter(adapter) {
  if (adapter === null || adapter === undefined) return { ok: true, adapter: null };
  if (typeof adapter !== "string" || adapter !== adapter.trim()) return { ok: false, error: "adapter must be one of " + SUBMIT_ADAPTERS.join(", ") + "." };
  const name = adapter;
  if (!SUBMIT_ADAPTERS.includes(name)) {
    return { ok: false, error: "adapter must be one of " + SUBMIT_ADAPTERS.join(", ") + "." };
  }
  return { ok: true, adapter: name };
}

/** Adapter input is data, not authority. Each adapter gets a tiny strict schema. */
function validateAdapterInput(adapter, input) {
  if (input === undefined || input === null) return { ok: true, input: null };
  if (!adapter) return { ok: false, error: "input requires an explicit read-only adapter." };
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.getPrototypeOf(input) !== Object.prototype) {
    return { ok: false, error: "input must be a plain object." };
  }
  const schemas = {
    "repo.inspect": ["path", "dir"],
    "task.inspect": ["taskId"],
    "runtime.health": [],
    // The contained artifact capability takes its content from the admitted task, so the whole
    // request is bound to the objective and digestible by an independent verifier afterwards.
    "contained.artifact": ["name", "content"],
    // A provider task carries the minimum needed to dispatch and scope one execution. The provider
    // id and every scope are validated again by the gateway, which owns the grant.
    [AGENT_PROVIDER_ADAPTER]: ["provider", "prompt", "scope", "model", "artifactName"]
  };
  const allowed = schemas[adapter] || [];
  const keys = Object.keys(input);
  if (keys.some(key => !allowed.includes(key))) {
    return { ok: false, error: "input contains a field not allowed for " + adapter + "." };
  }
  if (adapter === "repo.inspect") {
    if (keys.length !== 1 || !["path", "dir"].includes(keys[0])) {
      return { ok: false, error: "repo.inspect input requires exactly one of path or dir." };
    }
    const value = input[keys[0]];
    if (typeof value !== "string" || !value.trim() || value.length > 240) {
      return { ok: false, error: "repo.inspect path/dir must be a non-empty string of at most 240 characters." };
    }
  }
  if (adapter === "task.inspect" && keys.length && (typeof input.taskId !== "string" || !input.taskId.trim() || input.taskId.length > 128)) {
    return { ok: false, error: "task.inspect taskId must be a non-empty string of at most 128 characters." };
  }
  if (adapter === "contained.artifact") {
    if (typeof input.content !== "string" || !input.content.trim()) {
      return { ok: false, error: "contained.artifact input requires non-empty string content." };
    }
    if (input.name !== undefined && (typeof input.name !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(input.name) || input.name.includes(".."))) {
      return { ok: false, error: "contained.artifact name must match [A-Za-z0-9._-]{1,64} without '..'." };
    }
  }
  if (adapter === AGENT_PROVIDER_ADAPTER) {
    if (typeof input.provider !== "string" || !/^[a-z][a-z0-9._-]{0,60}$/.test(input.provider)) {
      return { ok: false, error: "agent.provider provider must match [a-z][a-z0-9._-]{0,60}." };
    }
    if (typeof input.prompt !== "string" || input.prompt.trim().length < 3 || input.prompt.length > 4000) {
      return { ok: false, error: "agent.provider prompt must be a string of 3 to 4000 characters." };
    }
    if (input.scope !== undefined) {
      if (!Array.isArray(input.scope) || input.scope.length > 8) {
        return { ok: false, error: "agent.provider scope must be an array of at most 8 capability names." };
      }
      if (input.scope.some(name => typeof name !== "string" || !/^[a-z][a-z0-9._-]{0,40}$/.test(name))) {
        return { ok: false, error: "agent.provider scope entries must be capability names." };
      }
    }
    if (input.model !== undefined && (typeof input.model !== "string" || !/^[A-Za-z0-9._:/@-]{1,120}$/.test(input.model))) {
      return { ok: false, error: "agent.provider model must be a provider model identifier of at most 120 characters." };
    }
    if (input.artifactName !== undefined && (typeof input.artifactName !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(input.artifactName) || input.artifactName.includes(".."))) {
      return { ok: false, error: "agent.provider artifactName must match [A-Za-z0-9._-]{1,64} without '..'." };
    }
  }
  // A provider prompt is naturally larger than a read-only query; the ceiling is raised for that one
  // adapter, never removed.
  const byteLimit = adapter === AGENT_PROVIDER_ADAPTER ? 8192 : 1024;
  if (Buffer.byteLength(JSON.stringify(input), "utf8") > byteLimit) {
    return { ok: false, error: "input exceeds the " + byteLimit + "-byte limit." };
  }
  return { ok: true, input: structuredClone(input) };
}

function canonicalAdapterInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const keys = Object.keys(input).sort();
  if (!keys.length) return null;
  return JSON.stringify(Object.fromEntries(keys.map(key => [key, input[key]])));
}

function normalizeObjectiveText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

/**
 * A reused idempotency key means the same request. The objective (whitespace-normalized), the
 * role, the adapter and the typed input must all agree; anything else is a client error, not a
 * replay. Role is compared by its normalized registry id, never by raw request text.
 */
function sameSubmitIntent(task, { objective, role, adapter, input }) {
  return normalizeObjectiveText(task.objective) === normalizeObjectiveText(objective)
    && (task.role ?? null) === (role ?? null)
    && (task.adapter ?? null) === (adapter ?? null)
    && canonicalAdapterInput(task.input) === canonicalAdapterInput(input);
}

function validateObjective(objective) {
    const text = String(objective || "").trim();
    if (text.length < 3) return { ok: false, error: "An objective of at least 3 characters is required." };
    if (text.length > 2000) return { ok: false, error: "An objective must be 2000 characters or fewer." };
    return { ok: true, text };
  }

  // Priority is an ordering hint for the execution queue, never an authorization: a high-priority
  // task still goes through the same approval gates. Bounded so a caller cannot sort itself above
  // everything forever with an absurd value.
  function validatePriority(value) {
    if (value === undefined || value === null || value === "") return { ok: true, priority: 0 };
    const numeric = Number(value);
    if (!Number.isInteger(numeric) || numeric < 0 || numeric > 100) {
      return { ok: false, error: "priority must be an integer from 0 to 100." };
    }
    return { ok: true, priority: numeric };
  }

  async function submit({ objective, requestedBy = "owner", role = "ax", idempotencyKey = null, adapter = null, input = null, priority, signals = null } = {}) {
    const checked = validateObjective(objective);
    if (!checked.ok) return failure("invalid_objective", checked.error);
    // An explicit owner priority always wins. Without one, the planner's signals produce a suggested
    // priority; with neither, the suggestion is 0 and the task simply queues last.
    const explicitPriority = priority === undefined || priority === null || priority === "" ? null : priority;
    const derived = explicitPriority === null ? derivePriority(signals || {}) : null;
    const priorityCheck = validatePriority(derived ? derived.priority : explicitPriority);
    if (!priorityCheck.ok) return failure("invalid_priority", priorityCheck.error);
    // Only an explicit, exact, allowlisted read-only adapter may be bound at submission time.
    const adapterCheck = validateAdapter(adapter);
    if (!adapterCheck.ok) return failure("adapter_not_allowed", adapterCheck.error);
    const inputCheck = validateAdapterInput(adapterCheck.adapter, input);
    if (!inputCheck.ok) return failure("invalid_input", inputCheck.error);
    const chosen = getRole(role);
    if (!chosen) return failure("unknown_role", `Unknown role "${role}". Use one of the registered roles.`);

    const key = String(idempotencyKey || "").trim();
    const id = key ? taskIdForKey(key) : newId();

    if (key) {
      const existing = await load(id);
      if (existing) {
        if (!sameSubmitIntent(existing, { objective: checked.text, role: chosen.id, adapter: adapterCheck.adapter, input: inputCheck.input })) {
          return failure("idempotency_conflict", "This idempotency key is already bound to a different objective, role, adapter or input. Use a new key for a new request.", { taskId: id });
        }
        return { ok: true, replayed: true, task: existing };
      }
    }

    const at = now();
    const task = {
      id,
      objective: checked.text,
      requestedBy: String(requestedBy || "owner").slice(0, 120),
      role: chosen.id,
      status: "queued",
      createdAt: at,
      updatedAt: at,
      attempts: 0,
      plan: [],
      checkpoints: [],
      approvals: [],
      statusHistory: [{ from: null, to: "queued", at, by: String(requestedBy || "owner").slice(0, 120), reason: null }],
      result: null,
      error: null,
      // 0 is the default, so every queued task has an explicit sort key and the executor's
      // ORDER BY never depends on an absent field.
      priority: priorityCheck.priority,
      prioritySource: derived ? "derived" : "owner",
      ...(derived ? { priorityReasons: derived.reasons.slice(0, 6) } : {}),
      idempotencyKey: key || null
    };
    if (adapterCheck.adapter) task.adapter = adapterCheck.adapter;
    if (inputCheck.input) task.input = inputCheck.input;
    try {
      await repository.create(task);
    } catch (error) {
      // A concurrent submission with the same idempotency key can win the INSERT after both
      // callers passed the read above. The database primary key is the final arbiter: if the
      // now-existing task has our deterministic id, return it instead of surfacing a duplicate
      // write as a 502. A different failure is re-thrown unchanged.
      if (key) {
        const raced = await load(id);
        if (raced) {
          if (!sameSubmitIntent(raced, { objective: checked.text, role: chosen.id, adapter: adapterCheck.adapter, input: inputCheck.input })) {
            return failure("idempotency_conflict", "This idempotency key is already bound to a different objective, role, adapter or input. Use a new key for a new request.", { taskId: id });
          }
          return { ok: true, replayed: true, task: raced };
        }
      }
      throw error;
    }
    return { ok: true, replayed: false, task };
  }

  async function plan({ taskId, steps, by = "ax" } = {}) {
    const task = await load(taskId);
    if (!task) return failure("not_found", "No command task with that id.");
    if (TERMINAL_STATES.includes(task.status)) return failure("invalid_transition", `A ${task.status} task cannot be replanned.`, { status: task.status });
    const planOwned = ownershipRefusal(task, null);
    if (planOwned) return planOwned;
    if (!Array.isArray(steps) || steps.length === 0) return failure("invalid_plan", "A plan needs at least one step.");
    if (steps.length > 20) return failure("invalid_plan", "A plan is limited to 20 steps.");

    const planned = [];
    const warnings = [];
    for (const [index, step] of steps.entries()) {
      const roleId = String(step?.role || task.role).trim().toLowerCase();
      if (!getRole(roleId)) return failure("unknown_role", `Step ${index + 1} names an unknown role "${step?.role}".`);
      const label = String(step?.step || "").trim();
      if (!label) return failure("invalid_plan", `Step ${index + 1} needs a description.`);
      const toolName = String(step?.tool || "").trim();
      let toolState = null;
      let needsApproval = false;
      if (toolName) {
        const tool = registry.get(toolName);
        if (!tool) return failure("unknown_tool", `Step ${index + 1} names an unregistered tool "${toolName}".`);
        if (!tool.roles.includes(roleId)) {
          return failure("role_not_allowed", `Role ${roleId} is not allowed to use ${toolName}.`);
        }
        toolState = tool.availability.state;
        if (toolState !== "available") {
          // A plan may reference a tool that is not ready; the task must not claim it ran.
          warnings.push(`${toolName} is ${toolState}: ${tool.availability.detail}`);
        }
        const approval = registry.approvalRequiredFor(toolName, step?.action);
        needsApproval = approval.required;
        if (needsApproval) warnings.push(approval.reason);
      }
      planned.push({
        index: index + 1,
        step: label,
        role: roleId,
        tool: toolName || null,
        toolAvailability: toolState,
        needsApproval
      });
    }

    task.plan = planned;
    task.warnings = warnings;
    const at = now();
    task.updatedAt = at;
    task.checkpoints = [...(task.checkpoints || []).slice(-49), { at, by, note: `plan recorded (${planned.length} steps)` }];

    const approvalStep = planned.find(step => step.needsApproval);
    if (approvalStep) {
      task.approvals = [...(task.approvals || []), {
        state: "requested",
        reason: `${approvalStep.tool} needs owner approval before step ${approvalStep.index}.`,
        action: approvalStep.tool,
        requestedAt: at,
        requestedBy: by
      }];
      const stored = await save(task, "needs_approval", { by, reason: "plan requires approval" });
      return { ok: true, task: stored, warnings, approvalRequired: true };
    }

    const stored = await save(task, "working", { by, reason: "plan accepted" });
    return { ok: true, task: stored, warnings, approvalRequired: false };
  }

  async function checkpoint({ taskId, note, by = "ax" } = {}) {
    const task = await load(taskId);
    if (!task) return failure("not_found", "No command task with that id.");
    if (TERMINAL_STATES.includes(task.status)) return failure("invalid_transition", `A ${task.status} task cannot accept a checkpoint.`, { status: task.status });
    const checkpointOwned = ownershipRefusal(task, null);
    if (checkpointOwned) return checkpointOwned;
    const text = String(note || "").trim();
    if (!text) return failure("invalid_checkpoint", "A checkpoint needs a note.");
    const at = now();
    task.checkpoints = [...(task.checkpoints || []).slice(-49), { at, by, note: text.slice(0, 500) }];
    task.updatedAt = at;
    const stored = await repository.update(task.id, task);
    return { ok: true, task: stored };
  }

  async function requestApproval({ taskId, reason, action = null, by = "ax" } = {}) {
    const task = await load(taskId);
    if (!task) return failure("not_found", "No command task with that id.");
    if (TERMINAL_STATES.includes(task.status)) return failure("invalid_transition", `A ${task.status} task cannot request approval.`, { status: task.status });
    const approvalOwned = ownershipRefusal(task, null);
    if (approvalOwned) return approvalOwned;
    const text = String(reason || "").trim();
    if (!text) return failure("invalid_approval", "An approval request needs a reason.");
    const at = now();
    const requestedAction = action ? String(action).slice(0, 120) : null;
    task.approvals = [...(task.approvals || []), {
      state: "requested",
      reason: text.slice(0, 500),
      action: requestedAction,
      requestedAt: at,
      requestedBy: by,
      expiresAt: approvalExpiry(at),
      binding: approvalBinding(task, requestedAction)
    }];
    const stored = await save(task, "needs_approval", { by, reason: text.slice(0, 200) });
    return { ok: true, task: stored };
  }

  async function decideApproval({ taskId, approved, by = "owner", reason = null } = {}) {
    const task = await load(taskId);
    if (!task) return failure("not_found", "No command task with that id.");
    if (task.status !== "needs_approval") return failure("invalid_transition", "This task is not waiting for approval.", { status: task.status });
    const decisionOwned = ownershipRefusal(task, null);
    if (decisionOwned) return decisionOwned;
    const at = now();
    const approvals = [...(task.approvals || [])];
    const pending = [...approvals].reverse().find(entry => entry.state === "requested");
    if (pending) {
      // Expiry is enforced at the decision, not at claim time: an undecided parked task must not be
      // revivable by approving it later. Records written before expiry existed carry no expiresAt and
      // are left decidable.
      const expiresAtMs = Date.parse(pending.expiresAt || "");
      if (Number.isFinite(expiresAtMs) && Date.parse(at) > expiresAtMs) {
        pending.state = "expired";
        pending.decidedBy = "system:expiry";
        pending.decidedAt = at;
        task.approvals = approvals;
        task.error = `Approval expired at ${pending.expiresAt} without an owner decision.`;
        await save(task, "failed", { by: "system", reason: "approval expired" });
        return failure("approval_expired", "This approval has expired; the task was failed and must be submitted again.", { status: "failed" });
      }
      if (pending.binding && pending.binding !== approvalBinding(task, pending.action)) {
        return failure("approval_binding_mismatch", "This approval no longer matches the task it was requested for; it cannot be decided.", { status: task.status });
      }
      pending.state = approved ? "approved" : "denied";
      pending.decidedBy = String(by).slice(0, 120);
      pending.decidedAt = at;
      if (reason) pending.decisionNote = String(reason).slice(0, 300);
    } else {
      approvals.push({ state: approved ? "approved" : "denied", requestedAt: at, decidedBy: String(by), decidedAt: at });
    }
    task.approvals = approvals;
    if (!approved) {
      task.error = `Denied by ${by}${reason ? ": " + String(reason).slice(0, 200) : "."}`;
      const stored = await save(task, "failed", { by, reason: task.error });
      return { ok: true, approved: false, task: stored };
    }
    const stored = await save(task, "working", { by, reason: "approval granted" });
    return { ok: true, approved: true, task: stored };
  }

  async function complete({ taskId, result, verifiedBy = "ax", claim = null } = {}) {
    const task = await load(taskId);
    if (!task) return failure("not_found", "No command task with that id.");
    if (TERMINAL_STATES.includes(task.status)) return failure("invalid_transition", `A ${task.status} task cannot be completed again.`, { status: task.status });
    if (task.status === "needs_approval") return failure("approval_pending", "This task is waiting for owner approval and cannot be completed.", { status: task.status });
    // A task that carries a worker fence may only be closed by that claim. Without this an
    // in-process caller could overwrite a live worker's record through the legacy path.
    if (!claim && task.fence) {
      return failure("claim_required", "This task is owned by an active worker claim; close it through the fenced worker path.", { status: task.status });
    }

    const summary = String(result?.summary || "").trim();
    if (summary.length < 3) return failure("result_required", "A completion needs a result summary.");
    const evidence = []
      .concat(Array.isArray(result?.evidence) ? result.evidence : [])
      .concat(Array.isArray(result?.artifacts) ? result.artifacts : [])
      .map(value => String(value || "").trim())
      .filter(Boolean);
    if (evidence.length === 0) {
      return failure("evidence_required", "A completion needs at least one verifiable item: a URL, artifact, commit, file or command output.");
    }

    const at = now();
    const delivered = evidence.slice(0, 20);
    task.result = {
      summary: summary.slice(0, 2000),
      evidence: delivered,
      verifiedBy: String(verifiedBy || "ax").slice(0, 120),
      completedAt: at,
      // Bound to this task and this attempt, so a verifier can prove the evidence belongs to the
      // execution it is looking at instead of trusting a string that merely starts with "nexus-".
      attempt: Number(task.attempts || 0),
      evidenceDigest: evidenceDigest(task.id, task.attempts, delivered),
      // Preserve the provider execution identity so a later independent verifier can bind the
      // materialized artifact manifest to the exact external execution after the task is reloaded.
      ...(typeof result?.providerExecutionId === "string" && result.providerExecutionId.trim()
        ? { providerExecutionId: result.providerExecutionId.trim().slice(0, 200) }
        : {})
    };
    task.error = null;
    if (claim) {
      const saved = await saveFenced(task, "done", { by: verifiedBy, reason: "completed with evidence" }, claim);
      const refused = await fencedFailure(saved);
      if (refused) return refused;
      return { ok: true, task: saved.stored };
    }
    const stored = await save(task, "done", { by: verifiedBy, reason: "completed with evidence" });
    return { ok: true, task: stored };
  }

  async function fail({ taskId, error, by = "system", claim = null } = {}) {
    const task = await load(taskId);
    if (!task) return failure("not_found", "No command task with that id.");
    if (TERMINAL_STATES.includes(task.status)) return failure("invalid_transition", `A ${task.status} task cannot fail again.`, { status: task.status });
    if (!claim && task.fence) {
      return failure("claim_required", "This task is owned by an active worker claim; fail it through the fenced worker path.", { status: task.status });
    }
    const text = String(error || "").trim();
    if (!text) return failure("error_required", "A failure needs an error message.");
    task.error = text.slice(0, 1000);
    if (claim) {
      const saved = await saveFenced(task, "failed", { by, reason: task.error }, claim);
      const refused = await fencedFailure(saved);
      if (refused) return refused;
      return { ok: true, task: saved.stored };
    }
    const stored = await save(task, "failed", { by, reason: task.error });
    return { ok: true, task: stored };
  }

  async function cancel({ taskId, by = "owner", reason = null } = {}) {
    const task = await load(taskId);
    if (!task) return failure("not_found", "No command task with that id.");
    if (TERMINAL_STATES.includes(task.status)) return failure("invalid_transition", `A ${task.status} task cannot be cancelled.`, { status: task.status });
    // A worker-owned task can have a side effect in flight. Refuse to mark it cancelled from the
    // owner API while the fenced worker may still finish; the worker/lease path owns that record.
    const cancelOwned = ownershipRefusal(task, null);
    if (cancelOwned) return cancelOwned;
    const at = now();
    const text = String(reason || "").trim();
    task.cancelledAt = at;
    task.cancelledBy = String(by || "owner").slice(0, 120);
    task.cancelReason = text ? text.slice(0, 300) : null;
    task.error = task.cancelReason ? "Cancelled: " + task.cancelReason : "Cancelled by " + task.cancelledBy;
    const stored = await save(task, "cancelled", { by: task.cancelledBy, reason: task.error });
    return { ok: true, cancelled: true, task: stored };
  }

  async function retry({ taskId, by = "owner" } = {}) {
    const task = await load(taskId);
    if (!task) return failure("not_found", "No command task with that id.");
    if (task.status !== "failed") return failure("invalid_transition", "Only a failed task can be retried.", { status: task.status });
    const retryOwned = ownershipRefusal(task, null);
    if (retryOwned) return retryOwned;
    const attempts = Number(task.attempts || 0);
    if (attempts >= maxAttempts) {
      return failure("attempt_limit_reached", `This task has used ${attempts} of ${maxAttempts} attempts. Review the failure before raising the limit.`);
    }
    const at = now();
    task.attempts = attempts + 1;
    task.attemptHistory = [...(task.attemptHistory || []).slice(-4), { error: task.error || null, failedAt: task.updatedAt }];
    task.error = null;
    task.result = null;
    // A retried task must not keep a previous worker's ownership fields.
    delete task.fence;
    delete task.claimedBy;
    delete task.leaseUntil;
    const stored = await save(task, "queued", { by, reason: `retry ${task.attempts} of ${maxAttempts}` });
    return { ok: true, task: stored, attempts: task.attempts };
  }

  async function get(taskId) {
    const task = await load(taskId);
    return task ? { ok: true, task } : failure("not_found", "No command task with that id.");
  }

  async function list({ status = null, limit = 50 } = {}) {
    const wanted = status ? normalizeState(status) : null;
    const tasks = await repository.list({ limit, status: wanted });
    return {
      ok: true,
      count: tasks.length,
      tasks: tasks.map(task => ({ ...task, status: normalizeState(task.status) }))
    };
  }

  return Object.freeze({
    states: TASK_STATES,
    submit,
    plan,
    checkpoint,
    requestApproval,
    approve: options => decideApproval({ ...options, approved: true }),
    deny: options => decideApproval({ ...options, approved: false }),
    complete,
    fail,
    cancel,
    retry,
    get,
    list
  });
}
