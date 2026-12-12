/**
 * Task risk classification.
 *
 * Every executable task is placed in exactly one class before its adapter runs. The class decides
 * whether the owner must approve it, and an unrecognised adapter is deliberately the *most* gated
 * class rather than the least: a missing classification must fail closed.
 */

export const RISK_CLASSES = Object.freeze([
  "read_only",
  "reversible_internal",
  "consequential_external",
  "destructive_irreversible"
]);

/**
 * Adapters mounted by the one-shot runtime and the command surface. Only these three are registered,
 * and all three only read. Anything else is unclassified.
 */
export const ADAPTER_RISK = Object.freeze({
  "runtime.health": "read_only",
  "repo.inspect": "read_only",
  "task.inspect": "read_only"
});

/** Classes that may never run without an unconsumed owner approval. */
export const APPROVAL_REQUIRED_RISK = Object.freeze(["consequential_external", "destructive_irreversible"]);

// Only an approved-but-not-yet-used grant authorizes a run. A `consumed` approval has already been
// spent by an earlier execution, so honouring it again would let a retried or replayed task perform
// a consequential action twice. Replay requires a fresh approval.
const APPROVAL_GRANTED = new Set(["approved"]);
const APPROVAL_CONSUMED = new Set(["consumed"]);
const APPROVAL_DENIED = new Set(["denied", "cancelled"]);

function clean(value, max = 200) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function adapterOf(task) {
  return clean(task?.adapter ?? task?.tool ?? "", 120);
}

/** An explicit, valid `riskClass` on the task wins; otherwise the adapter decides. */
export function riskClassForTask(task = {}) {
  const declared = clean(task?.riskClass, 40);
  if (RISK_CLASSES.includes(declared)) return declared;
  const adapter = adapterOf(task);
  if (adapter && ADAPTER_RISK[adapter]) return ADAPTER_RISK[adapter];
  return "consequential_external";
}

export function requiresApproval(riskClass) {
  return APPROVAL_REQUIRED_RISK.includes(riskClass);
}

function approvalState(entry) {
  return clean(entry?.state ?? entry?.status, 40);
}

function approvalMatches(entry, task) {
  const entryTask = clean(entry?.taskId ?? entry?.subject, 160);
  if (!entryTask) return true;
  const taskId = clean(task?.id, 160);
  return !taskId || entryTask === taskId || entryTask === "task:" + taskId;
}

/**
 * Decide whether a task may execute right now.
 *
 * `approvals` is the task's own approval list (the same entries the worker already inspects), so no
 * second approval store is consulted here.
 */
export function canExecuteWithoutApproval(task = {}, { approvals = null } = {}) {
  const riskClass = riskClassForTask(task);
  const gated = requiresApproval(riskClass);
  if (!gated) return { ok: true, code: null, riskClass, requiresApproval: false };

  const entries = (Array.isArray(approvals) ? approvals : Array.isArray(task?.approvals) ? task.approvals : [])
    .filter(entry => approvalMatches(entry, task));

  let sawRequested = false;
  let sawExpired = false;
  let sawDenied = false;
  let sawConsumed = false;
  for (const entry of entries) {
    const state = approvalState(entry);
    if (APPROVAL_GRANTED.has(state)) {
      return { ok: true, code: null, riskClass, requiresApproval: true, approvalState: state };
    }
    if (state === "requested") sawRequested = true;
    else if (state === "expired") sawExpired = true;
    else if (APPROVAL_CONSUMED.has(state)) sawConsumed = true;
    else if (APPROVAL_DENIED.has(state)) sawDenied = true;
  }

  // Expiry and refusal are terminal and must not be reported as "still waiting".
  if (sawExpired) return { ok: false, code: "approval_expired", riskClass, requiresApproval: true };
  if (sawDenied) return { ok: false, code: "approval_rejected", riskClass, requiresApproval: true };
  // A spent grant is not a standing grant: refuse the replay and require a new decision.
  if (sawConsumed) return { ok: false, code: "approval_consumed", riskClass, requiresApproval: true };
  if (sawRequested) return { ok: false, code: "approval_required", riskClass, requiresApproval: true };
  return { ok: false, code: "approval_required", riskClass, requiresApproval: true };
}
