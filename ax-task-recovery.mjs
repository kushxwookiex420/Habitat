/**
 * Dedicated task recovery.
 *
 * One exact blocked `ci.status` delivery may move to `completed` only through this module. It is
 * deliberately separate from the claim and completion paths: it never calls claimTask,
 * claimNextTask, claimExpectedTask, completeTask or the legacy `/claim` route, never creates a
 * lease, never increments attempts, and never requeues.
 *
 * Authorization is a durable owner approval row plus a fresh owner attestation on every call. An
 * empty mission approvals array is never authorization; mission approvals are not consulted here.
 *
 * Concurrency is built from two database facts, not from a multi-statement transaction:
 *   1. `delivery_id` is unique in the recovery ledger, so one delivery has one recovery.
 *   2. the task update is a compare-and-set on `state = 'blocked' AND attempts = 1`.
 * A crash between the two leaves an explicit `pending` row. The replay path reads the task and
 * reconciles: a completed task carrying this approval id becomes `applied`; a still-blocked task
 * may retry the same approval; anything else refuses. No outcome is guessed.
 *
 * Mission advancement is intentionally not performed. Recovery success and mission completion are
 * different decisions. The owner must advance the mission through its own authorized path.
 */

import { randomBytes } from "node:crypto";

export const RECOVERY_TASK_ID = "tsk_54cdfeb5-3bba-4f9a-ac52-0f971578c810";
export const RECOVERY_MISSION_ID = "msn_18f69f41d544628896237746";
export const RECOVERY_COMMIT_SHA = "2b032217b2ee876413ba904813112746567339a8";
export const RECOVERY_TASK_KIND = "ci.status";
export const RECOVERY_DIRECTIVE = "/habitat-task ci.status " + RECOVERY_COMMIT_SHA;
export const RECOVERY_APPROVAL_TTL_MS = 15 * 60_000;
// A pending row left by a crash may be retried only after this window. Before it, a second caller
// is refused: pending is not an invitation to execute.
export const RECOVERY_PENDING_STALE_MS = 5 * 60_000;
export const RECOVERY_ALLOWED_MISSION_STATES = Object.freeze(["planned", "approved", "running"]);
// This task's run set: both workflows ran for the pinned commit and both are allowlisted.
// build.yml is optional; if present it is also checked by the verifier.
export const RECOVERY_REQUIRED_WORKFLOWS = Object.freeze([
  ".github/workflows/ax-pr-checks.yml",
  ".github/workflows/test_runner.yml"
]);
export const RECOVERY_ALLOWED_WORKFLOWS = Object.freeze([
  ...RECOVERY_REQUIRED_WORKFLOWS,
  ".github/workflows/build.yml"
]);
export const RECOVERY_ACTIVE_STATES = Object.freeze(["prepared", "queued", "acknowledged", "dispatched", "running", "blocked"]);

export function approveStatement({ taskId, missionId, commit }) {
  return ["task-recovery:v1:approve", String(taskId), String(missionId), String(commit).toLowerCase()].join(":");
}

export function applyStatement({ taskId, missionId, commit, approvalId }) {
  return ["task-recovery:v1:apply", String(taskId), String(missionId), String(commit).toLowerCase(), String(approvalId)].join(":");
}

export function attestationFields({ operation, taskId, missionId, commit, statement }) {
  return {
    operation: "tasks.recovery." + operation,
    project: "habitat",
    key: String(taskId),
    kind: "task-recovery",
    statement: String(statement),
    tags: [String(missionId), String(commit).toLowerCase()],
    confidence: null
  };
}

function refuse(code, extra = {}) {
  return { ok: false, code, ...extra };
}

/**
 * Verify a fresh owner attestation and consume its nonce in a shared store.
 * Signature replay is checked by the durable row, not by process memory, so two instances cannot
 * both accept the same attestation.
 */
export async function verifyRecoveryAttestation({ ownerVerifier, nonceStore, attestation, fields, ttlMs = RECOVERY_APPROVAL_TTL_MS } = {}) {
  if (!ownerVerifier || typeof ownerVerifier.verify !== "function") return refuse("owner_attestation_unavailable");
  if (!nonceStore || typeof nonceStore.useNonce !== "function") return refuse("owner_attestation_replay_unavailable");
  const verified = ownerVerifier.verify(fields, attestation, { consumeReplay: false });
  if (!verified.ok) return refuse(verified.code || "owner_attestation_invalid");
  const issuedMs = Date.parse(String(attestation?.issuedAt || ""));
  if (!Number.isFinite(issuedMs)) return refuse("owner_attestation_invalid_time");
  const expiresAt = new Date(issuedMs + Number(ttlMs)).toISOString();
  let consumed;
  try {
    consumed = await nonceStore.useNonce("owner:" + String(verified.keyId || attestation?.keyId || "owner-1"), String(attestation?.nonce || ""), expiresAt);
  } catch {
    // A database failure is not a replay and not a successful consume. Fail closed as unavailable.
    return refuse("owner_attestation_replay_unavailable");
  }
  if (!consumed?.ok) {
    // The shared nonce store reports `nonce_replayed`; normalize it so every caller sees the
    // owner-attestation vocabulary and the route maps it to 403, not a 503 wiring error.
    const code = String(consumed?.code || "");
    return refuse(code === "nonce_replayed" ? "owner_attestation_replayed" : (code || "owner_attestation_replayed"));
  }
  return { ok: true, keyId: verified.keyId || attestation?.keyId || null, nonce: String(attestation?.nonce || "") };
}

export function parseMission(record) {
  if (!record) return null;
  let plan = null;
  try { plan = typeof record.record_json === "string" ? JSON.parse(record.record_json) : record.record_json; } catch { plan = null; }
  if (!plan || typeof plan !== "object") return null;
  return {
    id: String(record.id || ""),
    status: String(record.status || ""),
    tasks: Array.isArray(plan.tasks) ? plan.tasks : null
  };
}

/**
 * Every precondition that does not depend on CI. Approval and application both use it, so an
 * approval can never be issued for a task that could not be recovered.
 */
export function checkPreconditions({ task, mission, activeDeliveries, taskId = RECOVERY_TASK_ID, missionId = RECOVERY_MISSION_ID, commit = RECOVERY_COMMIT_SHA, nowMs = Date.now() }) {
  const sha = String(commit || "").toLowerCase();
  if (taskId !== RECOVERY_TASK_ID) return refuse("recovery_task_not_pinned");
  if (missionId !== RECOVERY_MISSION_ID) return refuse("recovery_mission_not_pinned");
  if (sha !== RECOVERY_COMMIT_SHA) return refuse("recovery_commit_not_pinned");
  if (!task || typeof task !== "object") return refuse("recovery_task_missing");
  if (String(task.delivery_id || "") !== RECOVERY_TASK_ID) return refuse("recovery_task_identity_mismatch");
  if (String(task.kind || "") !== RECOVERY_TASK_KIND) return refuse("recovery_kind_mismatch");
  if (String(task.directive || "") !== RECOVERY_DIRECTIVE) return refuse("recovery_directive_mismatch");
  if (String(task.mission_id || "") !== RECOVERY_MISSION_ID) return refuse("recovery_task_mission_mismatch");
  if (String(task.state || "") !== "blocked") return refuse("recovery_task_not_blocked", { state: task.state ?? null });
  if (Number(task.attempts) !== 1) return refuse("recovery_attempts_unexpected", { attempts: task.attempts ?? null });
  if (task.lease_expires_at && Date.parse(String(task.lease_expires_at)) > nowMs) {
    return refuse("recovery_lease_active", { leaseOwner: task.lease_owner ?? null, leaseExpiresAt: task.lease_expires_at });
  }
  if (!mission || typeof mission !== "object") return refuse("recovery_mission_missing");
  if (String(mission.id || "") !== RECOVERY_MISSION_ID) return refuse("recovery_mission_identity_mismatch");
  if (!RECOVERY_ALLOWED_MISSION_STATES.includes(String(mission.status || ""))) {
    return refuse("recovery_mission_state_not_allowed", { status: mission.status ?? null });
  }
  const plan = Array.isArray(mission.tasks) ? mission.tasks : null;
  if (!plan) return refuse("recovery_mission_plan_missing");
  if (plan.length !== 1) return refuse("recovery_mission_plan_count_invalid", { count: plan.length });
  const planned = plan[0];
  if (!planned || String(planned.id || "") !== "delivery") return refuse("recovery_mission_plan_not_delivery");
  if (planned.external !== true) return refuse("recovery_mission_plan_not_external");
  if (String(planned.status || "") === "completed") return refuse("recovery_mission_plan_already_completed");
  const others = (Array.isArray(activeDeliveries) ? activeDeliveries : [])
    .filter((row) => String(row?.delivery_id || "") !== RECOVERY_TASK_ID)
    .filter((row) => RECOVERY_ACTIVE_STATES.includes(String(row?.state || "")));
  if (others.length) return refuse("recovery_other_active_work", { tasks: others.map((row) => String(row.delivery_id || "")) });
  return { ok: true, commit: sha };
}

/**
 * Strict snapshot: recovery refuses unless the verifier named real, successful runs for this exact
 * commit. An empty array is not evidence, and a missing required workflow is not a pass.
 */
export function strictSnapshot(evidence, commit = RECOVERY_COMMIT_SHA) {
  const runs = Array.isArray(evidence?.runs) ? evidence.runs : [];
  if (runs.length === 0) return refuse("ci_evidence_empty");
  const ids = new Set();
  const paths = new Set();
  const clean = [];
  for (const run of runs) {
    const id = String(run?.id ?? "").trim();
    const path = String(run?.path || "");
    const headSha = String(run?.headSha || "").toLowerCase();
    if (!id) return refuse("ci_run_identity_missing");
    if (!RECOVERY_ALLOWED_WORKFLOWS.includes(path)) return refuse("ci_workflow_not_allowed");
    if (headSha !== String(commit).toLowerCase()) return refuse("ci_run_commit_mismatch");
    if (String(run?.status || "") !== "completed") return refuse("ci_run_not_terminal");
    if (String(run?.conclusion || "") !== "success") return refuse("ci_run_not_successful");
    if (!run?.updatedAt || !Number.isFinite(Date.parse(String(run.updatedAt)))) return refuse("ci_run_time_missing");
    if (ids.has(id) || paths.has(path)) return refuse("ci_run_duplicate");
    ids.add(id);
    paths.add(path);
    clean.push({ id, path, name: run?.name ?? null, headSha, status: "completed", conclusion: "success", updatedAt: String(run.updatedAt) });
  }
  const missing = RECOVERY_REQUIRED_WORKFLOWS.filter((path) => !paths.has(path));
  if (missing.length) return refuse("ci_evidence_incomplete", { missing });
  clean.sort((a, b) => a.path.localeCompare(b.path));
  return { ok: true, runs: clean, canonical: JSON.stringify(clean) };
}

function recoveryMarker(value) {
  if (!value) return null;
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    return parsed?.recovery && typeof parsed.recovery === "object" ? parsed.recovery : null;
  } catch { return null; }
}

/**
 * @param storage  durable data access (see d1-task-recovery-repository.mjs)
 * @param ciVerifier  existing server-side CI verifier
 * @param now      milliseconds clock
 */
export function createTaskRecoveryService({ storage, ciVerifier, now = () => Date.now(), approvalTtlMs = RECOVERY_APPROVAL_TTL_MS } = {}) {
  if (!storage) throw new Error("task recovery needs storage");
  if (typeof ciVerifier !== "function") throw new Error("task recovery needs the server-side CI verifier");

  const iso = (ms) => new Date(ms).toISOString();

  async function load(taskId) {
    const task = await storage.getTask(taskId);
    const mission = await storage.getMission(RECOVERY_MISSION_ID);
    const active = await storage.listActiveDeliveries();
    return { task, mission: parseMission(mission), active };
  }

  async function approve({ taskId = RECOVERY_TASK_ID, missionId = RECOVERY_MISSION_ID, commit = RECOVERY_COMMIT_SHA, keyId, nonce, clientId = null } = {}) {
    if (!keyId || !nonce) return refuse("recovery_approval_identity_required");
    const state = await load(taskId);
    const check = checkPreconditions({ ...state, taskId, missionId, commit, nowMs: now() });
    if (!check.ok) return check;
    const existing = await storage.getRecovery(RECOVERY_TASK_ID);
    if (existing && String(existing.status) === "applied") {
      return { ok: true, replay: true, approvalId: existing.approval_id, status: existing.status, commit: existing.commit_sha, appliedAt: existing.applied_at };
    }
    // `failed` is terminal for its approval, not for the delivery. A new owner approval may replace
    // it; approved and pending rows may not be overwritten.
    const expiredApproval = existing && String(existing.status) === "approved" &&
      Date.parse(String(existing.approval_expires_at || "")) <= now();
    if (existing && String(existing.status) !== "failed" && !expiredApproval) {
      return refuse("recovery_already_approved", { approvalId: existing.approval_id, status: existing.status });
    }
    const at = now();
    const approval = {
      delivery_id: RECOVERY_TASK_ID,
      approval_id: "rcv_" + randomBytes(9).toString("hex"),
      mission_id: RECOVERY_MISSION_ID,
      commit_sha: check.commit,
      task_kind: RECOVERY_TASK_KIND,
      directive: RECOVERY_DIRECTIVE,
      status: "approved",
      approval_statement: approveStatement({ taskId, missionId, commit }),
      approved_key_id: String(keyId),
      approved_nonce: String(nonce),
      approved_at: iso(at),
      approval_expires_at: iso(at + approvalTtlMs),
      requested_by_client_id: clientId ? String(clientId) : null,
      created_at: iso(at),
      updated_at: iso(at)
    };
    const replaceable = existing && (String(existing.status) === "failed" || expiredApproval);
    const inserted = replaceable
      ? await storage.replaceStale(approval, iso(now()))
      : await storage.insertApproval(approval);
    if (!inserted.ok) return refuse(inserted.code || "recovery_approval_not_recorded");
    return {
      ok: true,
      approvalId: approval.approval_id,
      missionId: approval.mission_id,
      commit: approval.commit_sha,
      expiresAt: approval.approval_expires_at,
      status: "approved",
      missionAdvanced: false
    };
  }

  async function apply({ taskId = RECOVERY_TASK_ID, missionId = RECOVERY_MISSION_ID, commit = RECOVERY_COMMIT_SHA, approvalId, keyId, nonce, clientId = null } = {}) {
    if (!approvalId) return refuse("recovery_approval_id_required");
    if (!keyId || !nonce) return refuse("recovery_approval_identity_required");
    const row = await storage.getRecovery(RECOVERY_TASK_ID);
    if (!row) return refuse("recovery_approval_missing");
    if (String(row.approval_id) !== String(approvalId)) return refuse("recovery_approval_mismatch");
    if (String(row.commit_sha) !== String(commit || "").toLowerCase()) return refuse("recovery_commit_mismatch");
    if (String(row.approval_statement) !== approveStatement({ taskId, missionId, commit })) {
      return refuse("recovery_approval_statement_mismatch");
    }
    // Identity comes before any applied detail. A different owner key must not read the stored result.
    const boundKey = String(row.applied_key_id || row.approved_key_id || "");
    if (boundKey && boundKey !== String(keyId)) return refuse("recovery_approval_key_mismatch");
    if (String(row.status) === "applied") {
      return {
        ok: true,
        replay: true,
        status: "applied",
        approvalId: row.approval_id,
        taskId: row.delivery_id,
        missionId: row.mission_id,
        commit: row.commit_sha,
        evidence: row.ci_evidence_json ? safeJson(row.ci_evidence_json) : null,
        appliedAt: row.applied_at,
        attemptsChanged: 0,
        leaseChanged: false,
        requeued: false,
        missionAdvanced: false
      };
    }
    if (String(row.status) === "failed") return refuse(row.failure_code || "recovery_failed", { approvalId: row.approval_id });
    if (String(row.status) === "pending") return reconcilePending({ row, taskId, missionId, commit, approvalId, keyId, nonce, clientId });
    if (String(row.approval_expires_at) && Date.parse(row.approval_expires_at) <= now()) return refuse("recovery_approval_expired");

    const pre = await load(taskId);
    const check = checkPreconditions({ ...pre, taskId, missionId, commit, nowMs: now() });
    if (!check.ok) return check;

    const claimed = await storage.claimExecution({ deliveryId: row.delivery_id, clientId, keyId, nonce, at: iso(now()) });
    if (!claimed.ok) {
      const current = await storage.getRecovery(row.delivery_id);
      if (current && String(current.status) === "applied") return { ok: true, replay: true, status: "applied", approvalId: current.approval_id, appliedAt: current.applied_at, missionAdvanced: false };
      return refuse(claimed.code || "recovery_already_in_progress", { approvalId: row.approval_id });
    }
    return execute({ row, keyId, nonce, clientId });
  }

  async function reconcilePending({ row, keyId, nonce, clientId }) {
    const task = await storage.getTask(RECOVERY_TASK_ID);
    const marker = recoveryMarker(task?.evidence);
    if (String(task?.state) === "completed" && marker && String(marker.approvalId) === String(row.approval_id)) {
      // The task marker is the durable proof. A crash after the task CAS leaves the ledger row
      // pending with no CI column, so reconciliation must take the evidence from the task, not
      // from the empty ledger column.
      const markerEvidence = typeof task?.evidence === "string" ? task.evidence : JSON.stringify(marker);
      const finalized = await storage.finalize({ deliveryId: row.delivery_id, evidenceJson: markerEvidence, at: iso(now()) });
      if (!finalized.ok) return refuse(finalized.code || "recovery_ledger_update_failed");
      return {
        ok: true,
        replay: true,
        status: "applied",
        approvalId: row.approval_id,
        taskId: row.delivery_id,
        missionId: row.mission_id,
        commit: row.commit_sha,
        evidence: safeJson(markerEvidence),
        attemptsChanged: 0,
        leaseChanged: false,
        requeued: false,
        missionAdvanced: false
      };
    }
    if (String(task?.state) !== "blocked") {
      await storage.fail({ deliveryId: row.delivery_id, code: "recovery_state_changed_during_pending", at: iso(now()) });
      return refuse("recovery_state_changed", { state: task?.state ?? null });
    }
    // Expiry applies on every path, including a crash-left pending row.
    if (String(row.approval_expires_at) && Date.parse(row.approval_expires_at) <= now()) {
      await storage.fail({ deliveryId: row.delivery_id, code: "recovery_approval_expired", at: iso(now()) });
      return refuse("recovery_approval_expired");
    }
    // Pending is a fence, not an invitation. A live pending row refuses; only a stale one, left by
    // a crash, may be retried, and only through the same durable approval.
    const pendingAt = Date.parse(String(row.updated_at || row.approved_at || ""));
    if (Number.isFinite(pendingAt) && now() - pendingAt < RECOVERY_PENDING_STALE_MS) {
      return refuse("recovery_in_progress", { approvalId: row.approval_id });
    }
    return execute({ row, keyId, nonce, clientId });
  }

  async function execute({ row, keyId, nonce, clientId }) {
    const pre = await load(RECOVERY_TASK_ID);
    const check = checkPreconditions({ ...pre, nowMs: now() });
    if (!check.ok) {
      await storage.release({ deliveryId: row.delivery_id, code: check.code, at: iso(now()) });
      return check;
    }
    // Policy: the second verifier response is the authoritative snapshot. It is fetched immediately
    // before the compare-and-set and must match the first call. A run that appears after the second
    // snapshot is outside this recovery decision; it cannot retroactively authorize anything, and a
    // later failure is a separate incident. The exact run ids and conclusions are stored, so the
    // decision is auditable against that snapshot.
    let first;
    try { first = await ciVerifier({ commit: RECOVERY_COMMIT_SHA, captureRuns: true }); } catch { first = { ok: false, code: "ci_verifier_unavailable" }; }
    if (!first?.ok) {
      await storage.release({ deliveryId: row.delivery_id, code: first?.code || "ci_verification_failed", at: iso(now()) });
      return refuse(first?.code || "ci_verification_failed");
    }
    let second;
    try { second = await ciVerifier({ commit: RECOVERY_COMMIT_SHA, captureRuns: true }); } catch { second = { ok: false, code: "ci_verifier_unavailable" }; }
    if (!second?.ok) {
      await storage.release({ deliveryId: row.delivery_id, code: second?.code || "ci_verification_failed", at: iso(now()) });
      return refuse(second?.code || "ci_verification_failed");
    }
    const strictFirst = strictSnapshot(first.evidence);
    if (!strictFirst.ok) {
      await storage.release({ deliveryId: row.delivery_id, code: strictFirst.code, at: iso(now()) });
      return refuse(strictFirst.code);
    }
    const strictSecond = strictSnapshot(second.evidence);
    if (!strictSecond.ok) {
      await storage.release({ deliveryId: row.delivery_id, code: strictSecond.code, at: iso(now()) });
      return refuse(strictSecond.code);
    }
    if (strictFirst.canonical !== strictSecond.canonical) {
      await storage.release({ deliveryId: row.delivery_id, code: "ci_snapshot_changed", at: iso(now()) });
      return refuse("ci_snapshot_changed");
    }
    const evidence = {
      source: "task-recovery",
      // Keep whatever was on the task before this recovery. This task was null, but another writer's
      // proof must never be silently destroyed by a recovery.
      priorEvidence: pre.task?.evidence ?? null,
      // The exact runs stay with the task, so a crash before the ledger update still leaves the
      // durable proof that reconciliation can copy into the ledger.
      runs: strictSecond.runs,
      recovery: {
        approvalId: row.approval_id,
        taskId: RECOVERY_TASK_ID,
        missionId: RECOVERY_MISSION_ID,
        commit: RECOVERY_COMMIT_SHA,
        approvedBy: String(keyId),
        runIds: strictSecond.runs.map((run) => run.id),
        verifiedAt: second.evidence?.verifiedAt || iso(now()),
        workflow: second.evidence?.workflow || null,
        conclusion: second.evidence?.conclusion || null
      }
    };
    const updated = await storage.completeTask({ deliveryId: RECOVERY_TASK_ID, commit: RECOVERY_COMMIT_SHA, evidenceJson: JSON.stringify(evidence), at: iso(now()) });
    if (!updated.ok) {
      if (updated.code === "cas_zero_rows") {
        const current = await storage.getTask(RECOVERY_TASK_ID);
        const marker = recoveryMarker(current?.evidence);
        if (String(current?.state) === "completed" && marker && String(marker.approvalId) === String(row.approval_id)) {
          const reconciled = typeof current.evidence === "string" ? current.evidence : JSON.stringify(evidence);
          const finalized = await storage.finalize({ deliveryId: row.delivery_id, evidenceJson: reconciled, at: iso(now()) });
          if (!finalized.ok) {
            return refuse(finalized.code || "recovery_ledger_update_failed", { taskChanged: true, approvalId: row.approval_id });
          }
          return { ok: true, replay: true, status: "applied", approvalId: row.approval_id, taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, evidence: safeJson(reconciled), attemptsChanged: 0, leaseChanged: false, requeued: false, missionAdvanced: false };
        }
        await storage.release({ deliveryId: row.delivery_id, code: "recovery_cas_zero_rows", at: iso(now()) });
        return refuse("recovery_cas_zero_rows", { state: current?.state ?? null });
      }
      await storage.release({ deliveryId: row.delivery_id, code: updated.code || "recovery_task_update_failed", at: iso(now()) });
      return refuse(updated.code || "recovery_task_update_failed");
    }
    const finalized = await storage.finalize({ deliveryId: row.delivery_id, evidenceJson: JSON.stringify(evidence), at: iso(now()) });
    if (!finalized.ok) {
      // The task is completed and carries the marker; a replay reconciles the ledger safely.
      return { ok: false, code: "recovery_applied_ledger_pending", taskChanged: true, approvalId: row.approval_id };
    }
    return {
      ok: true,
      status: "applied",
      approvalId: row.approval_id,
      taskId: RECOVERY_TASK_ID,
      missionId: RECOVERY_MISSION_ID,
      commit: RECOVERY_COMMIT_SHA,
      evidence,
      attemptsChanged: 0,
      leaseChanged: false,
      requeued: false,
      missionAdvanced: false
    };
  }

  return Object.freeze({ approve, apply });
}

function safeJson(value) {
  try { return JSON.parse(String(value)); } catch { return null; }
}

