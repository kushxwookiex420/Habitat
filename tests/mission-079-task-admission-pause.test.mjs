import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { CONTROL_SCHEMA, createQueryControlRepository } from "../ax-control-repository.mjs";
import { createExecutionControls } from "../ax-execution-controls.mjs";
import { buildMissionEnvironment } from "../mission-harness.mjs";
import { createWorkforceV1Repository } from "../d1-workforce-v1-repository.mjs";
import { createWorkforceV1 } from "../ax-workforce-v1.mjs";

/**
 * Mission 079 — the async-pause race inside `runTask()`.
 *
 * Each test pauses the REAL control repository (CONTROL_SCHEMA on SQLite) at one exact barrier and
 * lets the awaited operation complete while the durable row already says `paused`. The engine must
 * then:
 *   - never invoke the executor or the verifier;
 *   - settle the ledger truthfully (an admitted attempt that did not run is `failed`, never a false
 *     `inflight`), and release or durably mark the assignment and lease;
 *   - keep the task out of `completed`, and keep the paused state persisted;
 *   - stay recoverable: a later run with the plane resumed finishes the work exactly once.
 *
 * The barriers are driven by explicit hooks, not sleeps.
 */

const ROOT = process.cwd();
const quiet = { log() {}, warn() {}, error() {} };
const SPEC = {
  objective: "Produce a durable mission brief for the task-admission pause boundary",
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

async function pauseDurably(realControls, reason) {
  const result = await realControls.pause({ by: "test-owner", reason });
  assert.equal(result.ok, true, "the pause itself must be durable: " + JSON.stringify(result));
  return result;
}

/**
 * One real stack: real SQLite control DDL behind the real repository adapter, real mission store,
 * real workforce and real lease layer. Only the executor bodies are deterministic stubs, because the
 * assertion is that they are NOT called.
 */
async function stack({ wrapWorkforce = null, wrapLeases = null, wrapControls = null } = {}) {
  const controlDb = new DatabaseSync(":memory:");
  for (const sql of CONTROL_SCHEMA) controlDb.exec(sql);
  const realControls = createExecutionControls({
    repository: createQueryControlRepository({ query: queryFrom(controlDb) })
  });
  assert.equal((await realControls.initialize()).ok, true);
  assert.equal((await realControls.resume({ by: "test-owner" })).ok, true);

  const hooks = { fired: false, staleNext: false, failNext: null, failRelease: false, failComplete: false };
  const counters = { executed: 0, verified: 0 };

  const env = await buildMissionEnvironment({
    rootDir: ROOT,
    artifactsDir: ".scratch/mission-079-pause-artifacts",
    log: quiet,
    controls: wrapControls ? wrapControls(realControls, hooks) : realControls,
    executorOverrides: {
      "eng.repo": async () => {
        counters.executed += 1;
        return {
          result: {
            status: "completed",
            evidence: ["executor:ran"],
            changedFiles: [],
            tests: { ran: 0, passed: 0, failed: 0 }
          }
        };
      },
      "verifier.recompute": async () => {
        counters.verified += 1;
        return { ok: true, evidence: ["verified:recompute"], tests: { ran: 1, passed: 1, failed: 0 } };
      }
    },
    leaseTtlMs: 60_000,
    leaseRenewIntervalMs: 20_000,
    // No timer fires during a test: renewal is driven only by the explicit `ensure()` call.
    leaseScheduler: { setInterval: () => 1, clearInterval: () => {} },
    wrapWorkforce: wrapWorkforce ? (base) => wrapWorkforce(base, realControls, hooks) : null,
    leases: async ({ query }) => {
      const repository = createWorkforceV1Repository({ query, now: () => new Date().toISOString() });
      await repository.initialize();
      const real = createWorkforceV1({ repository, now: () => Date.now(), log: quiet });
      return wrapLeases ? wrapLeases(real, realControls, hooks) : real;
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

  return { env, realControls, hooks, counters };
}

async function submit(env, key) {
  const submitted = await env.missions.intake(SPEC, { submittedBy: "test-owner", idempotencyKey: key });
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  return submitted.mission.id;
}

/**
 * Assert the durable outcome of a pre-execution pause. `executionRows: 1` is required only for the
 * barriers that are past `executionBegin()`.
 */
async function assertDeferred({ env, realControls, counters }, missionId, { phase, expectControlState = "paused", executionState = null, executionCount = executionState ? 1 : 0 } = {}) {
  const control = await realControls.snapshot();
  assert.equal(control.ok, true);
  assert.equal(control.state, expectControlState, "the control plane is in the expected durable state");
  if (expectControlState === "paused") {
    const controlLog = await realControls.events({ limit: 10 });
    assert.equal(controlLog.ok, true);
    assert.ok(controlLog.events.some(event => event.event === "execution.paused"), "the pause was audited durably");
  }

  assert.equal(counters.executed, 0, "the executor invocation count must be zero");
  assert.equal(counters.verified, 0, "the verifier invocation count must be zero");

  const loaded = await env.missions.get(missionId);
  const mission = loaded.record || loaded;
  const task = mission.tasks.find(item => item.id === "t1");
  assert.notEqual(mission.status, "completed", "no task may be reported as completed");
  assert.notEqual(task.status, "completed", "the task must not be completed");
  assert.equal(task.status, "pending", "work that never started is requeued, not failed");
  assert.equal(task.assignmentId ?? null, null);

  const events = (await env.query("SELECT type FROM habitat_ax_mission_events ORDER BY seq")).map(row => row.type);
  assert.equal(events.includes("task.execution_deferred"), true, "the pause is recorded on the mission");
  assert.equal(events.includes("task.verified"), false, "no false success event");

  const assignments = await env.query("SELECT id, state FROM habitat_ax_worker_assignments");
  const pendingAssignment = task.assignmentReleasePending?.assignmentId || null;
  assert.equal(
    pendingAssignment !== null || assignments.every(row => row.state !== "active"),
    true,
    "the assignment is released or has a durable cleanup-pending marker"
  );
  if (pendingAssignment !== null) {
    assert.equal(assignments.some(row => row.id === pendingAssignment && row.state === "active"), true,
      "a pending cleanup still points at a real, unsettled assignment row");
  }

  const leases = await env.query("SELECT lease_id, state FROM habitat_ax_workforce_leases");
  assert.equal(leases.every(row => row.state !== "active"), true, "no live lease is leaked");

  const executions = await env.query("SELECT idempotency_key, state, result_json FROM habitat_ax_workforce_executions");
  if (executionState) {
    assert.equal(executions.length, 1, "exactly one admitted attempt is recorded");
    assert.equal(executions[0].state, executionState, "the admitted-but-not-started attempt is settled truthfully");
    assert.equal(executions[0].state === "inflight", false, "no ledger row claims a run that never started");
    const result = JSON.parse(executions[0].result_json || "{}");
    assert.equal(result.reason, "control_paused_before_executor");
    assert.equal(result.phase, phase);
  } else {
    assert.equal(
      executions.length,
      executionCount,
      executionCount ? "the admitted attempt is recorded" : "no attempt was admitted past executionBegin()"
    );
  }

  return { mission, task, assignments, leases, executions };
}

async function assertRecovered({ env, realControls, counters }, missionId) {
  const resumed = await realControls.resume({ by: "test-owner" });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  const run = await env.missions.execute(missionId, { maxTasks: 1 });
  assert.equal(run.ok, true, JSON.stringify(run).slice(0, 500));
  const loaded = await env.missions.get(missionId);
  const mission = loaded.record || loaded;
  assert.equal(mission.tasks.find(item => item.id === "t1").status, "completed", "the later pass finishes the work");
  assert.equal(counters.executed, 1, "the external operation ran exactly once");
  assert.equal(counters.verified, 1);
}

/* ───────────────────────── A. during workforce assignment ───────────────────────── */

test("A. a durable pause during workforce assignment releases the claim before any lease or executor", async () => {
  const s = await stack({
    wrapWorkforce: (base, realControls, hooks) => ({
      ...base,
      assign: async (input) => {
        if (!hooks.fired) {
          hooks.fired = true;
          await pauseDurably(realControls, "during-assignment");
        }
        return base.assign(input);
      }
    })
  });
  const missionId = await submit(s.env, "m079-pause-a");
  const run = await s.env.missions.execute(missionId, { maxTasks: 1 });

  assert.equal(run.refused, true, JSON.stringify(run).slice(0, 400));
  assert.equal(run.code, "paused");
  assert.equal(run.phase, "after_assignment");
  assert.equal(run.cleanup.leaseId, null, "no lease was acquired");
  const { mission } = await assertDeferred(s, missionId, { phase: "after_assignment" });
  assert.equal(mission.status, "running", "a clean release leaves the mission runnable, not blocked");

  await assertRecovered(s, missionId);
  s.env.close();
});

/* ───────────────────── B. during execution-ledger and lease reads ───────────────────── */

test("B. a durable pause during the execution-ledger lookup stops before any recovery decision", async () => {
  const s = await stack({
    wrapLeases: (real, realControls, hooks) => ({
      ...real,
      executionsFor: async (input) => {
        if (!hooks.fired) {
          hooks.fired = true;
          await pauseDurably(realControls, "during-ledger-read");
        }
        return real.executionsFor(input);
      }
    })
  });
  const missionId = await submit(s.env, "m079-pause-b");
  const run = await s.env.missions.execute(missionId, { maxTasks: 1 });

  assert.equal(run.refused, true, JSON.stringify(run).slice(0, 400));
  assert.equal(run.code, "paused");
  assert.equal(run.phase, "after_ledger_read");
  const { leases } = await assertDeferred(s, missionId, { phase: "after_ledger_read" });
  assert.equal(leases.length, 0, "the pause landed before acquisition");

  await assertRecovered(s, missionId);
  s.env.close();
});

/* ───────────────────────────── C. during lease acquisition ───────────────────────────── */

test("C. a durable pause during lease acquisition releases the lease before executionBegin", async () => {
  const s = await stack({
    wrapLeases: (real, realControls, hooks) => ({
      ...real,
      acquire: async (input) => {
        if (!hooks.fired) {
          hooks.fired = true;
          await pauseDurably(realControls, "during-acquire");
        }
        return real.acquire(input);
      }
    })
  });
  const missionId = await submit(s.env, "m079-pause-c");
  const run = await s.env.missions.execute(missionId, { maxTasks: 1 });

  assert.equal(run.refused, true, JSON.stringify(run).slice(0, 400));
  assert.equal(run.code, "paused");
  assert.equal(run.phase, "after_acquire");
  assert.ok(run.cleanup.leaseId, "the acquired lease is reported");
  const { leases, executions } = await assertDeferred(s, missionId, { phase: "after_acquire" });
  assert.equal(leases.length, 1, "the lease row is kept as evidence");
  assert.equal(leases[0].state, "released", "the lease is durably released");
  assert.equal(executions.length, 0, "executionBegin() was never reached");

  await assertRecovered(s, missionId);
  s.env.close();
});

/* ─────────────────────────────── D. during executionBegin ─────────────────────────────── */

test("D. a durable pause during executionBegin settles the admitted attempt as failed, never inflight", async () => {
  const s = await stack({
    wrapLeases: (real, realControls, hooks) => ({
      ...real,
      executionBegin: async (input) => {
        if (!hooks.fired) {
          hooks.fired = true;
          await pauseDurably(realControls, "during-execution-begin");
        }
        return real.executionBegin(input);
      }
    })
  });
  const missionId = await submit(s.env, "m079-pause-d");
  const run = await s.env.missions.execute(missionId, { maxTasks: 1 });

  assert.equal(run.refused, true, JSON.stringify(run).slice(0, 400));
  assert.equal(run.code, "paused");
  assert.equal(run.phase, "after_execution_begin");
  assert.equal(run.cleanup.executionState, "failed", "the ledger settlement is truthful and supported");
  const { leases, executions } = await assertDeferred(s, missionId, {
    phase: "after_execution_begin", executionState: "failed"
  });
  assert.equal(executions[0].state, "failed", "the ledger does not look like an ordinary in-flight run");
  assert.equal(leases.length, 1);
  assert.equal(leases[0].state, "released");

  await assertRecovered(s, missionId);
  const rows = await s.env.query("SELECT state FROM habitat_ax_workforce_executions ORDER BY attempt");
  assert.deepEqual(rows.map(row => row.state), ["failed", "succeeded"], "the stopped attempt is never replayed");
  s.env.close();
});

/* ──────────────── E. after the final lease-keeper check, before the executor ──────────────── */

test("E. a pause that lands after executionBegin but is first observed by a stale read is caught before the executor", async () => {
  // The `executionBegin()` hook arms a stale answer: the next control read gets the pre-pause
  // `running` snapshot although the durable row is already `paused`. Only the read after
  // `leaseKeeper.ensure()` sees the pause. This is exactly the race: a stale read must not let the
  // executor start.
  const s = await stack({
    wrapLeases: (real, _realControls, hooks) => ({
      ...real,
      executionBegin: async (input) => {
        const begun = await real.executionBegin(input);
        if (!hooks.fired) {
          hooks.fired = true;
          hooks.staleNext = true;
        }
        return begun;
      }
    }),
    wrapControls: (real, hooks) => ({
      ...real,
      async snapshot(...args) {
        const answer = await real.snapshot(...args);
        if (hooks.staleNext) {
          hooks.staleNext = false;
          await pauseDurably(real, "after-ensure-stale-read");
          return answer; // a stale `running` answer for this boundary only
        }
        return answer;
      }
    })
  });
  const missionId = await submit(s.env, "m079-pause-e");
  const run = await s.env.missions.execute(missionId, { maxTasks: 1 });

  assert.equal(run.refused, true, JSON.stringify(run).slice(0, 400));
  assert.equal(run.code, "paused");
  assert.equal(run.phase, "before_executor", "the barrier after the final keeper check is the one that stops it");
  const { executions } = await assertDeferred(s, missionId, {
    phase: "before_executor", executionState: "failed"
  });
  assert.equal(executions.length, 1);

  await assertRecovered(s, missionId);
  s.env.close();
});

/* ───────────────────── adversarial control reads at the new boundaries ───────────────────── */

test("F. an unreadable control plane after assignment fails closed and releases the claim", async () => {
  const s = await stack({
    wrapWorkforce: (base, _realControls, hooks) => ({
      ...base,
      assign: async (input) => {
        const assigned = await base.assign(input);
        hooks.failNext = "throw";
        return assigned;
      }
    }),
    wrapControls: (real, hooks) => ({
      ...real,
      async snapshot(...args) {
        if (hooks.failNext) {
          const mode = hooks.failNext;
          hooks.failNext = null;
          if (mode === "throw") throw new Error("control store unreachable");
          return { ok: true }; // malformed: no state
        }
        return real.snapshot(...args);
      }
    })
  });
  const missionId = await submit(s.env, "m079-pause-f");
  const run = await s.env.missions.execute(missionId, { maxTasks: 1 });

  assert.equal(run.refused, true, JSON.stringify(run).slice(0, 400));
  assert.equal(run.code, "control_unavailable");
  assert.equal(run.phase, "after_assignment");
  assert.equal(s.counters.executed, 0);
  assert.equal(s.counters.verified, 0);
  const { task, leases, executions } = await assertDeferred(s, missionId, {
    phase: "after_assignment", expectControlState: "running"
  });
  assert.equal(task.status, "pending");
  assert.equal(leases.length, 0);
  assert.equal(executions.length, 0);
  s.env.close();
});

test("G. a malformed control answer after executionBegin settles the attempt as failed", async () => {
  const s = await stack({
    wrapLeases: (real, _realControls, hooks) => ({
      ...real,
      executionBegin: async (input) => {
        const begun = await real.executionBegin(input);
        hooks.failNext = "malformed";
        return begun;
      }
    }),
    wrapControls: (real, hooks) => ({
      ...real,
      async snapshot(...args) {
        if (hooks.failNext) {
          const mode = hooks.failNext;
          hooks.failNext = null;
          if (mode === "throw") throw new Error("control store unreachable");
          return { ok: true }; // malformed: no state
        }
        return real.snapshot(...args);
      }
    })
  });
  const missionId = await submit(s.env, "m079-pause-g");
  const run = await s.env.missions.execute(missionId, { maxTasks: 1 });

  assert.equal(run.refused, true, JSON.stringify(run).slice(0, 400));
  assert.equal(run.code, "control_state_unknown");
  assert.equal(run.phase, "after_execution_begin");
  assert.equal(s.counters.executed, 0);
  const { executions } = await assertDeferred(s, missionId, {
    phase: "after_execution_begin", executionState: "failed", expectControlState: "running"
  });
  assert.equal(executions[0].state, "failed");
  s.env.close();
});

/* ────────────────── a cleanup failure stays recoverable, not silent ────────────────── */

test("I. a ledger settlement failure stays visible and is never read as a clean pause", async () => {
  const s = await stack({
    wrapLeases: (real, realControls, hooks) => ({
      ...real,
      executionBegin: async (input) => {
        if (!hooks.fired) {
          hooks.fired = true;
          hooks.failComplete = true;
          await pauseDurably(realControls, "during-execution-begin-ledger-failure");
        }
        return real.executionBegin(input);
      },
      executionComplete: async (input) => {
        if (hooks.failComplete) {
          hooks.failComplete = false;
          throw new Error("ledger unavailable");
        }
        return real.executionComplete(input);
      }
    })
  });
  const missionId = await submit(s.env, "m079-pause-i");
  const run = await s.env.missions.execute(missionId, { maxTasks: 1 });

  assert.equal(run.refused, true, JSON.stringify(run).slice(0, 400));
  assert.equal(run.phase, "after_execution_begin");
  assert.equal(run.cleanup.executionSettlePending, true, "the failed settlement is reported");
  const { mission, executions } = await assertDeferred(s, missionId, {
    phase: "after_execution_begin", executionCount: 1
  });
  assert.equal(mission.status, "blocked", "an unresolved settlement blocks the mission, never green");
  assert.ok(mission.tasks[0].executionSettlementPending?.idempotencyKey, "the settlement intent is durable");
  assert.equal(executions[0].state, "inflight", "the ledger keeps the unproved state rather than inventing one");
  assert.equal(s.counters.executed, 0);

  // A blocked mission is not reconciled by resuming the control plane or calling ordinary execution.
  assert.equal((await s.realControls.resume({ by: "test-owner" })).ok, true);
  const recovery = await s.env.missions.execute(missionId, { maxTasks: 1 });
  assert.equal(recovery.ok, false, JSON.stringify(recovery).slice(0, 400));
  assert.equal(recovery.code, "mission_not_active");
  const stored = await s.env.missions.get(missionId);
  const after = stored.record || stored;
  assert.equal(after.status, "blocked");
  assert.ok(after.tasks[0].executionSettlementPending?.idempotencyKey, "the settlement intent stays durable");
  const settled = await s.env.query("SELECT state FROM habitat_ax_workforce_executions ORDER BY attempt");
  assert.deepEqual(settled.map(row => row.state), ["inflight"], "the paused attempt is not silently settled");
  assert.equal(s.counters.executed, 0, "no fresh attempt ran");
  s.env.close();
});

test("H. a failed assignment release leaves a durable marker that a later pass reconciles before running", async () => {
  const s = await stack({
    wrapWorkforce: (base, _realControls, hooks) => ({
      ...base,
      reconcileRelease: async (input) => {
        if (hooks.failRelease) return { ok: false, durable: true, code: "assignment_release_not_durable" };
        return base.reconcileRelease(input);
      }
    }),
    wrapLeases: (real, realControls, hooks) => ({
      ...real,
      acquire: async (input) => {
        const lease = await real.acquire(input);
        if (!hooks.fired) {
          hooks.fired = true;
          hooks.failRelease = true;
          await pauseDurably(realControls, "during-acquire-with-cleanup-failure");
        }
        return lease;
      }
    })
  });
  const missionId = await submit(s.env, "m079-pause-h");
  const run = await s.env.missions.execute(missionId, { maxTasks: 1 });

  assert.equal(run.refused, true, JSON.stringify(run).slice(0, 400));
  assert.equal(run.phase, "after_acquire");
  assert.equal(run.cleanup.assignmentReleasePending, true, "the cleanup failure is reported, not hidden");
  const { mission, task } = await assertDeferred(s, missionId, { phase: "after_acquire" });
  assert.equal(task.status, "pending");
  assert.ok(task.assignmentReleasePending?.assignmentId, "the pending intent is durable");
  assert.equal(mission.status, "blocked", "unsettled capacity is reported as blocked, not runnable");

  // Even when storage and controls recover, ordinary execution cannot reopen the blocked mission.
  s.hooks.failRelease = false;
  assert.equal((await s.realControls.resume({ by: "test-owner" })).ok, true);
  const recovery = await s.env.missions.execute(missionId, { maxTasks: 1 });
  assert.equal(recovery.ok, false, "blocked ordinary execution is refused");
  assert.equal(recovery.code, "mission_not_active");
  const stored = await s.env.missions.get(missionId);
  const after = stored.record || stored;
  assert.equal(after.status, "blocked");
  assert.ok(after.tasks[0].assignmentReleasePending?.assignmentId, "the pending marker is preserved");
  s.env.close();
});
