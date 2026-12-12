/**
 * Deterministic mission graph decomposition and validation.
 *
 * This is deliberately not natural-language planning. A caller supplies the task list; this module
 * normalizes the objective, refuses tasks that do not belong to that objective, and validates the
 * dependency graph. Deterministic means: the same objective and the same task list produce the same
 * digest, the same task ids and the same order, with no clock, randomness or model involved.
 *
 * Named ax-mission-graph to stay clear of ax-mission-plan.mjs, which is the work-cycle planner, and of
 * ax-mission-engine.mjs, which owns mission identity. This module owns neither identity nor execution:
 * it only turns a supplied list into a validated, canonically ordered graph.
 */
import { createHash } from "node:crypto";

export const MISSION_GRAPH_LIMITS = Object.freeze({
  maxTasks: 8,
  maxDepth: 4,
  maxObjectiveChars: 4_000,
  maxCapabilityChars: 40
});

/**
 * Capabilities whose work can spend money, contact a third party, publish, deploy or change
 * permissions. A mission graph may describe them, but never admits them: those decisions belong to the
 * mission aggregate's approval flow and the owner. Refusing here keeps the graph from becoming an
 * approval authority it does not have.
 */
export const CONSEQUENTIAL_CAPABILITIES = Object.freeze([
  "purchase", "payment", "publish", "outreach", "email.send", "deploy", "production.write",
  "permission.grant", "billing", "dns.write"
]);

export class MissionGraphError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = "MissionGraphError";
  }
}

export function normalizeObjective(objective) {
  return String(objective ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

export function objectiveDigest(objective) {
  return "sha256:" + createHash("sha256").update(normalizeObjective(objective)).digest("hex");
}

function fail(code, message) {
  throw new MissionGraphError(code, message);
}

/**
 * Validate a supplied task graph and return the canonical, ordered plan.
 *
 * @param {object} input
 * @param {string} input.objective
 * @param {Array<{id:string, capability:string, dependsOn?:string[], verification?:string, objective?:string}>} input.tasks
 * @param {object} [input.limits]
 */
export function decomposeMission({ objective, tasks, limits = MISSION_GRAPH_LIMITS } = {}) {
  const normalized = normalizeObjective(objective);
  if (!normalized) fail("objective_empty", "an objective is required");
  if (String(objective).length > limits.maxObjectiveChars) fail("objective_too_large", "the objective exceeds the admitted size limit");
  if (!Array.isArray(tasks) || tasks.length === 0) fail("plan_empty", "a mission needs at least one task");
  if (tasks.length > limits.maxTasks) fail("plan_too_large", "the plan exceeds " + limits.maxTasks + " tasks");

  const digest = objectiveDigest(objective);
  const byId = new Map();
  const plan = tasks.map((task) => {
    const id = String(task?.id ?? "").trim();
    const capability = String(task?.capability ?? "").trim();
    if (!/^[a-z0-9][a-z0-9._-]{0,60}$/.test(id)) fail("task_id_invalid", "invalid task id: " + id);
    if (byId.has(id)) fail("task_duplicate", "duplicate task id: " + id);
    if (!capability || capability.length > limits.maxCapabilityChars) fail("capability_invalid", "invalid capability for " + id);
    if (CONSEQUENTIAL_CAPABILITIES.includes(capability)) {
      fail("consequential_capability_refused", capability + " cannot be admitted by a mission graph; it needs the owner approval path");
    }
    if (task?.objective !== undefined && objectiveDigest(task.objective) !== digest) {
      fail("task_objective_mismatch", id + " does not belong to this objective");
    }
    const dependsOn = [...new Set((task?.dependsOn || []).map(dep => String(dep).trim()))].sort();
    for (const dep of dependsOn) {
      if (dep === id) fail("dependency_cycle", id + " depends on itself");
      if (!tasks.some(candidate => String(candidate?.id ?? "").trim() === dep)) {
        fail("dependency_missing", id + " depends on unknown task " + dep);
      }
    }
    const record = {
      id,
      capability,
      dependsOn,
      verification: String(task?.verification ?? "independent").trim() || "independent"
    };
    byId.set(id, record);
    return record;
  });

  // Depth: longest dependency chain, computed on the validated graph. The recursion guard is what turns
  // a mutual dependency into an explicit rejection instead of an unbounded walk.
  const depth = new Map();
  const visiting = new Set();
  function depthOf(id) {
    if (depth.has(id)) return depth.get(id);
    if (visiting.has(id)) fail("dependency_cycle", "cycle at " + id);
    visiting.add(id);
    const node = byId.get(id);
    const value = node.dependsOn.length === 0 ? 1 : 1 + Math.max(...node.dependsOn.map(depthOf));
    visiting.delete(id);
    depth.set(id, value);
    return value;
  }
  for (const id of byId.keys()) depthOf(id);
  const maxDepth = Math.max(...depth.values());
  if (maxDepth > limits.maxDepth) fail("plan_too_deep", "dependency depth " + maxDepth + " exceeds " + limits.maxDepth);

  // Canonical order: by task id, independent of input order. Ordinals are assigned after sorting so two
  // identical submissions persist the same ordinals.
  plan.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    ok: true,
    digest,
    normalized,
    depth: maxDepth,
    tasks: plan.map((task, ordinal) => ({
      ...task,
      missionTaskKey: task.id,
      depth: depth.get(task.id),
      ordinal
    }))
  };
}
