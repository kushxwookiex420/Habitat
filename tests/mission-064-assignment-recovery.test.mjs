import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import { createDurableWorkforce } from "../ax-durable-workforce.mjs";
import { createMissionEngine } from "../ax-mission-engine.mjs";
import { createWorkforceRepository } from "../d1-workforce-repository.mjs";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { runningControls } from "./helpers/running-controls.mjs";
import { applyMissionTransitionMigration } from "./helpers/mission-transition-fixture.mjs";

/**
 * Mission 064 — assignment recovery on the real engine and durable workforce.
 *
 * Failures are injected only at the runtime boundary being exercised (an executor, a lease registry,
 * finalize storage, release storage). Every mission record, assignment row and event is produced by the
 * production constructors against SQLite, so counts below are the durable capacity ledger.
 */

const NOW = Date.parse("2026-12-07T23:30:00.000Z");
const now = () => new Date(NOW).toISOString();
const quiet = { error() {}, warn() {}, log() {} };
const ENGINEER = "probe-engineering";
const VERIFIER = "probe-verifier";

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
}

const workingExecutors = () => ({
  "eng.probe": async () => ({
    status: "completed",
    evidence: ["eng:probe"],
    changedFiles: [],
    tests: { ran: 1, passed: 1, failed: 0 }
  }),
  "verifier.probe": async () => ({
    ok: true,
    evidence: ["verifier:recomputed=true"],
    tests: { ran: 1, passed: 1, failed: 0 }
  })
});

async function harness({ executors = workingExecutors(), leases = null, maxAttempts = 2, withVerifier = true, wrapWorkforce = null, wrapStore = null, wrapRepository = null } = {}) {
  const db = new DatabaseSync(":memory:");
  const query = queryFrom(db);
  const missionStore = createMissionRepository({ query, now });
  const baseWorkforceRepository = createWorkforceRepository({ query, now });
  const workforceRepository = wrapRepository ? wrapRepository(baseWorkforceRepository) : baseWorkforceRepository;
  await missionStore.initialize();
  applyMissionTransitionMigration(db);
  await workforceRepository.initialize();

  let workforce = createDurableWorkforce({ repository: workforceRepository, adapters: [], now, log: quiet });
  await workforce.hydrate();
  for (const [id, kind] of [["eng.probe", "coding"], ["verifier.probe", "verification"]]) {
    const registered = await workforce.registerAdapter({
      id, kind, execute: async () => ({ ok: true }), health: async () => ({ status: "healthy" })
    });
    assert.equal(registered.ok, true, JSON.stringify(registered));
  }
  const engineer = await workforce.registerAgent({
    id: ENGINEER, specialty: "engineering", adapterId: "eng.probe",
    capabilities: ["engineering"], permissions: { allowed: ["engineering"], denied: [] },
    availability: { maxConcurrent: 2 }
  });
  assert.equal(engineer.ok, true, JSON.stringify(engineer));
  if (withVerifier) {
    const verifier = await workforce.registerAgent({
      id: VERIFIER, specialty: "verification", adapterId: "verifier.probe",
      capabilities: ["verification"], permissions: { allowed: ["verification"], denied: [] },
      availability: { maxConcurrent: 2 }
    });
    assert.equal(verifier.ok, true, JSON.stringify(verifier));
  }
  if (wrapWorkforce) workforce = wrapWorkforce(workforce);
  const store = wrapStore ? wrapStore(missionStore) : missionStore;
  const engine = createMissionEngine({
    controls: runningControls(), store, workforce, executors, leases, maxAttempts, now, log: quiet });
  return { db, engine, missionStore, workforce, workforceRepository };
}

function task(id = "t1") {
  return { id, title: "Probe assignment recovery", requires: ["engineering"], dependsOn: [], criteria: [0] };
}

async function submit(engine, key, tasks = [task()]) {
  const submitted = await engine.intake({
    objective: "Exercise an assignment failure path",
    acceptanceCriteria: ["The failed task releases only its own assignment"],
    tasks
  }, { idempotencyKey: key });
  assert.equal(submitted.ok, true, submitted.code);
  return submitted.missionId;
}

async function active(repository) {
  return repository.listAssignments({ state: "active" });
}

function directAssignment(db, id) {
  return db.prepare("SELECT state, record_json FROM habitat_ax_worker_assignments WHERE id = ?").get(id);
}

async function assertCapacity(h) {
  const assigned = await h.workforce.assign({ taskId: "capacity-after-cleanup", agentId: ENGINEER });
  assert.equal(assigned.ok, true, JSON.stringify(assigned));
  await h.workforce.release({ assignmentId: assigned.assignmentId, state: "released", reason: "probe cleanup" });
}

test("no independent verifier releases the exact assignment and leaves capacity", async () => {
  const h = await harness({ withVerifier: false });
  try {
    const missionId = await submit(h.engine, "m064-no-verifier");
    await h.engine.advance({ missionId, limit: 5 });
    const mission = (await h.engine.get(missionId)).record;
    assert.equal(mission.status, "failed");
    assert.equal(mission.tasks[0].status, "failed");
    assert.equal(mission.tasks[0].error, "no_independent_verifier");
    assert.deepEqual(await active(h.workforceRepository), []);
    assert.equal((await h.engine.events(missionId)).some(e => e.type === "task.failed" && e.code === "no_independent_verifier"), true);
    await assertCapacity(h);
  } finally { h.db.close(); }
});

test("verifier unavailable releases the assignment instead of consuming a slot", async () => {
  const h = await harness({
    wrapWorkforce: (base) => {
      const wrapped = { ...base };
      wrapped.agent = (id) => id === VERIFIER
        ? { ...base.agent(id), adapterId: "verifier.not-mounted" }
        : base.agent(id);
      return wrapped;
    }
  });
  try {
    const missionId = await submit(h.engine, "m064-verifier-unavailable");
    await h.engine.advance({ missionId, limit: 5 });
    const mission = (await h.engine.get(missionId)).record;
    assert.equal(mission.tasks[0].status, "failed");
    assert.equal(mission.tasks[0].error, "verification_unavailable");
    assert.deepEqual(await active(h.workforceRepository), []);
    await assertCapacity(h);
  } finally { h.db.close(); }
});

test("executor unavailable after assignment releases the assignment", async () => {
  const executors = workingExecutors();
  const h = await harness({
    executors,
    wrapWorkforce: (base) => {
      const wrapped = { ...base };
      wrapped.assign = async (args) => {
        const assigned = await base.assign(args);
        delete executors["eng.probe"];
        return assigned;
      };
      return wrapped;
    }
  });
  try {
    const missionId = await submit(h.engine, "m064-executor-unavailable");
    await h.engine.advance({ missionId, limit: 5 });
    const mission = (await h.engine.get(missionId)).record;
    assert.equal(mission.tasks[0].status, "blocked");
    assert.equal(mission.tasks[0].error, "executor_unavailable");
    assert.deepEqual(await active(h.workforceRepository), []);
    await assertCapacity(h);
  } finally { h.db.close(); }
});

test("lease refusal releases only the refused task's assignment", async () => {
  const h = await harness({
    leases: {
      acquire: async () => ({ ok: false, code: "lease_held" }),
      release: async () => ({ ok: true })
    }
  });
  try {
    const other = await h.workforce.assign({ taskId: "other-task", agentId: ENGINEER });
    assert.equal(other.ok, true, JSON.stringify(other));
    const missionId = await submit(h.engine, "m064-lease-refused");
    await h.engine.advance({ missionId, limit: 5 });
    const mission = (await h.engine.get(missionId)).record;
    assert.equal(mission.tasks[0].status, "blocked");
    assert.equal(mission.tasks[0].error, "lease_held");
    const remaining = await active(h.workforceRepository);
    assert.deepEqual(remaining.map(a => a.taskId), ["other-task"], "another task's assignment must survive cleanup");
    await h.workforce.release({ assignmentId: other.assignmentId, state: "released", reason: "probe cleanup" });
    assert.deepEqual(await active(h.workforceRepository), []);
    await assertCapacity(h);
  } finally { h.db.close(); }
});

test("executor throw exhausts attempts, releases the assignment and restores capacity", async () => {
  const executors = workingExecutors();
  executors["eng.probe"] = async () => { throw new Error("probe executor failed"); };
  const h = await harness({ executors, maxAttempts: 1 });
  try {
    const missionId = await submit(h.engine, "m064-executor-throw");
    await h.engine.advance({ missionId, limit: 5 });
    const mission = (await h.engine.get(missionId)).record;
    assert.equal(mission.tasks[0].status, "failed");
    assert.equal(mission.tasks[0].error, "attempts_exhausted");
    assert.deepEqual(await active(h.workforceRepository), []);
    await assertCapacity(h);
  } finally { h.db.close(); }
});

test("uncertain executor throw releases the assignment without an automatic retry", async () => {
  const executors = workingExecutors();
  executors["eng.probe"] = async () => {
    const error = new Error("provider outcome unknown");
    error.uncertain = true;
    throw error;
  };
  const h = await harness({ executors, maxAttempts: 2 });
  try {
    const missionId = await submit(h.engine, "m064-executor-uncertain");
    await h.engine.advance({ missionId, limit: 5 });
    const mission = (await h.engine.get(missionId)).record;
    assert.equal(mission.tasks[0].status, "failed");
    assert.equal(mission.tasks[0].error, "outcome_uncertain");
    assert.deepEqual(await active(h.workforceRepository), []);
    const events = await h.engine.events(missionId);
    assert.equal(events.some(e => e.type === "task.outcome_uncertain"), true);
    assert.equal(events.some(e => e.type === "task.retry"), false);
    await assertCapacity(h);
  } finally { h.db.close(); }
});

test("refused finalize releases the assignment instead of leaking capacity", async () => {
  const executors = workingExecutors();
  executors["eng.probe"] = async () => ({ status: "completed", evidence: [], tests: { ran: 1, passed: 1, failed: 0 } });
  const h = await harness({ executors });
  try {
    const missionId = await submit(h.engine, "m064-finalize-refused");
    await h.engine.advance({ missionId, limit: 5 });
    const mission = (await h.engine.get(missionId)).record;
    assert.equal(mission.tasks[0].status, "failed");
    assert.equal(mission.tasks[0].error, "evidence_required");
    assert.deepEqual(await active(h.workforceRepository), []);
    await assertCapacity(h);
  } finally { h.db.close(); }
});

test("a thrown finalize is caught and releases the assignment", async () => {
  const h = await harness({
    wrapWorkforce: (base) => {
      const wrapped = { ...base };
      wrapped.finalize = async () => { throw new Error("finalize storage unavailable"); };
      return wrapped;
    }
  });
  try {
    const missionId = await submit(h.engine, "m064-finalize-throws");
    await h.engine.advance({ missionId, limit: 5 });
    const mission = (await h.engine.get(missionId)).record;
    assert.equal(mission.tasks[0].status, "failed");
    assert.equal(mission.tasks[0].error, "assignment_finalize_failed");
    assert.deepEqual(await active(h.workforceRepository), []);
    await assertCapacity(h);
  } finally { h.db.close(); }
});

test("assignment-persist failure releases the already-created assignment", async () => {
  let failedOnce = false;
  const h = await harness({
    wrapStore: (base) => {
      const wrapped = { ...base };
      wrapped.save = async (record, version) => {
        if (!failedOnce && record.tasks?.some(item => item.assignmentId && item.status === "running")) {
          failedOnce = true;
          throw new Error("simulated assignment save failure");
        }
        return base.save(record, version);
      };
      return wrapped;
    }
  });
  try {
    const missionId = await submit(h.engine, "m064-assignment-persist");
    const result = await h.engine.advance({ missionId, limit: 5 });
    assert.equal(result.ok, false);
    assert.equal(result.code, "mission_state_persist_failed");
    assert.deepEqual(await active(h.workforceRepository), []);
    await assertCapacity(h);
  } finally { h.db.close(); }
});

test("a failed release is durable, blocks the mission and is not auto-resumed by the next advance", async () => {
  let failRelease = true;
  const h = await harness({
    withVerifier: false,
    wrapRepository: (base) => {
      const wrapped = { ...base };
      wrapped.saveAssignment = async (assignment) => {
        if (failRelease && assignment.state === "released") {
          failRelease = false;
          throw new Error("release storage unavailable");
        }
        return base.saveAssignment(assignment);
      };
      return wrapped;
    }
  });
  try {
    const missionId = await submit(h.engine, "m064-release-failure");
    await h.engine.advance({ missionId, limit: 5 });
    const blocked = (await h.engine.get(missionId)).record;
    assert.equal(blocked.status, "blocked");
    assert.ok(blocked.tasks[0].assignmentReleasePending?.assignmentId, JSON.stringify(blocked.tasks[0]));
    assert.equal((await h.engine.events(missionId)).some(e => e.type === "task.assignment_release_failed"), true);
    assert.equal((await active(h.workforceRepository)).length, 1, "the failed release must be visible as a live slot");

    const refused = await h.engine.execute(missionId);
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "mission_not_active");
    const recovered = (await h.engine.get(missionId)).record;
    assert.equal(recovered.status, "blocked");
    assert.ok(recovered.tasks[0].assignmentReleasePending?.assignmentId, "the pending marker is preserved");
    assert.equal((await active(h.workforceRepository)).length, 1, "blocked ordinary execution releases nothing");
    assert.equal((await h.engine.events(missionId)).some(e => e.type === "task.assignment_released"), false);
  } finally { h.db.close(); }
});

test("a failed completion-event transition is surfaced and retried without a duplicate event", async () => {
  let failures = 1;
  const h = await harness({
    wrapStore: (store) => ({
      ...store,
      async transition(record, version, options = {}) {
        if (options.event?.type === "mission.completed" && failures > 0) {
          failures -= 1;
          return {
            ok: false,
            code: "mission_completion_event_not_durable",
            error: "event store unavailable",
            current: { record, version },
            currentStatus: record.status
          };
        }
        return store.transition(record, version, options);
      }
    })
  });
  const missionId = await submit(h.engine, "m064-completion-event-fail");
  const first = await h.engine.advance({ missionId, limit: 6 });
  assert.equal(first.ok, false);
  assert.equal(first.results[0].code, "mission_event_not_durable");
  assert.equal(first.results[0].statePersisted, false);
  const afterFailure = (await h.engine.get(missionId)).record;
  assert.notEqual(afterFailure.status, "completed", "a failed event is never reported complete");
  assert.equal((await h.missionStore.events(missionId)).filter((event) => event.type === "mission.completed").length, 0);

  const retried = await h.engine.advance({ missionId, limit: 6 });
  assert.equal(retried.ok, true, JSON.stringify(retried).slice(0, 300));
  const completed = (await h.engine.get(missionId)).record;
  assert.equal(completed.status, "completed");
  const events = await h.missionStore.events(missionId);
  assert.equal(events.filter((event) => event.type === "mission.completed").length, 1, "retry emits exactly one completion event");
});

test("a successful task keeps its completed assignment and repeated release is idempotent", async () => {
  const h = await harness();
  try {
    const missionId = await submit(h.engine, "m064-success");
    await h.engine.advance({ missionId, limit: 5 });
    const mission = (await h.engine.get(missionId)).record;
    assert.notEqual(mission.status, "failed");
    assert.notEqual(mission.status, "blocked");
    assert.equal(mission.tasks[0].status, "completed");
    const assignment = h.workforce.assignments().find(item => item.taskId === missionId + ".t1");
    assert.equal(assignment.state, "completed");
    assert.deepEqual(await active(h.workforceRepository), []);
    const repeated = await h.workforce.release({ assignmentId: assignment.id, state: "released", reason: "idempotency probe" });
    assert.equal(repeated.ok, false);
    assert.equal(repeated.code, "assignment_not_active");
    assert.equal(h.workforce.assignments().find(item => item.id === assignment.id).state, "completed");
  } finally { h.db.close(); }
});

test("a mismatched assignment pointer cannot release another task's assignment", async () => {
  let foreignId = null;
  const h = await harness({
    withVerifier: false,
    wrapWorkforce: (base) => {
      const wrapped = { ...base };
      wrapped.assign = async (args) => {
        if (args.taskId === "foreign-task") return base.assign(args);
        const foreign = await base.assign({ taskId: "foreign-task", agentId: ENGINEER });
        foreignId = foreign.assignmentId;
        const own = await base.assign(args);
        // Simulate a corrupted pointer: the engine is handed another task's assignment id.
        await base.release({ assignmentId: own.assignmentId, state: "released", reason: "probe setup" });
        return { ...own, assignmentId: foreign.assignmentId };
      };
      return wrapped;
    }
  });
  try {
    const missionId = await submit(h.engine, "m064-ownership-mismatch");
    await h.engine.advance({ missionId, limit: 5 });
    const mission = (await h.engine.get(missionId)).record;
    assert.equal(mission.status, "blocked");
    assert.equal(mission.tasks[0].assignmentReleasePending?.code, "assignment_ownership_mismatch");
    const remaining = await active(h.workforceRepository);
    assert.deepEqual(remaining.map(a => a.id), [foreignId], "the foreign assignment must remain active");
    await h.workforce.release({ assignmentId: foreignId, state: "released", reason: "probe cleanup" });
    assert.deepEqual(await active(h.workforceRepository), []);
  } finally { h.db.close(); }
});

test("an assignment write that throws after persisting is recovered and released", async () => {
  let threw = false;
  const h = await harness({
    wrapWorkforce: (base) => {
      const wrapped = { ...base };
      wrapped.assign = async (args) => {
        await base.assign(args);
        if (!threw) {
          threw = true;
          throw new Error("assignment persist acknowledged then connection dropped");
        }
        return base.assign(args);
      };
      return wrapped;
    }
  });
  try {
    const missionId = await submit(h.engine, "m064-assign-throw");
    await h.engine.advance({ missionId, limit: 5 });
    const mission = (await h.engine.get(missionId)).record;
    assert.equal(mission.tasks[0].status, "blocked");
    assert.equal(mission.tasks[0].error, "assignment_write_failed");
    assert.deepEqual(await active(h.workforceRepository), []);
    await assertCapacity(h);
  } finally { h.db.close(); }
});

test("agent_unavailable on a recovered assignment releases its slot", async () => {
  let down = false;
  const executors = workingExecutors();
  executors["eng.probe"] = async () => { throw new Error("transient executor failure"); };
  const h = await harness({
    executors,
    maxAttempts: 3,
    wrapWorkforce: (base) => {
      const wrapped = { ...base };
      wrapped.agent = (id) => !down || id !== ENGINEER
        ? base.agent(id)
        : { ...base.agent(id), health: { status: "unavailable" } };
      return wrapped;
    }
  });
  try {
    const missionId = await submit(h.engine, "m064-agent-unavailable");
    await h.engine.advance({ missionId, limit: 5 });
    const retrying = (await h.engine.get(missionId)).record;
    assert.equal(retrying.tasks[0].status, "running");
    assert.equal((await active(h.workforceRepository)).length, 1, "a retry legitimately holds its slot");

    down = true;
    await h.engine.advance({ missionId, limit: 5 });
    const mission = (await h.engine.get(missionId)).record;
    assert.equal(mission.tasks[0].status, "blocked");
    assert.equal(mission.tasks[0].error, "agent_unavailable");
    assert.deepEqual(await active(h.workforceRepository), []);
  } finally { h.db.close(); }
});

test("in-memory release followed by durable write failure cannot free capacity", async () => {
  let h;
  let failRelease = true;
  let observedInMemoryState = null;
  h = await harness({
    withVerifier: false,
    wrapRepository: (base) => {
      const wrapped = { ...base };
      wrapped.saveAssignment = async (assignment) => {
        if (failRelease && assignment.state === "released") {
          // This runs after reconcile mutated the cache and before SQLite persistence.
          observedInMemoryState = h.workforce.assignments().find(item => item.id === assignment.id)?.state || null;
          throw new Error("injected release persistence failure");
        }
        return base.saveAssignment(assignment);
      };
      return wrapped;
    }
  });
  try {
    const unrelated = await h.workforce.assign({ taskId: "unrelated-active-task", agentId: ENGINEER });
    assert.equal(unrelated.ok, true, JSON.stringify(unrelated));

    const missionId = await submit(h.engine, "m064-critical-release-rollback");
    await h.engine.advance({ missionId, limit: 5 });
    const blocked = (await h.engine.get(missionId)).record;
    const assignmentId = blocked.tasks[0].assignmentId;
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.tasks[0].assignmentReleasePending?.code, "assignment_release_persist_failed");
    assert.equal(observedInMemoryState, "released", "the cache was mutated before persistence failed");
    assert.equal(h.workforce.assignments().find(item => item.id === assignmentId).state, "active", "failed write must roll the cache back");
    assert.equal(directAssignment(h.db, assignmentId).state, "active", "SQLite must still contain an active row");
    assert.equal((await active(h.workforceRepository)).find(item => item.id === unrelated.assignmentId)?.state, "active", "unrelated work must remain active");

    failRelease = false;
    const refused = await h.engine.execute(missionId);
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "mission_not_active");
    const recovered = (await h.engine.get(missionId)).record;
    assert.equal(recovered.status, "blocked");
    assert.ok(recovered.tasks[0].assignmentReleasePending?.assignmentId, "the pending marker survives the block");
    assert.equal(directAssignment(h.db, assignmentId).state, "active", "ordinary execution cannot reconcile blocked work");
    assert.equal((await h.engine.events(missionId)).some(event => event.type === "task.assignment_released"), false);

    // A fresh process sees the same durable active row, not a cache-only success.
    const fresh = createDurableWorkforce({ repository: h.workforceRepository, adapters: [], now, log: quiet });
    await fresh.hydrate();
    const hydrated = fresh.assignments().find(item => item.id === assignmentId);
    assert.equal(hydrated.state, "active");
    assert.equal(directAssignment(h.db, assignmentId).state, "active");

    const repeated = await fresh.reconcileRelease({ assignmentId, taskId: missionId + ".t1" });
    assert.equal(repeated.ok, true, JSON.stringify(repeated));
    assert.equal(repeated.state, "released");
    assert.equal(directAssignment(h.db, assignmentId).state, "released");
    const repeatedAgain = await fresh.reconcileRelease({ assignmentId, taskId: missionId + ".t1" });
    assert.equal(repeatedAgain.ok, true, JSON.stringify(repeatedAgain));
    assert.equal(directAssignment(h.db, assignmentId).state, "released");

    await h.workforce.release({ assignmentId: unrelated.assignmentId, state: "released", reason: "probe cleanup" });
    const capacity = await fresh.assign({ taskId: "capacity-after-durable-release", agentId: ENGINEER });
    assert.equal(capacity.ok, true, JSON.stringify(capacity));
    await fresh.release({ assignmentId: capacity.assignmentId, state: "released", reason: "probe cleanup" });
  } finally { h.db.close(); }
});

test("a permanent durable write failure keeps the pending marker and the active row", async () => {
  let h;
  h = await harness({
    withVerifier: false,
    wrapRepository: (base) => {
      const wrapped = { ...base };
      wrapped.saveAssignment = async (assignment) => {
        if (assignment.state === "released") throw new Error("permanent release write failure");
        return base.saveAssignment(assignment);
      };
      return wrapped;
    }
  });
  try {
    const missionId = await submit(h.engine, "m064-permanent-write-failure");
    await h.engine.advance({ missionId, limit: 5 });
    const first = (await h.engine.get(missionId)).record;
    const assignmentId = first.tasks[0].assignmentId;
    assert.equal(first.status, "blocked");
    assert.equal(first.tasks[0].assignmentReleasePending?.code, "assignment_release_persist_failed");
    assert.equal(directAssignment(h.db, assignmentId).state, "active");
    assert.equal(h.workforce.assignments().find(item => item.id === assignmentId).state, "active");

    await h.engine.advance({ missionId, limit: 5 });
    const second = (await h.engine.get(missionId)).record;
    assert.equal(second.status, "blocked");
    assert.equal(second.tasks[0].assignmentReleasePending?.assignmentId, assignmentId);
    assert.equal(directAssignment(h.db, assignmentId).state, "active");
    assert.equal(h.workforce.assignments().find(item => item.id === assignmentId).state, "active");
  } finally { h.db.close(); }
});

test("a durable read failure keeps the pending marker and does not clear on a stale in-memory answer", async () => {
  let h;
  let failRead = true;
  h = await harness({
    withVerifier: false,
    wrapRepository: (base) => {
      const wrapped = { ...base };
      wrapped.getAssignment = async (assignmentId) => {
        if (failRead) throw new Error("durable assignment read unavailable");
        return base.getAssignment(assignmentId);
      };
      return wrapped;
    }
  });
  try {
    const missionId = await submit(h.engine, "m064-read-failure");
    await h.engine.advance({ missionId, limit: 5 });
    const first = (await h.engine.get(missionId)).record;
    const assignmentId = first.tasks[0].assignmentId;
    assert.equal(first.status, "blocked");
    assert.equal(first.tasks[0].assignmentReleasePending?.code, "assignment_read_failed");
    assert.equal(directAssignment(h.db, assignmentId).state, "active");

    await h.engine.advance({ missionId, limit: 5 });
    const second = (await h.engine.get(missionId)).record;
    assert.equal(second.status, "blocked");
    assert.equal(second.tasks[0].assignmentReleasePending?.assignmentId, assignmentId);
    assert.equal(directAssignment(h.db, assignmentId).state, "active");

    failRead = false;
    const refused = await h.engine.execute(missionId);
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "mission_not_active");
    const recovered = (await h.engine.get(missionId)).record;
    assert.equal(recovered.status, "blocked");
    assert.ok(recovered.tasks[0].assignmentReleasePending?.assignmentId, "the marker is not cleared on a stale answer");
    assert.equal(directAssignment(h.db, assignmentId).state, "active", "blocked ordinary execution changes nothing");
  } finally { h.db.close(); }
});

test("durable ownership mismatch and completed state are never overwritten", async () => {
  const h = await harness();
  try {
    const foreign = await h.workforce.assign({ taskId: "foreign-owner", agentId: ENGINEER });
    assert.equal(foreign.ok, true, JSON.stringify(foreign));
    const mismatch = await h.workforce.reconcileRelease({ assignmentId: foreign.assignmentId, taskId: "own-task" });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.code, "assignment_ownership_mismatch");
    assert.equal(directAssignment(h.db, foreign.assignmentId).state, "active");
    assert.equal(h.workforce.assignments().find(item => item.id === foreign.assignmentId).state, "active");

    const missionId = await submit(h.engine, "m064-completed-preserved");
    await h.engine.advance({ missionId, limit: 5 });
    const mission = (await h.engine.get(missionId)).record;
    const completedId = mission.tasks[0].assignmentId;
    assert.equal(h.workforce.assignments().find(item => item.id === completedId).state, "completed");
    const completed = await h.workforce.reconcileRelease({ assignmentId: completedId, taskId: missionId + ".t1" });
    assert.equal(completed.ok, true, JSON.stringify(completed));
    assert.equal(completed.state, "completed");
    assert.equal(directAssignment(h.db, completedId).state, "completed");

    await h.workforce.release({ assignmentId: foreign.assignmentId, state: "released", reason: "probe cleanup" });
  } finally { h.db.close(); }
});
