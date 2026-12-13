import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createD1TaskRecoveryStorage } from "../d1-task-recovery-repository.mjs";
import { createOwnerAttestation } from "../ax-owner-attestation.mjs";
import {
  approveStatement, applyStatement, attestationFields, createTaskRecoveryService, checkPreconditions,
  verifyRecoveryAttestation, RECOVERY_TASK_ID, RECOVERY_MISSION_ID, RECOVERY_COMMIT_SHA
} from "../ax-task-recovery.mjs";
import { GATEWAY_SCOPES } from "../ax-gateway.mjs";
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
    evidence: null,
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
    async claimExecution({ deliveryId, clientId, keyId, nonce, at }) {
      const row = state.recoveries.get(deliveryId);
      if (!row || row.status !== "approved") return { ok: false, code: "recovery_already_in_progress" };
      if (row.approval_expires_at <= at) return { ok: false, code: "recovery_already_in_progress" };
      row.status = "pending";
      row.requested_by_client_id = clientId;
      row.applied_key_id = keyId;
      row.applied_nonce = nonce;
      row.updated_at = at;
      return { ok: true };
    },
    async finalize({ deliveryId, evidenceJson, at }) {
      if (state.failFinalizeOnce) { state.failFinalizeOnce = false; return { ok: false, code: "recovery_ledger_update_failed" }; }
      const row = state.recoveries.get(deliveryId);
      if (!row) return { ok: false, code: "recovery_ledger_update_failed" };
      row.status = "applied";
      row.ci_evidence_json = evidenceJson;
      row.applied_at = at;
      row.updated_at = at;
      return { ok: true };
    },
    async release({ deliveryId, code, at }) {
      const row = state.recoveries.get(deliveryId);
      if (row && row.status === "pending") { row.status = "approved"; row.failure_code = code; row.updated_at = at; }
      return { ok: true };
    },
    async replaceStale(record, at) {
      const row = state.recoveries.get(record.delivery_id);
      const stale = row && (row.status === "failed" || (row.status === "approved" && row.approval_expires_at <= at));
      if (!stale) return { ok: false, code: "recovery_approval_not_recorded" };
      state.recoveries.set(record.delivery_id, { ...record });
      return { ok: true };
    },

    async fail({ deliveryId, code, at }) {
      const row = state.recoveries.get(deliveryId);
      if (row) { row.status = "failed"; row.failure_code = code; row.updated_at = at; }
      return { ok: true };
    },
    async completeTask({ deliveryId, commit, evidenceJson, at }) {
      state.completeCalls += 1;
      if (state.failTaskUpdate) return { ok: false, code: "d1_write_failed" };
      if (state.casZero) return { ok: false, code: "cas_zero_rows" };
      if (state.casZeroConflictMarker) {
        state.task.state = "completed";
        state.task.evidence = JSON.stringify({ source: "task-recovery", recovery: { approvalId: state.recoveries.get(deliveryId)?.approval_id } });
        return { ok: false, code: "cas_zero_rows" };
      }
      if (state.task.state !== "blocked" || Number(state.task.attempts) !== 1) return { ok: false, code: "cas_zero_rows" };
      if (String(commit || "").toLowerCase() !== RECOVERY_COMMIT_SHA) return { ok: false, code: "cas_zero_rows" };
      if (!["planned", "approved", "running"].includes(String(state.mission?.status || ""))) return { ok: false, code: "cas_zero_rows" };
      const row = state.recoveries.get(deliveryId);
      if (!row || row.status !== "pending" || row.approval_expires_at <= at) return { ok: false, code: "cas_zero_rows" };
      const active = (state.others || []).filter((item) => ["prepared", "queued", "acknowledged", "dispatched", "running", "blocked"].includes(String(item?.state || "")));
      if (active.length) return { ok: false, code: "cas_zero_rows" };
      state.task.state = "completed";
      state.task.evidence = evidenceJson;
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
  assert.equal(refused.code, "recovery_cas_zero_rows");
  assert.equal(h.storage.state.task.state, "blocked");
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

test("RCV-35 recovery preserves existing task evidence", async () => {
  const prior = JSON.stringify({ source: "ci", proof: "keep-me" });
  const h = await approvedRecovery({ task: baseTask({ evidence: prior }) });
  const applied = await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n2" });
  assert.equal(applied.ok, true);
  const stored = JSON.parse(h.storage.state.task.evidence);
  assert.equal(stored.priorEvidence, prior);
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

test("RCV-38 ledger finalization only accepts a pending row", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../migrations/0036_ax_task_recoveries.sql", import.meta.url), "utf8"));
  const storage = createD1TaskRecoveryStorage({
    query: async (sql, params = []) => {
      const statement = db.prepare(String(sql));
      const text = String(sql).trim().toUpperCase();
      if (text.startsWith("SELECT") || text.includes("RETURNING")) return statement.all(...params);
      statement.run(...params);
      return [];
    }
  });
  const insert = db.prepare("INSERT INTO habitat_ax_task_recoveries (delivery_id, approval_id, mission_id, commit_sha, task_kind, directive, status, approval_statement, approved_key_id, approved_nonce, approved_at, approval_expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'ci.status', ?, 'approved', 's', 'owner-1', 'n', 't', 't2', 't', 't')");
  insert.run(RECOVERY_TASK_ID, "rcv_a", RECOVERY_MISSION_ID, RECOVERY_COMMIT_SHA, DIR);
  const fromApproved = await storage.finalize({ deliveryId: RECOVERY_TASK_ID, evidenceJson: "{}", at: "2026-12-13T01:00:00Z" });
  assert.equal(fromApproved.ok, false);
  db.prepare("UPDATE habitat_ax_task_recoveries SET status = 'pending' WHERE delivery_id = ?").run(RECOVERY_TASK_ID);
  const fromPending = await storage.finalize({ deliveryId: RECOVERY_TASK_ID, evidenceJson: "{}", at: "2026-12-13T01:00:00Z" });
  assert.equal(fromPending.ok, true);
  db.close();
});

test("RCV-25 migration 0036 is additive, enforces one recovery per delivery and rolls back cleanly", () => {
  const sql = readFileSync(new URL("../migrations/0036_ax_task_recoveries.sql", import.meta.url), "utf8");
  const db = new DatabaseSync(":memory:");
  db.exec(sql);
  const insert = db.prepare(
    "INSERT INTO habitat_ax_task_recoveries (delivery_id, approval_id, mission_id, commit_sha, task_kind, directive, status, approval_statement, approved_key_id, approved_nonce, approved_at, approval_expires_at, created_at, updated_at) " +
    "VALUES (?, ?, ?, ?, ?, ?, 'approved', 's', 'owner-1', 'n', 't', 't2', 't', 't')"
  );
  insert.run(RECOVERY_TASK_ID, "rcv_a", RECOVERY_MISSION_ID, RECOVERY_COMMIT_SHA, "ci.status", DIR);
  assert.throws(() => insert.run(RECOVERY_TASK_ID, "rcv_b", RECOVERY_MISSION_ID, RECOVERY_COMMIT_SHA, "ci.status", DIR), /UNIQUE|constraint/i);
  assert.throws(() => db.prepare("UPDATE habitat_ax_task_recoveries SET status = 'unknown' WHERE delivery_id = ?").run(RECOVERY_TASK_ID), /CHECK|constraint/i);
  db.exec("DROP INDEX IF EXISTS habitat_ax_task_recoveries_status; DROP INDEX IF EXISTS habitat_ax_task_recoveries_approval; DROP TABLE IF EXISTS habitat_ax_task_recoveries;");
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'habitat_ax_task_recoveries'").all().length, 0);
  db.close();
});



test("RCV-23 the completed task carries a recovery marker with the approval id and run ids", async () => {
  const h = await approvedRecovery();
  await h.service.apply({ approvalId: h.approvalId, keyId: "owner-1", nonce: "n2" });
  const evidence = JSON.parse(h.storage.state.task.evidence);
  assert.equal(evidence.source, "task-recovery");
  assert.equal(evidence.priorEvidence, null);
  assert.equal(evidence.recovery.approvalId, h.approvalId);
  assert.deepEqual(evidence.recovery.runIds, ["501", "502"]);
  assert.equal(h.storage.state.task.attempts, 1);
});
