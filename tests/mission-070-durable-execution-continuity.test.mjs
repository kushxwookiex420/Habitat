import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { buildMissionEnvironment } from "../mission-harness.mjs";
import { createWorkforceV1Repository } from "../d1-workforce-v1-repository.mjs";
import { createWorkforceV1 } from "../ax-workforce-v1.mjs";
import { createOwnerAttestation } from "../ax-owner-attestation.mjs";

const ROOT = process.cwd();
const quiet = { log() {}, warn() {}, error() {} };
const CRITERIA = ["Execution is complete and independently verified"];

function clock(start = "2026-06-01T00:00:00.000Z") {
  let ms = Date.parse(start);
  return {
    now: () => ms,
    iso: () => new Date(ms).toISOString(),
    advance: (delta) => { ms += delta; }
  };
}

function fakeScheduler() {
  let seq = 0;
  const timers = new Map();
  return {
    setInterval(fn) { const id = ++seq; timers.set(id, fn); return id; },
    clearInterval(id) { timers.delete(id); },
    size: () => timers.size,
    async fire() {
      for (const fn of [...timers.values()]) fn();
      // Let the fire-and-forget renewal promises reach their durable call.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function waitFor(predicate, label = "condition", timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("timed out waiting for " + label);
}

async function missionStack({ tick = clock(), executorOverrides = {}, verifierOverride = null, maxTaskAttempts = 1 } = {}) {
  const base = await mkdtemp(path.join(os.tmpdir(), "habitat-m070-" + process.pid + "-"));
  const scheduler = fakeScheduler();
  const leaseHooks = { renewCalls: [], releaseCalls: 0, renewDecision: null, releaseInterceptor: null };
  const workforceHooks = { finalizeCalls: 0, failFinalize: false };
  const env = await buildMissionEnvironment({
    rootDir: ROOT,
    artifactsDir: path.join(base, "artifacts"),
    dbPath: ":memory:",
    maxTaskAttempts,
    verifierOverride,
    executorOverrides,
    ownerVerifier: createOwnerAttestation({ secret: "mission-070-secret-" + "s".repeat(24), now: tick.iso }),
    leaseTtlMs: 5_000,
    leaseRenewIntervalMs: 1_000,
    leaseScheduler: scheduler,
    wrapWorkforce: (baseWorkforce) => ({
      ...baseWorkforce,
      finalize: async (...args) => {
        workforceHooks.finalizeCalls += 1;
        if (workforceHooks.failFinalize) throw new Error("finalize persistence failed");
        return baseWorkforce.finalize(...args);
      }
    }),
    leases: async ({ query }) => {
      const repository = createWorkforceV1Repository({ query, now: tick.iso });
      await repository.initialize();
      const real = createWorkforceV1({ repository, now: tick.now, log: quiet });
      return {
        ...real,
        renew: async (input) => {
          leaseHooks.renewCalls.push({ ...input });
          if (leaseHooks.renewDecision) {
            const decision = await leaseHooks.renewDecision(input, leaseHooks.renewCalls.length);
            if (decision) return decision;
          }
          return real.renew(input);
        },
        release: async (input) => {
          leaseHooks.releaseCalls += 1;
          if (leaseHooks.releaseInterceptor) {
            const result = await leaseHooks.releaseInterceptor(input);
            if (result) return result;
          }
          return real.release(input);
        }
      };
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
  return { base, env, scheduler, tick, leaseHooks, workforceHooks };
}

async function closeStack(stack) {
  try { stack.env.close(); } catch { /* already closed */ }
  await rm(stack.base, { recursive: true, force: true });
}

async function submit(env, key, tasks = [{ id: "t1", title: "Run the real task", requires: ["engineering"], criteria: [0] }]) {
  const result = await env.missions.intake({
    project: "habitat",
    objective: "Mission 070 continuity probe " + key,
    acceptanceCriteria: CRITERIA,
    tasks
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.missionId;
}

async function missionRecord(env, missionId) {
  return (await env.missionStore.get(missionId)).record;
}

async function executionLeaseId(env, missionId) {
  const execution = (await env.leases.executionsFor({ missionId }))[0];
  return execution?.leaseId || null;
}

function resultEvidence() {
  return {
    result: {
      status: "completed",
      evidence: ["executor:completed"],
      changedFiles: [],
      tests: { ran: 1, passed: 1, failed: 0 }
    }
  };
}

function verifierEvidence() {
  return { ok: true, evidence: ["verifier:recomputed"], tests: { ran: 1, passed: 1, failed: 0 } };
}

function trackRenewals(stack, decide = null) {
  stack.leaseHooks.renewCalls.length = 0;
  stack.leaseHooks.renewDecision = decide;
  return stack.leaseHooks.renewCalls;
}

test("executor running longer than the lease TTL keeps one live lease", async () => {
  const gate = deferred();
  let started = 0;
  const stack = await missionStack({
    executorOverrides: {
      "eng.repo": async () => {
        started += 1;
        await gate.promise;
        return resultEvidence();
      }
    },
    verifierOverride: async () => verifierEvidence()
  });
  try {
    const renewals = trackRenewals(stack);
    const missionId = await submit(stack.env, "long-executor");
    const running = stack.env.missions.execute(missionId);
    await waitFor(() => started === 1, "executor start");
    const leaseId = await executionLeaseId(stack.env, missionId);
    assert.ok(leaseId);

    stack.tick.advance(3_000);
    await stack.scheduler.fire();
    await waitFor(() => renewals.length >= 1, "first renewal");
    stack.tick.advance(3_000); // now 6s: past the original 5s TTL
    await stack.scheduler.fire();
    await waitFor(() => renewals.length >= 2, "second renewal");
    gate.resolve();
    const report = await running;
    assert.equal(report.status, "completed");
    const lease = await stack.env.leases.lease(leaseId);
    assert.equal(lease.state, "completed");
    assert.equal(stack.scheduler.size(), 0, "no renewal timer survives terminal release");
  } finally {
    await closeStack(stack);
  }
});

test("verifier running longer than the lease TTL keeps ownership through finalization", async () => {
  const gate = deferred();
  let verifierStarted = false;
  const stack = await missionStack({
    verifierOverride: async () => {
      verifierStarted = true;
      await gate.promise;
      return verifierEvidence();
    }
  });
  try {
    const renewals = trackRenewals(stack);
    const missionId = await submit(stack.env, "long-verifier");
    const running = stack.env.missions.execute(missionId);
    await waitFor(() => verifierStarted, "verifier start");
    stack.tick.advance(4_000);
    await stack.scheduler.fire();
    await waitFor(() => renewals.length >= 1, "renewal while verifying");
    stack.tick.advance(4_000); // 8s, beyond the original TTL
    await stack.scheduler.fire();
    await waitFor(() => renewals.length >= 2, "second renewal while verifying");
    gate.resolve();
    const report = await running;
    assert.equal(report.status, "completed");
    const stored = await missionRecord(stack.env, missionId);
    assert.equal(stored.tasks[0].status, "completed");
    assert.equal((await stack.env.leases.lease(stored.tasks[0].leaseId)).state, "completed");
  } finally {
    await closeStack(stack);
  }
});

test("renewal persistence failure during execution fails closed and records an uncertain outcome", async () => {
  let failRenew = false;
  let started = 0;
  let verifierCalls = 0;
  let aborted = false;
  const stack = await missionStack({
    executorOverrides: {
      "eng.repo": async ({ signal }) => {
        started += 1;
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        aborted = true;
        return resultEvidence();
      }
    },
    verifierOverride: async () => { verifierCalls += 1; return verifierEvidence(); }
  });
  try {
    trackRenewals(stack, () => failRenew ? { ok: false, code: "lease_renewal_failed" } : null);
    const missionId = await submit(stack.env, "renewal-failure-executor");
    const running = stack.env.missions.execute(missionId);
    await waitFor(() => started === 1, "executor start");
    failRenew = true;
    await stack.scheduler.fire();
    await waitFor(() => aborted, "cooperative cancellation signal");
    const report = await running;
    assert.equal(report.status, "blocked");
    const stored = await missionRecord(stack.env, missionId);
    assert.equal(stored.tasks[0].status, "failed");
    assert.equal(stored.tasks[0].error, "lease_lost");
    assert.equal(stored.tasks[0].leaseLost.code, "lease_renewal_failed");
    assert.equal(stored.tasks[0].leaseLost.phase, "executor");
    assert.equal(stored.tasks[0].leaseReleasePending.code, "lease_renewal_failed");
    assert.equal(stored.status, "blocked", "uncertain cleanup keeps the mission blocked");
    assert.equal(verifierCalls, 0, "the old owner never reaches verification");
    const execution = (await stack.env.leases.executionsFor({ missionId }))[0];
    assert.equal(execution.state, "succeeded", "the returned external result is durably recorded");
  } finally {
    await closeStack(stack);
  }
});

test("renewal persistence failure during verification prevents finalization", async () => {
  let failRenew = false;
  let verifierStarted = false;
  const stack = await missionStack({
    verifierOverride: async ({ signal }) => {
      verifierStarted = true;
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      return verifierEvidence();
    }
  });
  try {
    trackRenewals(stack, () => failRenew ? { ok: false, code: "lease_renewal_failed" } : null);
    const missionId = await submit(stack.env, "renewal-failure-verifier");
    const running = stack.env.missions.execute(missionId);
    await waitFor(() => verifierStarted, "verifier start");
    failRenew = true;
    await stack.scheduler.fire();
    const report = await running;
    assert.equal(report.status, "blocked");
    const stored = await missionRecord(stack.env, missionId);
    assert.equal(stored.tasks[0].status, "failed");
    assert.equal(stored.tasks[0].error, "lease_lost");
    assert.equal(stored.tasks[0].leaseLost.phase, "verification");
    assert.equal(stack.workforceHooks.finalizeCalls, 0, "a former owner may not finalize");
    assert.equal((await stack.env.leases.executionsFor({ missionId }))[0].state, "succeeded");
    assert.equal((await stack.env.missionStore.events(missionId)).some((event) => event.type === "task.verified"), false);
  } finally {
    await closeStack(stack);
  }
});

test("lease ownership changed by another worker stops the old owner", async () => {
  const gate = deferred();
  let started = 0;
  const stack = await missionStack({
    executorOverrides: {
      "eng.repo": async () => { started += 1; await gate.promise; return resultEvidence(); }
    }
  });
  try {
    const missionId = await submit(stack.env, "ownership-changed");
    const running = stack.env.missions.execute(missionId);
    await waitFor(() => started === 1, "executor start");
    const oldLeaseId = await executionLeaseId(stack.env, missionId);
    assert.ok(oldLeaseId);
    await stack.env.leases.registerWorker({
      id: "worker-b", label: "worker-b", specialty: "engineering",
      adapterId: "eng.repo", capabilities: ["engineering", "repo_analysis"], maxConcurrent: 1
    });
    stack.tick.advance(6_000);
    const replacement = await stack.env.leases.acquire({
      taskId: missionId + ".t1", missionId, workerId: "worker-b", requires: ["engineering"], ttlMs: 5_000
    });
    assert.equal(replacement.ok, true, JSON.stringify(replacement));
    gate.resolve();
    await running;
    const after = await missionRecord(stack.env, missionId);
    assert.equal(after.tasks[0].status, "failed");
    assert.equal(after.tasks[0].error, "lease_lost");
    assert.ok(["lease_not_owned", "lease_not_active"].includes(after.tasks[0].leaseLost.code), after.tasks[0].leaseLost.code);
    assert.equal(stack.workforceHooks.finalizeCalls, 0);
    assert.equal((await stack.env.leases.lease(oldLeaseId)).state, "expired");
    assert.equal((await stack.env.leases.lease(replacement.leaseId)).state, "active");
  } finally {
    await closeStack(stack);
  }
});

test("lease expiry before finalization is refused instead of producing a verified task", async () => {
  const gate = deferred();
  let verifierStarted = false;
  const stack = await missionStack({
    verifierOverride: async () => {
      verifierStarted = true;
      await gate.promise;
      return verifierEvidence();
    }
  });
  try {
    const missionId = await submit(stack.env, "expiry-before-finalize");
    const running = stack.env.missions.execute(missionId);
    await waitFor(() => verifierStarted, "verifier start");
    stack.tick.advance(6_000); // TTL passes without a renewal tick
    gate.resolve();
    await running;
    const stored = await missionRecord(stack.env, missionId);
    assert.equal(stored.tasks[0].status, "failed");
    assert.equal(stored.tasks[0].error, "lease_lost");
    assert.equal(stored.tasks[0].leaseLost.code, "lease_expired");
    assert.equal(stack.workforceHooks.finalizeCalls, 0);
    assert.equal(stored.status, "failed");
  } finally {
    await closeStack(stack);
  }
});

test("executor throw closes the lease and releases capacity", async () => {
  const stack = await missionStack({
    executorOverrides: { "eng.repo": async () => { throw new Error("executor failed"); } }
  });
  try {
    const missionId = await submit(stack.env, "executor-throw");
    await stack.env.missions.execute(missionId);
    const stored = await missionRecord(stack.env, missionId);
    assert.equal(stored.tasks[0].status, "failed");
    assert.equal(stored.tasks[0].error, "attempts_exhausted");
    assert.equal((await stack.env.leases.lease(stored.tasks[0].leaseId)).state, "released");
    assert.equal(stored.tasks[0].leaseReleasePending, undefined);
    assert.equal(stack.scheduler.size(), 0);
  } finally {
    await closeStack(stack);
  }
});

test("verifier throw fails verification but still closes the lease", async () => {
  const stack = await missionStack({
    verifierOverride: async () => { throw new Error("verifier exploded"); }
  });
  try {
    const missionId = await submit(stack.env, "verifier-throw");
    await stack.env.missions.execute(missionId);
    const stored = await missionRecord(stack.env, missionId);
    assert.equal(stored.tasks[0].status, "failed");
    assert.match(String(stored.tasks[0].error), /verification/);
    assert.equal((await stack.env.leases.lease(stored.tasks[0].leaseId)).state, "released");
    assert.equal(stored.tasks[0].leaseReleasePending, undefined);
  } finally {
    await closeStack(stack);
  }
});

test("verifier unavailable releases the lease as well as the assignment", async () => {
  const stack = await missionStack();
  try {
    // The engine resolves verifier adapters from the mounted executors at call time.
    delete stack.env.executors["verifier.recompute"];
    const missionId = await submit(stack.env, "verifier-unavailable");
    await stack.env.missions.execute(missionId);
    const stored = await missionRecord(stack.env, missionId);
    assert.equal(stored.tasks[0].status, "failed");
    assert.equal(stored.tasks[0].error, "no_independent_verifier");
    assert.equal((await stack.env.leases.lease(stored.tasks[0].leaseId)).state, "released");
    assert.equal(stored.tasks[0].leaseReleasePending, undefined);
  } finally {
    await closeStack(stack);
  }
});

test("finalization throw releases the lease and assignment", async () => {
  const stack = await missionStack();
  try {
    stack.workforceHooks.failFinalize = true;
    const missionId = await submit(stack.env, "finalize-throw");
    await stack.env.missions.execute(missionId);
    const stored = await missionRecord(stack.env, missionId);
    assert.equal(stored.tasks[0].status, "failed");
    assert.equal(stored.tasks[0].error, "assignment_finalize_failed");
    assert.equal((await stack.env.leases.lease(stored.tasks[0].leaseId)).state, "released");
    assert.equal(stored.tasks[0].assignmentReleasePending, undefined);
  } finally {
    await closeStack(stack);
  }
});

test("release persistence failure is durably pending and reconciled later", async () => {
  const stack = await missionStack();
  try {
    let failRelease = true;
    stack.leaseHooks.releaseInterceptor = async () => {
      if (failRelease) throw new Error("lease release storage unavailable");
      return null;
    };
    const missionId = await submit(stack.env, "cleanup-persistence");
    await stack.env.missions.execute(missionId);
    const pending = await missionRecord(stack.env, missionId);
    assert.equal(pending.tasks[0].status, "completed", "verified work is not renamed a failure");
    assert.equal(pending.status, "blocked");
    assert.equal(pending.tasks[0].leaseReleasePending.code, "lease_release_failed");
    assert.equal((await stack.env.leases.lease(pending.tasks[0].leaseId)).state, "active");

    failRelease = false;
    await stack.env.missions.execute(missionId);
    const reconciled = await missionRecord(stack.env, missionId);
    assert.equal(reconciled.tasks[0].leaseReleasePending, undefined);
    assert.equal((await stack.env.leases.lease(reconciled.tasks[0].leaseId)).state, "completed");
    assert.equal(reconciled.status, "completed");
  } finally {
    await closeStack(stack);
  }
});

test("completion waits for an in-flight renewal and releases only once", async () => {
  const gate = deferred();
  let holdRenewal = false;
  let renewalHeld = false;
  const stack = await missionStack({
    verifierOverride: async () => {
      holdRenewal = true;
      await stack.scheduler.fire(); // starts a renewal that completion must await
      await waitFor(() => renewalHeld, "held renewal");
      return verifierEvidence();
    }
  });
  try {
    stack.leaseHooks.renewDecision = async () => {
      if (holdRenewal && !renewalHeld) {
        renewalHeld = true;
        await gate.promise;
      }
      return null;
    };
    const missionId = await submit(stack.env, "renewal-race");
    const running = stack.env.missions.execute(missionId);
    await waitFor(() => renewalHeld, "renewal in flight");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal((await missionRecord(stack.env, missionId)).tasks[0].status, "running", "completion did not race the renewal");
    gate.resolve();
    await running;
    const stored = await missionRecord(stack.env, missionId);
    assert.equal(stored.tasks[0].status, "completed");
    assert.equal(stack.leaseHooks.releaseCalls, 1, "the terminal lease is released exactly once");
    assert.equal((await stack.env.leases.lease(stored.tasks[0].leaseId)).state, "completed");
  } finally {
    await closeStack(stack);
  }
});

test("engine shutdown halts renewal without freeing a live lease", async () => {
  let started = 0;
  let aborted = false;
  const stack = await missionStack({
    executorOverrides: {
      "eng.repo": async ({ signal }) => {
        started += 1;
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        aborted = true;
        return resultEvidence();
      }
    }
  });
  try {
    const renewals = trackRenewals(stack);
    const missionId = await submit(stack.env, "shutdown-active");
    const running = stack.env.missions.execute(missionId);
    await waitFor(() => started === 1, "executor start");
    const leaseId = await executionLeaseId(stack.env, missionId);
    assert.ok(leaseId);
    const before = renewals.length;
    stack.env.missions.shutdown();
    assert.equal(stack.scheduler.size(), 0, "shutdown clears the renewal timer");
    await waitFor(() => aborted, "cooperative executor sees shutdown");
    await running;
    assert.equal(renewals.length, before, "no renewal after shutdown");
    assert.equal((await stack.env.leases.lease(leaseId)).state, "active", "shutdown does not free work still in progress");
    stack.tick.advance(6_000);
    await stack.env.leases.recover();
    assert.equal((await stack.env.leases.lease(leaseId)).state, "expired");
  } finally {
    await closeStack(stack);
  }
});

test("no renewal timer remains after a terminal release", async () => {
  const stack = await missionStack();
  try {
    const renewals = trackRenewals(stack);
    const missionId = await submit(stack.env, "no-renew-after-release");
    await stack.env.missions.execute(missionId);
    const before = renewals.length;
    assert.equal(stack.scheduler.size(), 0);
    await stack.scheduler.fire();
    assert.equal(renewals.length, before);
  } finally {
    await closeStack(stack);
  }
});

test("a scheduler abort stops an in-flight executor before verification", async () => {
  let started = 0;
  let aborted = false;
  let verifierCalls = 0;
  const stack = await missionStack({
    executorOverrides: {
      "eng.repo": async ({ signal }) => {
        started += 1;
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        aborted = true;
        return resultEvidence();
      }
    },
    verifierOverride: async () => { verifierCalls += 1; return verifierEvidence(); }
  });
  try {
    const missionId = await submit(stack.env, "scheduler-abort-in-flight");
    const controller = new AbortController();
    const running = stack.env.missions.execute(missionId, { signal: controller.signal });
    await waitFor(() => started === 1, "executor start");
    controller.abort("scheduler_deadline");
    await waitFor(() => aborted, "executor cancellation");
    const report = await running;
    assert.notEqual(report.status, "completed");
    const stored = await missionRecord(stack.env, missionId);
    assert.equal(stored.tasks[0].status, "failed");
    assert.equal(stored.tasks[0].error, "lease_lost");
    assert.equal(stored.tasks[0].leaseLost.code, "scheduler_deadline");
    assert.equal(verifierCalls, 0, "a cancelled owner never verifies");
    assert.equal(stack.workforceHooks.finalizeCalls, 0, "a cancelled owner never finalizes");
    assert.equal((await stack.env.missionStore.events(missionId)).some((event) => event.type === "task.verified"), false);
  } finally {
    await closeStack(stack);
  }
});

test("reconciling an uncertain execution releases its active assignment", async () => {
  const stack = await missionStack();
  try {
    const missionId = await submit(stack.env, "uncertain-assignment-release");
    const agentId = stack.env.workforce.agents({ capability: "engineering" })[0]?.id;
    assert.ok(agentId);
    const taskKey = missionId + ".t1";
    const assigned = await stack.env.workforce.assign({
      taskId: taskKey,
      agentId,
      requires: ["engineering"],
      workspaceKey: "mission/" + missionId + "/t1"
    });
    assert.equal(assigned.ok, true, JSON.stringify(assigned));
    const lease = await stack.env.leases.acquire({
      taskId: taskKey, missionId, workerId: agentId, requires: ["engineering"], attempt: 1, ttlMs: 5_000
    });
    assert.equal(lease.ok, true, JSON.stringify(lease));
    const begun = await stack.env.leases.executionBegin({
      missionId, taskId: taskKey, workerId: agentId, attempt: 1, leaseId: lease.leaseId
    });
    assert.equal(begun.ok, true, JSON.stringify(begun));
    assert.equal((await stack.env.leases.executionComplete({
      idempotencyKey: begun.idempotencyKey,
      state: "succeeded",
      result: { status: "completed", evidence: ["executor returned after the process died"] }
    })).ok, true);

    const record = await missionRecord(stack.env, missionId);
    record.status = "running";
    record.tasks[0].status = "running";
    record.tasks[0].attempts = 1;
    record.tasks[0].agentId = agentId;
    record.tasks[0].assignmentId = assigned.assignmentId;
    record.tasks[0].leaseId = lease.leaseId;
    assert.equal((await stack.env.missionStore.save(record, record.version)).ok, true);

    stack.tick.advance(6_000);
    await stack.env.leases.recover();
    await stack.env.missions.execute(missionId);

    const stored = await missionRecord(stack.env, missionId);
    assert.equal(stored.tasks[0].status, "failed");
    assert.equal(stored.tasks[0].error, "outcome_uncertain");
    assert.equal(stored.tasks[0].assignmentId, null);
    const assignment = (await stack.env.workforce.assignments()).find((item) => item.id === assigned.assignmentId);
    assert.notEqual(assignment?.state, "active", "uncertain work no longer holds a worker slot");
  } finally {
    await closeStack(stack);
  }
});

test("an uncertain executor outcome is never invoked twice", async () => {
  let calls = 0;
  const stack = await missionStack({
    executorOverrides: {
      "eng.repo": async () => {
        calls += 1;
        const error = new Error("provider outcome unknown");
        error.uncertain = true;
        throw error;
      }
    }
  });
  try {
    const missionId = await submit(stack.env, "no-duplicate");
    await stack.env.missions.execute(missionId);
    await stack.env.missions.execute(missionId);
    assert.equal(calls, 1);
    const stored = await missionRecord(stack.env, missionId);
    assert.equal(stored.tasks[0].status, "failed");
    assert.equal(stored.tasks[0].error, "outcome_uncertain");
    assert.equal((await stack.env.leases.executionsFor({ missionId }))[0].state, "uncertain");
  } finally {
    await closeStack(stack);
  }
});

test("a lease lost during verification never produces a verified or completed mission", async () => {
  let failRenew = false;
  let verifierStarted = false;
  const stack = await missionStack({
    verifierOverride: async ({ signal }) => {
      verifierStarted = true;
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      return verifierEvidence();
    }
  });
  try {
    trackRenewals(stack, () => failRenew ? { ok: false, code: "lease_renewal_failed" } : null);
    const missionId = await submit(stack.env, "no-false-completion");
    const running = stack.env.missions.execute(missionId);
    await waitFor(() => verifierStarted, "verifier start");
    failRenew = true;
    await stack.scheduler.fire();
    await running;
    const stored = await missionRecord(stack.env, missionId);
    const events = await stack.env.missionStore.events(missionId);
    assert.notEqual(stored.status, "completed");
    assert.equal(stored.tasks[0].status, "failed");
    assert.equal(events.some((event) => event.type === "mission.completed"), false);
    assert.equal(events.some((event) => event.type === "task.verified"), false);
    assert.equal((await stack.env.leases.executionsFor({ missionId }))[0].state, "succeeded");
  } finally {
    await closeStack(stack);
  }
});
