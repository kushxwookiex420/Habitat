import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { CONTROL_SCHEMA, createQueryControlRepository } from "../ax-control-repository.mjs";
import { createExecutionControls } from "../ax-execution-controls.mjs";
import { buildMissionEnvironment } from "../mission-harness.mjs";
import { createWorkforceV1Repository } from "../d1-workforce-v1-repository.mjs";
import { createWorkforceV1 } from "../ax-workforce-v1.mjs";

/**
 * Mission 079 — `executionSettlementPending` as a first-class recovery condition.
 *
 * A pause that admitted an attempt but could not prove its ledger settlement records the exact
 * idempotency key and the intended terminal state on the task. These tests prove that the marker:
 *   - blocks every new admission while it is unresolved;
 *   - is reconciled against that exact key only, never a replacement attempt;
 *   - never overwrites an already-terminal ledger row;
 *   - clears only after the durable row is read back;
 *   - survives a process restart and repeated storage failures.
 *
 * The control plane, mission store and lease layer are the real SQLite implementations.
 */

const ROOT = process.cwd();
const quiet = { log() {}, warn() {}, error() {} };
const SPEC = {
  objective: "Produce a durable mission brief for settlement recovery",
  acceptanceCriteria: ["The brief exists", "The brief is verified"],
  tasks: [
    { id: "t1", title: "Check worker-executors.mjs", requires: ["engineering"], dependsOn: [], criteria: [0, 1] }
  ]
};

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
}

async function stack({ dbPath = ":memory:", controlDbPath = ":memory:",
  wrapLeases = null, wrapWorkforce = null } = {}) {
  const controlDb = new DatabaseSync(controlDbPath);
  for (const sql of CONTROL_SCHEMA) controlDb.exec(sql);
  const realControls = createExecutionControls({
    repository: createQueryControlRepository({ query: queryFrom(controlDb) })
  });
  assert.equal((await realControls.initialize()).ok, true);
  assert.equal((await realControls.resume({ by: "test-owner" })).ok, true);

  const hooks = {
    fired: false,
    pauseOnBegin: false,
    failComplete: false,
    failCompleteAlways: false,
    completedOnce: false,
    staleVerify: 0,
    settleKey: null,
    ledgerDown: false,
    completeCalls: []
  };
  const counters = { executed: 0, verified: 0 };

  const env = await buildMissionEnvironment({
    rootDir: ROOT,
    artifactsDir: ".scratch/mission-079-settlement-artifacts",
    dbPath,
    log: quiet,
    controls: realControls,
    executorOverrides: {
      "eng.repo": async () => {
        counters.executed += 1;
        return { result: { status: "completed", evidence: ["executor:ran"], changedFiles: [], tests: { ran: 0, passed: 0, failed: 0 } } };
      },
      "verifier.recompute": async () => {
        counters.verified += 1;
        return { ok: true, evidence: ["verified:recompute"], tests: { ran: 1, passed: 1, failed: 0 } };
      }
    },
    leaseTtlMs: 60_000,
    leaseRenewIntervalMs: 20_000,
    leaseScheduler: { setInterval: () => 1, clearInterval: () => {} },
    wrapWorkforce: wrapWorkforce ? (base) => wrapWorkforce(base, realControls, hooks) : null,
    leases: async ({ query }) => {
      const repository = createWorkforceV1Repository({ query, now: () => new Date().toISOString() });
      await repository.initialize();
      const real = createWorkforceV1({ repository, now: () => Date.now(), log: quiet });
      const wrapped = {
        ...real,
        executionsFor: async (input) => {
          if (hooks.ledgerDown) throw new Error("ledger unavailable");
          const rows = await real.executionsFor(input);
          if (hooks.staleVerify > 0) {
            hooks.staleVerify -= 1;
            return rows.map(row => row.idempotencyKey === hooks.settleKey ? { ...row, state: "inflight" } : row);
          }
          return rows;
        },
        executionBegin: async (input) => {
          if (hooks.pauseOnBegin && !hooks.fired) {
            hooks.fired = true;
            const paused = await realControls.pause({ by: "test-owner", reason: "settlement-recovery" });
            assert.equal(paused.ok, true, JSON.stringify(paused));
          }
          return real.executionBegin(input);
        },
        executionComplete: async (input) => {
          hooks.completeCalls.push({ ...input });
          if (hooks.failCompleteAlways || (hooks.failComplete && !hooks.completedOnce)) {
            hooks.completedOnce = true;
            throw new Error("ledger unavailable");
          }
          return real.executionComplete(input);
        }
      };
      return wrapLeases ? wrapLeases(wrapped, realControls, hooks, counters) : wrapped;
    }
  });

  for (const agent of env.workforce.agents()) {
    const registered = await env.leases.registerWorker({
      id: agent.id,
      label: agent.name,
      specialty: agent.specialty,
      adapterId: agent.adapterId,
      capabilities: agent.capabilities,
      maxConcurrent: agent.availability?.maxConcurrent || 1
    });
    assert.equal(registered.ok, true, "worker registration for " + agent.id);
  }

  return { env, realControls, hooks, counters, controlDb };
}

async function submit(env, key) {
  const submitted = await env.missions.intake(SPEC, { submittedBy: "test-owner", idempotencyKey: key });
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  return submitted.mission.id;
}

async function storedMission(env, missionId) {
  const loaded = await env.missions.get(missionId);
  return loaded.record || loaded;
}

async function assignmentCount(env) {
  const rows = await env.query("SELECT COUNT(*) AS n FROM habitat_ax_worker_assignments");
  return Number(rows?.[0]?.n || 0);
}

/** Produce a genuine marker: pause during executionBegin and fail the settlement write once. */
async function failedSettlement(s) {
  s.hooks.pauseOnBegin = true;
  s.hooks.failComplete = true;
  const missionId = await submit(s.env, "m079-settle-" + Math.random().toString(36).slice(2));
  const run = await s.env.missions.execute(missionId, { maxTasks: 1 });
  assert.equal(run.refused, true, JSON.stringify(run).slice(0, 400));
  assert.equal(run.phase, "after_execution_begin");
  const mission = await storedMission(s.env, missionId);
  const task = mission.tasks.find(item => item.id === "t1");
  const marker = task.executionSettlementPending;
  assert.ok(marker?.idempotencyKey, "the settlement intent is durable");
  assert.equal(marker.state, "failed");
  s.hooks.settleKey = marker.idempotencyKey;
  return { missionId, marker, run };
}

async function close(s) {
  try { s.env.close(); } catch { /* already closed */ }
  try { s.controlDb.close(); } catch { /* already closed */ }
}

/* 1 + 3 + 7: failure persists, repeated failures stay blocked, executor never runs */

test("a failed settlement write keeps the marker and blocks every later admission", async () => {
  const s = await stack();
  const { missionId, marker } = await failedSettlement(s);
  const mission = await storedMission(s.env, missionId);
  assert.equal(mission.status, "blocked");
  assert.equal(s.counters.executed, 0, "the paused attempt never reached the executor");
  assert.equal(s.counters.verified, 0);
  assert.equal((await s.env.query("SELECT state FROM habitat_ax_workforce_executions"))[0].state, "inflight",
    "the unproved row keeps its observed state");

  // Repeated storage failure: the marker and the block must both survive.
  s.hooks.failCompleteAlways = true;
  assert.equal((await s.realControls.resume({ by: "test-owner" })).ok, true);
  const assignmentsBefore = await assignmentCount(s.env);
  const second = await s.env.missions.execute(missionId, { maxTasks: 1 });
  assert.equal(second.ok, true, JSON.stringify(second).slice(0, 300));
  assert.equal(second.blocked, true);
  assert.equal(second.code, "release_pending");
  const after = await storedMission(s.env, missionId);
  assert.equal(after.tasks[0].executionSettlementPending?.idempotencyKey, marker.idempotencyKey, "the marker is retained");
  assert.equal(after.status, "blocked", "the mission stays blocked");
  assert.equal(await assignmentCount(s.env), assignmentsBefore, "no replacement attempt is assigned");
  assert.equal(s.counters.executed, 0, "no duplicate external work");
  await close(s);
});

/* 2 + 4 + 7: exact key retried, cleared only after durable confirmation, one fresh run */

test("a later pass retries the exact recorded key and clears the marker only after the durable read-back", async () => {
  const s = await stack();
  const { missionId, marker } = await failedSettlement(s);
  s.hooks.failComplete = false;
  s.hooks.failCompleteAlways = false;
  s.hooks.completeCalls.length = 0;
  assert.equal((await s.realControls.resume({ by: "test-owner" })).ok, true);

  const run = await s.env.missions.execute(missionId, { maxTasks: 1 });
  assert.equal(run.ok, true, JSON.stringify(run).slice(0, 400));
  const first = s.hooks.completeCalls[0];
  assert.equal(first.idempotencyKey, marker.idempotencyKey, "the exact recorded key is reconciled first");
  assert.equal(first.state, "failed", "the intended terminal state is written");

  const mission = await storedMission(s.env, missionId);
  assert.equal(mission.tasks[0].executionSettlementPending ?? null, null, "the marker clears after confirmation");
  assert.equal(mission.tasks[0].status, "completed");
  const rows = await s.env.query("SELECT attempt, state FROM habitat_ax_workforce_executions ORDER BY attempt");
  assert.deepEqual(rows.map(row => row.state), ["failed", "succeeded"], "the paused attempt settles, the next runs");
  assert.equal(s.counters.executed, 1, "exactly one external run");
  const events = (await s.env.query("SELECT type FROM habitat_ax_mission_events ORDER BY seq")).map(row => row.type);
  assert.equal(events.includes("task.execution_settled"), true, "the reconciliation is on the mission stream");
  await close(s);
});

/* 4: a write that cannot be read back keeps the marker */

test("a settlement that cannot be confirmed by the durable read keeps the marker, then clears on the next pass", async () => {
  const s = await stack();
  const { missionId, marker } = await failedSettlement(s);
  s.hooks.failComplete = false;
  s.hooks.failCompleteAlways = false;
  assert.equal((await s.realControls.resume({ by: "test-owner" })).ok, true);

  // The write succeeds, but the read-back of this pass still reports the row as inflight. The first
  // read is the lookup, the second is the confirmation.
  s.hooks.staleVerify = 2;
  const unconfirmed = await s.env.missions.execute(missionId, { maxTasks: 1 });
  assert.equal(unconfirmed.blocked, true);
  const after = await storedMission(s.env, missionId);
  assert.equal(after.tasks[0].executionSettlementPending?.idempotencyKey, marker.idempotencyKey,
    "the marker is retained when confirmation is not proven");
  assert.equal(after.tasks[0].executionSettlementPending?.code, "execution_settlement_not_durable");
  assert.equal(after.status, "blocked");
  assert.equal(s.counters.executed, 0);

  // The next pass confirms the row and only then admits a fresh attempt.
  const confirmed = await s.env.missions.execute(missionId, { maxTasks: 1 });
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed).slice(0, 400));
  const final = await storedMission(s.env, missionId);
  assert.equal(final.tasks[0].executionSettlementPending ?? null, null);
  assert.equal(final.tasks[0].status, "completed");
  assert.equal(s.counters.executed, 1);
  await close(s);
});

/* 6: never overwrite a terminal or uncertain row */

test("an already-terminal uncertain ledger row is never overwritten and is not replayed", async () => {
  const s = await stack();
  const missionId = await submit(s.env, "m079-settle-terminal");
  const taskKey = missionId + ".t1";
  const worker = s.env.workforce.agents()[0].id;
  const lease = await s.env.leases.acquire({
    taskId: taskKey, missionId, workerId: worker, requires: ["engineering"], attempt: 1, ttlMs: 60_000
  });
  assert.equal(lease.ok, true, JSON.stringify(lease));
  const begun = await s.env.leases.executionBegin({
    missionId, taskId: taskKey, workerId: worker, attempt: 1, leaseId: lease.leaseId
  });
  assert.equal(begun.ok, true, JSON.stringify(begun));
  assert.equal((await s.env.leases.executionComplete({
    idempotencyKey: begun.idempotencyKey, state: "uncertain", result: { reason: "probe" }
  })).ok, true);
  assert.equal((await s.env.leases.release({
    leaseId: lease.leaseId, workerId: worker, state: "released", reason: "probe"
  })).ok, true);

  const mission = await storedMission(s.env, missionId);
  mission.tasks[0].executionSettlementPending = {
    idempotencyKey: begun.idempotencyKey,
    state: "failed",
    reason: "control_paused_before_executor",
    phase: "after_execution_begin",
    code: "execution_persist_failed",
    at: new Date().toISOString()
  };
  const saved = await s.env.missionStore.save(mission, mission.version);
  assert.equal(saved.ok !== false, true, JSON.stringify(saved));

  s.hooks.completeCalls.length = 0;
  const run = await s.env.missions.execute(missionId, { maxTasks: 1 });
  assert.equal(run.ok, true, JSON.stringify(run).slice(0, 400));
  assert.equal(s.hooks.completeCalls.length, 0, "the terminal row is never written");
  const rows = await s.env.query("SELECT state FROM habitat_ax_workforce_executions");
  assert.equal(rows[0].state, "uncertain", "the durable outcome is unchanged");
  const after = await storedMission(s.env, missionId);
  assert.equal(after.tasks[0].executionSettlementPending ?? null, null, "an observed terminal row resolves the intent");
  assert.equal(after.tasks[0].status, "failed");
  assert.equal(after.tasks[0].error, "outcome_uncertain");
  assert.equal(s.counters.executed, 0, "the uncertain attempt is never replayed");
  await close(s);
});

/* 5: restart with the marker present admits nothing while reconciliation is unproven */

test("a restart with the marker present admits no new attempt while the ledger cannot be read", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "habitat-m079-settle-"));
  try {
    const dbPath = path.join(dir, "mission.sqlite");
    const controlDbPath = path.join(dir, "control.sqlite");
    const first = await stack({ dbPath, controlDbPath });
    const { missionId, marker } = await failedSettlement(first);
    const assignmentsBefore = await assignmentCount(first.env);
    await close(first);

    // A fresh process over the same files: same mission row, same control row, same ledger.
    const second = await stack({ dbPath, controlDbPath });
    const restored = await storedMission(second.env, missionId);
    assert.equal(restored.tasks[0].executionSettlementPending?.idempotencyKey, marker.idempotencyKey,
      "the marker survives the restart");
    assert.equal(restored.status, "blocked");

    second.hooks.ledgerDown = true;
    const run = await second.env.missions.execute(missionId, { maxTasks: 1 });
    assert.equal(run.blocked, true, JSON.stringify(run).slice(0, 300));
    assert.equal(second.counters.executed, 0, "no attempt is admitted while settlement is unproven");
    assert.equal(await assignmentCount(second.env), assignmentsBefore, "no replacement assignment is created");
    const after = await storedMission(second.env, missionId);
    assert.equal(after.tasks[0].executionSettlementPending?.code, "execution_ledger_read_failed");
    assert.equal(after.status, "blocked");
    await close(second);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
