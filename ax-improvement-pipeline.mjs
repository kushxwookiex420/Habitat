/**
 * Controlled self-improvement pipeline.
 *
 * `ax-improvement.mjs` already turns verified operational signals into findings. This module is the
 * next, deliberately narrow step: a finding becomes a *proposal*, a proposal becomes a *plan* for an
 * isolated branch, and the plan advances only through states backed by real evidence.
 *
 * Two rules are structural rather than advisory:
 *
 *   1. There is no state for merged, deployed or released. The pipeline cannot express those
 *      transitions at all, so no code path here can approve a change into a branch that matters.
 *   2. A plan may not touch migrations, environment/secrets, dependency manifests or CI/deploy
 *      configuration. Those are refused at plan time, before any work exists.
 *
 * Advancing to `rc_ready` additionally requires an explicit human-approval flag and a successful CI
 * run. Nothing here creates a branch, writes a file, calls a model or performs I/O.
 */
import { createHash } from "node:crypto";
import { SEVERITY_WEIGHTS } from "./ax-improvement.mjs";

export const IMPROVEMENT_STATES = Object.freeze([
  "proposed",
  "planned",
  "branched",
  "tested",
  "rc_ready",
  "rejected"
]);

/** Terminal: `rc_ready` waits for the owner; `rejected` is closed. Neither merges anything. */
export const IMPROVEMENT_TERMINAL_STATES = Object.freeze(["rc_ready", "rejected"]);

export const PROPOSAL_TRANSITIONS = Object.freeze({
  proposed: Object.freeze(["planned", "rejected"]),
  planned: Object.freeze(["branched", "rejected"]),
  branched: Object.freeze(["tested", "rejected"]),
  tested: Object.freeze(["rc_ready", "rejected"]),
  rc_ready: Object.freeze([]),
  rejected: Object.freeze([])
});

/** Events that exist outside this pipeline. Named so a caller gets an explicit refusal. */
export const FORBIDDEN_EVENTS = Object.freeze(["merged", "deployed", "released", "published", "activated"]);

export const PROPOSAL_LIMITS = Object.freeze({
  titleMax: 140,
  detailMax: 1200,
  evidenceMax: 8,
  scopeMax: 20,
  historyMax: 30,
  branchPrefix: "improve/",
  slugMax: 40
});

export const PIPELINE_TESTS = Object.freeze([
  "npm run check",
  "npm test",
  "npm run migrations:check",
  "npm run migrations:rollback"
]);

/** Paths no proposal may ever plan to change. */
export const FORBIDDEN_SCOPE = Object.freeze([
  /^migrations\//i,
  /(^|\/)\.env(\.|$)/i,
  /(^|\/)secrets?\//i,
  /(^|\/)\.github\/workflows\//i,
  /^package(-lock)?\.json$/i,
  /(^|\/)render\.ya?ml$/i,
  /(^|\/)\.freebuff\//i
]);

const CATEGORY_BY_KIND = Object.freeze({
  execution_blocked: "execution",
  durability_gap: "persistence",
  capability_unavailable: "capability",
  configuration_missing: "configuration",
  approval_expired: "approvals",
  check_failed: "quality",
  device_silent: "device",
  task_stale: "scheduling"
});

const SHA = /^[0-9a-f]{40}$/;
const DIGEST = /^[0-9a-f]{8,64}$/;

function clean(value, max = 300) {
  return String(value === null || value === undefined ? "" : value)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function hash(value, length = 16) {
  return createHash("sha256").update(String(value)).digest("hex").slice(0, length);
}

function stringList(value, { max = PROPOSAL_LIMITS.evidenceMax, itemMax = 300 } = {}) {
  return (Array.isArray(value) ? value : [])
    .map(item => clean(item, itemMax))
    .filter(Boolean)
    .slice(0, max);
}

export function isScopeAllowed(pathname) {
  const path = clean(pathname, 300).replace(/\\/g, "/");
  if (!path || path.startsWith("/") || path.split("/").includes("..")) return false;
  return !FORBIDDEN_SCOPE.some(pattern => pattern.test(path));
}

/** Deterministic identity for a finding, so the same signal cannot open two proposals. */
export function proposalKeyFor(finding = {}) {
  return "improvement:" + clean(finding.kind, 60) + ":" + clean(finding.subject || finding.title, 160);
}

export function proposalIdFor(finding = {}) {
  return "prop_" + hash(proposalKeyFor(finding), 16);
}

/**
 * Turn one finding into a proposal. A finding without evidence or without a known severity is
 * refused: the pipeline must not invent work from an unverified signal.
 */
export function createProposal({ finding = {}, now = () => new Date().toISOString() } = {}) {
  const kind = clean(finding.kind, 60);
  const title = clean(finding.title, PROPOSAL_LIMITS.titleMax);
  const severity = clean(finding.severity, 20);
  const evidence = stringList(finding.evidence);
  if (!kind) return { ok: false, code: "kind_required" };
  if (title.length < 3) return { ok: false, code: "title_required" };
  if (!SEVERITY_WEIGHTS[severity]) return { ok: false, code: "severity_invalid" };
  if (!evidence.length) return { ok: false, code: "evidence_required" };
  const derivedAt = clean(finding.derivedAt, 40) || now();
  const proposal = {
    id: proposalIdFor({ kind, subject: finding.subject || title }),
    dedupeKey: proposalKeyFor({ kind, subject: finding.subject || title }),
    kind,
    category: CATEGORY_BY_KIND[kind] || "general",
    severity,
    title,
    detail: clean(finding.detail, PROPOSAL_LIMITS.detailMax),
    subject: clean(finding.subject, 160) || null,
    evidence,
    state: "proposed",
    scope: [],
    plan: null,
    humanApproved: false,
    derivedAt,
    updatedAt: derivedAt,
    history: [{ state: "proposed", at: derivedAt, note: "derived from a verified signal" }]
  };
  return { ok: true, code: null, proposal };
}

function slugify(title) {
  return clean(title, 200)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, PROPOSAL_LIMITS.slugMax) || "improvement";
}

function normalizeScope(scope) {
  const list = (Array.isArray(scope) ? scope : [])
    .map(item => clean(item, 300).replace(/\\/g, "/"))
    .filter(Boolean);
  const unique = [...new Set(list)];
  if (!unique.length) return { ok: false, code: "scope_required" };
  if (unique.length > PROPOSAL_LIMITS.scopeMax) return { ok: false, code: "scope_too_large" };
  const forbidden = unique.filter(item => !isScopeAllowed(item));
  if (forbidden.length) return { ok: false, code: "scope_forbidden", forbidden: forbidden.slice(0, 10) };
  return { ok: true, scope: unique };
}

/** Validate a plan produced elsewhere, e.g. when the proposal crosses into `planned`. */
export function validatePlan(plan) {
  if (!plan || typeof plan !== "object") return { ok: false, code: "plan_required" };
  const branch = clean(plan.branch, 160);
  if (!branch.startsWith(PROPOSAL_LIMITS.branchPrefix)) return { ok: false, code: "branch_prefix_invalid" };
  if (!/^[a-z0-9][a-z0-9/_-]*$/.test(branch)) return { ok: false, code: "branch_invalid" };
  const tests = stringList(plan.tests, { max: 12, itemMax: 160 });
  if (!tests.length) return { ok: false, code: "tests_required" };
  const scope = normalizeScope(plan.scope);
  if (!scope.ok) return scope;
  const base = clean(plan.base, 80) || "staging/integration";
  // Production protection: a plan targets staging or it is refused.
  if (base !== "staging/integration") return { ok: false, code: "base_not_staging" };
  return {
    ok: true,
    plan: {
      branch,
      base,
      tests,
      scope: scope.scope,
      rollback: clean(plan.rollback, 400) || "Revert the branch; no schema or deployment change is part of this plan.",
      workOrderNote: clean(plan.workOrderNote, 300) || "Bounded change; owner reviews the release candidate before any merge."
    }
  };
}

/**
 * Plan an isolated branch for a proposal. The plan is deterministic for the same proposal and scope.
 * A proposal with no evidence, no scope, or a forbidden path cannot be planned.
 */
export function planProposal({ proposal = {}, scope = null, limits = {} } = {}) {
  if (!proposal || !proposal.id) return { ok: false, code: "proposal_required" };
  if (!Array.isArray(proposal.evidence) || proposal.evidence.length === 0) {
    return { ok: false, code: "evidence_required" };
  }
  if (IMPROVEMENT_TERMINAL_STATES.includes(proposal.state) && proposal.state !== "rc_ready") {
    return { ok: false, code: "proposal_closed" };
  }
  if (proposal.state !== "proposed" && proposal.state !== "planned") {
    return { ok: false, code: "state_not_plannable", state: proposal.state };
  }
  const normalized = normalizeScope(scope || proposal.scope);
  if (!normalized.ok) return normalized;
  const cap = Number(limits.scopeMax);
  const max = Number.isFinite(cap) && cap > 0 ? Math.min(PROPOSAL_LIMITS.scopeMax, cap) : PROPOSAL_LIMITS.scopeMax;
  const chosen = normalized.scope.slice(0, max);
  const branch = PROPOSAL_LIMITS.branchPrefix + slugify(proposal.title) + "-" + hash(proposal.dedupeKey + ":" + chosen.join(","), 8);
  const plan = {
    branch,
    base: "staging/integration",
    tests: [...PIPELINE_TESTS],
    scope: chosen,
    rollback: "Revert the branch; no migration, secret or deployment change is part of this plan.",
    workOrderNote: "Owner reviews the test evidence and the release candidate; this plan cannot merge."
  };
  const validated = validatePlan(plan);
  if (!validated.ok) return validated;
  return { ok: true, code: null, plan: validated.plan };
}

function evidenceProblem(event, evidence, proposal) {
  if (event === "planned") {
    const validated = validatePlan(evidence?.plan);
    return validated.ok ? null : validated.code || "plan_evidence_required";
  }
  if (event === "branched") {
    if (!SHA.test(clean(evidence?.commit, 40))) return "commit_sha_required";
    if (clean(evidence?.branch, 160) !== proposal?.plan?.branch) return "branch_mismatch";
    if (!clean(evidence?.actor, 80)) return "actor_required";
    return null;
  }
  if (event === "tested") {
    if (!DIGEST.test(clean(evidence?.testDigest, 64))) return "test_digest_required";
    const checks = Array.isArray(evidence?.checks) ? evidence.checks : [];
    if (!checks.length) return "test_checks_required";
    const allPassed = checks.every(check => check && clean(check.command, 160) && check.ok === true);
    if (!allPassed) return "test_failed";
    return null;
  }
  if (event === "rc_ready") {
    // The human-approval flag is checked by the caller argument above; the evidence must still prove
    // a green CI run for the exact commit.
    if (!SHA.test(clean(evidence?.commit, 40))) return "commit_sha_required";
    if (clean(evidence?.ciConclusion, 20) !== "success") return "ci_success_required";
    if (!/^[A-Za-z0-9_-]{3,64}$/.test(clean(evidence?.ciRunId, 64))) return "ci_run_id_required";
    return null;
  }
  if (event === "rejected") {
    if (!clean(evidence?.reason, 200)) return "reason_required";
    return null;
  }
  return "evidence_required";
}

/**
 * Advance a proposal by one transition. Evidence is required at every step, transitions cannot skip
 * states, and `rc_ready` needs both a human approval flag and a green CI run.
 */
export function advanceProposal({
  proposal = {},
  event = "",
  evidence = {},
  humanApproved = false,
  now = () => new Date().toISOString()
} = {}) {
  const name = clean(event, 40);
  if (FORBIDDEN_EVENTS.includes(name)) return { ok: false, code: "outside_pipeline", event: name };
  const state = clean(proposal?.state, 40);
  if (!PROPOSAL_TRANSITIONS[state]) return { ok: false, code: "state_invalid", state };
  const allowed = PROPOSAL_TRANSITIONS[state];
  if (!allowed.includes(name)) {
    return { ok: false, code: "transition_not_allowed", state, event: name, allowed: [...allowed] };
  }
  if (name === "rc_ready" && humanApproved !== true) return { ok: false, code: "human_approval_required" };
  const problem = evidenceProblem(name, evidence, proposal);
  if (problem) return { ok: false, code: problem };

  const at = clean(evidence?.at, 40) || now();
  const next = { ...proposal, state: name, updatedAt: at };
  if (name === "planned") next.plan = validatePlan(evidence.plan).plan;
  if (name === "planned") next.scope = next.plan.scope;
  if (name === "branched") next.branch = clean(evidence.branch, 160);
  if (name === "tested") {
    next.testEvidence = {
      testDigest: clean(evidence.testDigest, 64),
      checks: (Array.isArray(evidence.checks) ? evidence.checks : []).slice(0, 12).map(check => ({
        command: clean(check.command, 160),
        ok: check.ok === true
      })),
      at
    };
  }
  if (name === "rc_ready") {
    next.humanApproved = true;
    next.releaseCandidate = {
      commit: clean(evidence.commit, 40),
      ciRunId: clean(evidence.ciRunId, 64),
      ciConclusion: "success",
      at
    };
    delete next.branch;
  }
  if (name === "rejected") next.rejection = { reason: clean(evidence.reason, 200), at };
  next.history = [
    ...(Array.isArray(proposal.history) ? proposal.history : []),
    { state: name, at, note: clean(evidence.note, 200) || null }
  ].slice(-PROPOSAL_LIMITS.historyMax);
  return { ok: true, code: null, proposal: next };
}

/** Deterministic ordering: severity, then age, then id. */
export function rankProposals(list = []) {
  const severityOf = item => SEVERITY_WEIGHTS[item?.severity] || 0;
  const ageOf = item => {
    const parsed = Date.parse(item?.derivedAt || "");
    return Number.isFinite(parsed) ? parsed : Number.MAX_SAFE_INTEGER;
  };
  return (Array.isArray(list) ? list : [])
    .filter(item => item && item.id)
    .slice()
    .sort((a, b) => {
      if (severityOf(b) !== severityOf(a)) return severityOf(b) - severityOf(a);
      if (ageOf(a) !== ageOf(b)) return ageOf(a) - ageOf(b);
      return String(a.id).localeCompare(String(b.id));
    });
}

export function summarizePipeline(list = []) {
  const items = Array.isArray(list) ? list.filter(item => item && item.state) : [];
  const byState = {};
  for (const state of IMPROVEMENT_STATES) byState[state] = 0;
  for (const item of items) {
    if (byState[item.state] === undefined) byState[item.state] = 0;
    byState[item.state] += 1;
  }
  return {
    total: items.length,
    byState,
    readyForReview: items.filter(item => item.state === "rc_ready").length,
    rejected: byState.rejected || 0,
    // There is deliberately no merged/deployed counter: the pipeline has no such states.
    canMerge: false
  };
}

export function describePipeline() {
  return {
    states: [...IMPROVEMENT_STATES],
    transitions: Object.fromEntries(Object.entries(PROPOSAL_TRANSITIONS).map(([key, value]) => [key, [...value]])),
    forbiddenEvents: [...FORBIDDEN_EVENTS],
    tests: [...PIPELINE_TESTS],
    guards: [
      "a finding without evidence cannot become a proposal",
      "a plan cannot touch migrations, env/secrets, dependency manifests or CI/deploy configuration",
      "no transition to merged, deployed or released exists",
      "rc_ready requires a human approval flag and a successful CI run",
      "nothing in this module creates a branch, writes a file or performs I/O"
    ]
  };
}
