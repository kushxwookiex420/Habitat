import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createD1TaskRecoveryStorage } from "./support/recovery-storage.mjs";
import { readTask } from "../ax-task-deliveries.mjs";
import { createOwnerAttestation } from "../ax-owner-attestation.mjs";
import {
  approveStatement, applyStatement, attestationFields, checkPreconditions,
  verifyRecoveryAttestation, approvalExpired, approvalExpiryMs, recoveryTimestampMs, recoveryEvidenceBytes,
  validatePersistedRecoveryEvidence, RECOVERY_EVIDENCE_MAX_BYTES, RECOVERY_PENDING_STALE_MS,
  archiveEvidenceDigest, buildArchiveTombstone, validateArchiveTombstone, RECOVERY_ARCHIVE_SOURCE,
  RECOVERY_TASK_ID, RECOVERY_MISSION_ID, RECOVERY_COMMIT_SHA, RECOVERY_ALLOWED_MISSION_STATES
} from "../ax-task-recovery.mjs";
import { createTaskRecoveryService } from "./support/recovery-service.mjs";
import { GATEWAY_SCOPES, recoveryFailureDetail } from "../ax-gateway.mjs";
import {
  validateTaskWorkerScopes, validateRecoveryScopes, validateReadScopes, TASK_WORKER_SCOPES,
  READ_SCOPES, RECOVERY_SCOPES, RECOVERY_PROVISION_CONFIRM, provisionRecoveryClient
} from "../scripts/ax-gateway-client.mjs";

const NOW = Date.parse("2026-12-13T01:00:00Z");
const DIR = "/habitat-task ci.status " + RECOVERY_COMMIT_SHA;

function baseTask(overrides = {}) {
  return {
    delivery_id: RECOVERY_TASK_ID,
    state: "blocked",
    attempts: 1,
    lease_owner: "gw-eb767b2460c3",
    lease_expires_at: "2026-12-12T20:17:20.706Z",
    mission_id: RECOVERY_MISSION_ID,
    kind: "ci.status",
    directive: DIR,
    last_error: null,
    ...overrides
  };
}

function missionRecord(overrides = {}, tasks = [{ id: "delivery", external: true, status: "pending" }]) {
  return {
    id: RECOVERY_MISSION_ID,
    status: "planned",
    record_json: JSON.stringify({ tasks, approvals: [], ...overrides })
  };
}

function createStorage({ task = baseTask(), mission = missionRecord(), others = [] } = {}) {
  const state = {
    task: { ...task },
    mission,
    others,
    recoveries: new Map(),
    completeCalls: 0,
    missionWrites: 0,
    failFinalizeOnce: false,
    failInsert: false,
    failTaskUpdate: false,
    casZero: false
  };
  const storage = {
    state,
    async getTask() { return { ...state.task }; },
    async getMission() { return state.mission; },
    async listActiveDeliveries() { return [{ delivery_id: state.task.delivery_id, state: state.task.state }, ...others]; },
    async getRecovery(id) { return state.recoveries.get(id) ? { ...state.recoveries.get(id) } : null; },
    async insertApproval(record) {
      if (state.failInsert) return { ok: false, code: "recovery_approval_not_recorded" };
      if (state.recoveries.has(record.delivery_id)) return { ok: false, code: "recovery_already_approved" };
      state.recoveries.set(record.delivery_id, { ...record });
      return { ok: true };
    },
    async claimExecution({ deliveryId, approvalId, clientId, keyId, nonce, at }) {
      const row = state.recoveries.get(deliveryId);
      if (!row || row.status !== "approved" || String(row.approval_id) !== String(approvalId)) return { ok: false, code: "recovery_already_in_progress" };
      if (approvalExpired(row.approval_expires_at, Date.parse(at))) return { ok: false, code: "recovery_already_in_progress" };
      row.status = "pending";
      row.requested_by_client_id = clientId;
      row.applied_key_id = keyId;
      row.applied_nonce = nonce;
      row.updated_at = at;
      return { ok: true };
    },
    async finalize({ deliveryId, approvalId, evidenceJson, at }) {
      if (state.failFinalizeOnce) { state.failFinalizeOnce = false; return { ok: false, code: "recovery_ledger_update_failed" }; }
      const row = state.recoveries.get(deliveryId);
      if (!row || String(row.approval_id) !== String(approvalId) || row.status !== "pending") return { ok: false, code: "recovery_ledger_update_failed" };
      if (approvalExpired(row.approval_expires_at, Date.parse(at))) return { ok: false, code: "recovery_ledger_update_failed" };
      const bytes = recoveryEvidenceBytes(evidenceJson);
      if (!Number.isFinite(bytes)) return { ok: false, code: "recovery_evidence_unserializable" };
      if (bytes > RECOVERY_EVIDENCE_MAX_BYTES) return { ok: false, code: "recovery_evidence_too_large" };
      row.status = "applied";
      row.ci_evidence_json = evidenceJson;
      row.ci_verified_at = at;
      row.applied_at = at;
      row.updated_at = at;
      row.failure_code = null;
      return { ok: true };
    },
    // Reconciliation of a completion that already committed. Same evidence binding as `finalize`,
    // but no expiry predicate: the task CAS already required a live approval.
    async finalizeReconciled({ deliveryId, approvalId, evidenceJson, at }) {
      if (state.failFinalizeOnce) { state.failFinalizeOnce = false; return { ok: false, code: "recovery_ledger_update_failed" }; }
      const row = state.recoveries.get(deliveryId);
      if (!row || String(row.approval_id) !== String(approvalId) || row.status !== "pending") return { ok: false, code: "recovery_ledger_update_failed" };
      const bytes = recoveryEvidenceBytes(evidenceJson);
      if (!Number.isFinite(bytes)) return { ok: false, code: "recovery_evidence_unserializable" };
      if (bytes > RECOVERY_EVIDENCE_MAX_BYTES) return { ok: false, code: "recovery_evidence_too_large" };
      row.status = "applied";
      row.ci_evidence_json = evidenceJson;
      row.ci_verified_at = at;
      row.applied_at = at;
      row.updated_at = at;
      row.failure_code = null;
      return { ok: true };
    },
    async release({ deliveryId, code, at }) {
      const row = state.recoveries.get(deliveryId);
      if (row && row.status === "pending") { row.status = "approved"; row.failure_code = code; row.updated_at = at; }
      return { ok: true };
    },
    async replaceStale(record, at) {
      const row = state.recoveries.get(record.delivery_id);
      const stale = row && (row.status === "failed" || (row.status === "approved" && approvalExpired(row.approval_expires_at, Date.parse(at))));
      if (!stale) return { ok: false, code: "recovery_approval_not_recorded" };
      state.recoveries.set(record.delivery_id, { ...record });
      return { ok: true };
    },

    async fail({ deliveryId, code, at }) {
      const row = state.recoveries.get(deliveryId);
      if (row) { row.status = "failed"; row.failure_code = code; row.updated_at = at; }
      return { ok: true };
    },
    async completeTask({ deliveryId, approvalId, commit, evidenceJson, at }) {
      state.completeCalls += 1;
      const bytes = recoveryEvidenceBytes(evidenceJson);
      if (!Number.isFinite(bytes)) return { ok: false, code: "recovery_evidence_unserializable" };
      if (bytes > RECOVERY_EVIDENCE_MAX_BYTES) return { ok: false, code: "recovery_evidence_too_large" };
      if (state.failTaskUpdate) return { ok: false, code: "d1_write_failed" };
      if (state.casZero) return { ok: false, code: "cas_zero_rows" };
      if (state.casZeroConflictMarker) {
        // A conflicting writer completed the task with complete, valid evidence for this ledger
        // row. Mission 097 requires replay to validate that evidence, so RCV-34 must model the
        // real marker and not a partial one.
        state.task.state = "completed";
        state.task.last_error = JSON.stringify({
          source: "task-recovery",
          priorEvidence: null,
          priorEvidenceText: null,
          runs: ciRuns(),
          recovery: {
            approvalId: state.recoveries.get(deliveryId)?.approval_id,
            taskId: RECOVERY_TASK_ID,
            missionId: RECOVERY_MISSION_ID,
            commit: RECOVERY_COMMIT_SHA,
            approvedBy: "owner-1",
            runIds: ["501", "502"]
          }
        });
        return { ok: false, code: "cas_zero_rows" };
      }
      if (state.task.state !== "blocked" || Number(state.task.attempts) !== 1) return { ok: false, code: "cas_zero_rows" };
      if (String(commit || "").toLowerCase() !== RECOVERY_COMMIT_SHA) return { ok: false, code: "cas_zero_rows" };
      if (!RECOVERY_ALLOWED_MISSION_STATES.includes(String(state.mission?.status || ""))) return { ok: false, code: "cas_zero_rows" };
      const row = state.recoveries.get(deliveryId);
      if (!row || row.status !== "pending" || String(row.approval_id) !== String(approvalId) || approvalExpired(row.approval_expires_at, Date.parse(at))) return { ok: false, code: "cas_zero_rows" };
      const active = (state.others || []).filter((item) => ["prepared", "queued", "acknowledged", "dispatched", "running", "blocked"].includes(String(item?.state || "")));
      if (active.length) return { ok: false, code: "cas_zero_rows" };
      state.task.state = "completed";
      state.task.last_error = evidenceJson;
      state.task.updated_at = at;
      return { ok: true };
    }
  };
  return storage;
}

function ciRuns(overrides = {}) {
  return [
    { id: 501, path: ".github/workflows/ax-pr-checks.yml", name: "AX PR checks", headSha: RECOVERY_COMMIT_SHA, status: "completed", conclusion: "success", updatedAt: "2026-12-12T20:05:00Z", ...overrides },
    { id: 502, path: ".github/workflows/test_runner.yml", name: "Habitat Build Test", headSha: RECOVERY_COMMIT_SHA, status: "completed", conclusion: "success", updatedAt: "2026-12-12T20:06:00Z" }
  ];
}

function makeCi({ runs = ciRuns(), code = null } = {}) {
  const ci = { calls: 0, runs, code };
  ci.verify = async () => {
    ci.calls += 1;
    if (ci.code) return { ok: false, code: ci.code };
    return { ok: true, evidence: { repository: "kushxwookiex420/Habitat", commitSha: RECOVERY_COMMIT_SHA, runId: ci.runs[0]?.id ?? null, workflow: ci.runs[0]?.path ?? null, conclusion: "success", verifiedAt: new Date(NOW).toISOString(), runs: ci.runs } };
  };
  return ci;
}

function makeService(options = {}) {
  const storage = options.storage || createStorage(options);
  const ci = options.ci || makeCi(options.ciOptions || {});
  let clock = NOW;
  // Wrap the fake so a test can change its behavior after the service is built.
  const service = createTaskRecoveryService({ storage, ciVerifier: (args) => ci.verify(args), now: () => clock });
  return { storage, ci, service, advance: (ms) => { clock += ms; } };
}

async function approvedRecovery(options = {}) {
  const h = makeService(options);
  const approved = await h.service.approve({ keyId: "owner-1", nonce: "n1", clientId: "gw-recovery" });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  return { ...h, approvalId: approved.approvalId };
}

test("RCV-01 valid owner approval and CI-verified recovery completes the exact task", async () => {
  const h = await approvedRecovery();
  const before = { ...h.storage.state.task };
  const applied = await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n2", clientId: "gw-recovery" });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.status, "applied");
  assert.equal(h.storage.state.task.state, "completed");
  assert.equal(h.storage.state.task.attempts, 1);
  assert.equal(h.storage.state.task.lease_owner, before.lease_owner);
  assert.equal(h.storage.state.task.lease_expires_at, before.lease_expires_at);
  assert.equal(h.storage.state.recoveries.get(RECOVERY_TASK_ID).status, "applied");
  assert.equal(applied.missionAdvanced, false);
  assert.equal(h.storage.state.missionWrites, 0);
});

test("RCV-02 replay after success returns the original outcome and does not repeat the update", async () => {
  const h = await approvedRecovery();
  await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n2" });
  const calls = h.storage.state.completeCalls;
  const replay = await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n3" });
  assert.equal(replay.ok, true);
  assert.equal(replay.replay, true);
  assert.equal(replay.status, "applied");
  assert.equal(h.storage.state.completeCalls, calls);
});

test("RCV-03 recovery scope is canonical and is not part of the task-worker, read or mission scopes", () => {
  assert.equal(GATEWAY_SCOPES.includes("tasks:recover"), true);
  assert.equal(validateRecoveryScopes(RECOVERY_SCOPES).ok, true);
  assert.equal(validateRecoveryScopes(["tasks:write"]).ok, false);
  assert.equal(validateTaskWorkerScopes(["tasks:recover"]).ok, false);
  assert.equal(validateTaskWorkerScopes(TASK_WORKER_SCOPES).ok, true);
  assert.equal(validateReadScopes([...READ_SCOPES, "tasks:recover"]).ok, false);
});

test("RCV-04 a recovery client can only be provisioned with the exact confirmation and scope", async () => {
  const created = [];
  const repository = { async createClient(input) { created.push(input); return input; }, async appendAudit() {} };
  const wrongScope = await provisionRecoveryClient({ repository, scopes: ["tasks:write"], confirm: RECOVERY_PROVISION_CONFIRM, env: {} });
  assert.equal(wrongScope.ok, false);
  const wrongConfirm = await provisionRecoveryClient({ repository, confirm: "yes", env: {} });
  assert.equal(wrongConfirm.ok, false);
  assert.equal(created.length, 0);
});

test("RCV-05 a tampered owner statement fails signature verification", async () => {
  const owner = createOwnerAttestation({ secret: "x".repeat(48), now: () => NOW });
  const statement = approveStatement({ taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA });
  const fields = attestationFields({ operation: "approve", taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, statement });
  const signed = owner.sign(fields);
  assert.equal(signed.ok, true);
  const nonceStore = { used: new Set(), async useNonce(key, nonce) { const id = key + ":" + nonce; if (this.used.has(id)) return { ok: false, code: "owner_attestation_replayed" }; this.used.add(id); return { ok: true }; } };
  const tampered = attestationFields({ operation: "approve", taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, statement: statement + ":tampered" });
  const bad = await verifyRecoveryAttestation({ ownerVerifier: owner, nonceStore, attestation: signed.attestation, fields: tampered, ttlMs: 900000 });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "owner_attestation_invalid");
});

test("RCV-06 a replayed owner attestation is refused by the shared nonce store", async () => {
  const owner = createOwnerAttestation({ secret: "y".repeat(48), now: () => NOW });
  const statement = approveStatement({ taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA });
  const fields = attestationFields({ operation: "approve", taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, statement });
  const signed = owner.sign(fields);
  const nonceStore = { used: new Set(), async useNonce(key, nonce) { const id = key + ":" + nonce; if (this.used.has(id)) return { ok: false, code: "owner_attestation_replayed" }; this.used.add(id); return { ok: true }; } };
  const first = await verifyRecoveryAttestation({ ownerVerifier: owner, nonceStore, attestation: signed.attestation, fields, ttlMs: 900000 });
  const second = await verifyRecoveryAttestation({ ownerVerifier: owner, nonceStore, attestation: signed.attestation, fields, ttlMs: 900000 });
  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.equal(second.code, "owner_attestation_replayed");

  // The real D1 repository reports `nonce_replayed`; it must normalize to the same code.
  const real = await verifyRecoveryAttestation({
    ownerVerifier: owner,
    nonceStore: { async useNonce() { return { ok: false, code: "nonce_replayed" }; } },
    attestation: owner.sign(fields).attestation,
    fields,
    ttlMs: 900000
  });
  assert.equal(real.ok, false);
  assert.equal(real.code, "owner_attestation_replayed");
});

test("RCV-07 recovery without a durable approval is refused; an empty mission approvals array is not authorization", async () => {
  const mission = missionRecord({ approvals: [] });
  const h = makeService({ mission });
  const refused = await h.service.apply({ approvalId: "rcv_absent", keyId: "owner-1", nonce: "n1" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "recovery_approval_missing");
  assert.equal(h.storage.state.task.state, "blocked");
});

test("RCV-08 wrong task, mission, kind, directive or commit is refused before any write", async () => {
  const storage = createStorage();
  const h = makeService({ storage });
  const check = (overrides) => checkPreconditions({ task: baseTask(), mission: { id: RECOVERY_MISSION_ID, status: "planned", tasks: [{ id: "delivery", external: true, status: "pending" }] }, activeDeliveries: [], nowMs: NOW, ...overrides });
  assert.equal(check({ taskId: "tsk_other" }).code, "recovery_task_not_pinned");
  assert.equal(check({ missionId: "msn_other" }).code, "recovery_mission_not_pinned");
  assert.equal(check({ commit: "b1972d9d366043bb9a1b177bfe91d326ad7e37b0" }).code, "recovery_commit_not_pinned");
  assert.equal(check({ task: baseTask({ kind: "deploy" }) }).code, "recovery_kind_mismatch");
  assert.equal(check({ task: baseTask({ directive: "/habitat-task ci.status " + "0".repeat(40) }) }).code, "recovery_directive_mismatch");
  assert.equal(check({ task: baseTask({ mission_id: "msn_other" }) }).code, "recovery_task_mission_mismatch");
  assert.equal(storage.state.completeCalls, 0);
});

test("RCV-09 wrong state, attempt count or live lease is refused", async () => {
  const check = (task) => checkPreconditions({ task, mission: { id: RECOVERY_MISSION_ID, status: "planned", tasks: [{ id: "delivery", external: true, status: "pending" }] }, activeDeliveries: [], nowMs: NOW });
  assert.equal(check(baseTask({ state: "running" })).code, "recovery_task_not_blocked");
  assert.equal(check(baseTask({ attempts: 2 })).code, "recovery_attempts_unexpected");
  assert.equal(check(baseTask({ lease_expires_at: new Date(NOW + 60_000).toISOString() })).code, "recovery_lease_active");
  assert.equal(check(baseTask({ state: "completed" })).code, "recovery_task_not_blocked");
});

test("RCV-10 another active delivery, a missing external plan task or a closed mission is refused", async () => {
  const mission = { id: RECOVERY_MISSION_ID, status: "planned", tasks: [{ id: "delivery", external: true, status: "pending" }] };
  const base = { task: baseTask(), mission, nowMs: NOW };
  assert.equal(checkPreconditions({ ...base, activeDeliveries: [{ delivery_id: "tsk_other", state: "queued" }] }).code, "recovery_other_active_work");
  assert.equal(checkPreconditions({ ...base, mission: { ...mission, status: "completed" } }).code, "recovery_mission_state_not_allowed");
  assert.equal(checkPreconditions({ ...base, mission: { ...mission, tasks: [{ id: "delivery", external: true, status: "pending" }, { id: "extra", external: true }] } }).code, "recovery_mission_plan_count_invalid");
  assert.equal(checkPreconditions({ ...base, mission: { ...mission, tasks: [{ id: "delivery", external: false }] } }).code, "recovery_mission_plan_not_external");
});

test("RCV-11 failed, missing, non-terminal or mismatched CI evidence is refused and the task stays blocked", async () => {
  for (const code of ["ci_run_not_successful", "ci_run_missing", "ci_run_not_terminal", "ci_workflow_not_allowed", "ci_run_list_incomplete"]) {
    const h = await approvedRecovery({ ciOptions: { code } });
    const refused = await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n2" });
    assert.equal(refused.ok, false, code);
    assert.equal(refused.code, code);
    assert.equal(h.storage.state.task.state, "blocked");
    assert.equal(h.storage.state.recoveries.get(RECOVERY_TASK_ID).status, "approved");
  }
});

test("RCV-12 a CI snapshot that changes between the two checks is refused", async () => {
  const ci = makeCi();
  const original = ci.verify;
  let call = 0;
  ci.verify = async (args) => {
    call += 1;
    const result = await original(args);
    if (call === 2) result.evidence = { ...result.evidence, runs: result.evidence.runs.map((run) => ({ ...run, updatedAt: "2026-12-12T23:59:00Z" })) };
    return result;
  };
  const h = await approvedRecovery({ ci });
  const refused = await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "ci_snapshot_changed");
  assert.equal(h.storage.state.task.state, "blocked");
});

test("RCV-13 a duplicate approval request is refused and does not overwrite the first", async () => {
  const h = await approvedRecovery();
  const second = await h.service.approve({ keyId: "owner-1", nonce: "n9" });
  assert.equal(second.ok, false);
  assert.equal(second.code, "recovery_already_approved");
  assert.equal(h.storage.state.recoveries.get(RECOVERY_TASK_ID).approved_nonce, "n1");
});

test("RCV-14 a concurrent second caller cannot execute while the first holds pending", async () => {
  const h = await approvedRecovery();
  const row = h.storage.state.recoveries.get(RECOVERY_TASK_ID);
  row.status = "pending";
  const second = await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(second.ok, false);
  assert.equal(second.code, "recovery_in_progress");
});

test("RCV-24 a stale pending row left by a crash may be retried with the same approval", async () => {
  const h = await approvedRecovery();
  const row = h.storage.state.recoveries.get(RECOVERY_TASK_ID);
  row.status = "pending";
  row.updated_at = new Date(NOW).toISOString();
  h.advance(6 * 60_000);
  const retried = await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(h.storage.state.task.state, "completed");
});

test("RCV-15 a zero-row compare-and-set refuses and leaves the approval usable", async () => {
  const h = await approvedRecovery();
  h.storage.state.casZero = true;
  const refused = await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "recovery_cas_zero_rows");
  assert.equal(h.storage.state.task.state, "blocked");
});

test("RCV-16 a ledger insert failure refuses before any task write", async () => {
  const h = makeService();
  h.storage.state.failInsert = true;
  const refused = await h.service.approve({ keyId: "owner-1", nonce: "n1" });
  assert.equal(refused.ok, false);
  assert.equal(h.storage.state.completeCalls, 0);
});

test("RCV-17 a task update failure is refused and the ledger returns to approved", async () => {
  const h = await approvedRecovery();
  h.storage.state.failTaskUpdate = true;
  const refused = await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "d1_write_failed");
  assert.equal(h.storage.state.task.state, "blocked");
  assert.equal(h.storage.state.recoveries.get(RECOVERY_TASK_ID).status, "approved");
});

test("RCV-18 a crash after the task update is reconciled on replay without a second update", async () => {
  const h = await approvedRecovery();
  h.storage.state.failFinalizeOnce = true;
  const partial = await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(partial.ok, false);
  assert.equal(partial.code, "recovery_applied_ledger_pending");
  assert.equal(partial.taskChanged, true);
  assert.equal(h.storage.state.task.state, "completed");
  const calls = h.storage.state.completeCalls;
  const replay = await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n3" });
  assert.equal(replay.ok, true);
  assert.equal(replay.replay, true);
  assert.equal(h.storage.state.recoveries.get(RECOVERY_TASK_ID).status, "applied");
  assert.equal(h.storage.state.completeCalls, calls);
  assert.equal(Array.isArray(replay.evidence?.runs), true);
  assert.equal(replay.evidence.runs.length, 2);
});

test("RCV-19 an expired approval is refused and changes nothing", async () => {
  const h = await approvedRecovery();
  h.advance(16 * 60_000);
  const refused = await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "recovery_approval_expired");
  assert.equal(h.storage.state.task.state, "blocked");
});

test("RCV-20 a different owner key cannot apply another owner's approval", async () => {
  const h = await approvedRecovery();
  const refused = await h.service.apply({ approvalId: h.approvalId, keyId: "owner-2", nonce: "n2" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "recovery_approval_key_mismatch");
});

test("RCV-21 approval and application statements bind the exact task, mission, commit and approval id", async () => {
  const approve = approveStatement({ taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA });
  const apply = applyStatement({ taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, approvalId: "rcv_abc" });
  assert.match(approve, /task-recovery:v1:approve:/);
  assert.match(apply, /task-recovery:v1:apply:.*:rcv_abc$/);
  assert.notEqual(apply, applyStatement({ taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, approvalId: "rcv_other" }));
});

test("RCV-22 recovery leaves the mission record byte-identical and reports no mission advance", async () => {
  const h = await approvedRecovery();
  const before = JSON.stringify(h.storage.state.mission);
  const applied = await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(applied.missionAdvanced, false);
  assert.equal(JSON.stringify(h.storage.state.mission), before);
});

test("RCV-26 a failed approval can be replaced by a fresh owner approval", async () => {
  const h = await approvedRecovery();
  h.storage.state.recoveries.get(RECOVERY_TASK_ID).status = "failed";
  h.storage.state.recoveries.get(RECOVERY_TASK_ID).failure_code = "ci_run_not_successful";
  const second = await h.service.approve({ keyId: "owner-1", nonce: "n5" });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.approvalId === h.approvalId, false);
  assert.equal(h.storage.state.recoveries.get(RECOVERY_TASK_ID).status, "approved");
});

test("RCV-28 an expired approval can be replaced by a fresh owner approval and then applied", async () => {
  const h = await approvedRecovery();
  h.advance(16 * 60_000);
  const expired = await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(expired.code, "recovery_approval_expired");
  const renewed = await h.service.approve({ keyId: "owner-1", nonce: "n6" });
  assert.equal(renewed.ok, true, JSON.stringify(renewed));
  assert.notEqual(renewed.approvalId, h.approvalId);
  const applied = await h.service.apply({ approvalId: renewed.approvalId, keyId: "owner-1", nonce: "n7" });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(h.storage.state.task.state, "completed");
});

test("RCV-27 the applying owner key id and nonce are recorded in the ledger", async () => {
  const h = await approvedRecovery();
  await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "apply-nonce", clientId: "gw-recovery" });
  const row = h.storage.state.recoveries.get(RECOVERY_TASK_ID);
  assert.equal(row.applied_key_id, "owner-1");
  assert.equal(row.applied_nonce, "apply-nonce");
  assert.equal(row.requested_by_client_id, "gw-recovery");
});

test("RCV-29 a mission cancelled during CI verification fails closed at the task CAS", async () => {
  const h = makeService();
  h.ci.verify = async () => {
    h.storage.state.mission = { ...h.storage.state.mission, status: "cancelled" };
    return { ok: true, evidence: { verifiedAt: new Date(NOW).toISOString(), runs: ciRuns() } };
  };
  const approved = await h.service.approve({ keyId: "owner-1", nonce: "n1" });
  assert.equal(approved.ok, true);
  const refused = await h.service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "recovery_cas_zero_rows");
  assert.equal(h.storage.state.task.state, "blocked");
});

test("RCV-30 an approval that expires during CI cannot authorize completion", async () => {
  const h = makeService();
  h.ci.verify = async () => {
    h.advance(16 * 60_000);
    return { ok: true, evidence: { verifiedAt: new Date(NOW).toISOString(), runs: ciRuns() } };
  };
  const approved = await h.service.approve({ keyId: "owner-1", nonce: "n1" });
  const refused = await h.service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(refused.ok, false);
  // Mission 097 checks expiry before any CAS-zero reconciliation, so the refusal names expiry.
  assert.equal(refused.code, "recovery_approval_expired");
  assert.equal(h.storage.state.task.state, "blocked");
  assert.notEqual(h.storage.state.recoveries.get(RECOVERY_TASK_ID).status, "applied");
});

test("RCV-31 a crash-left pending row cannot execute after the approval expired", async () => {
  const h = await approvedRecovery();
  const row = h.storage.state.recoveries.get(RECOVERY_TASK_ID);
  row.status = "pending";
  row.updated_at = new Date(NOW).toISOString();
  h.advance(16 * 60_000);
  const refused = await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "recovery_approval_expired");
  assert.equal(h.storage.state.task.state, "blocked");
});

test("RCV-32 an empty CI run snapshot is refused", async () => {
  const h = await approvedRecovery({ ciOptions: {} });
  h.ci.runs = [];
  const refused = await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "ci_evidence_empty");
  assert.equal(h.storage.state.task.state, "blocked");
});

test("RCV-33 an incomplete CI snapshot is refused", async () => {
  const h = await approvedRecovery();
  h.ci.runs = [ciRuns()[0]];
  const refused = await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "ci_evidence_incomplete");
  assert.equal(h.storage.state.task.state, "blocked");
});

test("RCV-34 a CAS-zero reconciliation never reports applied when ledger finalization fails", async () => {
  const h = await approvedRecovery();
  // The CAS loses to an identical recovery that already wrote the marker; finalizing then fails.
  h.storage.state.casZeroConflictMarker = true;
  h.storage.state.failFinalizeOnce = true;
  const result = await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "recovery_ledger_update_failed");
  assert.equal(h.storage.state.recoveries.get(RECOVERY_TASK_ID).status, "pending");
});

test("RCV-35 recovery preserves existing task evidence byte-for-byte", async () => {
  const prior = JSON.stringify({ source: "ci", proof: "keep-me" });
  const h = await approvedRecovery({ task: baseTask({ last_error: prior }) });
  const applied = await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(applied.ok, true);
  const stored = JSON.parse(h.storage.state.task.last_error);
  assert.equal(stored.priorEvidenceText, prior);
  assert.equal(stored.priorEvidenceSha256, createHash("sha256").update(prior).digest("hex"));
  assert.equal(stored.priorEvidenceBytes, Buffer.byteLength(prior, "utf8"));
  assert.deepEqual(JSON.parse(stored.priorEvidenceText), { source: "ci", proof: "keep-me" });
  assert.equal(stored.recovery.approvalId, h.approvalId);
});

test("RCV-36 a replay from a different owner key is refused before any detail is returned", async () => {
  const h = await approvedRecovery();
  await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n2" });
  const refused = await h.service.apply({ approvalId: h.approvalId, keyId: "owner-2", nonce: "n3" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "recovery_approval_key_mismatch");
});

test("RCV-37 a nonce-store failure is a clean unavailable refusal, not a crash", async () => {
  const owner = createOwnerAttestation({ secret: "q".repeat(48), now: () => NOW });
  const statement = approveStatement({ taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA });
  const fields = attestationFields({ operation: "approve", taskId: RECOVERY_TASK_ID, missionId: RECOVERY_MISSION_ID, commit: RECOVERY_COMMIT_SHA, statement });
  const signed = owner.sign(fields);
  const result = await verifyRecoveryAttestation({
    ownerVerifier: owner,
    nonceStore: { async useNonce() { throw new Error("d1 unavailable"); } },
    attestation: signed.attestation,
    fields
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "owner_attestation_replay_unavailable");
});

test("RCV-38 ledger finalization only accepts a pending row, valid evidence and a completed task", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  seedPendingRecovery(db, { status: "approved" });
  const storage = realStorage(db);
  const evidence = evidenceFor(REPLAY_APPROVAL_ID);
  const fromApproved = await storage.finalize({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, evidenceJson: evidence });
  assert.equal(fromApproved.ok, false, JSON.stringify(fromApproved));
  assert.equal(ledgerApproval(db).status, "approved");
  db.prepare("UPDATE habitat_ax_task_recoveries SET status = 'pending' WHERE delivery_id = ?").run(RECOVERY_TASK_ID);
  const taskBlocked = await storage.finalize({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, evidenceJson: evidence });
  assert.equal(taskBlocked.ok, false, "a pending row without its completed task is not enough");
  markTaskCompleted(db, evidence);
  const fromPending = await storage.finalize({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, evidenceJson: evidence });
  assert.equal(fromPending.ok, true, JSON.stringify(fromPending));
  assert.equal(ledgerApproval(db).status, "applied");
  db.close();
});

test("RCV-25 migration 0041 is additive, enforces one recovery per delivery and rolls back cleanly", () => {
  const sql = readFileSync(new URL("../migrations/0041_ax_task_recoveries.sql", import.meta.url), "utf8");
  const db = new DatabaseSync(":memory:");
  for (const name of ["0011_ax_missions.sql", "0025_ax_task_deliveries.sql", "0036_ax_lease_clock.sql", "0037_ax_ack_reconciliations.sql", "0038_ax_execution_bridge.sql", "0039_ax_execution_bridge_hardening.sql", "0040_ax_execution_bridge_escalation.sql"]) {
    db.exec(readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8"));
  }
  db.exec(sql);
  const insert = db.prepare(
    "INSERT INTO habitat_ax_task_recoveries (delivery_id, approval_id, mission_id, commit_sha, task_kind, directive, status, approval_statement, approved_key_id, approved_nonce, approved_at, approval_expires_at, created_at, updated_at) " +
    "VALUES (?, ?, ?, ?, ?, ?, 'approved', 's', 'owner-1', 'n', 't', 't2', 't', 't')"
  );
  insert.run(RECOVERY_TASK_ID, "rcv_a", RECOVERY_MISSION_ID, RECOVERY_COMMIT_SHA, "ci.status", DIR);
  assert.throws(() => insert.run(RECOVERY_TASK_ID, "rcv_b", RECOVERY_MISSION_ID, RECOVERY_COMMIT_SHA, "ci.status", DIR), /UNIQUE|constraint/i);
  assert.throws(() => db.prepare("UPDATE habitat_ax_task_recoveries SET status = 'unknown' WHERE delivery_id = ?").run(RECOVERY_TASK_ID), /CHECK|constraint/i);
  db.exec("DROP TRIGGER IF EXISTS habitat_ax_task_bridge_recovery_completed; DROP TRIGGER IF EXISTS habitat_ax_task_deliveries_blocked_recovery_guard; DROP INDEX IF EXISTS habitat_ax_task_recoveries_status; DROP INDEX IF EXISTS habitat_ax_task_recoveries_approval; DROP TABLE IF EXISTS habitat_ax_task_recoveries;");
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'habitat_ax_task_recoveries'").all().length, 0);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'habitat_ax_task_deliveries'").all().length, 1, "rollback preserves bridge tables");
  db.close();
});



// ── Real migration-defined schema ────────────────────────────────────────────────────────────────
// Mission 094 found that the recovery repository selected a physical `evidence` column that no
// migration creates. These tests build the database from the real migration files and use the real
// storage, service and production task reader. No fake column is added.

const SCHEMA_MIGRATIONS = ["0011_ax_missions.sql", "0025_ax_task_deliveries.sql", "0036_ax_lease_clock.sql", "0037_ax_ack_reconciliations.sql", "0038_ax_execution_bridge.sql", "0039_ax_execution_bridge_hardening.sql", "0040_ax_execution_bridge_escalation.sql", "0041_ax_task_recoveries.sql"];

function migratedDb() {
  const db = new DatabaseSync(":memory:");
  for (const name of SCHEMA_MIGRATIONS) {
    db.exec(readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8"));
  }
  return db;
}

function migratedQuery(db) {
  return async (sql, params = []) => db.prepare(String(sql)).all(...params);
}

function seedRecoveryTask(db, { lastError = null, missionStatus = "planned", kind = "ci.status", directive = DIR, missionId = RECOVERY_MISSION_ID } = {}) {
  const at = "2026-12-12T20:15:30.192Z";
  db.prepare(
    "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, lease_owner, lease_expires_at, mission_id, last_error, created_at, updated_at) " +
    "VALUES (?, 'github', 'gh-schema-1', '1', NULL, ?, ?, 'blocked', 1, 'gw-eb767b2460c3', '2026-12-12T20:17:20.706Z', ?, ?, ?, ?)"
  ).run(RECOVERY_TASK_ID, kind, directive, missionId, lastError, at, at);
  db.prepare(
    "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, 'habitat', ?, 1, ?, ?, ?)"
  ).run(missionId, missionStatus, JSON.stringify({ tasks: [{ id: "delivery", external: true, status: "pending" }], approvals: [] }), at, at);
}

function realService(db, { storage = null } = {}) {
  const base = createD1TaskRecoveryStorage({ query: migratedQuery(db), now: () => NOW });
  const used = storage ? { ...base, ...storage } : base;
  // Focused storage tests use the mirrored fixture. The production query path requires a real owner
  // attestation and a durable nonce, so it is exercised by ax-task-recovery-authorization.test.mjs.
  const service = createTaskRecoveryService({ storage: used, ciVerifier: makeCi().verify, now: () => NOW });
  return { storage: used, service };
}

test("SCHEMA-01 the old evidence query fails on real migrations and the fixed getTask succeeds", async () => {
  const db = migratedDb();
  const prior = JSON.stringify({ reason: "no workflow runs matched", class: "retryable" });
  seedRecoveryTask(db, { lastError: prior });
  const columns = db.prepare("PRAGMA table_info(habitat_ax_task_deliveries)").all().map((row) => row.name);
  assert.equal(columns.includes("evidence"), false, "migration 0025 must not create an evidence column");
  // The exact Mission 093 statement is preserved here as the regression: it must fail.
  assert.throws(
    () => db.prepare("SELECT delivery_id, state, attempts, lease_owner, lease_expires_at, mission_id, kind, directive, evidence FROM habitat_ax_task_deliveries WHERE delivery_id = ? LIMIT 1").all(RECOVERY_TASK_ID),
    /no such column: evidence/
  );
  const storage = createD1TaskRecoveryStorage({ query: migratedQuery(db), now: () => NOW });
  const task = await storage.getTask(RECOVERY_TASK_ID);
  assert.equal(task.state, "blocked");
  assert.equal(task.attempts, 1);
  assert.equal(task.last_error, prior);
  db.close();
});

test("SCHEMA-02 recovery completes with the real schema and preserves prior last_error losslessly", async () => {
  const db = migratedDb();
  const prior = JSON.stringify({ reason: "no workflow runs matched", class: "retryable" });
  seedRecoveryTask(db, { lastError: prior });
  const { service } = realService(db);
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1", clientId: "gw-schema" });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  const applied = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2", clientId: "gw-schema" });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.status, "applied");

  const read = await readTask({ query: migratedQuery(db), taskId: RECOVERY_TASK_ID });
  assert.equal(read.ok, true);
  assert.equal(read.task.state, "completed");
  assert.equal(read.task.attempts, 1);
  assert.equal(read.task.evidence.source, "task-recovery");
  assert.equal(read.task.evidence.priorEvidenceText, prior, "the exact prior bytes are preserved");
  assert.equal(read.task.evidence.priorEvidenceSha256, createHash("sha256").update(prior).digest("hex"));
  assert.equal(read.task.evidence.priorEvidenceBytes, Buffer.byteLength(prior, "utf8"));
  assert.deepEqual(JSON.parse(read.task.evidence.priorEvidenceText), { reason: "no workflow runs matched", class: "retryable" });
  assert.equal(read.task.evidence.priorEvidence, undefined, "the parsed copy is not duplicated");
  assert.equal(read.task.evidence.recovery.approvalId, approved.approvalId);
  assert.deepEqual(read.task.evidence.recovery.runIds, ["501", "502"]);

  const raw = db.prepare("SELECT last_error FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
  assert.equal(JSON.parse(raw.last_error).priorEvidenceText, prior);
  const ledger = db.prepare("SELECT status, ci_evidence_json FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
  assert.equal(ledger.status, "applied");
  assert.equal(JSON.parse(ledger.ci_evidence_json).recovery.approvalId, approved.approvalId);
  db.close();
});

test("SCHEMA-03 a mission, kind or directive change during CI blocks the final CAS", async () => {
  // Mission identity is immutable at the schema level: no recovery or CI window can rebind it.
  {
    const db = migratedDb();
    seedRecoveryTask(db, { lastError: null });
    assert.throws(
      () => db.prepare("UPDATE habitat_ax_task_deliveries SET mission_id = ? WHERE delivery_id = ?").run("msn_other", RECOVERY_TASK_ID),
      /task_mission_identity_immutable/
    );
    assert.equal(db.prepare("SELECT mission_id FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID).mission_id, RECOVERY_MISSION_ID);
    db.close();
  }
  for (const [field, value] of [["kind", "deploy"], ["directive", "/habitat-task ci.status " + "0".repeat(40)]]) {
    const db = migratedDb();
    seedRecoveryTask(db, { lastError: null });
    const base = createD1TaskRecoveryStorage({ query: migratedQuery(db), now: () => NOW });
    let mutated = false;
    const ci = async () => {
      if (!mutated) {
        mutated = true;
        db.prepare("UPDATE habitat_ax_task_deliveries SET " + field + " = ? WHERE delivery_id = ?").run(value, RECOVERY_TASK_ID);
      }
      return { ok: true, evidence: { commitSha: RECOVERY_COMMIT_SHA, verifiedAt: new Date(NOW).toISOString(), runs: ciRuns() } };
    };
    const service = createTaskRecoveryService({ storage: base, ciVerifier: ci, now: () => NOW });
    const approved = await service.approve({ keyId: "owner-1", nonce: "n1" });
    assert.equal(approved.ok, true, field + ": " + JSON.stringify(approved));
    const refused = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
    assert.equal(refused.ok, false, field);
    assert.equal(refused.code, "recovery_cas_zero_rows", field);
    const task = db.prepare("SELECT state, attempts, last_error FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
    assert.equal(task.state, "blocked", field);
    assert.equal(task.attempts, 1, field);
    assert.equal(task.last_error, null, field);
    assert.equal(db.prepare("SELECT status FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID).status, "approved", field);
    db.close();
  }
});

test("SCHEMA-04 a crash between the task CAS and ledger finalization reconciles on replay", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: "blocked by verifier" });
  const base = createD1TaskRecoveryStorage({ query: migratedQuery(db), now: () => NOW });
  let failFinalize = true;
  const first = realService(db, {
    storage: {
      finalize: async (args) => {
        if (failFinalize) { failFinalize = false; return { ok: false, code: "recovery_ledger_update_failed" }; }
        return base.finalize(args);
      }
    }
  });
  const approved = await first.service.approve({ keyId: "owner-1", nonce: "n1" });
  const partial = await first.service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(partial.ok, false);
  assert.equal(partial.code, "recovery_applied_ledger_pending");
  assert.equal(partial.taskChanged, true);
  assert.equal(db.prepare("SELECT state FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID).state, "completed");
  assert.equal(db.prepare("SELECT status FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID).status, "pending");

  const second = realService(db);
  const replay = await second.service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n3" });
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replay, true);
  assert.equal(db.prepare("SELECT status FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID).status, "applied");
  const read = await readTask({ query: migratedQuery(db), taskId: RECOVERY_TASK_ID });
  assert.equal(read.task.evidence.priorEvidenceText, "blocked by verifier");
  assert.equal(read.task.evidence.runs.length, 2);
  db.close();
});

test("SCHEMA-05 a task that cannot store its evidence is never completed", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  const base = createD1TaskRecoveryStorage({ query: migratedQuery(db), now: () => NOW });
  const { service } = realService(db, {
    storage: {
      completeTask: async () => ({ ok: false, code: "d1_write_failed" })
    }
  });
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1" });
  const refused = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "d1_write_failed");
  assert.equal(db.prepare("SELECT state FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID).state, "blocked");
  assert.equal(db.prepare("SELECT status FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID).status, "approved");
  db.close();
});

test("SCHEMA-06 a ledger claim failure completes nothing", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  const { service } = realService(db, {
    storage: {
      claimExecution: async () => ({ ok: false, code: "recovery_already_in_progress" })
    }
  });
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1" });
  const refused = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "recovery_already_in_progress");
  assert.equal(db.prepare("SELECT state FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID).state, "blocked");
  db.close();
});

test("RCV-23 the completed task carries a recovery marker with the approval id and run ids", async () => {
  const h = await approvedRecovery();
  await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n2" });
  const evidence = JSON.parse(h.storage.state.task.last_error);
  assert.equal(evidence.source, "task-recovery");
  assert.equal(evidence.priorEvidence, undefined);
  assert.equal(evidence.priorEvidenceSha256, null);
  assert.equal(evidence.priorEvidenceText, null);
  assert.equal(evidence.recovery.approvalId, h.approvalId);
  assert.deepEqual(evidence.recovery.runIds, ["501", "502"]);
  assert.equal(h.storage.state.task.attempts, 1);
});

// ── Mission 097: replay evidence integrity ──────────────────────────────────────────────────────
// Mission 096 showed that replay reconciliation finalized a ledger from a marker that named only
// the approval id, from foreign identity, and from an expired approval. Replay may now finalize
// only from complete durable evidence that matches this ledger row, task, mission and pinned
// commit, and whose runs pass the same strict snapshot rules as initial execution. These tests use
// the real migration schema. The pending ledger row is seeded directly because the real approve()
// path refuses a task that is already completed.

const REPLAY_APPROVAL_ID = "rcv_replay00000001";

const LEDGER_SEED_SQL =
  "INSERT INTO habitat_ax_task_recoveries (delivery_id, approval_id, mission_id, commit_sha, task_kind, directive, status, approval_statement, approved_key_id, approved_nonce, approved_at, approval_expires_at, requested_by_client_id, applied_key_id, applied_nonce, created_at, updated_at) " +
  "VALUES (?, ?, ?, ?, 'ci.status', ?, ?, ?, 'owner-1', 'n1', ?, ?, 'gw-replay', ?, 'n2', ?, ?)";

function seedPendingRecovery(db, { status = "pending", expiresAt = new Date(NOW + 10 * 60_000).toISOString(), updatedAt = new Date(NOW).toISOString() } = {}) {
  db.prepare(LEDGER_SEED_SQL).run(
    RECOVERY_TASK_ID, REPLAY_APPROVAL_ID, RECOVERY_MISSION_ID, RECOVERY_COMMIT_SHA, DIR, status,
    "task-recovery:v1:approve:" + RECOVERY_TASK_ID + ":" + RECOVERY_MISSION_ID + ":" + RECOVERY_COMMIT_SHA,
    new Date(NOW).toISOString(), expiresAt, "owner-1", updatedAt, updatedAt
  );
}

function markTaskCompleted(db, lastError) {
  // Replay tests seed a legacy or torn completed marker that pre-dates the 0041 guard. The real
  // guard and completion trigger would refuse an unverified fixture write, so capture their exact
  // schema definitions, suspend them for this fixture write only, and restore them byte-for-byte.
  const triggers = db.prepare(
    "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN ('habitat_ax_task_deliveries_blocked_recovery_guard', 'habitat_ax_task_bridge_recovery_completed')"
  ).all();
  for (const trigger of triggers) db.exec("DROP TRIGGER " + trigger.name);
  try {
    db.prepare("UPDATE habitat_ax_task_deliveries SET state = 'completed', last_error = ? WHERE delivery_id = ?")
      .run(lastError, RECOVERY_TASK_ID);
  } finally {
    for (const trigger of triggers) db.exec(trigger.sql);
  }
}

function replayEvidence(overrides = {}) {
  const { recovery = {}, ...rest } = overrides;
  return {
    source: "task-recovery",
    priorEvidence: null,
    priorEvidenceText: null,
    runs: ciRuns(),
    ...rest,
    recovery: {
      approvalId: REPLAY_APPROVAL_ID,
      taskId: RECOVERY_TASK_ID,
      missionId: RECOVERY_MISSION_ID,
      commit: RECOVERY_COMMIT_SHA,
      approvedBy: "owner-1",
      runIds: ["501", "502"],
      verifiedAt: new Date(NOW).toISOString(),
      workflow: ".github/workflows/ax-pr-checks.yml",
      conclusion: "success",
      ...recovery
    }
  };
}

function evidenceFor(approvalId, overrides = {}) {
  const { recovery = {}, ...rest } = overrides;
  return JSON.stringify(replayEvidence({ ...rest, recovery: { approvalId, ...recovery } }));
}

function replayService(db, { storage = null, clock = { ms: NOW }, ciVerifier = makeCi().verify } = {}) {
  const base = createD1TaskRecoveryStorage({ query: migratedQuery(db), now: () => clock.ms });
  const used = storage ? { ...base, ...storage } : base;
  const service = createTaskRecoveryService({ storage: used, ciVerifier, now: () => clock.ms });
  return { storage: used, service, clock };
}

async function replayCase(db, { keyId = "owner-1" } = {}) {
  const { service } = replayService(db);
  const result = await service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId, nonce: "n3", clientId: "gw-replay" });
  return {
    result,
    ledger: db.prepare("SELECT status, failure_code, ci_evidence_json FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID),
    task: db.prepare("SELECT state, attempts, last_error FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID)
  };
}

/** Seed a completed task with `marker`, replay, and require a closed refusal with the ledger unfinalized. */
async function closedReplay(marker, expectedCode, { failureCode = expectedCode } = {}) {
  const raw = typeof marker === "string" ? marker : JSON.stringify(marker);
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  markTaskCompleted(db, raw);
  seedPendingRecovery(db);
  const { result, ledger, task } = await replayCase(db);
  assert.equal(result.ok, false, expectedCode);
  assert.notEqual(result.status, "applied", expectedCode);
  assert.equal(result.code, expectedCode, JSON.stringify(result));
  assert.equal(ledger.status, "failed", expectedCode);
  assert.equal(ledger.failure_code, failureCode, expectedCode);
  assert.equal(ledger.ci_evidence_json, null, expectedCode);
  assert.equal(task.state, "completed", expectedCode);
  assert.equal(task.attempts, 1, expectedCode);
  assert.equal(task.last_error, raw, "the task evidence is never rewritten");
  // A repeated replay stays refused and still never finalizes the ledger.
  const again = await replayCase(db);
  assert.equal(again.result.ok, false, expectedCode);
  assert.notEqual(again.result.status, "applied", expectedCode);
  assert.equal(again.ledger.status, "failed", expectedCode);
  assert.equal(again.ledger.ci_evidence_json, null, expectedCode);
  db.close();
  return { result, ledger, task };
}

test("RPL-01 a marker with only the approval id never finalizes the ledger (Mission 096 counterexample 1)", async () => {
  await closedReplay({ recovery: { approvalId: REPLAY_APPROVAL_ID } }, "recovery_evidence_source_mismatch");
});

test("RPL-02 foreign task, mission and commit with empty runs and no recovery source never finalizes the ledger (Mission 096 counterexample 2)", async () => {
  await closedReplay(
    { source: "not-recovery", runs: [], recovery: { approvalId: REPLAY_APPROVAL_ID, taskId: "tsk_other", missionId: "msn_other", commit: "0".repeat(40), runIds: [] } },
    "recovery_evidence_source_mismatch"
  );
});

test("RPL-03 a foreign task id is refused even with the recovery source", async () => {
  await closedReplay(
    replayEvidence({ runs: [], recovery: { taskId: "tsk_other" } }),
    "recovery_evidence_task_mismatch"
  );
});

test("RPL-04 a foreign approval id is refused and the ledger is not applied", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  markTaskCompleted(db, JSON.stringify(replayEvidence({ recovery: { approvalId: "rcv_other" } })));
  seedPendingRecovery(db);
  const { result, ledger, task } = await replayCase(db);
  assert.equal(result.ok, false);
  assert.notEqual(result.status, "applied");
  assert.equal(result.code, "recovery_state_changed");
  assert.equal(ledger.status, "failed");
  assert.equal(ledger.failure_code, "recovery_state_changed_during_pending");
  assert.equal(ledger.ci_evidence_json, null);
  assert.equal(task.state, "completed");
  assert.equal(task.attempts, 1);
  db.close();
});

test("RPL-05 a foreign mission id is refused", async () => {
  await closedReplay(replayEvidence({ recovery: { missionId: "msn_other" } }), "recovery_evidence_mission_mismatch");
});

test("RPL-06 a foreign commit is refused", async () => {
  await closedReplay(replayEvidence({ recovery: { commit: "0".repeat(40) } }), "recovery_evidence_commit_mismatch");
});

test("RPL-07 empty runs are refused", async () => {
  await closedReplay(replayEvidence({ runs: [] }), "ci_evidence_empty");
});

test("RPL-08 a missing required workflow is refused", async () => {
  await closedReplay(replayEvidence({ runs: [ciRuns()[0]], recovery: { runIds: ["501"] } }), "ci_evidence_incomplete");
});

test("RPL-09 a duplicated run id is refused", async () => {
  await closedReplay(replayEvidence({ runs: [ciRuns()[0], { ...ciRuns()[0], path: ".github/workflows/build.yml" }], recovery: { runIds: ["501", "501"] } }), "ci_run_duplicate");
});

test("RPL-10 a non-successful run conclusion is refused", async () => {
  await closedReplay(replayEvidence({ runs: [ciRuns()[0], { ...ciRuns()[1], conclusion: "failure" }] }), "ci_run_not_successful");
});

test("RPL-11 a nonterminal CI run is refused", async () => {
  await closedReplay(replayEvidence({ runs: [ciRuns()[0], { ...ciRuns()[1], status: "in_progress", conclusion: null }] }), "ci_run_not_terminal");
});

test("RPL-12 malformed JSON is a closed refusal, not a crash or a success", async () => {
  const { result } = await closedReplay("{not json", "recovery_state_changed", { failureCode: "recovery_state_changed_during_pending" });
  assert.equal(result.ok, false);
});

test("RPL-13 truncated evidence is a closed refusal", async () => {
  const truncated = JSON.stringify(replayEvidence()).slice(0, 60);
  await closedReplay(truncated, "recovery_state_changed", { failureCode: "recovery_state_changed_during_pending" });
});

test("RPL-14 evidence changed between the initial CAS and replay is refused", async () => {
  await closedReplay(replayEvidence({ recovery: { runIds: ["509"] } }), "recovery_evidence_inconsistent");
});

test("RPL-15 valid evidence with a valid approval finalizes once and stays idempotent", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: "blocked by verifier" });
  markTaskCompleted(db, JSON.stringify(replayEvidence()));
  seedPendingRecovery(db);
  const { result, ledger, task } = await replayCase(db);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, "applied");
  assert.equal(result.replay, true);
  assert.equal(result.evidence.runs.length, 2);
  assert.equal(ledger.status, "applied");
  assert.equal(JSON.parse(ledger.ci_evidence_json).source, "task-recovery");
  assert.equal(task.state, "completed");
  assert.equal(task.attempts, 1);
  const read = await readTask({ query: migratedQuery(db), taskId: RECOVERY_TASK_ID });
  assert.equal(read.task.evidence.runs.length, 2);
  assert.equal(read.task.evidence.recovery.approvalId, REPLAY_APPROVAL_ID);
  const again = await replayCase(db);
  assert.equal(again.result.ok, true);
  assert.equal(again.result.replay, true);
  assert.equal(again.ledger.ci_evidence_json, ledger.ci_evidence_json, "replay does not rewrite ledger evidence");
  db.close();
});

test("RPL-16 a completed task with an expired approval reconciles the ledger, never a failed record", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  markTaskCompleted(db, JSON.stringify(replayEvidence()));
  seedPendingRecovery(db, { expiresAt: new Date(NOW - 60_000).toISOString() });
  const { result, ledger, task } = await replayCase(db);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.replay, true);
  assert.equal(result.status, "applied");
  assert.equal(result.reconciledAfterExpiry, true);
  assert.equal(ledger.status, "applied");
  assert.equal(ledger.failure_code, null);
  assert.equal(String(ledger.ci_evidence_json).includes(REPLAY_APPROVAL_ID), true);
  assert.equal(task.state, "completed");
  assert.equal(task.attempts, 1);
  const again = await replayCase(db);
  assert.equal(again.result.ok, true);
  assert.equal(again.result.replay, true);
  assert.equal(again.ledger.status, "applied");
  assert.equal(again.task.attempts, 1);
  db.close();
});

test("RPL-17 the CAS-zero path refuses a minimal marker and never finalizes the ledger", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  let proof = null;
  const { service } = replayService(db, {
    storage: { completeTask: async () => { if (proof) markTaskCompleted(db, proof); return { ok: false, code: "cas_zero_rows" }; } }
  });
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1", clientId: "gw-replay" });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  proof = JSON.stringify({ recovery: { approvalId: approved.approvalId } });
  const result = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2", clientId: "gw-replay" });
  assert.equal(result.ok, false);
  assert.notEqual(result.status, "applied");
  assert.equal(result.code, "recovery_evidence_source_mismatch");
  assert.equal(result.taskChanged, true);
  const ledger = db.prepare("SELECT status, failure_code, ci_evidence_json FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
  assert.equal(ledger.status, "failed");
  assert.equal(ledger.failure_code, "recovery_evidence_source_mismatch");
  assert.equal(ledger.ci_evidence_json, null);
  const task = db.prepare("SELECT state, attempts, last_error FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
  assert.equal(task.state, "completed");
  assert.equal(task.attempts, 1);
  assert.equal(task.last_error, proof);
  db.close();
});

test("RPL-18 the CAS-zero path finalizes only from complete valid evidence", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  let proof = null;
  const { service } = replayService(db, {
    storage: { completeTask: async () => { if (proof) markTaskCompleted(db, proof); return { ok: false, code: "cas_zero_rows" }; } }
  });
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1" });
  proof = JSON.stringify(replayEvidence({ recovery: { approvalId: approved.approvalId } }));
  const result = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, "applied");
  assert.equal(result.replay, true);
  const ledger = db.prepare("SELECT status, ci_evidence_json FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
  assert.equal(ledger.status, "applied");
  assert.equal(JSON.parse(ledger.ci_evidence_json).recovery.approvalId, approved.approvalId);
  const task = db.prepare("SELECT state, attempts FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
  assert.equal(task.state, "completed");
  assert.equal(task.attempts, 1);
  db.close();
});

test("RPL-19 the CAS-zero path never finalizes after the approval expired during CI", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  const clock = { ms: NOW };
  let proof = null;
  const { service } = replayService(db, {
    clock,
    ciVerifier: async () => {
      clock.ms = NOW + 16 * 60_000;
      return makeCi().verify();
    },
    storage: { completeTask: async () => { if (proof) markTaskCompleted(db, proof); return { ok: false, code: "cas_zero_rows" }; } }
  });
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1" });
  proof = JSON.stringify(replayEvidence({ recovery: { approvalId: approved.approvalId } }));
  const result = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  // The task CAS committed before the approval expired. The ledger records that fact.
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, "applied");
  assert.equal(result.reconciledAfterExpiry, true);
  const ledger = db.prepare("SELECT status, failure_code, ci_evidence_json FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
  assert.equal(ledger.status, "applied");
  assert.equal(ledger.failure_code, null);
  assert.equal(String(ledger.ci_evidence_json), proof);
  const task = db.prepare("SELECT state, attempts, last_error FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
  assert.equal(task.state, "completed");
  assert.equal(task.attempts, 1);
  assert.equal(task.last_error, proof);
  db.close();
});

test("RPL-20 repeated finalization failures stay detectable and a later replay finalizes without a second completion", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  const base = createD1TaskRecoveryStorage({ query: migratedQuery(db), now: () => NOW });
  let failures = 2;
  let completeCalls = 0;
  const storage = {
    ...base,
    completeTask: async (args) => { completeCalls += 1; return base.completeTask(args); },
    finalize: async (args) => {
      if (failures > 0) { failures -= 1; return { ok: false, code: "recovery_ledger_update_failed" }; }
      return base.finalize(args);
    },
    finalizeReconciled: async (args) => {
      if (failures > 0) { failures -= 1; return { ok: false, code: "recovery_ledger_update_failed" }; }
      return base.finalizeReconciled(args);
    }
  };
  const { service } = replayService(db, { storage });
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1" });
  const first = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(first.ok, false);
  assert.equal(first.code, "recovery_applied_ledger_pending");
  assert.equal(first.taskChanged, true);
  assert.equal(db.prepare("SELECT status FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID).status, "pending");
  const second = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n3" });
  assert.equal(second.ok, false);
  assert.equal(second.code, "recovery_ledger_update_failed");
  assert.equal(db.prepare("SELECT status FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID).status, "pending");
  const third = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n4" });
  assert.equal(third.ok, true, JSON.stringify(third));
  assert.equal(third.replay, true);
  assert.equal(db.prepare("SELECT status FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID).status, "applied");
  assert.equal(completeCalls, 1, "the task is completed exactly once");
  const task = db.prepare("SELECT state, attempts FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
  assert.equal(task.state, "completed");
  assert.equal(task.attempts, 1);
  assert.equal(JSON.parse(db.prepare("SELECT ci_evidence_json FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID).ci_evidence_json).runs.length, 2);
  db.close();
});

test("RPL-21 replay with another owner key is refused before any finalization", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  markTaskCompleted(db, JSON.stringify(replayEvidence()));
  seedPendingRecovery(db);
  const { result, ledger } = await replayCase(db, { keyId: "owner-2" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "recovery_approval_key_mismatch");
  assert.equal(ledger.status, "pending");
  assert.equal(ledger.ci_evidence_json, null);
  db.close();
});

// ── Mission 099: approval expiry and evidence-size boundaries ──────────────────────────────────
// Every expiry decision uses the same fail-closed helper, and the SQL predicates compare parsed
// instants so a malformed text timestamp can never out-sort an ISO one. Evidence is measured in
// serialized UTF-8 bytes and refused above 256 KiB before any durable write.

const utf8Bytes = (value) => new TextEncoder().encode(value).length;

function paddedEvidence(targetBytes) {
  const base = JSON.stringify(replayEvidence({ padding: "" }));
  const pad = targetBytes - utf8Bytes(base);
  if (pad < 0) throw new Error("target is smaller than the base evidence");
  return JSON.stringify(replayEvidence({ padding: "x".repeat(pad) }));
}

const VALIDATOR_ROW = {
  delivery_id: RECOVERY_TASK_ID,
  approval_id: REPLAY_APPROVAL_ID,
  mission_id: RECOVERY_MISSION_ID,
  commit_sha: RECOVERY_COMMIT_SHA,
  approved_key_id: "owner-1"
};

async function completedReplay(db, evidenceJson, { expiresAt = new Date(NOW + 600_000).toISOString(), status = "pending" } = {}) {
  seedRecoveryTask(db, { lastError: null });
  markTaskCompleted(db, evidenceJson);
  seedPendingRecovery(db, { status, expiresAt });
  const { service } = replayService(db);
  return service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n3", clientId: "gw-replay" });
}

const ledgerRow = (db) => db.prepare("SELECT status, failure_code, ci_evidence_json FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
const taskRow = (db) => db.prepare("SELECT state, attempts, last_error FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID);

// ── Expiry ────────────────────────────────────────────────────────────────────────────────────

test("EXP-01 approvalExpired fails closed for every unusable timestamp shape", () => {
  const future = new Date(NOW + 60_000).toISOString();
  assert.equal(approvalExpired(future, NOW), false);
  assert.equal(approvalExpired(new Date(NOW).toISOString(), NOW), true, "exactly at expiry is expired");
  assert.equal(approvalExpired(new Date(NOW - 1).toISOString(), NOW), true);
  assert.equal(approvalExpired(undefined, NOW), true);
  assert.equal(approvalExpired(null, NOW), true);
  assert.equal(approvalExpired("", NOW), true);
  assert.equal(approvalExpired("   ", NOW), true);
  assert.equal(approvalExpired("not-a-date", NOW), true);
  assert.equal(approvalExpired("2026-13-40T99:99:99Z", NOW), true);
  assert.equal(approvalExpiryMs("not-a-date"), null);
  assert.equal(approvalExpired("  " + future + "  ", NOW), true, "padded values are outside the contract and fail closed");
});

test("EXP-02 malformed or empty expiry on an approved row never reaches applied", async () => {
  for (const expiry of ["not-a-date", "", "   ", "2026-13-40T99:99:99Z"]) {
    const db = migratedDb();
    seedRecoveryTask(db, { lastError: "prior evidence" });
    seedPendingRecovery(db, { status: "approved", expiresAt: expiry });
    const { service } = replayService(db);
    const result = await service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n3" });
    assert.equal(result.ok, false, expiry);
    assert.equal(result.code, "recovery_approval_expired", expiry);
    const ledger = ledgerRow(db);
    assert.notEqual(ledger.status, "applied", expiry);
    assert.equal(ledger.ci_evidence_json, null, expiry);
    const task = taskRow(db);
    assert.equal(task.state, "blocked", expiry);
    assert.equal(task.attempts, 1, expiry);
    assert.equal(task.last_error, "prior evidence", expiry);
    db.close();
  }
});

test("EXP-03 a null or undefined expiry is expired and never applied", async () => {
  for (const value of [null, undefined, ""]) {
    const h = await approvedRecovery();
    const row = h.storage.state.recoveries.get(RECOVERY_TASK_ID);
    row.approval_expires_at = value;
    const result = await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n2" });
    assert.equal(result.ok, false);
    assert.equal(result.code, "recovery_approval_expired");
    assert.notEqual(h.storage.state.recoveries.get(RECOVERY_TASK_ID).status, "applied");
    assert.equal(h.storage.state.task.state, "blocked");
  }
});

test("EXP-04 an approval exactly at expiry cannot authorize, but a committed completion reconciles", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  seedPendingRecovery(db, { status: "approved", expiresAt: new Date(NOW).toISOString() });
  const { service } = replayService(db);
  const refused = await service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n3" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "recovery_approval_expired");
  assert.equal(taskRow(db).state, "blocked");
  assert.notEqual(ledgerRow(db).status, "applied");
  db.close();

  // A completed task is different: reconciliation records the committed completion and is not a
  // new authorization, so it is allowed after expiry. The task is never rewritten.
  const replayDb = migratedDb();
  const result = await completedReplay(replayDb, JSON.stringify(replayEvidence()), { expiresAt: new Date(NOW).toISOString() });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, "applied");
  assert.equal(result.reconciledAfterExpiry, true);
  assert.equal(ledgerRow(replayDb).status, "applied");
  assert.equal(String(ledgerRow(replayDb).ci_evidence_json).includes(REPLAY_APPROVAL_ID), true);
  assert.equal(taskRow(replayDb).state, "completed");
  assert.equal(taskRow(replayDb).attempts, 1);
  replayDb.close();
});

test("EXP-05 a malformed existing approval is refused, never repaired or replaced", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  seedPendingRecovery(db, { status: "approved", expiresAt: "not-a-date" });
  const { service } = replayService(db);
  const result = await service.approve({ keyId: "owner-2", nonce: "n7", clientId: "gw-replay" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "recovery_approval_expired");
  const row = db.prepare("SELECT approval_id, approved_key_id, approval_expires_at FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
  assert.equal(row.approval_id, REPLAY_APPROVAL_ID, "the malformed approval is not overwritten");
  assert.equal(row.approved_key_id, "owner-1");
  assert.equal(row.approval_expires_at, "not-a-date");
  db.close();
});

test("EXP-06 an expiry corrupted between the check and the claim is refused", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  seedPendingRecovery(db, { status: "approved", expiresAt: new Date(NOW + 600_000).toISOString() });
  const base = createD1TaskRecoveryStorage({ query: migratedQuery(db), now: () => NOW });
  const storage = {
    ...base,
    claimExecution: async (args) => {
      db.prepare("UPDATE habitat_ax_task_recoveries SET approval_expires_at = 'not-a-date' WHERE delivery_id = ?").run(RECOVERY_TASK_ID);
      return base.claimExecution(args);
    }
  };
  const { service } = replayService(db, { storage });
  const result = await service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n3" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "recovery_approval_expired");
  assert.notEqual(ledgerRow(db).status, "applied");
  assert.equal(ledgerRow(db).ci_evidence_json, null);
  assert.equal(taskRow(db).state, "blocked");
  assert.equal(taskRow(db).attempts, 1);
  db.close();
});

test("EXP-07 an expiry corrupted during the task CAS is refused in the CAS-zero path", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  seedPendingRecovery(db, { status: "approved", expiresAt: new Date(NOW + 600_000).toISOString() });
  const base = createD1TaskRecoveryStorage({ query: migratedQuery(db), now: () => NOW });
  const storage = {
    ...base,
    completeTask: async (args) => {
      db.prepare("UPDATE habitat_ax_task_recoveries SET approval_expires_at = 'not-a-date' WHERE delivery_id = ?").run(RECOVERY_TASK_ID);
      return base.completeTask(args);
    }
  };
  const { service } = replayService(db, { storage });
  const result = await service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n3" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "recovery_approval_expired");
  assert.equal(ledgerRow(db).status, "failed");
  assert.equal(ledgerRow(db).ci_evidence_json, null);
  assert.equal(taskRow(db).state, "blocked");
  assert.equal(taskRow(db).attempts, 1);
  db.close();
});

test("EXP-08 a malformed stored timestamp is refused as a corrupt record, not as an expired one", async () => {
  const db = migratedDb();
  const evidence = JSON.stringify(replayEvidence());
  const result = await completedReplay(db, evidence, { expiresAt: "not-a-date" });
  // A corrupt stored timestamp is not the expiry case. Reconciliation fails closed because the
  // ledger row cannot be validated, and it must not invent a completed record: the row stays
  // pending for an operator, and the task is never rewritten or marked failed.
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.code, "recovery_approval_record_invalid");
  assert.equal(ledgerRow(db).status, "pending");
  assert.equal(ledgerRow(db).failure_code, null);
  assert.equal(ledgerRow(db).ci_evidence_json, null);
  assert.equal(taskRow(db).state, "completed");
  assert.equal(taskRow(db).last_error, evidence, "task evidence is never rewritten");
  assert.equal(taskRow(db).attempts, 1);
  db.close();
});

test("EXP-09 an expiry that changes before ledger finalization is never applied", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  seedPendingRecovery(db, { status: "approved", expiresAt: new Date(NOW + 600_000).toISOString() });
  const base = createD1TaskRecoveryStorage({ query: migratedQuery(db), now: () => NOW });
  const storage = {
    ...base,
    finalize: async (args) => {
      db.prepare("UPDATE habitat_ax_task_recoveries SET approval_expires_at = ? WHERE delivery_id = ?").run(new Date(NOW - 60_000).toISOString(), RECOVERY_TASK_ID);
      return base.finalize(args);
    }
  };
  const { service } = replayService(db, { storage });
  const result = await service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n3" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "recovery_applied_ledger_pending");
  assert.equal(ledgerRow(db).status, "pending");
  assert.equal(ledgerRow(db).ci_evidence_json, null);
  assert.equal(taskRow(db).state, "completed");
  assert.equal(taskRow(db).attempts, 1);
  const replay = await service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n4" });
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.reconciledAfterExpiry, true);
  assert.equal(ledgerRow(db).status, "applied");
  assert.equal(String(ledgerRow(db).ci_evidence_json).includes(REPLAY_APPROVAL_ID), true);
  assert.equal(taskRow(db).state, "completed");
  assert.equal(taskRow(db).attempts, 1);
  db.close();
});

// ── Evidence size ────────────────────────────────────────────────────────────────────────────

test("SIZE-01 small valid evidence still applies", async () => {
  const db = migratedDb();
  const result = await completedReplay(db, JSON.stringify(replayEvidence()));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(ledgerRow(db).status, "applied");
  assert.ok(utf8Bytes(ledgerRow(db).ci_evidence_json) < RECOVERY_EVIDENCE_MAX_BYTES);
  db.close();
});

test("SIZE-02 evidence exactly at the limit is accepted without truncation", async () => {
  const db = migratedDb();
  const json = paddedEvidence(RECOVERY_EVIDENCE_MAX_BYTES);
  assert.equal(utf8Bytes(json), RECOVERY_EVIDENCE_MAX_BYTES);
  const result = await completedReplay(db, json);
  assert.equal(result.ok, true, JSON.stringify(result));
  const stored = ledgerRow(db).ci_evidence_json;
  assert.equal(utf8Bytes(stored), RECOVERY_EVIDENCE_MAX_BYTES);
  assert.equal(JSON.parse(stored).padding.length, JSON.parse(json).padding.length);
  assert.equal(taskRow(db).last_error, json);
  db.close();
});

test("SIZE-03 evidence one byte over the limit is refused, not truncated", async () => {
  const db = migratedDb();
  const json = paddedEvidence(RECOVERY_EVIDENCE_MAX_BYTES + 1);
  assert.equal(utf8Bytes(json), RECOVERY_EVIDENCE_MAX_BYTES + 1);
  const result = await completedReplay(db, json);
  assert.equal(result.ok, false);
  assert.equal(result.code, "recovery_evidence_too_large");
  assert.equal(ledgerRow(db).status, "failed");
  assert.equal(ledgerRow(db).failure_code, "recovery_evidence_too_large");
  assert.equal(ledgerRow(db).ci_evidence_json, null);
  assert.equal(taskRow(db).last_error, json, "the task value is byte-identical");
  assert.equal(taskRow(db).attempts, 1);
  const again = await completedReplayAgain(db);
  assert.equal(again.ok, false);
  assert.equal(again.code, "recovery_evidence_too_large");
  assert.equal(ledgerRow(db).ci_evidence_json, null);
  db.close();
});

async function completedReplayAgain(db) {
  const { service } = replayService(db);
  return service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n5" });
}

test("SIZE-04 the limit counts UTF-8 bytes, not characters", async () => {
  const base = JSON.stringify(replayEvidence({ padding: "" }));
  const chars = Math.ceil((RECOVERY_EVIDENCE_MAX_BYTES + 2 - utf8Bytes(base)) / 2);
  const json = JSON.stringify(replayEvidence({ padding: "é".repeat(chars) }));
  assert.ok(json.length < RECOVERY_EVIDENCE_MAX_BYTES, "character count is under the limit");
  assert.ok(utf8Bytes(json) > RECOVERY_EVIDENCE_MAX_BYTES, "byte count is over the limit");
  const db = migratedDb();
  const result = await completedReplay(db, json);
  assert.equal(result.ok, false);
  assert.equal(result.code, "recovery_evidence_too_large");
  assert.equal(ledgerRow(db).ci_evidence_json, null);
  assert.equal(taskRow(db).last_error, json);
  db.close();
});

test("SIZE-05 large run metadata is measured and bounded", async () => {
  const accepted = migratedDb();
  const bigRuns = [{ ...ciRuns()[0], name: "a".repeat(60_000) }, { ...ciRuns()[1], name: "b".repeat(60_000) }];
  const okJson = JSON.stringify(replayEvidence({ runs: bigRuns }));
  assert.ok(utf8Bytes(okJson) < RECOVERY_EVIDENCE_MAX_BYTES);
  const ok = await completedReplay(accepted, okJson);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ledgerRow(accepted).ci_evidence_json, okJson);
  accepted.close();

  const refused = migratedDb();
  const hugeRuns = [{ ...ciRuns()[0], name: "a".repeat(140_000) }, { ...ciRuns()[1], name: "b".repeat(140_000) }];
  const hugeJson = JSON.stringify(replayEvidence({ runs: hugeRuns }));
  assert.ok(utf8Bytes(hugeJson) > RECOVERY_EVIDENCE_MAX_BYTES);
  const huge = await completedReplay(refused, hugeJson);
  assert.equal(huge.ok, false);
  assert.equal(huge.code, "recovery_evidence_too_large");
  assert.equal(ledgerRow(refused).ci_evidence_json, null);
  refused.close();
});

test("SIZE-06 malformed JSON and serialization failure fail closed", async () => {
  const malformed = validatePersistedRecoveryEvidence("{not json", { row: VALIDATOR_ROW });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.code, "recovery_evidence_malformed");
  const circular = { source: "task-recovery" };
  circular.self = circular;
  const unserializable = validatePersistedRecoveryEvidence(circular, { row: VALIDATOR_ROW });
  assert.equal(unserializable.ok, false);
  assert.equal(unserializable.code, "recovery_evidence_unserializable");
  assert.equal(recoveryEvidenceBytes(null), null);
});

test("SIZE-07 the validator accepts exactly the limit and refuses one byte more", () => {
  const atLimit = paddedEvidence(RECOVERY_EVIDENCE_MAX_BYTES);
  assert.equal(validatePersistedRecoveryEvidence(atLimit, { row: VALIDATOR_ROW }).ok, true);
  const over = paddedEvidence(RECOVERY_EVIDENCE_MAX_BYTES + 1);
  const refused = validatePersistedRecoveryEvidence(over, { row: VALIDATOR_ROW });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "recovery_evidence_too_large");
});

test("SIZE-08 oversized evidence during normal execution writes nothing", async () => {
  const db = migratedDb();
  const prior = "x".repeat(300_000);
  seedRecoveryTask(db, { lastError: prior });
  const { service } = replayService(db);
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1", clientId: "gw-replay" });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  const result = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "recovery_evidence_too_large");
  assert.equal(result.limitBytes, RECOVERY_EVIDENCE_MAX_BYTES);
  assert.equal(taskRow(db).state, "blocked");
  assert.equal(taskRow(db).attempts, 1);
  assert.equal(taskRow(db).last_error, prior, "prior task evidence is preserved exactly");
  assert.equal(ledgerRow(db).status, "approved");
  assert.equal(ledgerRow(db).failure_code, "recovery_evidence_too_large");
  assert.equal(ledgerRow(db).ci_evidence_json, null);
  const again = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n6" });
  assert.equal(again.ok, false);
  assert.equal(again.code, "recovery_evidence_too_large");
  assert.equal(taskRow(db).last_error, prior);
  db.close();
});

test("SIZE-09 the repository refuses oversized evidence on both durable writes", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  seedPendingRecovery(db, { status: "pending" });
  const storage = createD1TaskRecoveryStorage({ query: migratedQuery(db), now: () => NOW });
  const over = paddedEvidence(RECOVERY_EVIDENCE_MAX_BYTES + 1);
  const taskWrite = await storage.completeTask({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, commit: RECOVERY_COMMIT_SHA, evidenceJson: over, at: new Date(NOW).toISOString() });
  assert.equal(taskWrite.ok, false);
  assert.equal(taskWrite.code, "recovery_evidence_too_large");
  assert.equal(taskRow(db).state, "blocked");
  assert.equal(taskRow(db).last_error, null);
  const ledgerWrite = await storage.finalize({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, evidenceJson: over, at: new Date(NOW).toISOString() });
  assert.equal(ledgerWrite.ok, false);
  assert.equal(ledgerWrite.code, "recovery_evidence_too_large");
  assert.equal(ledgerRow(db).status, "pending");
  assert.equal(ledgerRow(db).ci_evidence_json, null);
  const noEvidence = await storage.finalize({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, evidenceJson: null, at: new Date(NOW).toISOString() });
  assert.equal(noEvidence.ok, false);
  assert.equal(noEvidence.code, "recovery_evidence_unserializable");
  assert.equal(ledgerRow(db).status, "pending");
  db.close();
});

// ── Mission 101: authorization race, strict timestamps, fences and recovery ─────────────────────
// Every test below uses the real migration schema and the real storage unless it says otherwise.

const isoAt = (ms) => new Date(ms).toISOString();
const missionPlan = { id: RECOVERY_MISSION_ID, status: "planned", tasks: [{ id: "delivery", external: true, status: "pending" }] };

function realStorage(db) {
  return createD1TaskRecoveryStorage({ query: migratedQuery(db), now: () => NOW });
}

function ledgerApproval(db) {
  return db.prepare("SELECT approval_id, status, failure_code, ci_evidence_json FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
}

test("M101-RACE-01 an approval replaced between read and claim is refused without applying", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: "prior evidence" });
  seedPendingRecovery(db, { status: "approved", expiresAt: isoAt(NOW + 60_000) });
  const base = realStorage(db);
  let replaced = false;
  const storage = {
    ...base,
    claimExecution: async (args) => {
      if (!replaced) {
        replaced = true;
        // The service validated approval A while it was live. Expire it and install approval B
        // before the conditional claim runs, exactly as a replacement would.
        db.prepare("UPDATE habitat_ax_task_recoveries SET approval_expires_at = ? WHERE delivery_id = ?").run(isoAt(NOW - 1000), RECOVERY_TASK_ID);
        const current = db.prepare("SELECT * FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID);
        const replacement = {
          ...current,
          approval_id: "rcv_replacement00001",
          approved_key_id: "owner-2",
          approved_nonce: "n9",
          approved_at: isoAt(NOW),
          approval_expires_at: isoAt(NOW + 600_000),
          status: "approved",
          failure_code: null,
          updated_at: isoAt(NOW)
        };
        assert.equal((await base.replaceStale(replacement, isoAt(NOW))).ok, true);
      }
      return base.claimExecution(args);
    }
  };
  const { service } = replayService(db, { storage });
  const result = await service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n3" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "recovery_approval_changed");
  const ledger = ledgerApproval(db);
  assert.equal(ledger.approval_id, "rcv_replacement00001");
  assert.equal(ledger.status, "approved");
  assert.equal(ledger.ci_evidence_json, null);
  const task = taskRow(db);
  assert.equal(task.state, "blocked");
  assert.equal(task.attempts, 1);
  assert.equal(task.last_error, "prior evidence");
  db.close();
});

test("M101-RACE-02 claimExecution matches the exact approval id", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  seedPendingRecovery(db, { status: "approved", expiresAt: isoAt(NOW + 60_000) });
  const storage = realStorage(db);
  const wrong = await storage.claimExecution({ deliveryId: RECOVERY_TASK_ID, approvalId: "rcv_other000000001", at: isoAt(NOW) });
  assert.equal(wrong.ok, false);
  assert.equal(ledgerApproval(db).status, "approved");
  const right = await storage.claimExecution({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, at: isoAt(NOW) });
  assert.equal(right.ok, true);
  assert.equal(ledgerApproval(db).status, "pending");
  db.close();
});

test("M101-RACE-03 task completion and finalization bind the exact approval id", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  seedPendingRecovery(db, { status: "pending", expiresAt: isoAt(NOW + 60_000) });
  const storage = realStorage(db);
  const evidence = evidenceFor(REPLAY_APPROVAL_ID);
  const wrongTask = await storage.completeTask({ deliveryId: RECOVERY_TASK_ID, approvalId: "rcv_other000000001", commit: RECOVERY_COMMIT_SHA, evidenceJson: evidence, at: isoAt(NOW) });
  assert.equal(wrongTask.ok, false);
  assert.equal(wrongTask.code, "cas_zero_rows");
  assert.equal(taskRow(db).state, "blocked");
  const wrongLedger = await storage.finalize({ deliveryId: RECOVERY_TASK_ID, approvalId: "rcv_other000000001", evidenceJson: evidence, at: isoAt(NOW) });
  assert.equal(wrongLedger.ok, false);
  assert.equal(ledgerApproval(db).status, "pending");
  const correctTask = await storage.completeTask({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, commit: RECOVERY_COMMIT_SHA, evidenceJson: evidence, at: isoAt(NOW) });
  assert.equal(correctTask.ok, true);
  const correctLedger = await storage.finalize({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, evidenceJson: evidence, at: isoAt(NOW) });
  assert.equal(correctLedger.ok, true);
  assert.equal(ledgerApproval(db).status, "applied");
  db.close();
});

test("M101-RACE-04 a successful apply binds ledger, task evidence and approval id together", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: "prior" });
  const { service } = realService(db);
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1" });
  const applied = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(ledgerApproval(db).approval_id, approved.approvalId);
  const marker = JSON.parse(taskRow(db).last_error);
  assert.equal(marker.recovery.approvalId, approved.approvalId);
  assert.equal(applied.evidence.recovery.approvalId, approved.approvalId);
  db.close();
});

test("M101-RACE-05 concurrent execution completes the task once and never mixes approvals", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  const base = realStorage(db);
  let completeCalls = 0;
  const storage = { ...base, completeTask: async (args) => { completeCalls += 1; return base.completeTask(args); } };
  const { service } = replayService(db, { storage });
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1" });
  const results = await Promise.all([
    service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" }),
    service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n3" })
  ]);
  const applied = results.filter((result) => result.ok === true);
  const refused = results.filter((result) => result.ok === false);
  assert.equal(applied.length, 1, JSON.stringify(results));
  assert.equal(refused.length, 1, JSON.stringify(results));
  assert.ok(refused[0].code === "recovery_in_progress" || refused[0].code === "recovery_already_in_progress", JSON.stringify(refused[0]));
  assert.equal(completeCalls, 1);
  assert.equal(ledgerApproval(db).status, "applied");
  assert.equal(JSON.parse(ledgerApproval(db).ci_evidence_json).recovery.approvalId, approved.approvalId);
  assert.equal(taskRow(db).attempts, 1);
  db.close();
});

test("M101-EXP-01 the timestamp contract accepts only canonical millisecond UTC", () => {
  const good = "2026-12-13T01:10:00.123Z";
  assert.equal(recoveryTimestampMs(good), Date.parse(good));
  assert.equal(approvalExpiryMs(good), recoveryTimestampMs(good));
  const bad = [
    undefined, null, "", "   ",
    "2026-12-13T01:10:00Z", "2026-12-13T01:10:00.1Z", "2026-12-13T01:10:00.1234Z",
    "2026-12-13 01:10:00.123Z", "2026-12-13T01:10:00.123+00:00", "2026-12-13T01:10:00.123z",
    "2026-12-13", "now", "2461387.7", " 2026-12-13T01:10:00.123Z ",
    "2026-02-30T00:00:00.000Z", "2026-13-01T00:00:00.000Z", "2026-00-10T00:00:00.000Z",
    "2026-12-13T24:00:00.000Z", "2026-12-13T01:10:60.000Z"
  ];
  for (const value of bad) assert.equal(recoveryTimestampMs(value), null, String(value));
});

test("M101-EXP-02 exact expiry, one millisecond before and one after", () => {
  const expiry = isoAt(NOW + 5000);
  assert.equal(approvalExpired(expiry, NOW + 5000), true);
  assert.equal(approvalExpired(expiry, NOW + 4999), false);
  assert.equal(approvalExpired(expiry, NOW + 5001), true);
});

test("M101-EXP-03 repository SQL rejects every value JavaScript rejects", async () => {
  const bad = ["now", "2461387.7", " 2026-12-13T01:10:00.123Z ", "2026-12-13T01:10:00.1234Z", "2026-12-13", "2026-12-13T01:10:00.123+00:00", "2026-02-30T00:00:00.000Z"];
  for (const expiry of bad) {
    const db = migratedDb();
    seedRecoveryTask(db, { lastError: null });
    seedPendingRecovery(db, { status: "approved", expiresAt: expiry });
    const storage = realStorage(db);
    const claimed = await storage.claimExecution({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, at: isoAt(NOW) });
    assert.equal(claimed.ok, false, expiry);
    assert.equal(ledgerApproval(db).status, "approved", expiry);
    db.close();
  }
});

test("M101-EXP-04 finalize and completeTask reject a non-canonical expiry", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  seedPendingRecovery(db, { status: "pending", expiresAt: "now" });
  const storage = realStorage(db);
  const evidence = evidenceFor(REPLAY_APPROVAL_ID);
  assert.equal((await storage.completeTask({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, commit: RECOVERY_COMMIT_SHA, evidenceJson: evidence, at: isoAt(NOW) })).ok, false);
  assert.equal((await storage.finalize({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, evidenceJson: evidence, at: isoAt(NOW) })).ok, false);
  assert.equal(taskRow(db).state, "blocked");
  assert.equal(ledgerApproval(db).status, "pending");
  assert.equal(ledgerApproval(db).ci_evidence_json, null);
  db.close();
});

test("M101-EXP-05 a fractional millisecond expiry is live in JavaScript and SQL", async () => {
  const db = migratedDb();
  const expiry = isoAt(NOW + 60_000).replace(/\.000Z$/, ".123Z");
  seedRecoveryTask(db, { lastError: null });
  seedPendingRecovery(db, { status: "approved", expiresAt: expiry });
  assert.equal(approvalExpired(expiry, NOW), false);
  const storage = realStorage(db);
  assert.equal((await storage.claimExecution({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, at: isoAt(NOW) })).ok, true);
  db.close();
});

test("M101-FENCE-01 a malformed updated_at fails closed", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  seedPendingRecovery(db, { updatedAt: "not-a-date" });
  const { service } = replayService(db);
  const result = await service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n3" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "recovery_pending_timestamp_invalid");
  assert.equal(ledgerApproval(db).status, "pending");
  assert.equal(taskRow(db).state, "blocked");
  db.close();
});

test("M101-FENCE-02 a fresh pending row refuses and a stale one safely retries", async () => {
  const fresh = migratedDb();
  seedRecoveryTask(fresh, { lastError: null });
  seedPendingRecovery(fresh, { updatedAt: isoAt(NOW) });
  const freshService = replayService(fresh).service;
  const refused = await freshService.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n3" });
  assert.equal(refused.code, "recovery_in_progress");
  assert.equal(ledgerApproval(fresh).status, "pending");
  fresh.close();

  const stale = migratedDb();
  seedRecoveryTask(stale, { lastError: null });
  seedPendingRecovery(stale, { updatedAt: isoAt(NOW - RECOVERY_PENDING_STALE_MS - 1) });
  const staleService = replayService(stale).service;
  const applied = await staleService.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n3" });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(ledgerApproval(stale).status, "applied");
  assert.equal(taskRow(stale).attempts, 1);
  stale.close();
});

test("M101-FENCE-03 the exact five-minute boundary safely retries", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  seedPendingRecovery(db, { updatedAt: isoAt(NOW - RECOVERY_PENDING_STALE_MS) });
  const { service } = replayService(db);
  const applied = await service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n3" });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(ledgerApproval(db).status, "applied");
  db.close();
});

test("M101-FENCE-04 missing, null and whitespace fence timestamps fail closed", async () => {
  for (const value of [null, undefined, "", "   "]) {
    const h = await approvedRecovery();
    const row = h.storage.state.recoveries.get(RECOVERY_TASK_ID);
    row.status = "pending";
    row.updated_at = value;
    row.approved_at = null;
    const result = await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n2" });
    assert.equal(result.code, "recovery_pending_timestamp_invalid", String(value));
    assert.equal(h.storage.state.completeCalls, 0);
    assert.equal(h.storage.state.task.state, "blocked");
  }
});

test("M101-SIZE-10 prior JSON is stored once with its hash and byte count", async () => {
  const db = migratedDb();
  const prior = JSON.stringify({ source: "ci", proof: "keep-me" });
  seedRecoveryTask(db, { lastError: prior });
  const { service } = realService(db);
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1" });
  const applied = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const storedText = taskRow(db).last_error;
  const stored = JSON.parse(storedText);
  assert.equal(stored.priorEvidenceText, prior);
  assert.equal(stored.priorEvidenceSha256, createHash("sha256").update(prior).digest("hex"));
  assert.equal(stored.priorEvidenceBytes, Buffer.byteLength(prior, "utf8"));
  assert.equal(stored.priorEvidence, undefined);
  const escapedPrior = JSON.stringify(prior).slice(1, -1);
  assert.equal(storedText.split(escapedPrior).length - 1, 1, "the prior value appears once");
  db.close();
});

test("M101-SIZE-11 multibyte prior evidence is bounded by UTF-8 bytes", async () => {
  const db = migratedDb();
  const prior = "é".repeat(150_000);
  assert.ok(prior.length < RECOVERY_EVIDENCE_MAX_BYTES);
  assert.ok(Buffer.byteLength(prior, "utf8") > RECOVERY_EVIDENCE_MAX_BYTES);
  seedRecoveryTask(db, { lastError: prior });
  const { service } = realService(db);
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1" });
  const refused = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "recovery_evidence_too_large");
  assert.equal(refused.limitBytes, RECOVERY_EVIDENCE_MAX_BYTES);
  assert.equal(refused.priorEvidenceBytes, Buffer.byteLength(prior, "utf8"));
  assert.equal(taskRow(db).last_error, prior, "the prior bytes are untouched");
  assert.equal(ledgerApproval(db).status, "approved");
  assert.equal(ledgerApproval(db).ci_evidence_json, null);
  db.close();
});

async function documentWithPrior(prior, clock = { ms: NOW }) {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: prior });
  const { service } = replayService(db, { clock });
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1" });
  const applied = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  const stored = taskRow(db).last_error;
  db.close();
  return { applied, stored };
}

test("M101-SIZE-12 maximum-size prior evidence is accepted at the limit and refused one byte over", async () => {
  const probe = "x".repeat(1000);
  const probed = await documentWithPrior(probe);
  assert.equal(probed.applied.ok, true, JSON.stringify(probed.applied));
  const overhead = utf8Bytes(probed.stored) - probe.length;
  let target = RECOVERY_EVIDENCE_MAX_BYTES - overhead;
  for (let i = 0; i < 3; i += 1) {
    const adjusted = overhead + (String(target).length - String(probe.length).length);
    const next = RECOVERY_EVIDENCE_MAX_BYTES - adjusted;
    if (next === target) break;
    target = next;
  }
  const exact = await documentWithPrior("x".repeat(target));
  assert.equal(exact.applied.ok, true, JSON.stringify(exact.applied));
  assert.equal(utf8Bytes(exact.stored), RECOVERY_EVIDENCE_MAX_BYTES);

  const over = await documentWithPrior("x".repeat(target + 1));
  assert.equal(over.applied.ok, false);
  assert.equal(over.applied.code, "recovery_evidence_too_large");
});

test("M101-SIZE-13 the documented owner archive procedure restores recoverability", async () => {
  const db = migratedDb();
  const prior = "x".repeat(300_000);
  const archivedSha256 = createHash("sha256").update(prior).digest("hex");
  const archivedBytes = Buffer.byteLength(prior, "utf8");
  seedRecoveryTask(db, { lastError: prior });
  const clock = { ms: NOW };
  const { service } = replayService(db, { clock });
  const first = await service.approve({ keyId: "owner-1", nonce: "n1" });
  const refused = await service.apply({ approvalId: first.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(refused.code, "recovery_evidence_too_large");
  assert.equal(taskRow(db).last_error, prior);

  // Owner procedure (documented, outside this API): archive the exact value, verify its hash and
  // byte count, then replace the task value with a bounded, identity-bound tombstone.
  const built = buildArchiveTombstone({
    archivedText: prior,
    archivedAt: isoAt(NOW),
    approvedBy: "owner-1",
    reason: "oversized prior evidence archived under the Mission 103 procedure"
  });
  assert.equal(built.ok, true, JSON.stringify(built));
  const tombstone = built.json;
  assert.ok(utf8Bytes(tombstone) < 4096);
  db.prepare("UPDATE habitat_ax_task_deliveries SET last_error = ? WHERE delivery_id = ?").run(tombstone, RECOVERY_TASK_ID);

  clock.ms = NOW + 16 * 60_000;
  const second = await service.approve({ keyId: "owner-1", nonce: "n3" });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.notEqual(second.approvalId, first.approvalId);
  const applied = await service.apply({ approvalId: second.approvalId, keyId: "owner-1", nonce: "n4" });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const stored = JSON.parse(taskRow(db).last_error);
  assert.equal(stored.priorEvidenceText, tombstone);
  assert.equal(stored.priorEvidenceSha256, createHash("sha256").update(tombstone).digest("hex"));
  assert.equal(JSON.parse(stored.priorEvidenceText).archivedSha256, archivedSha256);
  assert.equal(JSON.parse(stored.priorEvidenceText).archivedBytes, archivedBytes);
  db.close();
});

test("M101-FINAL-01 a finalization failure keeps the task and replay finalizes once", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  const base = realStorage(db);
  let completeCalls = 0;
  let failFinalize = true;
  const storage = {
    ...base,
    completeTask: async (args) => { completeCalls += 1; return base.completeTask(args); },
    finalize: async (args) => failFinalize ? { ok: false, code: "recovery_ledger_update_failed" } : base.finalize(args)
  };
  const { service } = replayService(db, { storage });
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1" });
  const first = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(first.ok, false);
  assert.equal(first.code, "recovery_applied_ledger_pending");
  assert.equal(first.taskChanged, true);
  assert.equal(ledgerApproval(db).status, "pending");
  assert.equal(taskRow(db).state, "completed");
  const evidence = taskRow(db).last_error;
  failFinalize = false;
  const replay = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n3" });
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(ledgerApproval(db).status, "applied");
  assert.equal(taskRow(db).last_error, evidence);
  assert.equal(completeCalls, 1, "the task is completed exactly once");
  db.close();
});

test("M101-FINAL-02 expiry between the task CAS and finalization never reports success", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  const clock = { ms: NOW };
  const base = createD1TaskRecoveryStorage({ query: migratedQuery(db), now: () => clock.ms });
  let completeCalls = 0;
  const storage = {
    ...base,
    completeTask: async (args) => {
      const updated = await base.completeTask(args);
      completeCalls += 1;
      if (updated.ok) clock.ms = NOW + 16 * 60_000;
      return updated;
    }
  };
  const { service } = replayService(db, { storage, clock });
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1" });
  const first = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(first.ok, false);
  assert.equal(first.code, "recovery_applied_ledger_pending");
  assert.equal(ledgerApproval(db).status, "pending");
  assert.equal(taskRow(db).state, "completed");
  const evidence = taskRow(db).last_error;
  assert.equal(JSON.parse(evidence).recovery.approvalId, approved.approvalId);
  const replay = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n3" });
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.reconciledAfterExpiry, true);
  assert.equal(ledgerApproval(db).status, "applied");
  assert.equal(String(ledgerApproval(db).ci_evidence_json), evidence);
  assert.equal(taskRow(db).last_error, evidence);
  assert.equal(completeCalls, 1, "the task is completed exactly once");
  db.close();
});

test("M101-FINAL-03 an applied replay revalidates the stored evidence", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  const { service } = realService(db);
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1" });
  const applied = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(applied.ok, true);
  const stored = JSON.parse(db.prepare("SELECT ci_evidence_json FROM habitat_ax_task_recoveries WHERE delivery_id = ?").get(RECOVERY_TASK_ID).ci_evidence_json);
  stored.recovery.approvalId = "rcv_other000000001";
  db.prepare("UPDATE habitat_ax_task_recoveries SET ci_evidence_json = ? WHERE delivery_id = ?").run(JSON.stringify(stored), RECOVERY_TASK_ID);
  const replay = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n3" });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, "recovery_evidence_approval_mismatch");
  assert.equal(replay.evidence, undefined);
  db.close();
});

test("M101-F-01 finalization clears a stale failure code", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  let calls = 0;
  const ci = makeCi();
  const verify = ci.verify;
  const { service } = replayService(db, {
    ciVerifier: async (args) => { calls += 1; return calls === 1 ? { ok: false, code: "ci_verifier_unavailable" } : verify(args); }
  });
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1" });
  const failed = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(failed.code, "ci_verifier_unavailable");
  assert.equal(ledgerApproval(db).failure_code, "ci_verifier_unavailable");
  const applied = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n3" });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(ledgerApproval(db).status, "applied");
  assert.equal(ledgerApproval(db).failure_code, null);
  db.close();
});

test("M101-F-02 a malformed lease timestamp fails closed", () => {
  for (const value of ["not-a-date", "now", "2461387.7", "2026-12-12T20:17:20Z"]) {
    const result = checkPreconditions({ task: baseTask({ lease_expires_at: value }), mission: missionPlan, nowMs: NOW });
    assert.equal(result.ok, false, value);
    assert.equal(result.code, "recovery_lease_timestamp_invalid", value);
  }
  assert.equal(checkPreconditions({ task: baseTask({ lease_expires_at: "" }), mission: missionPlan, nowMs: NOW }).ok, true);
  assert.equal(checkPreconditions({ task: baseTask({ lease_expires_at: "2026-12-12T20:17:20.706Z" }), mission: missionPlan, nowMs: NOW }).ok, true);
});

test("M101-F-03 the recovery failure detail carries the evidence limits", () => {
  const full = recoveryFailureDetail({ code: "recovery_evidence_too_large", limitBytes: RECOVERY_EVIDENCE_MAX_BYTES, priorEvidenceBytes: 300_000, taskChanged: true });
  assert.equal(full.limitBytes, RECOVERY_EVIDENCE_MAX_BYTES);
  assert.equal(full.priorEvidenceBytes, 300_000);
  assert.equal(full.taskChanged, true);
  assert.deepEqual(recoveryFailureDetail({ approvalId: "rcv_x" }), { approvalId: "rcv_x", taskChanged: false });
});

test("M101-F-04 an expired pending row needs a failed transition before replacement", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  seedPendingRecovery(db, { expiresAt: isoAt(NOW - 60_000) });
  const { service } = replayService(db);
  const early = await service.approve({ keyId: "owner-1", nonce: "n1" });
  assert.equal(early.ok, false);
  assert.equal(early.code, "recovery_already_approved");
  const expired = await service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n2" });
  assert.equal(expired.code, "recovery_approval_expired");
  assert.equal(ledgerApproval(db).status, "failed");
  const renewed = await service.approve({ keyId: "owner-1", nonce: "n3" });
  assert.equal(renewed.ok, true, JSON.stringify(renewed));
  const applied = await service.apply({ approvalId: renewed.approvalId, keyId: "owner-1", nonce: "n4" });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  db.close();
});

test("M101-F-05 approval replay uses the same applied validator after a completed task", async () => {
  const h = await approvedRecovery();
  await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n2" });
  const replay = await h.service.approve({ keyId: "owner-1", nonce: "n3" });
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replay, true);
  assert.equal(replay.status, "applied");
});

// ── Mission 103: SQL parity, trusted clock, fence and archive authorization ─────────────────────

function newApprovalRecord(overrides = {}) {
  return {
    delivery_id: RECOVERY_TASK_ID,
    approval_id: "rcv_new0000000001",
    mission_id: RECOVERY_MISSION_ID,
    commit_sha: RECOVERY_COMMIT_SHA,
    task_kind: "ci.status",
    directive: DIR,
    approval_statement: "task-recovery:v1:approve:" + RECOVERY_TASK_ID + ":" + RECOVERY_MISSION_ID + ":" + RECOVERY_COMMIT_SHA,
    approved_key_id: "owner-1",
    approved_nonce: "n1",
    approved_at: isoAt(NOW),
    approval_expires_at: isoAt(NOW + 60_000),
    requested_by_client_id: null,
    created_at: isoAt(NOW),
    updated_at: isoAt(NOW),
    ...overrides
  };
}

async function directClaim(expiry) {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  seedPendingRecovery(db, { status: "approved", expiresAt: expiry });
  const result = await realStorage(db).claimExecution({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, at: isoAt(NOW) });
  const ledger = ledgerApproval(db);
  db.close();
  return { result, ledger };
}

test("M103-PARITY-01 hour 24 is rejected by JavaScript and by the repository", async () => {
  const value = "2026-12-13T24:00:00.000Z";
  assert.equal(recoveryTimestampMs(value), null);
  const claimed = await directClaim(value);
  assert.equal(claimed.result.ok, false);
  assert.equal(claimed.ledger.status, "approved");
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  seedPendingRecovery(db, { status: "approved", expiresAt: value });
  const { service } = replayService(db);
  const applied = await service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n3" });
  assert.equal(applied.ok, false);
  assert.equal(applied.code, "recovery_approval_expired");
  assert.equal(ledgerApproval(db).status, "approved");
  db.close();
});

test("M103-PARITY-02 the last millisecond of the day is valid in both layers", async () => {
  const value = "2026-12-13T23:59:59.999Z";
  assert.equal(recoveryTimestampMs(value), Date.parse(value));
  const claimed = await directClaim(value);
  assert.equal(claimed.result.ok, true);
  assert.equal(claimed.ledger.status, "pending");
});

test("M103-PARITY-03 leap days, month/day ranges and year boundaries", async () => {
  const accepted = [
    "2028-02-29T00:00:00.000Z",
    "2026-12-31T23:59:59.999Z",
    "2027-01-01T00:00:00.000Z"
  ];
  const rejected = [
    "2027-02-29T00:00:00.000Z",
    "2026-02-30T00:00:00.000Z",
    "2026-00-10T00:00:00.000Z",
    "2026-13-01T00:00:00.000Z",
    "2026-12-00T00:00:00.000Z",
    "2026-12-32T00:00:00.000Z",
    "2026-12-13T23:60:00.000Z",
    "2026-12-13T23:59:60.000Z"
  ];
  for (const value of accepted) assert.notEqual(recoveryTimestampMs(value), null, "js " + value);
  for (const value of rejected) assert.equal(recoveryTimestampMs(value), null, "js " + value);
  for (const value of accepted) assert.equal((await directClaim(value)).result.ok, true, "sql " + value);
  for (const value of rejected) assert.equal((await directClaim(value)).result.ok, false, "sql " + value);
});

test("M103-PARITY-04 only three fractional digits are supported", async () => {
  const accepted = [
    "2026-12-13T01:10:00.000Z",
    "2026-12-13T01:10:00.123Z",
    "2026-12-13T01:10:00.999Z"
  ];
  const rejected = [
    "2026-12-13T01:10:00.1Z",
    "2026-12-13T01:10:00.12Z",
    "2026-12-13T01:10:00.1234Z",
    "2026-12-13T01:10:00.000500Z",
    "2026-12-13T01:10:00Z"
  ];
  for (const value of accepted) assert.notEqual(recoveryTimestampMs(value), null, value);
  for (const value of rejected) assert.equal(recoveryTimestampMs(value), null, value);
  for (const value of accepted) assert.equal((await directClaim(value)).result.ok, true, "sql " + value);
  for (const value of rejected) assert.equal((await directClaim(value)).result.ok, false, "sql " + value);
});

test("M103-INSERT-01 insertion refuses a malformed or impossible expiry", async () => {
  for (const expiry of ["not-a-date", "now", "2461387.7", " 2026-12-13T01:10:00.000Z ", "2026-12-13T24:00:00.000Z", "2026-02-30T00:00:00.000Z", "2026-12-13T01:10:00Z"]) {
    const db = migratedDb();
    seedRecoveryTask(db, { lastError: null });
    const storage = realStorage(db);
    const inserted = await storage.insertApproval(newApprovalRecord({ approval_expires_at: expiry }));
    assert.equal(inserted.ok, false, expiry);
    assert.equal(inserted.code, "recovery_approval_timestamp_invalid", expiry);
    assert.equal(await storage.getRecovery(RECOVERY_TASK_ID), null, expiry);
    db.close();
  }
});

test("M103-REPLACE-01 replacement refuses a malformed new expiry and keeps the old row", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  seedPendingRecovery(db, { status: "approved", expiresAt: isoAt(NOW - 60_000) });
  const storage = realStorage(db);
  const replaced = await storage.replaceStale(newApprovalRecord({ approval_expires_at: "2026-12-13T24:00:00.000Z" }));
  assert.equal(replaced.ok, false);
  assert.equal(replaced.code, "recovery_approval_timestamp_invalid");
  assert.equal(ledgerApproval(db).approval_id, REPLAY_APPROVAL_ID);
  assert.equal(ledgerApproval(db).status, "approved");
  db.close();
});

test("M103-CLOCK-01 a caller-supplied at value cannot revive an expired approval", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  seedPendingRecovery(db, { status: "approved", expiresAt: isoAt(NOW - 1000) });
  const storage = realStorage(db);
  for (const at of [isoAt(NOW - 3_600_000), "not-a-date", "now", undefined]) {
    const claimed = await storage.claimExecution({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, at });
    assert.equal(claimed.ok, false, String(at));
    assert.equal(ledgerApproval(db).status, "approved", String(at));
  }
  db.prepare("UPDATE habitat_ax_task_recoveries SET approval_expires_at = ? WHERE delivery_id = ?").run(isoAt(NOW + 60_000), RECOVERY_TASK_ID);
  const claimed = await storage.claimExecution({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, at: isoAt(NOW + 3_600_000) });
  assert.equal(claimed.ok, true);
  assert.equal(ledgerApproval(db).status, "pending");
  db.close();
});

test("M103-FENCE-05 an empty updated_at never falls back to a stale approved_at", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  seedPendingRecovery(db, { updatedAt: "" });
  db.prepare("UPDATE habitat_ax_task_recoveries SET approved_at = ? WHERE delivery_id = ?").run(isoAt(NOW - 300_001), RECOVERY_TASK_ID);
  const { service } = replayService(db);
  const result = await service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n3" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "recovery_pending_timestamp_invalid");
  assert.equal(ledgerApproval(db).status, "pending");
  assert.equal(taskRow(db).state, "blocked");
  db.close();
});

test("M103-ARCHIVE-01 the digest is computed from the exact original string", () => {
  const text = JSON.stringify({ b: 1, a: ["é", "\u0000"], nested: { x: true } });
  const digest = archiveEvidenceDigest(text);
  assert.equal(digest.sha256, createHash("sha256").update(text, "utf8").digest("hex"));
  assert.equal(digest.bytes, Buffer.byteLength(text, "utf8"));
  assert.equal(archiveEvidenceDigest(null), null);
  assert.equal(archiveEvidenceDigest({}), null);
});

test("M103-ARCHIVE-02 the tombstone is deterministic, bounded and identity-bound", () => {
  const text = "x".repeat(300_000);
  const input = { archivedText: text, archivedAt: isoAt(NOW), approvedBy: "owner-1", reason: "manual archive" };
  const first = buildArchiveTombstone(input);
  const second = buildArchiveTombstone(input);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.tombstone.source, RECOVERY_ARCHIVE_SOURCE);
  assert.equal(first.tombstone.deliveryId, RECOVERY_TASK_ID);
  assert.equal(first.tombstone.missionId, RECOVERY_MISSION_ID);
  assert.equal(first.tombstone.commit, RECOVERY_COMMIT_SHA);
  assert.equal(first.tombstone.archivedSha256, createHash("sha256").update(text).digest("hex"));
  assert.equal(first.tombstone.archivedBytes, 300_000);
  assert.equal(first.json, second.json);
  assert.deepEqual(first.tombstone, second.tombstone);
  assert.ok(utf8Bytes(first.json) < 4096);
  const checked = validateArchiveTombstone(first.json);
  assert.equal(checked.ok, true);
  assert.equal(checked.applies, true);
  assert.equal(checked.archivedSha256, first.tombstone.archivedSha256);
  assert.equal(checked.archivedBytes, 300_000);
});

test("M103-ARCHIVE-03 changed fields, identity and impossible time are refused", () => {
  const built = buildArchiveTombstone({ archivedText: "original", archivedAt: isoAt(NOW), approvedBy: "owner-1", reason: "manual archive" });
  assert.equal(built.ok, true);
  const base = JSON.parse(built.json);
  const copy = (patch) => JSON.stringify({ ...base, ...patch });
  assert.equal(validateArchiveTombstone(copy({ archivedSha256: "0".repeat(64) })).code, "recovery_prior_archive_statement_mismatch");
  assert.equal(validateArchiveTombstone(copy({ reason: "changed" })).code, "recovery_prior_archive_statement_mismatch");
  assert.equal(validateArchiveTombstone(copy({ archiveStatement: "changed" })).code, "recovery_prior_archive_statement_mismatch");
  assert.equal(validateArchiveTombstone(copy({ deliveryId: "tsk_other" })).code, "recovery_prior_archive_identity_mismatch");
  assert.equal(validateArchiveTombstone(copy({ missionId: "msn_other" })).code, "recovery_prior_archive_identity_mismatch");
  assert.equal(validateArchiveTombstone(copy({ commit: "0".repeat(40) })).code, "recovery_prior_archive_identity_mismatch");
  assert.equal(validateArchiveTombstone(built.json, { missionId: "msn_other" }).code, "recovery_prior_archive_identity_mismatch");
  assert.equal(validateArchiveTombstone(copy({ archivedBytes: -1 })).code, "recovery_prior_archive_invalid");
  assert.equal(validateArchiveTombstone(copy({ archivedAt: "2026-02-30T00:00:00.000Z" })).code, "recovery_prior_archive_invalid");
  assert.equal(validateArchiveTombstone("{not json").applies, false);
  assert.equal(validateArchiveTombstone(JSON.stringify({ source: "other" })).applies, false);
});

test("M103-ARCHIVE-04 the service refuses to approve over an invalid tombstone", async () => {
  const foreign = buildArchiveTombstone({ missionId: "msn_other", archivedText: "original", archivedAt: isoAt(NOW), approvedBy: "owner-1", reason: "manual archive" });
  assert.equal(foreign.ok, true);
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: foreign.json });
  const { service } = realService(db);
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1" });
  assert.equal(approved.ok, false);
  assert.equal(approved.code, "recovery_prior_archive_identity_mismatch");
  assert.equal(await realStorage(db).getRecovery(RECOVERY_TASK_ID), null);
  db.close();
});

test("M103-ARCHIVE-05 a valid tombstone is recoverable and attribution survives", async () => {
  const built = buildArchiveTombstone({ archivedText: "archived original", archivedAt: isoAt(NOW), approvedBy: "owner-1", reason: "manual archive" });
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: built.json });
  const { service } = realService(db);
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1" });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  const applied = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const evidence = JSON.parse(taskRow(db).last_error);
  assert.equal(evidence.priorEvidenceText, built.json);
  assert.equal(evidence.priorEvidenceSha256, createHash("sha256").update(built.json).digest("hex"));
  assert.equal(evidence.priorEvidenceBytes, Buffer.byteLength(built.json, "utf8"));
  assert.equal(JSON.parse(evidence.priorEvidenceText).archivedSha256, createHash("sha256").update("archived original").digest("hex"));
  db.close();
});

test("M103-ARCHIVE-06 duplicate archive and replay are idempotent", async () => {
  const built = buildArchiveTombstone({ archivedText: "original", archivedAt: isoAt(NOW), approvedBy: "owner-1", reason: "manual archive" });
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: built.json });
  const base = realStorage(db);
  let completeCalls = 0;
  const storage = { ...base, completeTask: async (args) => { completeCalls += 1; return base.completeTask(args); } };
  const { service } = replayService(db, { storage });
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1" });
  const first = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(first.ok, true);
  const ledgerEvidence = ledgerApproval(db).ci_evidence_json;
  const replay = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n3" });
  assert.equal(replay.ok, true);
  assert.equal(replay.replay, true);
  assert.equal(ledgerApproval(db).ci_evidence_json, ledgerEvidence);
  assert.equal(completeCalls, 1);
  assert.equal(JSON.parse(ledgerEvidence).priorEvidenceText, built.json);
  db.close();
});

test("M103-ARCHIVE-07 concurrent archive recoveries complete the task once", async () => {
  const built = buildArchiveTombstone({ archivedText: "original", archivedAt: isoAt(NOW), approvedBy: "owner-1", reason: "manual archive" });
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: built.json });
  const base = realStorage(db);
  let completeCalls = 0;
  const storage = { ...base, completeTask: async (args) => { completeCalls += 1; return base.completeTask(args); } };
  const { service } = replayService(db, { storage });
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1" });
  const [first, second] = await Promise.all([
    service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" }),
    service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n3" })
  ]);
  for (const result of [first, second]) {
    if (!result.ok) assert.ok(["recovery_in_progress", "recovery_already_in_progress"].includes(result.code), JSON.stringify(result));
  }
  assert.ok([first, second].some((result) => result.ok && result.status === "applied"), JSON.stringify([first, second]));
  assert.equal(completeCalls, 1, "one task completion for one approval");
  assert.equal(ledgerApproval(db).status, "applied");
  assert.equal(JSON.parse(ledgerApproval(db).ci_evidence_json).priorEvidenceText, built.json);
  db.close();
});

test("M103-BIND-01 release is bound to the exact approval id", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  seedPendingRecovery(db, { status: "approved", expiresAt: isoAt(NOW + 60_000) });
  const storage = realStorage(db);
  await storage.claimExecution({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID });
  await storage.release({ deliveryId: RECOVERY_TASK_ID, approvalId: "rcv_other000000001", code: "wrong" });
  assert.equal(ledgerApproval(db).status, "pending");
  await storage.release({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, code: "right" });
  assert.equal(ledgerApproval(db).status, "approved");
  db.close();
});

test("M103-BIND-02 fail is bound to the exact approval id", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  seedPendingRecovery(db, { status: "approved", expiresAt: isoAt(NOW + 60_000) });
  const storage = realStorage(db);
  await storage.claimExecution({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID });
  await storage.fail({ deliveryId: RECOVERY_TASK_ID, approvalId: "rcv_other000000001", code: "wrong" });
  assert.equal(ledgerApproval(db).status, "pending");
  await storage.fail({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, code: "right" });
  assert.equal(ledgerApproval(db).status, "failed");
  db.close();
});

// ── Mission 105: repository finalization, replay attribution and mandatory cleanup IDs ──────────

async function claimedLedger(prior = null) {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: prior });
  seedPendingRecovery(db, { status: "approved" });
  const storage = realStorage(db);
  const claimed = await storage.claimExecution({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID });
  assert.equal(claimed.ok, true, JSON.stringify(claimed));
  return { db, storage };
}

test("M105-FIN-01 the repository finalizer refuses arbitrary, foreign and inconsistent evidence", async () => {
  const base = replayEvidence();
  const cases = [
    ["arbitrary JSON", "{}", "recovery_evidence_source_mismatch"],
    ["malformed JSON", "{not json", "recovery_evidence_malformed"],
    ["wrong source", JSON.stringify({ ...base, source: "other" }), "recovery_evidence_source_mismatch"],
    ["wrong approval", evidenceFor("rcv_foreign00000001"), "recovery_evidence_approval_mismatch"],
    ["wrong task", evidenceFor(REPLAY_APPROVAL_ID, { recovery: { taskId: "tsk_other" } }), "recovery_evidence_task_mismatch"],
    ["wrong mission", evidenceFor(REPLAY_APPROVAL_ID, { recovery: { missionId: "msn_other" } }), "recovery_evidence_mission_mismatch"],
    ["wrong commit", evidenceFor(REPLAY_APPROVAL_ID, { recovery: { commit: "0".repeat(40) } }), "recovery_evidence_commit_mismatch"],
    ["wrong owner", evidenceFor(REPLAY_APPROVAL_ID, { recovery: { approvedBy: "owner-other" } }), "recovery_evidence_owner_mismatch"],
    ["missing runs", evidenceFor(REPLAY_APPROVAL_ID, { runs: [] }), "ci_evidence_empty"],
    ["duplicate runs", evidenceFor(REPLAY_APPROVAL_ID, { runs: [ciRuns()[0], ciRuns()[0]] }), "ci_run_duplicate"],
    ["foreign run commit", evidenceFor(REPLAY_APPROVAL_ID, { runs: [{ ...ciRuns()[0], headSha: "0".repeat(40) }, ciRuns()[1]] }), "ci_run_commit_mismatch"],
    ["wrong run ids", evidenceFor(REPLAY_APPROVAL_ID, { recovery: { runIds: ["501"] } }), "recovery_evidence_inconsistent"],
    ["wrong prior digest", JSON.stringify({ ...base, priorEvidenceText: "prior", priorEvidenceSha256: "0".repeat(64), priorEvidenceBytes: 5 }), "recovery_evidence_prior_mismatch"],
    ["oversized evidence", "x".repeat(RECOVERY_EVIDENCE_MAX_BYTES + 1), "recovery_evidence_too_large"]
  ];
  for (const [label, evidence, code] of cases) {
    const { db, storage } = await claimedLedger();
    const result = await storage.finalize({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, evidenceJson: evidence });
    assert.equal(result.ok, false, label);
    assert.equal(result.code, code, label + ": " + JSON.stringify(result));
    assert.equal(ledgerApproval(db).status, "pending", label);
    assert.equal(ledgerApproval(db).ci_evidence_json, null, label);
    assert.equal(taskRow(db).state, "blocked", label);
    db.close();
  }
});

test("M105-FIN-02 valid evidence still finalizes once after the task CAS", async () => {
  const { db, storage } = await claimedLedger("true prior");
  const evidence = evidenceFor(REPLAY_APPROVAL_ID);
  const task = await storage.completeTask({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, commit: RECOVERY_COMMIT_SHA, evidenceJson: evidence });
  assert.equal(task.ok, true, JSON.stringify(task));
  const first = await storage.finalize({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, evidenceJson: evidence });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(ledgerApproval(db).status, "applied");
  assert.equal(ledgerApproval(db).ci_evidence_json, evidence);
  const second = await storage.finalize({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, evidenceJson: evidence });
  assert.equal(second.ok, false);
  db.close();
});

test("M105-FIN-03 the finalizer cannot manufacture an applied row while the task is blocked", async () => {
  const { db, storage } = await claimedLedger();
  const evidence = evidenceFor(REPLAY_APPROVAL_ID);
  const early = await storage.finalize({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, evidenceJson: evidence });
  assert.equal(early.ok, false);
  assert.equal(ledgerApproval(db).status, "pending");
  assert.equal(ledgerApproval(db).ci_evidence_json, null);
  assert.equal(taskRow(db).state, "blocked");
  const task = await storage.completeTask({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, commit: RECOVERY_COMMIT_SHA, evidenceJson: evidence });
  assert.equal(task.ok, true);
  assert.equal((await storage.finalize({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, evidenceJson: evidence })).ok, true);
  db.close();
});

test("M105-FIN-04 ledger evidence must equal the completed task proof", async () => {
  const { db, storage } = await claimedLedger();
  const evidence = evidenceFor(REPLAY_APPROVAL_ID);
  const other = evidenceFor(REPLAY_APPROVAL_ID, { recovery: { verifiedAt: isoAt(NOW + 1) } });
  assert.notEqual(evidence, other);
  assert.equal((await storage.completeTask({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, commit: RECOVERY_COMMIT_SHA, evidenceJson: evidence })).ok, true);
  const mismatch = await storage.finalize({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, evidenceJson: other });
  assert.equal(mismatch.ok, false);
  assert.equal(ledgerApproval(db).status, "pending");
  assert.equal((await storage.finalize({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, evidenceJson: evidence })).ok, true);
  db.close();
});

test("M105-REPLAY-01 applied replay recomputes the exact prior bytes", async () => {
  const prior = "caf\u00e9\r\nline two ";
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: prior });
  const { service } = realService(db);
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1" });
  const applied = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const base = JSON.parse(ledgerApproval(db).ci_evidence_json);
  assert.equal(base.priorEvidenceText, prior);
  assert.equal(base.priorEvidenceSha256, createHash("sha256").update(prior, "utf8").digest("hex"));
  assert.equal(base.priorEvidenceBytes, Buffer.byteLength(prior, "utf8"));
  const variants = [
    ["one byte", (e) => { e.priorEvidenceText = prior.replace("caf\u00e9", "cafe"); }],
    ["combining characters", (e) => { e.priorEvidenceText = "cafe\u0301\r\nline two "; }],
    ["CRLF to LF", (e) => { e.priorEvidenceText = prior.replace("\r\n", "\n"); }],
    ["trailing whitespace", (e) => { e.priorEvidenceText = prior + " "; }],
    ["wrong digest", (e) => { e.priorEvidenceSha256 = "0".repeat(64); }],
    ["wrong byte count", (e) => { e.priorEvidenceBytes = e.priorEvidenceBytes + 1; }],
    ["missing digest", (e) => { delete e.priorEvidenceSha256; }],
    ["missing byte count", (e) => { delete e.priorEvidenceBytes; }]
  ];
  for (const [label, mutate] of variants) {
    const copy = JSON.parse(JSON.stringify(base));
    mutate(copy);
    db.prepare("UPDATE habitat_ax_task_recoveries SET ci_evidence_json = ? WHERE delivery_id = ?").run(JSON.stringify(copy), RECOVERY_TASK_ID);
    const replay = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n3" });
    assert.equal(replay.ok, false, label);
    assert.equal(replay.code, "recovery_evidence_prior_mismatch", label + ": " + JSON.stringify(replay));
  }
  db.prepare("UPDATE habitat_ax_task_recoveries SET ci_evidence_json = ? WHERE delivery_id = ?").run(JSON.stringify(base), RECOVERY_TASK_ID);
  const replay = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n4" });
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.evidence.priorEvidenceText, prior);
  db.close();
});

test("M105-REPLAY-02 applied replay binds every identity field and run set", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  const { service } = realService(db);
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1" });
  assert.equal((await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" })).ok, true);
  const base = JSON.parse(ledgerApproval(db).ci_evidence_json);
  const variants = [
    ["source", (e) => { e.source = "other"; }, "recovery_evidence_source_mismatch"],
    ["approval", (e) => { e.recovery.approvalId = "rcv_foreign00000001"; }, "recovery_evidence_approval_mismatch"],
    ["task", (e) => { e.recovery.taskId = "tsk_other"; }, "recovery_evidence_task_mismatch"],
    ["mission", (e) => { e.recovery.missionId = "msn_other"; }, "recovery_evidence_mission_mismatch"],
    ["commit", (e) => { e.recovery.commit = "0".repeat(40); }, "recovery_evidence_commit_mismatch"],
    ["owner", (e) => { e.recovery.approvedBy = "owner-other"; }, "recovery_evidence_owner_mismatch"],
    ["run ids", (e) => { e.recovery.runIds = ["501"]; }, "recovery_evidence_inconsistent"],
    ["empty runs", (e) => { e.runs = []; }, "ci_evidence_empty"],
    ["duplicate runs", (e) => { e.runs = [ciRuns()[0], ciRuns()[0]]; }, "ci_run_duplicate"]
  ];
  for (const [label, mutate, code] of variants) {
    const copy = JSON.parse(JSON.stringify(base));
    mutate(copy);
    db.prepare("UPDATE habitat_ax_task_recoveries SET ci_evidence_json = ? WHERE delivery_id = ?").run(JSON.stringify(copy), RECOVERY_TASK_ID);
    const replay = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n3" });
    assert.equal(replay.ok, false, label);
    assert.equal(replay.code, code, label + ": " + JSON.stringify(replay));
  }
  db.prepare("UPDATE habitat_ax_task_recoveries SET ci_evidence_json = ? WHERE delivery_id = ?").run(JSON.stringify(base), RECOVERY_TASK_ID);
  assert.equal((await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n4" })).ok, true);
  db.close();
});

test("M105-REPLAY-03 applied replay uses the ledger proof and ignores later task edits", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: "ledger prior" });
  const { service } = realService(db);
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1" });
  const applied = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(applied.ok, true);
  const ledgerEvidence = ledgerApproval(db).ci_evidence_json;
  db.prepare("UPDATE habitat_ax_task_deliveries SET last_error = ? WHERE delivery_id = ?").run("changed task proof", RECOVERY_TASK_ID);
  const replay = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n3" });
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.evidence.priorEvidenceText, "ledger prior");
  assert.equal(ledgerApproval(db).ci_evidence_json, ledgerEvidence);
  db.prepare("UPDATE habitat_ax_task_recoveries SET approval_expires_at = ? WHERE delivery_id = ?").run(isoAt(NOW - 60_000), RECOVERY_TASK_ID);
  const afterExpiry = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n4" });
  assert.equal(afterExpiry.ok, true, "an applied recovery stays readable after its approval expiry");
  db.prepare("UPDATE habitat_ax_task_recoveries SET ci_evidence_json = ? WHERE delivery_id = ?").run("{}", RECOVERY_TASK_ID);
  const tampered = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n5" });
  assert.equal(tampered.ok, false, "tampered evidence is never returned as applied, even after expiry");
  db.close();
});

test("M105-BIND-01 release requires the exact approval id", async () => {
  for (const [label, id, code] of [["missing", undefined, "recovery_approval_id_required"], ["empty", "", "recovery_approval_id_required"], ["wrong", "rcv_other000000001", "recovery_approval_mismatch"]]) {
    const db = migratedDb();
    seedRecoveryTask(db, { lastError: null });
    seedPendingRecovery(db, { status: "pending" });
    const storage = realStorage(db);
    const result = await storage.release({ deliveryId: RECOVERY_TASK_ID, approvalId: id, code: "probe" });
    assert.equal(result.ok, false, label);
    assert.equal(result.code, code, label);
    assert.equal(ledgerApproval(db).status, "pending", label);
    db.close();
  }
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  seedPendingRecovery(db, { status: "pending" });
  const storage = realStorage(db);
  const correct = await storage.release({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, code: "right" });
  assert.equal(correct.ok, true);
  assert.equal(ledgerApproval(db).status, "approved");
  db.close();
});

test("M105-BIND-02 fail requires the exact approval id", async () => {
  for (const [label, id, code] of [["missing", undefined, "recovery_approval_id_required"], ["empty", "", "recovery_approval_id_required"], ["wrong", "rcv_other000000001", "recovery_approval_mismatch"]]) {
    const db = migratedDb();
    seedRecoveryTask(db, { lastError: null });
    seedPendingRecovery(db, { status: "pending" });
    const storage = realStorage(db);
    const result = await storage.fail({ deliveryId: RECOVERY_TASK_ID, approvalId: id, code: "probe" });
    assert.equal(result.ok, false, label);
    assert.equal(result.code, code, label);
    assert.equal(ledgerApproval(db).status, "pending", label);
    db.close();
  }
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  seedPendingRecovery(db, { status: "approved" });
  const storage = realStorage(db);
  const correct = await storage.fail({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, code: "right" });
  assert.equal(correct.ok, true);
  assert.equal(ledgerApproval(db).status, "failed");
  db.close();
});

// ── Mission 122: crash/expiry reconciliation ────────────────────────────────────────────────────

test("M122-01 a crash after completion reconciles after the 15-minute approval window", async () => {
  const db = migratedDb();
  const prior = JSON.stringify({ reason: "ci.status waiting", class: "blocked" });
  seedRecoveryTask(db, { lastError: prior });
  const clock = { ms: NOW };
  const base = createD1TaskRecoveryStorage({ query: migratedQuery(db), now: () => clock.ms });
  let completeCalls = 0;
  let failFinalize = true;
  const storage = {
    ...base,
    completeTask: async (args) => { const result = await base.completeTask(args); if (result.ok) completeCalls += 1; return result; },
    finalize: async () => (failFinalize ? { ok: false, code: "recovery_ledger_update_failed" } : base.finalize())
  };
  const { service } = replayService(db, { storage, clock });
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1" });
  const first = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(first.ok, false);
  assert.equal(first.code, "recovery_applied_ledger_pending");
  assert.equal(completeCalls, 1);
  const durableEvidence = taskRow(db).last_error;
  assert.equal(ledgerRow(db).status, "pending");

  // The worker never retries. The approval expires. A later reconciliation must still record the
  // completion that already committed, and must never write the task again.
  clock.ms = NOW + 16 * 60_000;
  failFinalize = false;
  const replay = await service.apply({ approvalId: approved.approvalId, keyId: "owner-1", nonce: "n3" });
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replay, true);
  assert.equal(replay.reconciledAfterExpiry, true);
  assert.equal(ledgerRow(db).status, "applied");
  assert.equal(String(ledgerRow(db).ci_evidence_json), durableEvidence);
  assert.equal(taskRow(db).state, "completed");
  assert.equal(taskRow(db).attempts, 1);
  assert.equal(completeCalls, 1, "the task is completed exactly once");
  assert.equal(taskRow(db).last_error, durableEvidence, "the task evidence is not rewritten");
  db.close();
});

test("M122-02 an expired approval with a blocked task still writes nothing", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: "ci.status waiting: 1 workflow run(s) are not complete" });
  seedPendingRecovery(db, { expiresAt: new Date(NOW - 60_000).toISOString() });
  const { result, ledger, task } = await replayCase(db);
  assert.equal(result.ok, false);
  assert.equal(result.code, "recovery_approval_expired");
  assert.notEqual(result.status, "applied");
  assert.equal(ledger.status, "failed");
  assert.equal(ledger.ci_evidence_json, null);
  assert.equal(task.state, "blocked");
  assert.equal(task.attempts, 1);
  assert.equal(task.last_error, "ci.status waiting: 1 workflow run(s) are not complete");
  db.close();
});

test("M122-03 altered completion evidence is never reconciled as applied", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  const tampered = replayEvidence();
  tampered.runs[0] = { ...tampered.runs[0], conclusion: "failure" };
  const raw = JSON.stringify(tampered);
  markTaskCompleted(db, raw);
  seedPendingRecovery(db, { expiresAt: new Date(NOW - 60_000).toISOString() });
  const { result, ledger, task } = await replayCase(db);
  assert.equal(result.ok, false);
  assert.notEqual(result.status, "applied");
  assert.equal(ledger.status, "failed");
  assert.equal(ledger.ci_evidence_json, null);
  assert.equal(task.state, "completed");
  assert.equal(task.last_error, raw, "the tampered evidence is preserved as found");
  db.close();
});

test("M122-04 a completed marker for another approval is never reconciled", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  markTaskCompleted(db, JSON.stringify(replayEvidence({ recovery: { approvalId: "rcv_other000000001" } })));
  seedPendingRecovery(db, { expiresAt: new Date(NOW - 60_000).toISOString() });
  const { result, ledger, task } = await replayCase(db);
  assert.equal(result.ok, false);
  assert.equal(result.code, "recovery_approval_expired");
  assert.equal(ledger.status, "failed");
  assert.equal(ledger.ci_evidence_json, null);
  assert.equal(task.state, "completed");
  assert.equal(task.attempts, 1);
  db.close();
});

test("M122-05 concurrent reconciliation applies once and never re-completes the task", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  seedPendingRecovery(db, { status: "approved", expiresAt: new Date(NOW + 600_000).toISOString() });
  const base = createD1TaskRecoveryStorage({ query: migratedQuery(db), now: () => NOW });
  let completeCalls = 0;
  const storage = { ...base, completeTask: async (args) => { completeCalls += 1; return base.completeTask(args); } };
  const one = replayService(db, { storage });
  const two = replayService(db, { storage });
  const [a, b] = await Promise.all([
    one.service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n1" }),
    two.service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n2" })
  ]);
  assert.equal(ledgerRow(db).status, "applied");
  assert.equal(completeCalls, 1, "the task is completed exactly once");
  assert.equal(taskRow(db).state, "completed");
  assert.equal(taskRow(db).attempts, 1);
  for (const [label, result] of [["first", a], ["second", b]]) {
    assert.equal(result.status === "applied" || result.code === "recovery_in_progress" || result.code === "recovery_already_in_progress", true, label + ": " + JSON.stringify(result));
  }
  db.close();
});

test("M122-06 a reconciliation write failure stays pending and a retry applies", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  markTaskCompleted(db, JSON.stringify(replayEvidence()));
  seedPendingRecovery(db, { expiresAt: new Date(NOW - 60_000).toISOString() });
  const base = createD1TaskRecoveryStorage({ query: migratedQuery(db), now: () => NOW });
  let fail = true;
  const storage = {
    ...base,
    finalizeReconciled: async (args) => (fail ? { ok: false, code: "d1_write_failed" } : base.finalizeReconciled(args))
  };
  const { service } = replayService(db, { storage });
  const first = await service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n1" });
  assert.equal(first.ok, false);
  assert.equal(first.code, "d1_write_failed");
  assert.equal(ledgerRow(db).status, "pending");
  assert.notEqual(ledgerRow(db).status, "failed", "a failed write is not a failed recovery");
  fail = false;
  const retry = await service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n2" });
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(ledgerRow(db).status, "applied");
  assert.equal(taskRow(db).state, "completed");
  db.close();
});

test("M124-01 a reconciliation loser reports the applied replay, not a write failure", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  markTaskCompleted(db, JSON.stringify(replayEvidence()));
  seedPendingRecovery(db, { expiresAt: new Date(NOW - 60_000).toISOString() });
  const base = createD1TaskRecoveryStorage({ query: migratedQuery(db), now: () => NOW });
  const first = await base.finalizeReconciled({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, evidenceJson: taskRow(db).last_error });
  assert.equal(first.ok, true);
  // This caller read the row before the other caller finished. Its own conditional update then
  // fails, so the loser must re-read the row and report applied instead of a write error.
  let stale = true;
  const storage = {
    ...base,
    getRecovery: async (id) => {
      const row = await base.getRecovery(id);
      if (stale && row && row.status === "applied") { stale = false; return { ...row, status: "pending" }; }
      return row;
    }
  };
  const { service } = replayService(db, { storage });
  const result = await service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n1" });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.replay, true);
  assert.equal(result.status, "applied");
  assert.equal(String(result.approvalId), REPLAY_APPROVAL_ID);
  assert.equal(ledgerRow(db).status, "applied");
  assert.equal(taskRow(db).state, "completed");
  assert.equal(taskRow(db).attempts, 1);
  db.close();
});

test("M124-02 a reconciliation loser never reports applied for different stored evidence", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  markTaskCompleted(db, JSON.stringify(replayEvidence()));
  seedPendingRecovery(db, { expiresAt: new Date(NOW - 60_000).toISOString() });
  const base = createD1TaskRecoveryStorage({ query: migratedQuery(db), now: () => NOW });
  await base.finalizeReconciled({ deliveryId: RECOVERY_TASK_ID, approvalId: REPLAY_APPROVAL_ID, evidenceJson: taskRow(db).last_error });
  // The applied row now holds different, still valid, evidence from the task. The loser must refuse
  // rather than describe the task's evidence as applied.
  const other = replayEvidence();
  other.runs[1] = { ...other.runs[1], updatedAt: "2026-12-12T20:07:00Z" };
  db.prepare("UPDATE habitat_ax_task_recoveries SET ci_evidence_json = ? WHERE delivery_id = ?").run(JSON.stringify(other), RECOVERY_TASK_ID);
  let stale = true;
  const storage = {
    ...base,
    getRecovery: async (id) => {
      const row = await base.getRecovery(id);
      if (stale && row && row.status === "applied") { stale = false; return { ...row, status: "pending" }; }
      return row;
    }
  };
  const { service } = replayService(db, { storage });
  const result = await service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n1" });
  assert.equal(result.ok, false);
  assert.notEqual(result.status, "applied");
  assert.equal(result.code, "recovery_ledger_update_failed");
  assert.equal(ledgerRow(db).status, "applied", "the applied row is never rewritten by the loser");
  assert.equal(taskRow(db).attempts, 1);
  db.close();
});

test("M124-03 concurrent reconciliations both report applied and complete nothing", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  markTaskCompleted(db, JSON.stringify(replayEvidence()));
  seedPendingRecovery(db, { expiresAt: new Date(NOW - 60_000).toISOString() });
  const base = createD1TaskRecoveryStorage({ query: migratedQuery(db), now: () => NOW });
  const one = replayService(db, { storage: base });
  const two = replayService(db, { storage: base });
  const [a, b] = await Promise.all([
    one.service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n1" }),
    two.service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n2" })
  ]);
  for (const [label, result] of [["first", a], ["second", b]]) {
    assert.equal(result.ok, true, label + ": " + JSON.stringify(result));
    assert.equal(result.status, "applied", label);
  }
  assert.equal(a.evidence.recovery.approvalId, REPLAY_APPROVAL_ID);
  assert.equal(ledgerRow(db).status, "applied");
  assert.equal(taskRow(db).state, "completed");
  assert.equal(taskRow(db).attempts, 1);
  db.close();
});

test("M122-07 a duplicate request after reconciliation returns replay and writes nothing", async () => {
  const db = migratedDb();
  seedRecoveryTask(db, { lastError: null });
  markTaskCompleted(db, JSON.stringify(replayEvidence()));
  seedPendingRecovery(db, { expiresAt: new Date(NOW - 60_000).toISOString() });
  const { service } = replayService(db);
  const first = await service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n1" });
  assert.equal(first.ok, true, JSON.stringify(first));
  const appliedEvidence = ledgerRow(db).ci_evidence_json;
  const second = await service.apply({ approvalId: REPLAY_APPROVAL_ID, keyId: "owner-1", nonce: "n2" });
  assert.equal(second.ok, true);
  assert.equal(second.replay, true);
  assert.equal(ledgerRow(db).ci_evidence_json, appliedEvidence, "the stored evidence is unchanged");
  assert.equal(taskRow(db).attempts, 1);
  db.close();
});
