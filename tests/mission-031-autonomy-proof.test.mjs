import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createMission020Stack } from "./helpers/mission-020-stack.mjs";
import { createArtifactStore, createMemoryBackend } from "../ax-artifact-store.mjs";
import { createDurableArtifactVerifier } from "../ax-durable-artifact-verifier.mjs";
import {
  AUTONOMY_PROOF_KIND,
  AUTONOMY_PROOF_NAME,
  AUTONOMY_PROOF_SCOPE,
  canonicalJson,
  createAutonomyProofLedgerProvider,
  createAutonomyProofVerifier,
  diagnoseStagingStatus,
  parseAutonomyProofDirective,
  proofObjectiveFor,
  summarizeAutonomyProofEvidence,
  verifyAndRecordAutonomyProof,
  verifyAutonomyProofReadOnly
} from "../ax-autonomy-proof.mjs";
import { buildCockpitPayload } from "../ax-cockpit.mjs";
import { runRemoteWorker, workerExitCode } from "../scripts/habitat-worker.mjs";
import {
  PRODUCTION_D1_DATABASE_ID,
  STAGING_BASE,
  STAGING_D1_DATABASE_ID,
  activeTasks,
  acceptanceKeyFor,
  acceptancePayload,
  parkedBlockedTasks,
  validateConfig,
  validateQueuedTask,
  validateTerminalTask,
  verify
} from "../scripts/mission-031-autonomy-proof-acceptance.mjs";

const SHA = "b".repeat(40);
const OTHER_SHA = "c".repeat(40);
const REPO = "kushxwookiex420/Habitat";
const NOW = Date.parse("2026-12-11T12:00:00.000Z");
const TASK_ID = "tsk_proof_1";

function durableMemoryBackend() {
  const objects = new Map();
  const verifications = new Map();
  const keyOf = (taskId, artifactId) => String(taskId) + "|" + String(artifactId);
  return {
    name: "memory-durable-test",
    durable: true,
    async put(key, bytes) {
      objects.set(key, Buffer.from(bytes));
      return { ok: true, key, bytes: bytes.length };
    },
    async putIfAbsent(key, bytes) {
      if (objects.has(key)) return { ok: true, key, bytes: bytes.length, created: false };
      objects.set(key, Buffer.from(bytes));
      return { ok: true, key, bytes: bytes.length, created: true };
    },
    async get(key) {
      return objects.has(key) ? { ok: true, bytes: Buffer.from(objects.get(key)) } : { ok: false, code: "missing" };
    },
    async has(key) { return objects.has(key); },
    async remove(key) { objects.delete(key); return { ok: true }; },
    async health() { return { state: "ready", durable: true, detail: "durable test backend" }; },
    async recordVerification({ taskId, artifactId, state, verifierId, objectiveSha256 = null, checks = [], reason = null, at }) {
      verifications.set(keyOf(taskId, artifactId), {
        taskId, artifactId, state, verifierId, objectiveSha256,
        checks: Array.isArray(checks) ? checks : [], reason,
        createdAt: at, updatedAt: at
      });
      return { ok: true };
    },
    async getVerification({ taskId, artifactId }) {
      return verifications.get(keyOf(taskId, artifactId)) || null;
    },
    objects,
    verifications
  };
}

function proofStack() {
  const backend = durableMemoryBackend();
  const store = createArtifactStore({ backend, maxBytes: 65_536 });
  const verifier = createDurableArtifactVerifier({ store, backend, requireDurable: true });
  return { backend, store, verifier };
}

function statusFixture(commit = SHA) {
  return {
    ok: true,
    generatedAt: "2026-12-29T17:39:01.280Z",
    commit,
    components: {
      environment: { name: "staging", marked: true, databaseGuardActive: true, productionDatabaseRefused: false },
      scheduler: {
        state: "failed", operational: false, lastTickOutcome: "interrupted",
        lastTickFinishedAt: "2026-12-10T00:22:52.222Z", overrunBlocked: true,
        acknowledgementRequired: true, stale: true, missedTicks: 5678, code: "duration_exceeded"
      },
      recovery: {
        state: "degraded", mountedCount: 0, observedCount: 0, lastResult: "failed",
        lastSuccessfulRunAt: null, lastRun: { finishedAt: "2026-12-10T00:22:52.222Z" }
      },
      providerGateway: {
        stage: "initialized", durable: "initialized", executionEnabled: false,
        readyForDispatch: false, providers: { count: 0 }, reasons: ["provider_adapters_missing"],
        artifacts: { durable: "initialized", schema: { verified: true } }
      },
      tasks: { total: 1, queued: 0, claimed: 0, running: 0, failed: 0, completed: 1, blocked: 0 },
      api: { routes: { nexusRuntime: false } }
    }
  };
}

function mappedFetch(base) {
  return async (url, init = {}) => {
    const text = String(url);
    if (!text.startsWith(STAGING_BASE)) throw new Error("request left the pinned origin: " + text);
    return fetch(base + text.slice(STAGING_BASE.length), init);
  };
}

test("directive parsing is exact and malformed proof directives fail closed", () => {
  assert.deepEqual(parseAutonomyProofDirective("/habitat-task autonomy.proof " + SHA), {
    ok: true, kind: AUTONOMY_PROOF_KIND, commit: SHA
  });
  assert.equal(parseAutonomyProofDirective("/habitat-task ci.status " + SHA), null);
  assert.equal(parseAutonomyProofDirective("/habitat-task autonomy.proof " + SHA.slice(0, 12)).code, "autonomy_proof_commit_invalid");
  assert.equal(parseAutonomyProofDirective("/habitat-task autonomy.proof " + SHA + " extra").code, "autonomy_proof_directive_invalid");
});

test("diagnosis names every observed staging blocker without upgrading unknown to healthy", () => {
  const diagnosed = diagnoseStagingStatus(statusFixture(), { expectedCommit: SHA, requireStaging: true });
  assert.equal(diagnosed.ok, true);
  assert.equal(diagnosed.healthy, false);
  for (const blocker of [
    "scheduler_failed", "scheduler_overrun_blocked", "scheduler_acknowledgement_required",
    "scheduler_stale", "recovery_degraded", "recovery_not_mounted", "provider_execution_disabled",
    "provider_not_ready", "provider_adapters_missing", "nexus_runtime_not_mounted"
  ]) {
    assert.ok(diagnosed.blockers.includes(blocker), blocker);
  }
  const mismatch = diagnoseStagingStatus(statusFixture(OTHER_SHA), { expectedCommit: SHA });
  assert.equal(mismatch.commitMatchesExpected, false);
  assert.ok(mismatch.blockers.includes("commit_mismatch"));
  const nonStaging = statusFixture();
  nonStaging.components.environment.name = "production";
  assert.equal(diagnoseStagingStatus(nonStaging, { expectedCommit: SHA }).stagingIdentityOk, false);
  assert.equal(diagnoseStagingStatus(null).ok, false);
});

test("durable proof is recorded, independently verified, reused on recovery and verifiable read-only after restart", async () => {
  const { backend, store, verifier } = proofStack();
  const task = { id: TASK_ID };
  const first = await verifyAndRecordAutonomyProof({ task, commit: SHA, status: statusFixture(), store, verifier });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.recovered, false);
  assert.equal(first.evidence.kind, AUTONOMY_PROOF_KIND);
  assert.equal(first.evidence.taskId, TASK_ID);
  assert.equal(first.evidence.commitSha, SHA);
  assert.equal((await store.manifest({ taskId: TASK_ID })).manifest.name, AUTONOMY_PROOF_NAME);
  assert.match(first.evidence.artifact.sha256, /^[a-f0-9]{64}$/);
  assert.ok(JSON.stringify(first.evidence).length <= 500, "task evidence fits the bounded delivery evidence column");
  assert.equal(first.evidence.artifact.durable, true);
  assert.equal(first.evidence.verification.state, "verified");
  assert.equal(first.evidence.verification.persisted, true);
  assert.equal(first.evidence.verification.durable, true);
  assert.equal(first.evidence.diagnosis.healthy, false);
  assert.ok(first.evidence.diagnosis.blockerCount >= first.evidence.diagnosis.blockers.length);
  assert.equal(first.evidence.recovered, false);

  // Same task, fresh status read after a process restart: immutable artifact is reused and re-verified.
  const secondStatus = statusFixture();
  secondStatus.generatedAt = "2026-12-29T18:05:00.000Z";
  secondStatus.components.scheduler.missedTicks = 5679;
  const second = await verifyAndRecordAutonomyProof({ task, commit: SHA, status: secondStatus, store, verifier });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.recovered, true);
  assert.equal(second.evidence.recovered, true);
  assert.equal(second.evidence.artifact.sha256, first.evidence.artifact.sha256, "existing proof bytes are never overwritten");
  const storedBytes = await store.get({ taskId: TASK_ID, artifactId: first.evidence.artifact.sha256 });
  assert.equal(storedBytes.ok, true);
  const storedRecord = JSON.parse(storedBytes.text);
  assert.equal(storedRecord.diagnosis.generatedAt, "2026-12-29T17:39:01.280Z", "the first durable diagnosis is kept");
  assert.equal(storedRecord.verificationScope, AUTONOMY_PROOF_SCOPE);
  assert.equal(storedRecord.taskCorrectnessVerified, false);

  const readOnly = await verifyAutonomyProofReadOnly({ task: { id: TASK_ID }, commit: SHA, evidence: second.evidence, store });
  assert.equal(readOnly.ok, true, JSON.stringify(readOnly));
  assert.equal(readOnly.readOnly, true);
  assert.equal(readOnly.artifactId, first.evidence.artifact.sha256);
  assert.ok(readOnly.checks.every((item) => item.ok === true));
  assert.ok(readOnly.checks.some((item) => item.name === "artifact.name" && item.ok === true));
  assert.ok(readOnly.checks.some((item) => item.name === "artifact.diagnosis" && item.ok === true));

  // A second independent store over the same backend reproduces the readback with no process-local state.
  const freshStore = createArtifactStore({ backend, maxBytes: 65_536 });
  const freshRead = await verifyAutonomyProofReadOnly({ task: { id: TASK_ID }, commit: SHA, evidence: first.evidence, store: freshStore });
  assert.equal(freshRead.ok, true, JSON.stringify(freshRead));

  // Tampered artifact bytes fail closed.
  const key = [...backend.objects.keys()].find((item) => item.startsWith("sha256/"));
  const tampered = Buffer.from(backend.objects.get(key).toString("utf8").replace("staging_status_diagnosis_and_durable_artifact", "overclaimed_scope"));
  backend.objects.set(key, tampered);
  const broken = await verifyAutonomyProofReadOnly({ task: { id: TASK_ID }, commit: SHA, evidence: first.evidence, store: freshStore });
  assert.equal(broken.ok, false);
  assert.ok(broken.checks.some((item) => item.ok === false));
});

test("proof fails closed for non-durable storage, wrong commit, missing verifier, conflicting artifact and invalid task binding", async () => {
  const localStore = createArtifactStore({ backend: createMemoryBackend({ durable: false }), maxBytes: 65_536 });
  const noDurable = await verifyAndRecordAutonomyProof({
    task: { id: TASK_ID }, commit: SHA, status: statusFixture(), store: localStore, verifier: { verify: async () => ({ verified: true }) }
  });
  assert.equal(noDurable.ok, false);
  assert.equal(noDurable.code, "autonomy_proof_artifact_store_not_durable");

  const { store, verifier } = proofStack();
  const mismatch = await verifyAndRecordAutonomyProof({
    task: { id: TASK_ID }, commit: SHA, status: statusFixture(OTHER_SHA), store, verifier
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, "autonomy_proof_commit_mismatch");

  const noVerifier = await verifyAndRecordAutonomyProof({
    task: { id: TASK_ID }, commit: SHA, status: statusFixture(), store, verifier: null
  });
  assert.equal(noVerifier.ok, false);
  assert.equal(noVerifier.code, "autonomy_proof_verifier_unavailable");

  const nonStaging = statusFixture();
  nonStaging.components.environment.name = "production";
  const refused = await verifyAndRecordAutonomyProof({
    task: { id: TASK_ID }, commit: SHA, status: nonStaging, store, verifier
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "autonomy_proof_staging_identity_not_proven");

  const rejectingVerifier = { verify: async () => ({ verified: false, state: "rejected", reason: "artifact_task_mismatch", persisted: true, durable: true }) };
  const rejected = await verifyAndRecordAutonomyProof({
    task: { id: "tsk_proof_rejected" }, commit: SHA, status: statusFixture(), store, verifier: rejectingVerifier
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, "autonomy_proof_verification_failed");

  const noReadbackBackend = durableMemoryBackend();
  const noReadbackStore = createArtifactStore({ backend: noReadbackBackend, maxBytes: 65_536 });
  const noReadbackVerifier = createDurableArtifactVerifier({ store: noReadbackStore, backend: noReadbackBackend, requireDurable: true });
  delete noReadbackBackend.getVerification;
  const noReadback = await verifyAndRecordAutonomyProof({
    task: { id: "tsk_proof_no_readback" }, commit: SHA, status: statusFixture(), store: noReadbackStore, verifier: noReadbackVerifier
  });
  assert.equal(noReadback.ok, false);
  assert.equal(noReadback.code, "autonomy_proof_verification_backend_unavailable");

  // First-writer-wins conflict: a different immutable artifact already bound to this task cannot be replaced.
  const objective = proofObjectiveFor({ id: "tsk_proof_conflict" }, SHA);
  const written = await store.put({ taskId: "tsk_proof_conflict", objective, name: AUTONOMY_PROOF_NAME, content: "{\"version\":1,\"kind\":\"wrong\"}\n", contentType: "application/json" });
  assert.equal(written.ok, true, JSON.stringify(written));
  const conflict = await verifyAndRecordAutonomyProof({
    task: { id: "tsk_proof_conflict" }, commit: SHA, status: statusFixture(), store, verifier
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "proof_artifact_kind_mismatch");
});

test("worker, gateway, durable verifier and mission runtime complete one autonomy.proof task and prevent duplicate execution", async () => {
  const { store, verifier } = proofStack();
  const stack = await createMission020Stack({
    commit: SHA,
    autonomyProofVerifier: async ({ task, commit }) => verifyAndRecordAutonomyProof({
      task, commit, status: statusFixture(), store, verifier
    })
  });
  try {
    const mission = await stack.issue(["missions:write", "missions:read"]);
    const tasks = await stack.issue(["tasks:write"]);
    const idempotencyKey = acceptanceKeyFor(SHA);
    const payload = acceptancePayload({ commit: SHA, idempotencyKey });
    const first = await fetch(stack.base + "/ax/v1/chatgpt/missions", {
      method: "POST",
      headers: { authorization: "Bearer " + mission.token, "content-type": "application/json" },
      body: JSON.stringify(payload)
    });
    assert.equal(first.status, 202);
    const accepted = await first.json();
    assert.equal(accepted.delivery.state, "queued");

    const row = await stack.query("SELECT kind, directive, state, mission_id FROM habitat_ax_task_deliveries WHERE delivery_id = ?", [accepted.taskId]);
    assert.equal(row[0].kind, AUTONOMY_PROOF_KIND);
    assert.equal(row[0].directive, "/habitat-task autonomy.proof " + SHA);
    assert.equal(row[0].state, "queued");
    assert.equal(row[0].mission_id, accepted.missionId);

    const worker = await runRemoteWorker({
      baseUrl: STAGING_BASE,
      token: tasks.token,
      workerId: "worker-int-031",
      repo: REPO,
      expectedTaskId: accepted.taskId,
      fetchImpl: mappedFetch(stack.base),
      now: () => new Date(NOW).toISOString(),
      nonce: () => randomUUID()
    });
    assert.equal(worker.ok, true, JSON.stringify(worker));
    assert.equal(worker.status, "completed");
    assert.equal(worker.kind, AUTONOMY_PROOF_KIND);
    assert.equal(worker.readBack, true);
    assert.equal(worker.leaseOwner, tasks.clientId);
    assert.equal(workerExitCode(worker), 0);
    assert.equal(worker.evidence.artifact.durable, true);
    assert.equal(worker.evidence.diagnosis.healthy, false);

    const taskRead = await fetch(stack.base + "/ax/v1/tasks/" + accepted.taskId, {
      headers: { authorization: "Bearer " + tasks.token }
    });
    const durable = (await taskRead.json()).task;
    assert.equal(durable.state, "completed");
    assert.equal(durable.attempts, 1);
    assert.equal(durable.kind, AUTONOMY_PROOF_KIND);
    assert.equal(durable.evidence.artifact.sha256, worker.evidence.artifact.sha256);
    assert.equal(durable.evidence.verification.state, "verified");
    const missionRead = await fetch(stack.base + "/ax/v1/missions/" + accepted.missionId, {
      headers: { authorization: "Bearer " + mission.token }
    });
    const missionBody = await missionRead.json();
    assert.equal(missionBody.mission.status, "completed");
    assert.equal(missionBody.delivery.verified, true);

    // Duplicate execution: a second worker cannot claim completed work.
    const secondWorker = await runRemoteWorker({
      baseUrl: STAGING_BASE,
      token: tasks.token,
      workerId: "worker-int-031-second",
      repo: REPO,
      expectedTaskId: accepted.taskId,
      fetchImpl: mappedFetch(stack.base),
      now: () => new Date(NOW).toISOString(),
      nonce: () => randomUUID()
    });
    assert.equal(secondWorker.ok, false);
    assert.equal(secondWorker.status, "conflict");
    assert.equal(secondWorker.code, "task_not_claimable");
    assert.equal(workerExitCode(secondWorker), 1);
    const afterSecond = await stack.query("SELECT state, attempts FROM habitat_ax_task_deliveries WHERE delivery_id = ?", [accepted.taskId]);
    assert.equal(afterSecond[0].state, "completed");
    assert.equal(afterSecond[0].attempts, 1);

    // Duplicate mission submission returns the same mission/task and creates no second row.
    const replaySubmit = await fetch(stack.base + "/ax/v1/chatgpt/missions", {
      method: "POST",
      headers: { authorization: "Bearer " + mission.token, "content-type": "application/json" },
      body: JSON.stringify(payload)
    });
    assert.equal(replaySubmit.status, 202);
    const repeated = await replaySubmit.json();
    assert.equal(repeated.duplicate, true);
    assert.equal(repeated.missionId, accepted.missionId);
    assert.equal(repeated.taskId, accepted.taskId);
    const counts = await stack.query("SELECT (SELECT COUNT(*) FROM habitat_ax_missions) AS missions, (SELECT COUNT(*) FROM habitat_ax_task_deliveries WHERE kind = ?) AS proofs", [AUTONOMY_PROOF_KIND]);
    assert.equal(Number(counts[0].missions), 1);
    assert.equal(Number(counts[0].proofs), 1);

    // Restart-safe recovery: an authenticated completion replay re-verifies the durable artifact and repairs mission state.
    const missionBefore = await stack.query("SELECT record_json FROM habitat_ax_missions WHERE id = ?", [accepted.missionId]);
    const replayComplete = await fetch(stack.base + "/ax/v1/tasks/" + accepted.taskId + "/complete", {
      method: "POST",
      headers: {
        authorization: "Bearer " + tasks.token,
        "content-type": "application/json",
        "x-ax-nonce": randomUUID(),
        "x-ax-timestamp": String(NOW)
      },
      body: JSON.stringify({ outcome: "completed", evidence: {} })
    });
    assert.equal(replayComplete.status, 200);
    const replayed = await replayComplete.json();
    assert.equal(replayed.ok, true);
    assert.equal(replayed.replay, true);
    assert.equal(replayed.recovered, true);
    const missionAfter = await stack.query("SELECT record_json FROM habitat_ax_missions WHERE id = ?", [accepted.missionId]);
    assert.equal(missionAfter[0].record_json, missionBefore[0].record_json, "replay must not rewrite completed mission state");
    assert.equal(backendObjectCount(store), 1, "replay must not create another artifact object");
  } finally {
    await stack.close();
  }
});

function backendObjectCount(store) {
  return [...store.backend.raw.objects.keys()].filter((key) => key.startsWith("sha256/")).length;
}

test("gateway refuses proof completion when the durable verifier is not attached", async () => {
  const stack = await createMission020Stack({ commit: SHA, autonomyProofVerifier: null });
  try {
    const mission = await stack.issue(["missions:write", "missions:read"]);
    const tasks = await stack.issue(["tasks:write"]);
    const payload = acceptancePayload({ commit: SHA, idempotencyKey: acceptanceKeyFor(SHA) });
    const accepted = await (await fetch(stack.base + "/ax/v1/chatgpt/missions", {
      method: "POST",
      headers: { authorization: "Bearer " + mission.token, "content-type": "application/json" },
      body: JSON.stringify(payload)
    })).json();
    const worker = await runRemoteWorker({
      baseUrl: STAGING_BASE,
      token: tasks.token,
      workerId: "worker-int-031-noverifier",
      repo: REPO,
      expectedTaskId: accepted.taskId,
      fetchImpl: mappedFetch(stack.base),
      now: () => new Date(NOW).toISOString(),
      nonce: () => randomUUID()
    });
    assert.equal(worker.ok, false);
    assert.equal(worker.code, "autonomy_proof_verification_unavailable");
    const task = await stack.query("SELECT state FROM habitat_ax_task_deliveries WHERE delivery_id = ?", [accepted.taskId]);
    assert.notEqual(task[0].state, "completed");
    const missionRow = await stack.query("SELECT status FROM habitat_ax_missions WHERE id = ?", [accepted.missionId]);
    assert.notEqual(missionRow[0].status, "completed");
  } finally {
    await stack.close();
  }
});

test("existing cockpit payload exposes real compact proof diagnosis, verification, recovery, approvals and unknown business performance", async () => {
  const { store, verifier } = proofStack();
  const status = statusFixture();
  const recorded = await verifyAndRecordAutonomyProof({ task: { id: TASK_ID }, commit: SHA, status, store, verifier });
  assert.equal(recorded.ok, true, JSON.stringify(recorded));
  assert.equal(JSON.stringify(recorded.evidence).length <= 500, true);
  const payload = buildCockpitPayload({
    status,
    autonomyProof: {
      observed: true, available: true, taskId: TASK_ID, missionId: "msn_031", taskState: "completed",
      updatedAt: "2026-12-29T18:00:00.000Z", evidence: recorded.evidence
    },
    scheduler: status.components.scheduler,
    approvals: { pending: [{ id: "appr_1", title: "Approve staging change" }], count: 1 },
    income: null,
    now: "2026-12-29T18:00:00.000Z"
  });
  assert.equal(payload.ok, true);
  assert.equal(payload.operations.autonomyProof.verified, true);
  assert.equal(payload.operations.autonomyProof.artifact.sha256, recorded.evidence.artifact.sha256);
  assert.equal(payload.operations.autonomyProof.diagnosis.healthy, false, "compact proof diagnosis keeps its healthy=false fact");
  assert.ok(payload.operations.autonomyProof.diagnosis.blockers.length > 0, "compact proof diagnosis shows its real blockers");
  assert.equal(payload.operations.autonomyProof.diagnosis.blockerCount, 10);
  assert.equal(payload.operations.autonomyProof.diagnosis.schedulerState, null, "fields absent from compact evidence stay unknown, not false");
  assert.equal(payload.operations.diagnoses.healthy, false);
  assert.ok(payload.operations.diagnoses.blockers.includes("scheduler_failed"));
  assert.equal(payload.operations.recoveryState.state, "degraded");
  assert.ok(payload.operations.approvalRequirements.items.includes("cockpit_pending_approvals"));
  assert.ok(payload.operations.approvalRequirements.items.includes("scheduler_overrun_acknowledgement"));
  assert.equal(payload.operations.businessPerformance.verified, false);
  assert.equal(payload.operations.businessPerformance.orders, null);
  assert.equal(payload.operations.businessPerformance.contributionProfitCents, null);

  const healthyCompact = summarizeAutonomyProofEvidence({
    observed: true, available: true, taskId: TASK_ID, missionId: "msn_031", taskState: "completed",
    evidence: {
      kind: AUTONOMY_PROOF_KIND, taskId: TASK_ID, commitSha: SHA,
      artifact: { sha256: "d".repeat(64), bytes: 100, durable: true },
      verification: { verifierId: "verifier:durable-artifacts", state: "verified", persisted: true, durable: true },
      diagnosis: { healthy: true, blockers: [], blockerCount: 0 }, recovered: false
    }
  });
  assert.equal(healthyCompact.verified, true);
  assert.equal(healthyCompact.diagnosis.healthy, true);
  assert.deepEqual(healthyCompact.diagnosis.blockers, []);
  assert.equal(summarizeAutonomyProofEvidence(null).verified, false);
  assert.equal(store.durable, true);
  assert.equal(typeof verifier.verify, "function");
});

test("cockpit diagnoses from the bridge's partial status do not invent blockers for missing sections", () => {
  const bridgeStatus = {
    generatedAt: new Date(NOW).toISOString(),
    commit: "0.5.0",
    components: {
      workers: { execution: null, heartbeat: null },
      tasks: { total: 0, queued: 0, claimed: 0, running: 0, completed: 0, failed: 0, blocked: 0 },
      recovery: { state: "observed", mountedCount: 3, observedCount: 3, lastSuccessfulRunAt: "2026-12-29T17:00:00.000Z" },
      environment: { name: "staging" }
    }
  };
  const payload = buildCockpitPayload({
    status: bridgeStatus,
    scheduler: { state: "healthy", enabled: true },
    providerGateway: { stage: "initialized", executionEnabled: true, readyForDispatch: true, reasons: [], providers: { count: 1 } },
    controls: { state: "running" },
    queue: { eligible: 0, blocked: 0, stale: false }
  });
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.operations.diagnoses.blockers, [], "observed healthy sections produce no fake blockers");
  assert.equal(payload.operations.diagnoses.healthy, null, "missing sections stay unknown, never healthy");
  assert.equal(payload.operations.diagnoses.incomplete, true);
  assert.ok(payload.operations.diagnoses.missing.includes("nexusRuntime"));
  assert.equal(payload.operations.diagnoses.blockers.includes("deployed_commit_unknown"), false);
  assert.equal(payload.operations.diagnoses.blockers.includes("scheduler_unknown"), false);
});

test("production wiring factories bind the durable artifact store, status provider and ledger readback", async () => {
  const { store } = proofStack();
  const verifier = createAutonomyProofVerifier({
    artifacts: () => store,
    statusProvider: async () => statusFixture()
  });
  const recorded = await verifier({ task: { delivery_id: TASK_ID }, commit: SHA });
  assert.equal(recorded.ok, true, JSON.stringify(recorded));
  assert.equal(recorded.evidence.verification.state, "verified");
  assert.equal(recorded.evidence.artifact.durable, true);
  const nonDurable = await createAutonomyProofVerifier({ artifacts: () => ({ durable: false }), statusProvider: async () => statusFixture() })({ task: { delivery_id: TASK_ID }, commit: SHA });
  assert.equal(nonDurable.code, "autonomy_proof_artifact_store_not_durable");
  const emptyStack = proofStack();
  const noStatus = await createAutonomyProofVerifier({ artifacts: () => emptyStack.store, statusProvider: async () => { throw new Error("down"); } })({ task: { delivery_id: TASK_ID }, commit: SHA });
  assert.equal(noStatus.code, "autonomy_proof_status_unavailable");
  const offlineReplay = await createAutonomyProofVerifier({ artifacts: () => store, statusProvider: async () => { throw new Error("down"); } })({ task: { delivery_id: TASK_ID }, commit: SHA });
  assert.equal(offlineReplay.ok, true, JSON.stringify(offlineReplay));
  assert.equal(offlineReplay.recovered, true, "completed proof replay must not depend on a fresh staging status read");

  const provider = createAutonomyProofLedgerProvider({
    repositoryProvider: () => ({
      async query(sql) {
        assert.equal(/\bevidence\b/.test(sql), false, "query must not select the non-existent evidence column");
        assert.match(sql, /last_error/);
        return [{
          delivery_id: TASK_ID, mission_id: "msn_031", state: "completed",
          last_error: JSON.stringify(recorded.evidence), updated_at: new Date(NOW).toISOString()
        }];
      }
    })
  });
  const latest = await provider();
  assert.equal(latest.available, true);
  assert.equal(latest.taskId, TASK_ID);
  assert.equal(latest.evidence.artifact.sha256, recorded.evidence.artifact.sha256);
  const missing = await createAutonomyProofLedgerProvider({ repositoryProvider: () => null })();
  assert.equal(missing.observed, true);
  assert.equal(missing.available, false);
  const unreadable = await createAutonomyProofLedgerProvider({ repositoryProvider: () => ({ async query() { throw new Error("d1 down"); } }) })();
  assert.equal(unreadable.observed, false);
  assert.equal(unreadable.available, false);
});

test("a crash after durable artifact write but before task completion retries to completion using the same immutable proof", async () => {
  const { store, verifier } = proofStack();
  const stack = await createMission020Stack({
    commit: SHA,
    autonomyProofVerifier: async ({ task, commit }) => verifyAndRecordAutonomyProof({ task, commit, status: statusFixture(), store, verifier })
  });
  try {
    const mission = await stack.issue(["missions:write", "missions:read"]);
    const tasks = await stack.issue(["tasks:write"]);
    const payload = acceptancePayload({ commit: SHA, idempotencyKey: acceptanceKeyFor(SHA) });
    const accepted = await (await fetch(stack.base + "/ax/v1/chatgpt/missions", {
      method: "POST",
      headers: { authorization: "Bearer " + mission.token, "content-type": "application/json" },
      body: JSON.stringify(payload)
    })).json();
    const headers = () => ({
      authorization: "Bearer " + tasks.token,
      "content-type": "application/json",
      "x-ax-nonce": randomUUID(),
      "x-ax-timestamp": String(NOW)
    });
    assert.equal((await fetch(stack.base + "/ax/v1/tasks/" + accepted.taskId + "/claim-expected", {
      method: "POST", headers: headers(), body: "{}"
    })).status, 200);
    assert.equal((await fetch(stack.base + "/ax/v1/tasks/" + accepted.taskId + "/start", {
      method: "POST", headers: headers(), body: "{}"
    })).status, 200);
    // Simulate a previous verifier that wrote the durable artifact, then crashed before completeTask.
    const preWritten = await verifyAndRecordAutonomyProof({ task: { delivery_id: accepted.taskId }, commit: SHA, status: statusFixture(), store, verifier });
    assert.equal(preWritten.ok, true, JSON.stringify(preWritten));
    assert.equal(preWritten.recovered, false);
    const completed = await fetch(stack.base + "/ax/v1/tasks/" + accepted.taskId + "/complete", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ outcome: "completed", evidence: { ignoredWorkerClaim: true } })
    });
    assert.equal(completed.status, 200);
    const body = await completed.json();
    assert.equal(body.ok, true);
    assert.equal(body.missionStatus, "completed");
    const taskRead = await fetch(stack.base + "/ax/v1/tasks/" + accepted.taskId, {
      headers: { authorization: "Bearer " + tasks.token }
    });
    const task = (await taskRead.json()).task;
    assert.equal(task.state, "completed");
    assert.equal(task.attempts, 1);
    assert.equal(task.evidence.artifact.sha256, preWritten.evidence.artifact.sha256);
    assert.equal(task.evidence.recovered, true, "recovery reused the immutable artifact");
    assert.equal(task.evidence.ignoredWorkerClaim, undefined, "worker text is never trusted as evidence");
    assert.equal(backendObjectCount(store), 1);
  } finally {
    await stack.close();
  }
});


test("acceptance config, payload, queued task and terminal evidence fail closed", async () => {
  const env = {
    STAGING_BASE_URL: STAGING_BASE,
    HABITAT_STAGING_MISSIONS_TOKEN: "axg_mission-031_abcdefghijklmnopqrstuvwxyz0123456789",
    HABITAT_STAGING_TASKS_TOKEN: "worker-task-token-separate",
    HABITAT_EXPECTED_STAGING_COMMIT: SHA,
    HABITAT_STAGING_D1_DATABASE_ID: STAGING_D1_DATABASE_ID,
    HABITAT_D1_DATABASE_ID: PRODUCTION_D1_DATABASE_ID,
    HABITAT_ACCEPTANCE_IDEMPOTENCY_KEY: acceptanceKeyFor(SHA),
    WORKER_ID: "worker-mission-031-test"
  };
  const config = validateConfig(env);
  assert.equal(config.ok, true, JSON.stringify(config));
  assert.equal(validateConfig({ ...env, STAGING_BASE_URL: "https://example.com" }).code, "staging_target_not_pinned");
  assert.equal(validateConfig({ ...env, HABITAT_STAGING_D1_DATABASE_ID: "other-staging-db" }).code, "staging_database_id_not_pinned");
  assert.equal(validateConfig({ ...env, HABITAT_D1_DATABASE_ID: STAGING_D1_DATABASE_ID }).code, "staging_database_is_production");
  assert.equal(validateConfig({ ...env, HABITAT_STAGING_TASKS_TOKEN: env.HABITAT_STAGING_MISSIONS_TOKEN }).code, "tokens_must_be_separate");
  assert.equal(validateConfig({ ...env, HABITAT_EXPECTED_STAGING_COMMIT: SHA.slice(0, 12) }).code, "expected_commit_must_be_full_sha");

  const payload = acceptancePayload({ commit: SHA, idempotencyKey: config.idempotencyKey });
  assert.deepEqual(payload.delivery, { kind: AUTONOMY_PROOF_KIND, commit: SHA });
  assert.ok(config.idempotencyKey.length >= 16 && config.idempotencyKey.length <= 128);

  const queuedTaskRow = {
    delivery_id: TASK_ID, state: "queued", kind: AUTONOMY_PROOF_KIND,
    directive: "/habitat-task autonomy.proof " + SHA, mission_id: "msn_031", attempts: 0, lease_owner: null
  };
  assert.equal(validateQueuedTask(queuedTaskRow, { taskId: TASK_ID, commit: SHA }, "msn_031").ok, true);
  assert.equal(validateQueuedTask({ ...queuedTaskRow, directive: "/habitat-task autonomy.proof " + OTHER_SHA }, { taskId: TASK_ID, commit: SHA }, "msn_031").code, "task_commit_mismatch");
  assert.equal(validateQueuedTask({ ...queuedTaskRow, attempts: 1 }, { taskId: TASK_ID, commit: SHA }, "msn_031").code, "task_already_attempted");

  const baseEvidence = {
    kind: AUTONOMY_PROOF_KIND, taskId: TASK_ID, commitSha: SHA,
    artifact: { sha256: "b".repeat(64), bytes: 10, durable: true },
    verification: { verifierId: "verifier:durable-artifacts", state: "verified", persisted: true, durable: true },
    diagnosis: { healthy: false, blockers: ["scheduler_failed"], blockerCount: 1 }
  };
  const terminalRow = {
    delivery_id: TASK_ID, state: "completed", attempts: 1, lease_owner: "client-1",
    kind: AUTONOMY_PROOF_KIND, directive: "/habitat-task autonomy.proof " + SHA,
    mission_id: "msn_031", evidence: baseEvidence
  };
  const expected = { taskId: TASK_ID, missionId: "msn_031", commit: SHA, leaseOwner: "client-1" };
  assert.equal(validateTerminalTask(terminalRow, expected).ok, true);
  assert.equal(validateTerminalTask({ ...terminalRow, attempts: 2 }, expected).code, "task_attempts_not_one");
  assert.equal(validateTerminalTask({ ...terminalRow, evidence: { ...baseEvidence, artifact: { ...baseEvidence.artifact, durable: false } } }, expected).code, "proof_artifact_not_durable");
  assert.equal(validateTerminalTask({ ...terminalRow, evidence: { ...baseEvidence, verification: { ...baseEvidence.verification, state: "pending" } } }, expected).code, "proof_verification_missing");
  assert.equal(validateTerminalTask({ ...terminalRow, evidence: { ...baseEvidence, kind: "ci.status" } }, expected).code, "proof_evidence_kind_mismatch");
  assert.equal(validateTerminalTask({ ...terminalRow, kind: "ci.status" }, expected).code, "task_kind_mismatch");
  assert.equal(validateTerminalTask({ ...terminalRow, directive: "/habitat-task ci.status " + SHA }, expected).code, "task_commit_mismatch");
  assert.equal(canonicalJson({ b: 1, a: 2 }), canonicalJson({ a: 2, b: 1 }));
});

test("acceptance verify independently re-reads the task/mission and verifies the durable artifact read-only", async () => {
  const { store, verifier } = proofStack();
  const recorded = await verifyAndRecordAutonomyProof({ task: { id: TASK_ID }, commit: SHA, status: statusFixture(), store, verifier });
  assert.equal(recorded.ok, true, JSON.stringify(recorded));
  const reportDir = path.join(process.cwd(), ".scratch/mission-031");
  const workerPath = ".scratch/mission-031/worker-result-acceptance-test.json";
  try {
    await mkdir(reportDir, { recursive: true });
    await writeFile(path.join(reportDir, "submission.json"), JSON.stringify({
      at: new Date(NOW).toISOString(), status: 202, missionId: "msn_031", taskId: TASK_ID,
      idempotencyKey: acceptanceKeyFor(SHA), commit: SHA, preflightTaskIds: [],
      staging: { name: "staging", marked: true, databaseGuardActive: true },
      queuedTask: { delivery_id: TASK_ID, state: "queued" }
    }));
    await writeFile(path.join(process.cwd(), workerPath), JSON.stringify({
      ok: true, status: "completed", taskId: TASK_ID, workerId: "worker-mission-031-test",
      leaseOwner: "client-proof", readBack: true, lifecycle: [{ step: "acknowledged" }, { step: "readback", state: "completed" }]
    }));
    const taskRow = {
      delivery_id: TASK_ID, state: "completed", attempts: 1, lease_owner: "client-proof",
      kind: AUTONOMY_PROOF_KIND, directive: "/habitat-task autonomy.proof " + SHA,
      mission_id: "msn_031", evidence: recorded.evidence
    };
    const jsonResponse = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, async text() { return JSON.stringify(body); } });
    const fetchImpl = async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/ax/v1/tasks") return jsonResponse({ ok: true, tasks: [taskRow] });
      if (parsed.pathname === "/ax/v1/tasks/" + TASK_ID) return jsonResponse({ ok: true, task: taskRow });
      if (parsed.pathname === "/ax/v1/missions/msn_031") {
        return jsonResponse({ ok: true, mission: { missionId: "msn_031", status: "completed", tasks: [{ id: "delivery", external: true, status: "completed" }] }, delivery: { verified: true } });
      }
      throw new Error("unexpected request " + url);
    };
    const env = {
      STAGING_BASE_URL: STAGING_BASE,
      HABITAT_STAGING_MISSIONS_TOKEN: "axg_mission-031_abcdefghijklmnopqrstuvwxyz0123456789",
      HABITAT_STAGING_TASKS_TOKEN: "worker-task-token-separate",
      HABITAT_EXPECTED_STAGING_COMMIT: SHA,
      HABITAT_STAGING_D1_DATABASE_ID: STAGING_D1_DATABASE_ID,
      HABITAT_D1_DATABASE_ID: PRODUCTION_D1_DATABASE_ID,
      HABITAT_ACCEPTANCE_IDEMPOTENCY_KEY: acceptanceKeyFor(SHA),
      WORKER_ID: "worker-mission-031-test"
    };
    const verified = await verify(env, { fetchImpl, workerResultPath: workerPath, verificationStore: store });
    assert.equal(verified.ok, true, JSON.stringify(verified));
    assert.equal(verified.lifecycle.outcome.state, "PASS");
    assert.equal(verified.lifecycle.independentVerification.readOnly, true);
    assert.equal(verified.lifecycle.independentVerification.artifactId, recorded.evidence.artifact.sha256);
    assert.ok(verified.lifecycle.independentVerification.checks.every((item) => item.ok === true));
    assert.equal(verified.lifecycle.readback.missionVerified, true);
    assert.equal(verified.lifecycle.queueAfter.activeOther, 0);
  } finally {
    await rm(path.join(process.cwd(), workerPath), { force: true });
    await rm(path.join(reportDir, "submission.json"), { force: true });
    await rm(path.join(reportDir, "lifecycle.json"), { force: true });
  }
});

test("Mission 031 workflow is manual, owner-only, pinned and cannot deploy, migrate, enable or dispatch itself", async () => {
  const workflow = await readFile(new URL("../.github/workflows/staging-autonomy-proof-acceptance.yml", import.meta.url), "utf8");
  assert.equal((workflow.match(/^on:/gm) || []).length, 1);
  assert.equal(workflow.includes("workflow_dispatch:"), true);
  assert.equal(workflow.includes("schedule:"), false);
  assert.equal(workflow.includes("if: github.actor == github.repository_owner"), true);
  assert.equal(workflow.includes("https://habitat-staging-e3ie.onrender.com"), true);
  assert.equal(workflow.includes("run-autonomy-proof"), true);
  assert.match(workflow, /ref: staging\/integration/);
  assert.match(workflow, /actions: read/);
  assert.match(workflow, /group: habitat-staging-d1-operations/);
  assert.match(workflow, /actions\/checkout@11d5960a326750d5838078e36cf38b85af677262/);
  assert.match(workflow, /actions\/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020/);
  assert.match(workflow, /actions\/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02/);
  assert.equal(/uses:\s+\S+@v\d/.test(workflow), false, "actions must be pinned by commit SHA");
  assert.equal(workflow.includes(STAGING_D1_DATABASE_ID), true);
  assert.equal(workflow.includes("restore-point.json"), true);
  assert.match(workflow, /git rev-parse HEAD/);
  assert.equal(workflow.includes("mission-031-autonomy-proof-${{ inputs.expected_commit }}"), true);
  assert.equal(workflow.includes("mission-031-live-${{ github.run_id }}"), false);
  assert.equal((workflow.match(/node scripts\/habitat-worker\.mjs/g) || []).length, 1);
  assert.equal(workflow.includes("HABITAT_D1_API_TOKEN"), true);
  assert.equal(workflow.includes("HABITAT_STAGING_MISSIONS_TOKEN"), true);
  assert.equal(workflow.includes("HABITAT_STAGING_TASKS_TOKEN"), true);
  for (const forbidden of [
    "workflow_dispatch: {\n", "gh workflow run", "wrangler", "d1 execute", "deploy", "migrate --apply",
    "HABITAT_PROVIDER_EXECUTION", "PROVIDER_EXECUTION_ENABLED", "HABITAT_GATEWAY_ENABLED"
  ]) {
    if (forbidden === "deploy") {
      assert.equal(workflow.includes("It never deploys"), true, "the word deploy may only appear in the boundary comment");
    } else {
      assert.equal(workflow.includes(forbidden), false, forbidden);
    }
  }
});

test("acceptance queue isolation ignores parked blocked rows but still rejects claimable active work", () => {
  const parked = { delivery_id: "tsk_54cdfeb5-3bba-4f9a-ac52-0f971578c810", state: "blocked", attempts: 1 };
  const completed = { delivery_id: "tsk_done", state: "completed" };
  const queued = { delivery_id: "tsk_queued", state: "queued" };
  const running = { delivery_id: "tsk_running", state: "running" };
  assert.deepEqual(activeTasks([parked, completed]), [], "parked blocked and terminal rows do not fail queue isolation");
  assert.deepEqual(parkedBlockedTasks([parked, completed]).map((task) => task.delivery_id), [parked.delivery_id]);
  assert.deepEqual(activeTasks([parked, queued]).map((task) => task.delivery_id), [queued.delivery_id]);
  assert.deepEqual(activeTasks([parked, running]).map((task) => task.delivery_id), [running.delivery_id]);
});

test("acceptance verify writes a structured FAIL lifecycle when configuration is invalid", async () => {
  const reportDir = path.join(process.cwd(), ".scratch/mission-031");
  const lifecyclePath = path.join(reportDir, "lifecycle.json");
  try {
    await mkdir(reportDir, { recursive: true });
    await rm(lifecyclePath, { force: true });
    const invalidEnv = {
      STAGING_BASE_URL: STAGING_BASE,
      HABITAT_STAGING_MISSIONS_TOKEN: "bad-token",
      HABITAT_STAGING_TASKS_TOKEN: "worker-task-token-separate",
      HABITAT_EXPECTED_STAGING_COMMIT: SHA,
      HABITAT_STAGING_D1_DATABASE_ID: STAGING_D1_DATABASE_ID,
      HABITAT_D1_DATABASE_ID: PRODUCTION_D1_DATABASE_ID,
      HABITAT_ACCEPTANCE_IDEMPOTENCY_KEY: acceptanceKeyFor(SHA),
      WORKER_ID: "worker-mission-031-test"
    };
    const result = await verify(invalidEnv, {
      fetchImpl: async () => { throw new Error("invalid configuration must fail before any network read"); }
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "mission_token_invalid_format");
    const lifecycle = JSON.parse(await readFile(lifecyclePath, "utf8"));
    assert.equal(lifecycle.outcome.state, "FAIL");
    assert.equal(lifecycle.outcome.code, "mission_token_invalid_format");
    assert.equal(lifecycle.detail?.stage, "verify_config_invalid");
    assert.equal(lifecycle.submission, null);
    assert.equal(lifecycle.production.touched, false);
    assert.equal(lifecycle.production.requestsToProductionHosts, 0);
  } finally {
    await rm(lifecyclePath, { force: true });
  }
});

test("acceptance verify writes a structured FAIL lifecycle when verification fails", async () => {
  const reportDir = path.join(process.cwd(), ".scratch/mission-031");
  const workerPath = ".scratch/mission-031/worker-result-fail-test.json";
  try {
    await mkdir(reportDir, { recursive: true });
    await writeFile(path.join(reportDir, "submission.json"), JSON.stringify({
      at: new Date(NOW).toISOString(), status: 202, missionId: "msn_031", taskId: TASK_ID,
      idempotencyKey: acceptanceKeyFor(SHA), commit: SHA, preflightTaskIds: []
    }));
    await writeFile(path.join(process.cwd(), workerPath), JSON.stringify({
      ok: false, status: "failed", taskId: TASK_ID, workerId: "worker-mission-031-test", code: "worker_failed"
    }));
    const env = {
      STAGING_BASE_URL: STAGING_BASE,
      HABITAT_STAGING_MISSIONS_TOKEN: "axg_mission-031_abcdefghijklmnopqrstuvwxyz0123456789",
      HABITAT_STAGING_TASKS_TOKEN: "worker-task-token-separate",
      HABITAT_EXPECTED_STAGING_COMMIT: SHA,
      HABITAT_STAGING_D1_DATABASE_ID: STAGING_D1_DATABASE_ID,
      HABITAT_D1_DATABASE_ID: PRODUCTION_D1_DATABASE_ID,
      HABITAT_ACCEPTANCE_IDEMPOTENCY_KEY: acceptanceKeyFor(SHA),
      WORKER_ID: "worker-mission-031-test"
    };
    const result = await verify(env, {
      workerResultPath: workerPath,
      fetchImpl: async () => { throw new Error("verification failure must occur before any network read"); }
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "worker_not_completed");
    const lifecycle = JSON.parse(await readFile(path.join(reportDir, "lifecycle.json"), "utf8"));
    assert.equal(lifecycle.outcome.state, "FAIL");
    assert.equal(lifecycle.outcome.code, "worker_not_completed");
    assert.equal(lifecycle.submission.taskId, TASK_ID);
    assert.equal(lifecycle.production.touched, false);
  } finally {
    await rm(path.join(process.cwd(), workerPath), { force: true });
    await rm(path.join(reportDir, "submission.json"), { force: true });
    await rm(path.join(reportDir, "lifecycle.json"), { force: true });
  }
});
