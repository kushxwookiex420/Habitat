/**
 * Engineering work orders.
 *
 * The mission engine can plan and execute work, but its executors run inside the server process. A worker
 * outside the process — an engineering agent with its own checkout and credentials — had no durable way to
 * receive a task and return evidence. This module adds that contract, and nothing else:
 *
 *   created -> (needs_approval) -> approved -> assigned -> acknowledged -> running
 *           -> submitted -> verified -> completed
 *                        \-> rejected -> assigned (rework)
 *
 * Two rules make it more than a task table:
 *
 *   1. `submit` validates the evidence shape before it is stored. A claim missing a commit, a branch, or
 *      real test counts is refused at the boundary, not discovered later.
 *   2. `recordVerification` refuses the worker that did the work. Acceptance also requires `verifyEvidence`
 *      to pass against facts gathered independently from GitHub — the commit, branch head, PR head, changed
 *      files and CI conclusion. A worker cannot approve its own claim, and AX cannot accept a claim without
 *      checking the repository.
 *
 * Nothing here prints, stores or returns a credential. The GitHub inspector receives a token per call and
 * only ever puts repository facts into the result.
 */
import { createHash } from "node:crypto";
import { detectApprovals } from "./ax-mission-engine.mjs";

export const WORK_ORDER_MIGRATION = "0023_ax_work_orders";

export const WORK_ORDER_STATUSES = Object.freeze([
  "created", "needs_approval", "approved", "assigned", "acknowledged", "running",
  "submitted", "verified", "completed", "rejected", "blocked", "failed", "cancelled"
]);

export const WORK_ORDER_TRANSITIONS = Object.freeze({
  created: Object.freeze(["approved", "needs_approval", "cancelled"]),
  needs_approval: Object.freeze(["approved", "cancelled"]),
  approved: Object.freeze(["assigned", "cancelled"]),
  assigned: Object.freeze(["acknowledged", "blocked", "cancelled", "failed"]),
  acknowledged: Object.freeze(["running", "blocked", "failed", "cancelled"]),
  running: Object.freeze(["submitted", "failed", "blocked", "cancelled"]),
  submitted: Object.freeze(["verified", "rejected"]),
  verified: Object.freeze(["completed"]),
  rejected: Object.freeze(["assigned", "failed", "cancelled"]),
  blocked: Object.freeze(["assigned", "failed", "cancelled"]),
  completed: Object.freeze([]),
  failed: Object.freeze([]),
  cancelled: Object.freeze([])
});

export const WORK_ORDER_LIMITS = Object.freeze({
  objectiveMax: 2000,
  summaryMax: 1200,
  branchPrefix: "nexus/",
  maxAllowedPaths: 20
});

const COMMIT_SHA = /^[0-9a-f]{40}$/;
const PR_URL = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/;

function clean(value, max = 300) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function list(value) {
  return Array.isArray(value) ? value.filter((item) => item !== null && item !== undefined) : [];
}

/** Deterministic id so a resubmitted objective replays instead of creating a second work order. */
export function workOrderIdFor({ repo = "", objective = "", idempotencyKey = null } = {}) {
  const material = idempotencyKey ? String(idempotencyKey) : String(repo) + "\u0000" + clean(objective, WORK_ORDER_LIMITS.objectiveMax);
  return "wo_" + createHash("sha256").update(material).digest("hex").slice(0, 24);
}

/** `docs/**` matches any depth; `src/*.js` matches one segment; an exact path matches itself. */
export function pathAllowed(pathname, patterns = []) {
  const value = String(pathname || "").replace(/^\/+/, "");
  return list(patterns).some((pattern) => {
    const rule = String(pattern || "").replace(/^\/+/, "");
    if (!rule) return false;
    if (rule.endsWith("/**")) return value === rule.slice(0, -3) || value.startsWith(rule.slice(0, -2));
    if (rule.includes("*")) {
      const escaped = rule.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*");
      return new RegExp("^" + escaped + "$").test(value);
    }
    return value === rule;
  });
}

/**
 * Shape validation at the boundary. A refusal names the field so the worker can fix it, and nothing is
 * written until the claim is well formed.
 */
export function validateEvidence(evidence, record) {
  const errors = [];
  const value = evidence || {};
  if (!record) return { ok: false, code: "work_order_not_found", errors: ["record"] };
  if (clean(value.workOrderId) !== record.id) errors.push("workOrderId");
  if (record.missionId && clean(value.missionId) !== record.missionId) errors.push("missionId");
  if (clean(value.workerId) !== record.workerId) errors.push("workerId");
  if (clean(value.repo) !== record.repo) errors.push("repo");
  const branch = clean(value.branch, 200);
  if (!branch.startsWith(WORK_ORDER_LIMITS.branchPrefix)) errors.push("branch");
  if (!COMMIT_SHA.test(clean(value.commitSha, 40))) errors.push("commitSha");
  if (clean(value.baseBranch || record.baseBranch) !== record.baseBranch) errors.push("baseBranch");
  if (clean(value.summary).length < 20) errors.push("summary");
  if (value.prUrl != null) {
    const matched = PR_URL.exec(clean(value.prUrl, 300));
    if (!matched || matched[1] + "/" + matched[2] !== record.repo) errors.push("prUrl");
  }
  const tests = list(value.tests);
  if (tests.length === 0) errors.push("tests");
  for (const [index, item] of tests.entries()) {
    if (!clean(item?.command, 300)) errors.push("tests[" + index + "].command");
    if (!Number.isFinite(Number(item?.ran))) errors.push("tests[" + index + "].ran");
    if (!Number.isFinite(Number(item?.failed))) errors.push("tests[" + index + "].failed");
  }
  if (!value.checkpoint || !clean(value.checkpoint.at, 40)) errors.push("checkpoint.at");
  return { ok: errors.length === 0, code: errors.length ? "evidence_invalid" : null, errors: [...new Set(errors)] };
}

/**
 * Independent verification. `facts` come from `createGitHubInspector` (or a test double), never from the
 * worker's evidence, so a claim and its proof are two separate inputs.
 */
export function verifyEvidence({ record, evidence, facts = {} }) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail: clean(detail, 300) });
  const branch = clean(evidence?.branch, 200);
  const commitSha = clean(evidence?.commitSha, 40);

  add("branch_named", branch.startsWith(WORK_ORDER_LIMITS.branchPrefix), "branch " + (branch || "missing"));
  add("commit_exists", facts.commitExists === true && clean(facts.commitSha, 40) === commitSha, "repo commit " + (facts.commitSha || "unknown"));
  add("branch_head_matches", clean(facts.branchHeadSha, 40) === commitSha, "branch head " + (facts.branchHeadSha || "unknown"));
  add("repo_matches", facts.repo === record.repo, "repo " + (facts.repo || "unknown"));

  const changed = list(facts.changedPaths);
  const outside = changed.filter((pathname) => !pathAllowed(pathname, record.allowedPaths));
  add("changes_within_scope", changed.length > 0 && outside.length === 0, outside.length ? "outside scope: " + outside.slice(0, 5).join(", ") : changed.length + " changed path(s) in scope");

  const expectPr = Boolean(clean(evidence?.prUrl, 300));
  if (expectPr) {
    add("pr_exists", facts.prExists === true, "pull request " + (facts.prNumber || "unknown"));
    add("pr_head_matches", clean(facts.prHeadSha, 40) === commitSha, "pr head " + (facts.prHeadSha || "unknown"));
    add("pr_base_is_review_target", facts.prBase === record.baseBranch, "base " + (facts.prBase || "unknown"));
    add("pr_is_draft", facts.prDraft === true, "draft " + String(facts.prDraft));
  } else {
    add("pr_exists", false, "evidence returned no pull request url");
  }

  const tests = list(evidence?.tests);
  const realRuns = tests.filter((item) => Number(item?.ran) > 0);
  const cleanRuns = realRuns.filter((item) => Number(item?.failed) === 0);
  add("tests_actually_ran", realRuns.length > 0, realRuns.length + " command(s) executed tests");
  add("tests_passed", cleanRuns.length === realRuns.length && realRuns.length > 0, cleanRuns.length + "/" + realRuns.length + " clean");

  const ci = clean(facts.ciConclusion, 40) || "unknown";
  add("ci_independent", ["success", "neutral", "skipped"].includes(ci), "ci conclusion " + ci);

  add("no_production_change", facts.touchesProduction !== true, "production paths/base untouched");
  add("no_secret_in_diff", list(facts.secretFindings).length === 0, list(facts.secretFindings).length + " finding(s)");
  add("objective_stated", clean(evidence?.summary, WORK_ORDER_LIMITS.summaryMax).length >= 20, "summary present");

  const failed = checks.filter((check) => !check.ok);
  return {
    verified: failed.length === 0,
    rejectedBecause: failed.map((check) => check.name),
    checks
  };
}

export function createWorkOrderStore({ query, now = () => new Date().toISOString(), log = console } = {}) {
  if (typeof query !== "function") throw new Error("A work-order store needs a query function.");
  const eventId = () => "woe_" + Math.random().toString(36).slice(2, 12);
  const parse = (value, fallback) => {
    try { return JSON.parse(value); } catch { return fallback; }
  };
  const toRecord = (row) => {
    if (!row) return null;
    return {
      id: row.id,
      missionId: row.mission_id || null,
      project: row.project,
      objective: row.objective,
      repo: row.repo,
      baseBranch: row.base_branch,
      allowedPaths: parse(row.allowed_paths_json, []),
      permissions: parse(row.permissions_json, {}),
      dependencies: parse(row.dependencies_json, []),
      status: row.status,
      workerId: row.worker_id || null,
      leaseId: row.lease_id || null,
      evidence: parse(row.evidence_json, null),
      verification: parse(row.verification_json, null),
      checkpoint: parse(row.checkpoint_json, {}),
      idempotencyKey: row.idempotency_key,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at || null
    };
  };

  async function get(id) {
    const rows = await query("SELECT * FROM habitat_ax_work_orders WHERE id = ? LIMIT 1", [clean(id, 80)]);
    return toRecord(rows?.[0]);
  }

  async function event(id, type, actor, detail = {}) {
    await query(
      "INSERT INTO habitat_ax_work_order_events (id, work_order_id, type, actor, detail_json, at) VALUES (?, ?, ?, ?, ?, ?)",
      [eventId(), id, type, clean(actor, 120) || "unknown", JSON.stringify(detail), now()]
    );
  }

  async function move(record, status, actor, detail = {}) {
    const allowed = WORK_ORDER_TRANSITIONS[record.status] || [];
    if (!allowed.includes(status)) {
      return { ok: false, code: "invalid_transition", from: record.status, to: status };
    }
    const at = now();
    await query("UPDATE habitat_ax_work_orders SET status = ?, updated_at = ? WHERE id = ?", [status, at, record.id]);
    await event(record.id, "status:" + status, actor, detail);
    return { ok: true, status, at };
  }

  return Object.freeze({
    /**
     * Append one durable event. Used by the supervisor to record an escalation before it is
     * notified, so a failed notification cannot erase the fact that owner attention is required.
     * Callers own idempotency; `createWorkOrderSupervisor` checks history first.
     */
    async recordEvent(id, type, actor, detail = {}) {
      const record = await get(id);
      if (!record) return { ok: false, code: "work_order_not_found" };
      const eventType = clean(type, 80);
      if (!eventType) return { ok: false, code: "event_type_required" };
      await event(record.id, eventType, actor, detail);
      return { ok: true, workOrderId: record.id, type: eventType };
    },

    async verifySchema() {
      const names = ["habitat_ax_work_orders", "habitat_ax_work_order_events"];
      const rows = await query("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (?, ?)", names);
      const found = new Set((rows || []).map((row) => row.name));
      const missing = names.filter((name) => !found.has(name));
      return { ok: missing.length === 0, missing, migration: WORK_ORDER_MIGRATION };
    },

    /**
     * Persist the objective, scope, permissions and checkpoint before anyone is assigned. A consequential
     * objective is parked for the owner by the same detector the mission engine uses — one policy, not two.
     */
    async create(spec = {}, { by = "owner" } = {}) {
      const objective = clean(spec.objective, WORK_ORDER_LIMITS.objectiveMax);
      if (objective.length < 10) return { ok: false, code: "objective_required" };
      const repo = clean(spec.repo, 200);
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return { ok: false, code: "repo_invalid" };
      const baseBranch = clean(spec.baseBranch, 200);
      if (!baseBranch) return { ok: false, code: "base_branch_required" };
      if (["main", "master", "production", "release"].includes(baseBranch) && spec.allowProtectedBase !== true) {
        return { ok: false, code: "protected_base_refused", detail: "A work order may not target " + baseBranch + "." };
      }
      const allowedPaths = list(spec.allowedPaths).map((item) => clean(item, 200)).filter(Boolean).slice(0, WORK_ORDER_LIMITS.maxAllowedPaths);
      if (allowedPaths.length === 0) return { ok: false, code: "allowed_paths_required" };

      const idempotencyKey = clean(spec.idempotencyKey, 200) || null;
      const id = workOrderIdFor({ repo, objective, idempotencyKey });
      const existing = await get(id);
      if (existing) return { ok: true, replayed: true, workOrder: existing };

      const approvals = detectApprovals({ text: objective + " " + list(spec.dependencies).join(" ") });
      const status = approvals.length ? "needs_approval" : "approved";
      const at = now();
      const checkpoint = {
        at,
        phase: "created",
        // The mission task this order advances, so a verified completion can be projected back without a
        // second lookup table.
        missionTaskId: clean(spec.missionTaskId, 40) || null,
        resume: "GET /ax/v1/work-orders/" + id,
        note: "Re-read the work order to resume; the checkpoint is the durable record, not a transcript."
      };
      await query(
        "INSERT INTO habitat_ax_work_orders (id, mission_id, project, objective, repo, base_branch, allowed_paths_json, permissions_json, dependencies_json, status, worker_id, lease_id, evidence_json, verification_json, checkpoint_json, idempotency_key, created_at, updated_at, completed_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?, NULL)",
        [id, clean(spec.missionId, 80) || null, clean(spec.project, 80) || "habitat", objective, repo, baseBranch,
          JSON.stringify(allowedPaths), JSON.stringify(spec.permissions || { read: true, write: true, openPullRequest: true, merge: false, deploy: false }),
          JSON.stringify(list(spec.dependencies)), status, JSON.stringify(checkpoint), idempotencyKey || id, at, at]
      );
      await event(id, "created", by, { status, approvals });
      if (approvals.length) await event(id, "approval_required", "habitat", { approvals });
      const record = await get(id);
      return { ok: true, replayed: false, workOrder: record, approvals };
    },

    /** Owner decision. The approval is bound to this exact work order, so it cannot authorise another. */
    async approve({ id, by = "owner", reason = null } = {}) {
      const record = await get(id);
      if (!record) return { ok: false, code: "work_order_not_found" };
      if (record.status !== "needs_approval") return { ok: false, code: "not_awaiting_approval", status: record.status };
      const at = now();
      await query("UPDATE habitat_ax_work_orders SET status = 'approved', updated_at = ? WHERE id = ?", [at, record.id]);
      await event(record.id, "approved", by, { reason: clean(reason, 300) });
      return { ok: true, workOrder: await get(record.id) };
    },

    async assign({ id, workerId, leaseId = null, by = "habitat", recovery = null } = {}) {
      const record = await get(id);
      if (!record) return { ok: false, code: "work_order_not_found" };
      const worker = clean(workerId, 120);
      if (!worker) return { ok: false, code: "worker_required" };
      if (record.workerId && record.workerId !== worker) return { ok: false, code: "already_assigned", workerId: record.workerId };
      if (["completed", "cancelled", "failed"].includes(record.status)) return { ok: false, code: "work_order_terminal", status: record.status };
      // Assignment is an authorisation step: an unapproved or blocked order must not acquire a worker.
      const assignable = ["approved", "assigned", "acknowledged", "running", "rejected", "blocked"];
      if (!assignable.includes(record.status)) return { ok: false, code: "invalid_transition", from: record.status, to: "assigned" };
      const at = now();
      // Rework goes back to `assigned`, so the worker has to acknowledge the resubmission again.
      const status = ["assigned", "acknowledged", "running"].includes(record.status) ? record.status : "assigned";
      await query(
        "UPDATE habitat_ax_work_orders SET worker_id = ?, lease_id = ?, status = ?, updated_at = ?, checkpoint_json = ? WHERE id = ?",
        [worker, clean(leaseId, 120) || null, status, at,
          JSON.stringify({ ...record.checkpoint, phase: status, workerId: worker, at, ...(recovery ? { recoveries: Number(recovery) } : {}) }), record.id]
      );
      await event(record.id, "assigned", by, { workerId: worker, leaseId: clean(leaseId, 120) || null });
      return { ok: true, workOrder: await get(record.id) };
    },

    /** The worker confirms it has the task; only the assigned worker may do this. */
    async acknowledge({ id, workerId } = {}) {
      const record = await get(id);
      if (!record) return { ok: false, code: "work_order_not_found" };
      if (record.workerId !== clean(workerId, 120)) return { ok: false, code: "not_assigned_to_worker" };
      if (["acknowledged", "running", "submitted", "verified", "completed"].includes(record.status)) {
        return { ok: true, replay: true, workOrder: record };
      }
      const moved = await move(record, "acknowledged", record.workerId);
      if (!moved.ok) return moved;
      return { ok: true, workOrder: await get(record.id) };
    },

    async start({ id, workerId } = {}) {
      const record = await get(id);
      if (!record) return { ok: false, code: "work_order_not_found" };
      if (record.workerId !== clean(workerId, 120)) return { ok: false, code: "not_assigned_to_worker" };
      if (record.status === "running") return { ok: true, replay: true, workOrder: record };
      const moved = await move(record, "running", record.workerId);
      if (!moved.ok) return moved;
      return { ok: true, workOrder: await get(record.id) };
    },

    /** Evidence is validated before it is stored; a malformed claim never becomes durable history. */
    async submit({ id, workerId, evidence } = {}) {
      const record = await get(id);
      if (!record) return { ok: false, code: "work_order_not_found" };
      if (record.workerId !== clean(workerId, 120)) return { ok: false, code: "not_assigned_to_worker" };
      const validated = validateEvidence(evidence, record);
      if (!validated.ok) return { ok: false, code: validated.code, errors: validated.errors };
      // Only a resubmission of the same commit that is already awaiting verification is a replay. Rework
      // after a rejection must move the order back to `submitted`, not silently stay in `running`.
      if (record.evidence && clean(record.evidence.commitSha, 40) === clean(evidence.commitSha, 40) &&
        ["submitted", "verified", "completed"].includes(record.status)) {
        return { ok: true, replay: true, workOrder: record };
      }
      const at = now();
      await query("UPDATE habitat_ax_work_orders SET evidence_json = ?, status = 'submitted', updated_at = ?, checkpoint_json = ? WHERE id = ?",
        [JSON.stringify(evidence), at, JSON.stringify({ ...record.checkpoint, phase: "submitted", at, commitSha: evidence.commitSha }), record.id]);
      await event(record.id, "evidence_submitted", record.workerId, { commitSha: evidence.commitSha, branch: evidence.branch, prUrl: evidence.prUrl || null });
      return { ok: true, workOrder: await get(record.id) };
    },

    /**
     * The verification record. `verifiedBy` must differ from the worker — self-approval is refused here, not
     * by convention. A rejection is durable and sends the work order back for rework.
     */
    async recordVerification({ id, verdict, checks = [], verifiedBy = "ax", facts = null } = {}) {
      const record = await get(id);
      if (!record) return { ok: false, code: "work_order_not_found" };
      if (!record.evidence) return { ok: false, code: "evidence_missing" };
      if (record.status !== "submitted") return { ok: false, code: "not_awaiting_verification", status: record.status };
      if (clean(verifiedBy, 120) === record.workerId) return { ok: false, code: "self_approval_refused" };
      const passed = verdict === "verified";
      if (passed && !(Array.isArray(checks) && checks.length > 0 && checks.every((check) => check.ok === true))) {
        return { ok: false, code: "verification_evidence_incomplete" };
      }
      const at = now();
      const verification = { verdict: passed ? "verified" : "rejected", verifiedBy: clean(verifiedBy, 120), at, checks, facts };
      await query("UPDATE habitat_ax_work_orders SET verification_json = ?, status = ?, updated_at = ? WHERE id = ?",
        [JSON.stringify(verification), passed ? "verified" : "rejected", at, record.id]);
      await event(record.id, passed ? "verified" : "rejected", verification.verifiedBy, { checks: checks.length });
      return { ok: true, workOrder: await get(record.id) };
    },

    async complete({ id, by = "habitat" } = {}) {
      const record = await get(id);
      if (!record) return { ok: false, code: "work_order_not_found" };
      if (record.status === "completed") return { ok: true, replay: true, workOrder: record };
      if (record.status !== "verified") return { ok: false, code: "not_verified", status: record.status };
      const at = now();
      await query("UPDATE habitat_ax_work_orders SET status = 'completed', updated_at = ?, completed_at = ?, checkpoint_json = ? WHERE id = ?",
        [at, at, JSON.stringify({ ...record.checkpoint, phase: "completed", at }), record.id]);
      await event(record.id, "completed", by, { commitSha: record.evidence?.commitSha || null, prUrl: record.evidence?.prUrl || null });
      return { ok: true, workOrder: await get(record.id) };
    },

    async fail({ id, code = "failed", detail = null, actor = "ax" } = {}) {
      const record = await get(id);
      if (!record) return { ok: false, code: "work_order_not_found" };
      if (["completed", "cancelled"].includes(record.status)) return { ok: false, code: "work_order_terminal", status: record.status };
      const at = now();
      await query("UPDATE habitat_ax_work_orders SET status = 'failed', updated_at = ? WHERE id = ?", [at, record.id]);
      await event(record.id, "failed", actor, { code: clean(code, 80), detail: clean(detail, 300) });
      return { ok: true, workOrder: await get(record.id) };
    },

    async list({ status = null, limit = 50 } = {}) {
      const take = Math.min(200, Math.max(1, Number(limit) || 50));
      const rows = status
        ? await query("SELECT * FROM habitat_ax_work_orders WHERE status = ? ORDER BY updated_at DESC LIMIT ?", [status, take])
        : await query("SELECT * FROM habitat_ax_work_orders ORDER BY updated_at DESC LIMIT ?", [take]);
      return (rows || []).map(toRecord);
    },

    async get(id) { return get(id); },

    async history(id) {
      const rows = await query("SELECT * FROM habitat_ax_work_order_events WHERE work_order_id = ? ORDER BY at ASC", [clean(id, 80)]);
      return (rows || []).map((row) => ({ id: row.id, type: row.type, actor: row.actor, detail: parse(row.detail_json, {}), at: row.at }));
    }
  });
}

const SECRETISH = [
  /ghp_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /xox[baprs]-[A-Za-z0-9-]{10,}/
];

/**
 * Read-only GitHub facts. The caller supplies the token; nothing is cached, logged or returned from it.
 * Every request is a GET, so an inspector can never change a repository.
 */
export function createGitHubInspector({ repo, token, fetchImpl = fetch, apiBase = "https://api.github.com" } = {}) {
  if (!repo || !/^[^/]+\/[^/]+$/.test(repo)) throw new Error("An inspector needs owner/repo.");
  if (!String(token || "").trim()) throw new Error("An inspector needs a token.");
  const headers = {
    Authorization: "Bearer " + token,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28"
  };
  const getJson = async (path) => {
    const response = await fetchImpl(apiBase + path, { method: "GET", headers });
    if (!response.ok) return { ok: false, status: response.status, body: null };
    return { ok: true, status: response.status, body: await response.json() };
  };
  const prNumber = (url) => {
    const matched = PR_URL.exec(String(url || ""));
    return matched && matched[1] + "/" + matched[2] === repo ? Number(matched[3]) : null;
  };

  return Object.freeze({
    repo,
    /**
     * Gather the facts independent of the worker's claim. A missing commit is a fact, not an error: it is
     * exactly what makes a fabricated claim fail verification.
     */
    async inspect({ branch, commitSha, prUrl = null, baseBranch }) {
      const facts = {
        repo,
        commitSha: null,
        commitExists: false,
        branchHeadSha: null,
        prExists: false,
        prNumber: null,
        prHeadSha: null,
        prBase: null,
        prDraft: null,
        changedPaths: [],
        ciConclusion: "unknown",
        touchesProduction: String(baseBranch || "") !== "" && ["main", "master", "production"].includes(baseBranch),
        secretFindings: [],
        inspectedAt: new Date().toISOString()
      };

      const commit = await getJson("/repos/" + repo + "/commits/" + encodeURIComponent(commitSha));
      if (commit.ok && commit.body?.sha) {
        facts.commitExists = true;
        facts.commitSha = commit.body.sha;
        facts.changedPaths = (commit.body.files || []).map((file) => file.filename);
        for (const file of commit.body.files || []) {
          const patch = String(file.patch || "");
          for (const pattern of SECRETISH) if (pattern.test(patch)) facts.secretFindings.push(file.filename);
        }
        for (const pathname of facts.changedPaths) {
          if (/(^|\/)(render\.ya?ml|\.env|\.dev\.vars)$/.test(pathname) || pathname.startsWith("deploy/production")) {
            facts.touchesProduction = true;
          }
        }
      }

      const ref = await getJson("/repos/" + repo + "/git/ref/heads/" + encodeURIComponent(branch));
      if (ref.ok && ref.body?.object?.sha) facts.branchHeadSha = ref.body.object.sha;

      const number = prNumber(prUrl);
      if (number) {
        const pr = await getJson("/repos/" + repo + "/pulls/" + number);
        if (pr.ok && pr.body?.number) {
          facts.prExists = true;
          facts.prNumber = pr.body.number;
          facts.prHeadSha = pr.body.head?.sha || null;
          facts.prBase = pr.body.base?.ref || null;
          facts.prDraft = pr.body.draft === true;
        }
      }

      if (facts.commitExists) {
        const checks = await getJson("/repos/" + repo + "/commits/" + encodeURIComponent(commitSha) + "/check-runs?per_page=100");
        if (checks.ok) {
          const runs = checks.body?.check_runs || [];
          if (runs.length === 0) facts.ciConclusion = "none";
          else if (runs.some((run) => run.status !== "completed")) facts.ciConclusion = "pending";
          else if (runs.every((run) => ["success", "neutral", "skipped"].includes(run.conclusion))) facts.ciConclusion = "success";
          else facts.ciConclusion = "failure";
          facts.checkRuns = runs.map((run) => ({ name: run.name, status: run.status, conclusion: run.conclusion }));
        }
      }
      return facts;
    }
  });
}
