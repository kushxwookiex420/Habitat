import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { createWorkforceRepository, WORKFORCE_DDL } from "../d1-workforce-repository.mjs";
import { createDurableWorkforce } from "../ax-durable-workforce.mjs";
import { createMissionEngine } from "../ax-mission-engine.mjs";
import { createWorkOrderStore, WORK_ORDER_MIGRATION } from "../ax-work-order.mjs";
import { createOperationsCoordinator, createWorkOrderSupervisor } from "../ax-operations.mjs";
import { runningControls } from "./helpers/running-controls.mjs";
import { applyMissionTransitionMigration } from "./helpers/mission-transition-fixture.mjs";

const quiet = { log() {}, warn() {}, error() {} };
const NOW = "2026-12-05T21:00:00.000Z";

function queryFrom(db, clock) {
  const query = async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql)) return statement.all(...params);
    if (/\breturning\b/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
  return query;
}

const adapters = () => [
  { id: "coder-adapter", kind: "coding", description: "test coder", execute: async () => ({ ok: true }), health: async () => ({ status: "healthy" }) },
  { id: "verifier-adapter", kind: "verification", description: "test verifier", execute: async () => ({ ok: true }) }
];

const SPEC = {
  project: "habitat",
  objective: "Add a durable operations note describing how work orders advance a mission",
  acceptanceCriteria: ["A note exists in docs and its checks pass"],
  tasks: [{ id: "t2", title: "Write and check the operations note", requires: ["coding"], criteria: [0] }],
  workOrders: [{
    taskId: "t2",
    repo: "kushxwookiex420/Habitat",
    baseBranch: "staging/integration",
    allowedPaths: ["docs/**"],
    workerId: "nexus-engineering"
  }]
};

const EVIDENCE = {
  summary: "Added the operations note and ran the operations suite; 8 tests passed.",
  branch: "nexus/ms003-operations",
  commitSha: "c".repeat(40),
  prUrl: "https://github.com/kushxwookiex420/Habitat/pull/145",
  tests: [{ command: "node --test tests/ax-operations.test.mjs", ran: 8, passed: 8, failed: 0, exitCode: 0 }],
  checkpoint: { at: NOW }
};

async function harness() {
  const db = new DatabaseSync(":memory:");
  let clock = Date.parse(NOW);
  const now = () => new Date(clock).toISOString();
  const query = queryFrom(db, () => clock);
  db.exec(readFileSync(new URL("../migrations/" + WORK_ORDER_MIGRATION + ".sql", import.meta.url), "utf8"));
  const missionStore = createMissionRepository({ query, now });
  await missionStore.initialize();
  applyMissionTransitionMigration(db);
  const workforceRepo = createWorkforceRepository({ query, now });
  await workforceRepo.initialize();
  const workforce = createDurableWorkforce({ repository: workforceRepo, adapters: adapters(), now, log: quiet });
  await workforce.hydrate();
  await workforce.registerAgent({
    id: "coder.one", name: "Coder", specialty: "coding", adapterId: "coder-adapter",
    capabilities: ["coding", "tests"], permissions: { allowed: ["coding", "tests"], denied: ["deploy"] },
    availability: { maxConcurrent: 3 }
  });
  await workforce.registerAgent({
    id: "verifier.one", name: "Verifier", specialty: "verification", adapterId: "verifier-adapter",
    capabilities: ["verification"], permissions: { allowed: ["verification"], denied: [] },
    availability: { maxConcurrent: 3 }
  });
  const engine = createMissionEngine({
    controls: runningControls(), store: missionStore, workforce, verifierAgentId: "verifier.one", now, log: quiet, maxTasksPerRun: 3 });
  const orders = createWorkOrderStore({ query, now, log: quiet });
  const ops = createOperationsCoordinator({ missions: engine, orders, now });
  const supervisor = createWorkOrderSupervisor({ orders, now, staleMs: 15 * 60 * 1000, maxRecoveries: 1 });
  return {
    db, query, engine, orders, ops, supervisor,
    advance: ms => { clock += ms; },
    mission: async id => (await engine.get(id))?.record
  };
}

/** Drive one order from creation to an independently recorded verification. */
async function executeOrder(orders, order, workerId = order.workerId) {
  const orderId = order.id;
  const evidence = {
    ...EVIDENCE,
    workOrderId: orderId,
    missionId: order.missionId,
    workerId,
    repo: order.repo,
    baseBranch: order.baseBranch
  };
  assert.equal((await orders.acknowledge({ id: orderId, workerId })).ok, true);
  assert.equal((await orders.start({ id: orderId, workerId })).ok, true);
  const submitted = await orders.submit({ id: orderId, workerId, evidence });
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  const verified = await orders.recordVerification({
    id: orderId,
    verdict: "verified",
    verifiedBy: "ax-verifier",
    checks: [{ name: "commit_exists", ok: true }, { name: "tests_ran", ok: true }],
    facts: { commitExists: true, testsRan: true }
  });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  const completed = await orders.complete({ id: orderId, by: "habitat" });
  assert.equal(completed.ok, true, JSON.stringify(completed));
  return completed.workOrder;
}

test("a mission task and a work order are one unit: intake links them and assigns a worker", async () => {
  const h = await harness();
  const result = await h.ops.intake(SPEC);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.workOrders.length, 1);
  const order = result.workOrders[0];
  assert.equal(order.missionId, result.missionId);
  assert.equal(order.checkpoint.missionTaskId, "t2");
  assert.equal(order.status, "assigned");
  assert.equal(order.workerId, "nexus-engineering");
  // The mission still owns the task; there is no second task list.
  const mission = await h.mission(result.missionId);
  assert.deepEqual(mission.tasks.map(task => task.id), ["t2"]);
  assert.equal(mission.tasks[0].status, "pending");
});

test("re-running intake after a restart resumes the same work order instead of opening a second one", async () => {
  const h = await harness();
  const first = await h.ops.intake(SPEC);
  const second = await h.ops.intake(SPEC);
  assert.equal(second.ok, true);
  assert.equal(second.missionId, first.missionId);
  assert.equal(second.workOrders[0].id, first.workOrders[0].id);
  const all = await h.orders.list({ limit: 50 });
  assert.equal(all.length, 1);
});

test("a verified, completed work order advances the mission it belongs to", async () => {
  const h = await harness();
  const intake = await h.ops.intake(SPEC);
  const orderId = intake.workOrders[0].id;

  // Before completion there is nothing to project.
  const early = await h.ops.applyVerification({ orderId });
  assert.equal(early.ok, false);
  assert.equal(early.code, "work_order_not_completed");

  await executeOrder(h.orders, intake.workOrders[0]);
  const applied = await h.ops.applyVerification({ orderId });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.missionStatus, "completed");

  const mission = await h.mission(intake.missionId);
  assert.equal(mission.status, "completed");
  assert.equal(mission.tasks[0].status, "completed");
  assert.equal(mission.tasks[0].verifierAgentId, "ax-verifier");
  assert.equal(mission.tasks[0].evidence.some(item => item.kind === "work_order" && item.commitSha === EVIDENCE.commitSha), true);
});

test("projecting the same completion twice is a replay, not a second result", async () => {
  const h = await harness();
  const intake = await h.ops.intake(SPEC);
  const orderId = intake.workOrders[0].id;
  await executeOrder(h.orders, intake.workOrders[0]);
  assert.equal((await h.ops.applyVerification({ orderId })).ok, true);
  const before = await h.mission(intake.missionId);
  const again = await h.ops.applyVerification({ orderId });
  assert.equal(again.ok, true);
  assert.equal(again.replay, true);
  const after = await h.mission(intake.missionId);
  assert.equal(after.tasks[0].evidence.length, before.tasks[0].evidence.length);
});

test("a work order that is completed without independent verification cannot advance a mission", async () => {
  const h = await harness();
  const intake = await h.ops.intake(SPEC);
  const orderId = intake.workOrders[0].id;
  const order = intake.workOrders[0];
  const workerId = "nexus-engineering";
  await h.orders.acknowledge({ id: orderId, workerId });
  await h.orders.start({ id: orderId, workerId });
  await h.orders.submit({ id: orderId, workerId, evidence: { ...EVIDENCE, workOrderId: orderId, missionId: order.missionId, workerId, repo: order.repo, baseBranch: order.baseBranch } });
  const refused = await h.orders.complete({ id: orderId, by: "habitat" });
  assert.equal(refused.ok, false);
  const applied = await h.ops.applyVerification({ orderId });
  assert.equal(applied.ok, false);
});

test("the supervisor recovers only an assignment that never produced an external effect", async () => {
  const h = await harness();
  const intake = await h.ops.intake(SPEC);
  const orderId = intake.workOrders[0].id;
  h.advance(16 * 60 * 1000);

  const scan = await h.supervisor.scan();
  const finding = scan.findings.find(item => item.workOrderId === orderId);
  assert.equal(finding.kind, "stalled_assignment");
  const decision = scan.decisions.find(item => item.workOrderId === orderId);
  assert.equal(decision.action, "reassign");

  const recovered = await h.supervisor.recover({ workOrderId: orderId });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.action, "reassign");
  assert.equal(recovered.recoveries, 1);
  const order = await h.orders.get(orderId);
  assert.equal(order.checkpoint.recoveries, 1);

  // The recovery limit is bounded: a second stale scan escalates rather than looping.
  h.advance(16 * 60 * 1000);
  const second = await h.supervisor.scan();
  assert.equal(second.decisions.find(item => item.workOrderId === orderId).action, "escalate");
});

test("an order with evidence is escalated, never retried, because the effect may already exist", async () => {
  const h = await harness();
  const intake = await h.ops.intake(SPEC);
  const orderId = intake.workOrders[0].id;
  const workerId = "nexus-engineering";
  const order = intake.workOrders[0];
  await h.orders.acknowledge({ id: orderId, workerId });
  await h.orders.start({ id: orderId, workerId });
  await h.orders.submit({ id: orderId, workerId, evidence: { ...EVIDENCE, workOrderId: orderId, missionId: order.missionId, workerId, repo: order.repo, baseBranch: order.baseBranch } });
  h.advance(30 * 60 * 1000);

  const scan = await h.supervisor.scan();
  assert.equal(scan.findings.find(item => item.workOrderId === orderId).kind, "stalled_verification");
  const recovered = await h.supervisor.recover({ workOrderId: orderId });
  assert.equal(recovered.action, "escalate");
  assert.equal(recovered.escalated, true);
  const after = await h.orders.get(orderId);
  assert.equal(after.status, "submitted");
  assert.equal(after.checkpoint.recoveries ?? 0, 0);
});

test("the operational status is derived from the durable stores", async () => {
  const h = await harness();
  const first = await h.ops.intake(SPEC);
  await executeOrder(h.orders, first.workOrders[0]);
  await h.ops.applyVerification({ orderId: first.workOrders[0].id });
  const counts = await h.ops.status();
  assert.equal(counts.missions.total, 1);
  assert.equal(counts.missions.byStatus.completed, 1);
  assert.equal(counts.workOrders.byStatus.completed, 1);
  assert.equal(counts.pendingApprovals, 0);
  assert.equal(counts.needsAttention, 0);
});
