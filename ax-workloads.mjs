/**
 * Productive workload framework.
 *
 * A workload is a named, bounded piece of business work: what it needs, what it would cost and earn
 * as an ESTIMATE, which evidence closes it, and which external actions are forbidden until the owner
 * approves them. Planning a workload is pure: it produces the admission body, the approvals it would
 * need and the list of actions that must stay blocked. Nothing here executes, publishes, contacts,
 * spends or writes.
 *
 * `executionReady` is deliberately false for every shipped workload: the bounded executor only mounts
 * the three read-only inspection adapters, so these workloads can be planned and approved but not
 * run by the tick yet. Reporting them as runnable would be a lie.
 */

import { createHash } from "node:crypto";
import { READ_ONLY_ADAPTER_NAMES } from "./nexus-adapter-registration.mjs";
import { APPROVAL_KINDS } from "./ax-approval-gate.mjs";
import { RISK_CLASSES } from "./ax-coordination-contract.mjs";

export const WORKLOAD_KINDS = Object.freeze([
  "research",
  "lead_qualification",
  "website_analysis",
  "draft_creation",
  "product_analysis",
  "listing_analysis",
  "profit_calculation",
  "workflow_tracking"
]);

/** External action vocabulary. Every one of these is blocked until an owner approval is consumed. */
export const EXTERNAL_ACTION_KINDS = Object.freeze([
  "publish",
  "outreach",
  "listing_change",
  "purchase",
  "transfer",
  "account_change",
  "install",
  "oauth_connection"
]);

/**
 * Which existing approval kind authorises which external action. Actions with no matching kind cannot
 * be approved today, so the planner reports them as blocked and says why instead of inventing a kind.
 */
export const APPROVAL_KIND_FOR_ACTION = Object.freeze({
  publish: "publish",
  listing_change: "publish",
  purchase: "purchase",
  transfer: "transfer",
  install: "install",
  oauth_connection: "oauth_connection",
  outreach: null,
  account_change: null
});

export const WORKLOAD_LIMITS = Object.freeze({
  objectiveMax: 2000,
  inputKeysMax: 24,
  inputKeyMax: 40,
  inputValueMax: 500,
  assumptionsMax: 12,
  assumptionMax: 300,
  externalActionsMax: 8,
  targetMax: 300,
  minorCeiling: 100_000_000
});

const KEY_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
const CURRENCY = /^[A-Z]{3}$/;
const WORKLOAD_FIELDS = Object.freeze([
  "kind",
  "objective",
  "inputs",
  "economics",
  "externalActions",
  "adapter",
  "role",
  "riskClass",
  "requiredEvidence",
  "notes",
  "idempotencyKey",
  "missionId"
]);

function clean(value, max = 200) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function problem(code, field, detail) {
  return { code, field, detail };
}

/**
 * Turn two integers in minor units into a labelled estimate. Refuses values a human could not mean:
 * negative amounts, fractional minor units and anything above the ceiling.
 */
export function economics({ expectedRevenueMinor = 0, expectedCostMinor = 0, currency = "USD", assumptions = [] } = {}) {
  const problems = [];
  for (const [field, value] of [["expectedRevenueMinor", expectedRevenueMinor], ["expectedCostMinor", expectedCostMinor]]) {
    if (!Number.isInteger(value) || value < 0) {
      problems.push(problem("economics_amount_invalid", field, "Amount must be a non-negative integer in minor units."));
    } else if (value > WORKLOAD_LIMITS.minorCeiling) {
      problems.push(problem("economics_amount_absurd", field, "Amount exceeds the planning ceiling of " + WORKLOAD_LIMITS.minorCeiling + " minor units."));
    }
  }
  if (!CURRENCY.test(String(currency || ""))) {
    problems.push(problem("economics_currency_invalid", "currency", "Currency must be a three-letter uppercase code."));
  }
  if (!Array.isArray(assumptions) || assumptions.length > WORKLOAD_LIMITS.assumptionsMax) {
    problems.push(problem("economics_assumptions_invalid", "assumptions", "Assumptions must be an array of at most " + WORKLOAD_LIMITS.assumptionsMax + " strings."));
  } else if (assumptions.some(item => typeof item !== "string" || !item.trim() || item.length > WORKLOAD_LIMITS.assumptionMax)) {
    problems.push(problem("economics_assumptions_invalid", "assumptions", "Each assumption must be a non-empty string of at most " + WORKLOAD_LIMITS.assumptionMax + " characters."));
  }
  if (problems.length) return { ok: false, code: problems[0].code, problems, estimate: null };

  const marginMinor = expectedRevenueMinor - expectedCostMinor;
  const marginPercent = expectedRevenueMinor > 0
    ? Math.round((marginMinor / expectedRevenueMinor) * 1000) / 10
    : null;
  return {
    ok: true,
    code: null,
    problems: [],
    estimate: {
      estimate: true,
      basis: "estimate",
      currency,
      expectedRevenueMinor,
      expectedCostMinor,
      expectedMarginMinor: marginMinor,
      marginPercent,
      assumptions: assumptions.map(item => clean(item, WORKLOAD_LIMITS.assumptionMax)),
      disclaimer: "Planning estimate only. Not revenue, not a quote and not a guarantee."
    }
  };
}

function validateInputs(inputs, problems) {
  if (inputs === undefined || inputs === null) return {};
  if (typeof inputs !== "object" || Array.isArray(inputs)) {
    problems.push(problem("inputs_invalid", "inputs", "Inputs must be a plain object."));
    return {};
  }
  const keys = Object.keys(inputs);
  if (keys.length > WORKLOAD_LIMITS.inputKeysMax) {
    problems.push(problem("inputs_invalid", "inputs", "Too many inputs."));
    return {};
  }
  const out = {};
  for (const key of keys) {
    if (!KEY_PATTERN.test(key)) {
      problems.push(problem("input_key_invalid", "inputs." + key, "Input keys must be lower_snake_case."));
      continue;
    }
    const value = inputs[key];
    if (typeof value === "string") {
      if (value.length > WORKLOAD_LIMITS.inputValueMax) {
        problems.push(problem("input_value_invalid", "inputs." + key, "String values are limited to " + WORKLOAD_LIMITS.inputValueMax + " characters."));
        continue;
      }
      out[key] = value.trim();
    } else if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        problems.push(problem("input_value_invalid", "inputs." + key, "Numbers must be finite."));
        continue;
      }
      out[key] = value;
    } else if (typeof value === "boolean") {
      out[key] = value;
    } else {
      problems.push(problem("input_value_invalid", "inputs." + key, "Values must be strings, finite numbers or booleans."));
    }
  }
  return out;
}

function validateExternalActions(actions, problems) {
  if (actions === undefined || actions === null) return [];
  if (!Array.isArray(actions)) {
    problems.push(problem("external_actions_invalid", "externalActions", "External actions must be an array."));
    return [];
  }
  if (actions.length > WORKLOAD_LIMITS.externalActionsMax) {
    problems.push(problem("external_actions_invalid", "externalActions", "Too many external actions."));
    return [];
  }
  const out = [];
  for (const entry of actions) {
    const kind = clean(entry?.kind, 32);
    const target = clean(entry?.target, WORKLOAD_LIMITS.targetMax);
    if (!EXTERNAL_ACTION_KINDS.includes(kind)) {
      problems.push(problem("external_action_unknown", "externalActions.kind", "Action must be one of " + EXTERNAL_ACTION_KINDS.join(", ") + "."));
      continue;
    }
    if (!target) {
      problems.push(problem("external_action_target_required", "externalActions.target", "An external action needs an explicit target."));
      continue;
    }
    const approvalKind = APPROVAL_KIND_FOR_ACTION[kind] ?? null;
    out.push({
      kind,
      target,
      approvalKind,
      blocked: true,
      reason: approvalKind
        ? "Blocked until an owner approval of kind " + approvalKind + " is approved and consumed."
        : "Blocked: no approval kind exists for this action, so it cannot be authorised today."
    });
  }
  return out;
}

/**
 * Define a workload. Strict: an unknown field is refused rather than ignored, and an adapter outside
 * the read-only allowlist is refused outright.
 */
export function defineWorkload(spec = {}) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    return { ok: false, code: "workload_invalid", problems: [problem("workload_invalid", null, "A workload must be an object.")], workload: null };
  }
  const problems = [];
  for (const key of Object.keys(spec)) {
    if (!WORKLOAD_FIELDS.includes(key)) problems.push(problem("unknown_field", key, "Field is not part of the workload contract."));
  }
  const kind = clean(spec.kind, 32);
  if (!WORKLOAD_KINDS.includes(kind)) {
    problems.push(problem("kind_unknown", "kind", "Kind must be one of " + WORKLOAD_KINDS.join(", ") + "."));
  }
  const objective = clean(spec.objective, WORKLOAD_LIMITS.objectiveMax);
  if (objective.length < 3) problems.push(problem("objective_required", "objective", "An objective is required."));
  const inputs = validateInputs(spec.inputs, problems);
  const externalActions = validateExternalActions(spec.externalActions, problems);
  const adapter = spec.adapter === undefined || spec.adapter === null ? null : clean(spec.adapter, 64);
  if (adapter && !READ_ONLY_ADAPTER_NAMES.includes(adapter)) {
    problems.push(problem("adapter_not_allowed", "adapter", "Adapter must be one of " + READ_ONLY_ADAPTER_NAMES.join(", ") + "."));
  }
  const riskClass = clean(spec.riskClass, 32)
    || (externalActions.length ? "consequential_external" : adapter ? "read_only" : "reversible_internal");
  if (!RISK_CLASSES.includes(riskClass)) {
    problems.push(problem("risk_class_unknown", "riskClass", "Risk class must be one of " + RISK_CLASSES.join(", ") + "."));
  }
  if (riskClass === "read_only" && !adapter) {
    problems.push(problem("adapter_required_for_read_only", "adapter", "A read-only workload must name an approved read-only adapter."));
  }
  if (externalActions.length && riskClass !== "consequential_external" && riskClass !== "destructive_irreversible") {
    problems.push(problem("risk_class_inconsistent", "riskClass", "A workload with external actions cannot be read-only or internal."));
  }
  const requiredEvidence = Array.isArray(spec.requiredEvidence)
    ? spec.requiredEvidence.map(item => clean(item, 200)).filter(Boolean).slice(0, 10)
    : [];

  let estimate = null;
  if (spec.economics !== undefined && spec.economics !== null) {
    const computed = economics(spec.economics);
    if (!computed.ok) {
      problems.push(...computed.problems);
    } else {
      estimate = computed.estimate;
    }
  } else {
    estimate = economics({}).estimate;
  }

  if (problems.length) {
    const first = problems[0];
    return { ok: false, code: first.code, problems, workload: null };
  }

  return {
    ok: true,
    code: null,
    problems: [],
    workload: Object.freeze({
      kind,
      objective,
      inputs,
      adapter,
      role: clean(spec.role, 32) || "ax",
      riskClass,
      externalActions,
      requiredEvidence,
      notes: spec.notes ? clean(spec.notes, 1000) : null,
      missionId: spec.missionId ? clean(spec.missionId, 64) : null,
      idempotencyKey: spec.idempotencyKey ? clean(spec.idempotencyKey, 120) : null,
      economics: estimate
    })
  };
}

export function validateWorkload(workload) {
  if (!workload || typeof workload !== "object") {
    return { ok: false, code: "workload_invalid", problems: [problem("workload_invalid", null, "A workload must be an object.")] };
  }
  const rebuilt = defineWorkload({
    kind: workload.kind,
    objective: workload.objective,
    inputs: workload.inputs,
    adapter: workload.adapter,
    role: workload.role,
    riskClass: workload.riskClass,
    externalActions: workload.externalActions,
    requiredEvidence: workload.requiredEvidence,
    notes: workload.notes,
    missionId: workload.missionId,
    idempotencyKey: workload.idempotencyKey,
    economics: workload.economics && workload.economics.estimate === true
      ? {
          expectedRevenueMinor: workload.economics.expectedRevenueMinor,
          expectedCostMinor: workload.economics.expectedCostMinor,
          currency: workload.economics.currency,
          assumptions: workload.economics.assumptions
        }
      : undefined
  });
  return { ok: rebuilt.ok, code: rebuilt.code, problems: rebuilt.problems, workload: rebuilt.workload };
}

/** Consequential work needs an owner decision; everything else does not. */
export function requiresApproval(workload) {
  return Array.isArray(workload?.externalActions) && workload.externalActions.length > 0;
}

export function workloadIdFor({ kind = "", objective = "", idempotencyKey = null } = {}) {
  const material = idempotencyKey
    ? String(idempotencyKey)
    : clean(kind, 32) + "\u0000" + clean(objective, WORKLOAD_LIMITS.objectiveMax);
  return "wl_" + createHash("sha256").update(material, "utf8").digest("hex").slice(0, 24);
}

/**
 * Plan a workload. Pure: returns the admission body the command API would accept, the approvals the
 * owner would have to grant, the external actions that stay blocked, and why it is not executable yet.
 */
export function planWorkload(workload, { now = () => new Date().toISOString() } = {}) {
  const checked = validateWorkload(workload);
  if (!checked.ok) return { ok: false, code: checked.code, problems: checked.problems, plan: null };
  const valid = checked.workload;
  const workloadId = workloadIdFor({
    kind: valid.kind,
    objective: valid.objective,
    idempotencyKey: valid.idempotencyKey
  });
  const approvals = [];
  const unmapped = [];
  for (const action of valid.externalActions) {
    if (action.approvalKind) {
      if (!approvals.some(item => item.kind === action.approvalKind)) {
        approvals.push({
          kind: action.approvalKind,
          reason: "Authorises " + action.kind + " on " + action.target,
          required: true,
          state: "requested",
          actionKind: action.kind,
          target: action.target
        });
      }
    } else {
      unmapped.push({ kind: action.kind, target: action.target });
    }
  }
  for (const approval of approvals) {
    if (!APPROVAL_KINDS.includes(approval.kind)) {
      unmapped.push({ kind: approval.kind, target: approval.target });
    }
  }
  const executionReady = Boolean(valid.adapter);
  const blockers = [];
  if (!executionReady) {
    blockers.push({
      code: "no_bounded_adapter",
      detail: "The bounded executor mounts only " + READ_ONLY_ADAPTER_NAMES.join(", ") + "; this workload has no adapter that can perform it, so it can be planned and approved but not executed."
    });
  }
  if (unmapped.length) {
    blockers.push({
      code: "approval_kind_unavailable",
      detail: "No approval kind exists for: " + unmapped.map(item => item.kind + " on " + item.target).join("; ") + ". They stay blocked."
    });
  }
  const admission = {
    objective: valid.objective,
    role: valid.role,
    adapter: valid.adapter,
    input: valid.adapter ? valid.inputs : null,
    idempotencyKey: "workload:" + workloadId,
    riskClass: valid.riskClass
  };
  return {
    ok: true,
    code: null,
    problems: [],
    plan: {
      version: 1,
      workloadId,
      kind: valid.kind,
      objective: valid.objective,
      executionReady,
      riskClass: valid.riskClass,
      admission,
      approvals,
      blockedExternalActions: valid.externalActions.map(action => ({ ...action })),
      unmappedActions: unmapped,
      blockers,
      economics: valid.economics,
      requiredEvidence: valid.requiredEvidence,
      notes: valid.notes,
      plannedAt: now(),
      externalActionsPerformed: []
    }
  };
}

/**
 * Ready-made definitions for the eight supported kinds. Every one is read-only or internal, none
 * declares an external action, and every economics object is an estimate of zero until a real
 * delivered result exists.
 */
const ZERO_ECONOMICS = Object.freeze({
  expectedRevenueMinor: 0,
  expectedCostMinor: 0,
  currency: "USD",
  assumptions: Object.freeze(["No revenue is recorded before a delivered, verified result exists."])
});

function shipped(kind, objective, inputs, requiredEvidence) {
  return defineWorkload({
    kind,
    objective,
    inputs: inputs || {},
    requiredEvidence,
    economics: ZERO_ECONOMICS
  }).workload;
}

export const WORKLOAD_LIBRARY = Object.freeze({
  research: shipped(
    "research",
    "Research the assigned topic and return cited findings with sources and open questions.",
    { topic: "", max_items: 10 },
    ["source_links", "findings_summary"]
  ),
  lead_qualification: shipped(
    "lead_qualification",
    "Qualify the assigned lead against stated criteria and report a score with reasons. Do not contact anyone.",
    { lead_ref: "", criteria: "" },
    ["qualification_reasons", "evidence_links"]
  ),
  website_analysis: shipped(
    "website_analysis",
    "Analyse the assigned public page and report structure, content gaps and technical findings. Read only.",
    { url: "" },
    ["findings_summary", "page_evidence"]
  ),
  draft_creation: shipped(
    "draft_creation",
    "Draft the requested copy internally for owner review. Never publish or send it.",
    { brief: "", channel: "" },
    ["draft_text", "assumptions"]
  ),
  product_analysis: shipped(
    "product_analysis",
    "Analyse the assigned product data and report positioning, risks and opportunities. Read only.",
    { product_ref: "" },
    ["findings_summary", "data_source"]
  ),
  listing_analysis: shipped(
    "listing_analysis",
    "Review the assigned listing against the catalogue and report improvements. Do not change the listing.",
    { listing_ref: "" },
    ["findings_summary", "catalogue_evidence"]
  ),
  profit_calculation: shipped(
    "profit_calculation",
    "Compute unit economics for the assigned inputs and report margin with every assumption. Estimates only.",
    { price_minor: 0, cost_minor: 0, fee_percent: 0 },
    ["margin_calculation", "assumptions"]
  ),
  workflow_tracking: shipped(
    "workflow_tracking",
    "Track the assigned business workflow and report its current stage, blockers and next action.",
    { workflow_ref: "" },
    ["stage_report", "blocker_list"]
  )
});

export function describeWorkloads() {
  return {
    kinds: WORKLOAD_KINDS,
    externalActionKinds: EXTERNAL_ACTION_KINDS,
    approvalKindForAction: APPROVAL_KIND_FOR_ACTION,
    ready: Object.values(WORKLOAD_LIBRARY).map(workload => ({
      kind: workload.kind,
      adapter: workload.adapter,
      riskClass: workload.riskClass,
      requiresApproval: requiresApproval(workload)
    }))
  };
}
