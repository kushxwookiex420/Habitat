/**
 * Mission 021 restart and failure acceptance.
 *
 * Every test asserts the durable row that survives the failure, not just the value a function
 * returned. The fixtures are in-process: no network, no real D1, no provider credential.
 *
 * Scope note: `ax-agent-task-worker.mjs` (the provider-backed worker) is not on staging yet; it is
 * still in PR #262. These tests therefore exercise the gateway, the task ledger, the supervisor, the
 * scheduler and the artifact store directly. The gap is reported, not hidden.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createAgentProviderGateway, executionIdFor } from "../ax-agent-provider.mjs";
import { createProviderExecutionStore } from "../d1-provider-execution-repository.mjs";
import {
  intakeGithubEvent, claimNextTask, startTask, recordProgress, completeTask,
  sweepExpiredLeases, renewLease, readTask
} from "../ax-task-deliveries.mjs";
import { createQuerySupervisorRepository } from "../ax-supervisor-repository.mjs";
import { createSupervisorService } from "../ax-supervisor-service.mjs";
import { createQueryTickRuns } from "../ax-tick-run-repository.mjs";
import { createSchedulerService } from "../ax-scheduler.mjs";
import { createSqliteSchedulerRepository } from "../ax-scheduler-repository.mjs";
import { createArtifactStore, createMemoryBackend } from "../ax-artifact-store.mjs";
import { runRecovery } from "../scripts/nexus-recovery.mjs";

const NOW = "2026-12-09T20:00:00.000Z";
const MIGRATIONS = [
  "0011_ax_missions.sql",
  "0025_ax_task_deliveries.sql",
  "0028_ax_tick_runs.sql",
  "0029_ax_supervisor.sql",
  "0031_ax_provider_executions.sql",
  "0032_ax_artifacts.sql",
  "0033_ax_scheduler_fencing.sql",
  "0034_ax_acceptance_claims.sql"
];
const QUIET = { log() {}, warn() {}, error() {} };

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*(select|with)/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
}

function openDb() {
  const db = new DatabaseSync(":memory:");
  for (const name of MIGRATIONS) {
    db.exec(readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8"));
  }
  return db;
}

function insertDelivery(db, overrides = {}) {
  const row = {
    delivery_id: "del_1", source: "github", github_delivery_id: "gh_1", actor_id: "1",
    issue_number: 149, kind: "directive", directive: "ci.status abc1234", state: "queued",
    attempts: 0, lease_owner: null, lease_expires_at: null,
    created_at: NOW, updated_at: NOW, ...overrides
  };
  db.prepare(
    "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, lease_owner, lease_expires_at, created_at, updated_at) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(row.delivery_id, row.source, row.github_delivery_id, row.actor_id, row.issue_number, row.kind, row.directive, row.state, row.attempts, row.lease_owner, row.lease_expires_at, row.created_at, row.updated_at);
  return row;
}

function deliveryRow(db, id = "del_1") {
  return db.prepare("SELECT * FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(id);
}

function executionRows(db) {
  return db.prepare("SELECT * FROM habitat_ax_provider_executions ORDER BY submitted_at").all();
}

function providerFixture({ state = "running", submitImpl = null } = {}) {
  const calls = { submit: 0, status: 0, result: 0, cancel: 0 };
  const executions = new Map();
  const provider = {
    id: "fixture.agent",
    description: "in-process fixture",
    configured: true,
    states: ["queued", "running", "succeeded", "failed", "cancelled"],
    capabilities: () => ["research"],
    async submit({ task, executionId }) {
      calls.submit += 1;
      if (submitImpl) return submitImpl({ task, executionId, calls });
      const providerExecutionId = "ext_" + calls.submit;
      executions.set(providerExecutionId, { state });
      executions.set(executionId, { state });
      return { ok: true, providerExecutionId, state };
    },
    async status(id) {
      calls.status += 1;
      const row = executions.get(id);
      return row ? { ok: true, state: row.state } : { ok: false, code: "execution_not_found" };
    },
    async result(id) {
      calls.result += 1;
      const row = executions.get(id);
      return row ? { ok: true, summary: "fixture result", artifacts: [] } : { ok: false, code: "execution_not_found" };
    },
    async cancel(id) {
      calls.cancel += 1;
      const row = executions.get(id);
      if (row) row.state = "cancelled";
      return { ok: true };
    },
    async health() { return { ok: true, configured: true }; }
  };
  return { provider, calls, executions };
}

function verifier(verified = true) {
  const state = { calls: 0 };
  return {
    state,
    async verify() {
      state.calls += 1;
      return { verified, verifierId: "verifier:fixture" };
    }
  };
}

function gatewayFor({ provider, store, verify = verifier(true), executionEnabled = true, timeoutMs = 15 * 60_000, now = () => NOW }) {
  return createAgentProviderGateway({
    providers: [provider], verifier: verify, executionStore: store,
    executionEnabled, timeoutMs, maxRetries: 0, audit: [], now
  });
}

const REQUEST = Object.freeze({
  provider: "fixture.agent",
  taskId: "del_1",
  idempotencyKey: "delivery:del_1",
  scope: ["research"],
  task: { prompt: "Run one deterministic fixture step" }
});

function intentDigest({ providerId, taskId, scope, task }) {
  const material = JSON.stringify({
    providerId, taskId, scope: [...scope].sort(), task: task === undefined ? null : task
  });
  return "sha256:" + createHash("sha256").update(material, "utf8").digest("hex");
}

/* ------------------------------------------------------------------ 1 */
test("a crash during execution leaves a non-terminal execution row and a running task", async () => {
  const db = openDb();
  const query = queryFrom(db);
  const store = createProviderExecutionStore({ query, now: () => NOW });
  insertDelivery(db);
  await claimNextTask({ query, owner: "worker-a", now: () => Date.parse(NOW) });
  await startTask({ query, taskId: "del_1", owner: "worker-a", now: () => Date.parse(NOW) });
  const { provider } = providerFixture({ state: "running" });
  const gateway = gatewayFor({ provider, store });
  const submitted = await gateway.submit(REQUEST);
  assert.equal(submitted.ok, true);

  // The process dies here. Nothing completes the task or the execution.
  const rows = executionRows(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, "running");
  assert.equal(rows[0].verified, 0);
  assert.equal(deliveryRow(db).state, "running");
  assert.equal(deliveryRow(db).last_error, null);
});

/* ------------------------------------------------------------------ 2 */
test("a restart after acknowledgment but before start claims nothing and starts nothing", async () => {
  const db = openDb();
  const query = queryFrom(db);
  insertDelivery(db);
  const claimed = await claimNextTask({ query, owner: "worker-a", now: () => Date.parse(NOW) });
  assert.equal(claimed.ok, true);

  // A new process reads the same ledger.
  const restarted = await readTask({ query, taskId: "del_1" });
  assert.equal(restarted.task.state, "acknowledged");
  assert.equal(restarted.task.attempts, 0);
  assert.equal(executionRows(db).length, 0, "acknowledgment is not permission to execute");
});

/* ------------------------------------------------------------------ 3 */
test("a restart after start adopts the durable execution instead of dispatching twice", async () => {
  const db = openDb();
  const query = queryFrom(db);
  const store = createProviderExecutionStore({ query, now: () => NOW });
  insertDelivery(db);
  await claimNextTask({ query, owner: "worker-a", now: () => Date.parse(NOW) });
  await startTask({ query, taskId: "del_1", owner: "worker-a", now: () => Date.parse(NOW) });
  const fixture = providerFixture({ state: "running" });
  const first = gatewayFor({ provider: fixture.provider, store });
  const submitted = await first.submit(REQUEST);
  assert.equal(submitted.ok, true);

  // New gateway object, same durable store: this is the restarted process.
  const second = gatewayFor({ provider: fixture.provider, store });
  const replay = await second.submit(REQUEST);
  assert.equal(replay.ok, true);
  assert.equal(replay.replay, true);
  assert.equal(replay.adopted, true);
  assert.equal(fixture.calls.submit, 1, "the provider was called once");
  assert.equal(executionRows(db).length, 1);
});

/* ------------------------------------------------------------------ 4 */
test("an expired lease is requeued and the old owner can no longer write", async () => {
  const db = openDb();
  const query = queryFrom(db);
  insertDelivery(db);
  const t0 = Date.parse(NOW);
  await claimNextTask({ query, owner: "worker-a", leaseMs: 1_000, now: () => t0 });
  await startTask({ query, taskId: "del_1", owner: "worker-a", now: () => t0 });

  const swept = await sweepExpiredLeases({ query, now: () => new Date(t0 + 5_000).toISOString(), maxAttempts: 3 });
  assert.deepEqual(swept.requeued, ["del_1"]);
  const row = deliveryRow(db);
  assert.equal(row.state, "queued");
  assert.equal(row.lease_owner, null);
  assert.equal(row.attempts, 1);

  const late = await recordProgress({ query, taskId: "del_1", owner: "worker-a", note: "late", now: () => new Date(t0 + 6_000).toISOString() });
  assert.equal(late.ok, false);
  assert.equal(late.code, "task_not_running");
});

/* ------------------------------------------------------------------ 5 */
test("a duplicate GitHub delivery creates one row and replays the first", async () => {
  const db = openDb();
  const query = queryFrom(db);
  const payload = {
    repository: { full_name: "kushxwookiex420/Habitat" },
    sender: { id: 1 },
    issue: { number: 149 },
    action: "created",
    comment: { body: "/habitat-task ci.status abc1234" }
  };
  const args = {
    query, event: "issue_comment", deliveryId: "gh_dup", payload,
    allowActorIds: ["1"], allowRepo: "kushxwookiex420/Habitat", allowIssues: [149], now: () => NOW
  };
  const first = await intakeGithubEvent(args);
  const second = await intakeGithubEvent(args);
  assert.equal(first.ok, true);
  assert.equal(second.replay, true);
  assert.equal(second.taskId, first.taskId);
  const count = db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries").get().n;
  assert.equal(count, 1);
});

/* ------------------------------------------------------------------ 6 */
test("the same idempotency key never creates a second execution", async () => {
  const db = openDb();
  const query = queryFrom(db);
  const store = createProviderExecutionStore({ query, now: () => NOW });
  insertDelivery(db);
  const fixture = providerFixture({ state: "running" });
  const gateway = gatewayFor({ provider: fixture.provider, store });
  const a = await gateway.submit(REQUEST);
  const b = await gateway.submit(REQUEST);
  assert.equal(a.executionId, b.executionId);
  assert.equal(b.replay, true);
  assert.equal(fixture.calls.submit, 1);
  assert.equal(executionRows(db).length, 1);
});

/* ------------------------------------------------------------------ 7 */
test("a missing checkpoint fails closed and is recorded, not resumed", async () => {
  const db = openDb();
  const query = queryFrom(db);
  const repository = createQuerySupervisorRepository({ query, now: () => NOW });
  await repository.initialize();
  insertDelivery(db, {
    state: "running", attempts: 1, lease_owner: "worker-a",
    lease_expires_at: "2026-12-09T19:00:00.000Z"
  });
  const supervisor = createSupervisorService({
    repository,
    listTasks: async () => ({
      tasks: [{
        id: "del_1", status: "running", attempts: 1, adapter: "repo.inspect",
        leaseExpiresAt: "2026-12-09T19:00:00.000Z", updatedAt: "2026-12-09T18:00:00.000Z",
        checkpoints: []
      }]
    }),
    applyRecovery: null,
    allowedActions: [],
    now: () => new Date(NOW),
    log: QUIET
  });
  const cycle = await supervisor.cycle({ trigger: "test", autonomyLevel: 0 });
  assert.equal(cycle.ok, true);
  const decisions = db.prepare("SELECT decision, reason, applied, requires_owner FROM habitat_ax_recovery_decisions WHERE cycle_id = ?").all(cycle.cycleId);
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].decision, "recovery_required");
  assert.equal(decisions[0].reason, "no_checkpoint");
  assert.equal(decisions[0].applied, 0);
  assert.equal(deliveryRow(db).state, "running", "the task was not resumed");
});

/* ------------------------------------------------------------------ 8 */
test("a missing artifact is refused by the store, not reported as verified", async () => {
  const backend = createMemoryBackend({ name: "fixture" });
  const store = createArtifactStore({ backend });
  const verdict = await store.verify({ taskId: "task_missing", objective: "produce evidence" });
  assert.equal(verdict.verified, false);
  const manifest = await store.manifest({ taskId: "task_missing" });
  assert.equal(manifest.ok, false);
  assert.equal(await backend.has("manifests/task_missing.json"), false);
});

/* ------------------------------------------------------------------ 9 */
test("a verifier refusal keeps the execution unverified and the task incomplete", async () => {
  const db = openDb();
  const query = queryFrom(db);
  const store = createProviderExecutionStore({ query, now: () => NOW });
  insertDelivery(db);
  await claimNextTask({ query, owner: "worker-a", now: () => Date.parse(NOW) });
  await startTask({ query, taskId: "del_1", owner: "worker-a", now: () => Date.parse(NOW) });
  const fixture = providerFixture({ state: "succeeded" });
  const gateway = gatewayFor({ provider: fixture.provider, store, verify: verifier(false) });
  const submitted = await gateway.submit(REQUEST);
  const result = await gateway.result(submitted.executionId);
  assert.equal(result.ok, true);
  assert.equal(result.verified, false);
  const row = executionRows(db)[0];
  assert.equal(row.state, "succeeded");
  assert.equal(row.verified, 0);
  assert.equal(deliveryRow(db).state, "running", "the task ledger was not completed");
});

/* ------------------------------------------------------------------ 10 */
test("a provider timeout is terminal for the execution and leaves the task to its lease", async () => {
  const db = openDb();
  const query = queryFrom(db);
  const store = createProviderExecutionStore({ query, now: () => NOW });
  insertDelivery(db);
  await claimNextTask({ query, owner: "worker-a", now: () => Date.parse(NOW) });
  await startTask({ query, taskId: "del_1", owner: "worker-a", now: () => Date.parse(NOW) });
  const fixture = providerFixture({ state: "running" });
  let clock = Date.parse(NOW);
  const gateway = gatewayFor({
    provider: fixture.provider, store, timeoutMs: 1_000,
    now: () => new Date(clock).toISOString()
  });
  const submitted = await gateway.submit(REQUEST);
  clock += 5_000;
  const status = await gateway.status(submitted.executionId);
  assert.equal(status.state, "timeout");
  assert.equal(executionRows(db)[0].state, "timeout");
  assert.equal(deliveryRow(db).state, "running", "the task is recovered by its lease, not by a guess");
});

/* ------------------------------------------------------------------ 11 */
test("an uncertain dispatch is never resent and stays visibly ambiguous", async () => {
  const db = openDb();
  const query = queryFrom(db);
  const store = createProviderExecutionStore({ query, now: () => NOW });
  insertDelivery(db);
  // A previous process wrote the intent and died before the provider answered.
  const executionId = executionIdFor({ providerId: "fixture.agent", taskId: "del_1", key: REQUEST.idempotencyKey, attempt: 0 });
  await store.claim({
    executionId, providerId: "fixture.agent", taskId: "del_1",
    idempotencyKey: REQUEST.idempotencyKey, attempt: 0,
    intent: intentDigest({ providerId: "fixture.agent", taskId: "del_1", scope: REQUEST.scope, task: REQUEST.task }),
    at: NOW
  });
  const fixture = providerFixture({ state: "running" });
  const gateway = gatewayFor({ provider: fixture.provider, store });
  const replay = await gateway.submit(REQUEST);
  assert.equal(replay.ok, true);
  assert.equal(replay.replay, true);
  assert.equal(replay.ambiguous, true);
  assert.equal(fixture.calls.submit, 0, "no second external dispatch");
  assert.equal(executionRows(db)[0].state, "dispatching");
});

/* ------------------------------------------------------------------ 12 */
test("an unavailable execution store refuses before any provider call", async () => {
  const db = openDb();
  const query = queryFrom(db);
  insertDelivery(db);
  const broken = {
    get: async () => { throw new Error("d1 unavailable"); },
    claim: async () => { throw new Error("d1 unavailable"); },
    countActive: async () => { throw new Error("d1 unavailable"); }
  };
  const fixture = providerFixture({ state: "running" });
  const gateway = gatewayFor({ provider: fixture.provider, store: broken });
  const submitted = await gateway.submit(REQUEST);
  assert.equal(submitted.ok, false);
  assert.equal(submitted.code, "execution_store_unavailable");
  assert.equal(fixture.calls.submit, 0);
  assert.equal(executionRows(db).length, 0);
});

/* ------------------------------------------------------------------ 13 */
test("a failed bind write leaves the row dispatching and is audited, not hidden", async () => {
  const db = openDb();
  const query = queryFrom(db);
  const real = createProviderExecutionStore({ query, now: () => NOW });
  const store = {
    ...real,
    bind: async () => { throw new Error("write failed"); }
  };
  insertDelivery(db);
  const fixture = providerFixture({ state: "running" });
  const audit = [];
  const gateway = createAgentProviderGateway({
    providers: [fixture.provider], verifier: verifier(true), executionStore: store,
    executionEnabled: true, maxRetries: 0, audit, now: () => NOW
  });
  const submitted = await gateway.submit(REQUEST);
  // The gateway reports the uncertain outcome instead of a false success. The durable row and the
  // audit remain the truth, and the row stays dispatching so a restart reconciles it.
  assert.equal(submitted.ok, false);
  assert.equal(submitted.code, "dispatch_indeterminate");
  assert.equal(submitted.uncertain, true);
  assert.equal(executionRows(db)[0].state, "dispatching");
  assert.ok(audit.some(event => event.event === "execution.bind_failed"));
  assert.ok(audit.some(event => event.event === "execution.persist_failed" && event.detail.includes("bind")));
});

/* ------------------------------------------------------------------ 14 */
test("a scheduler failure is recorded as failed, not as a clean tick", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "m021-sched-"));
  try {
    const ticks = createSqliteSchedulerRepository({ filename: path.join(dir, "sched.sqlite") });
    const scheduler = createSchedulerService({
      ticks,
      controls: { snapshot: async () => ({ ok: true, state: "running" }) },
      recovery: { scanAndRecord: async () => { throw new Error("recovery store down"); } },
      now: () => NOW,
      nowMs: () => Date.parse(NOW),
      log: QUIET
    });
    const result = await scheduler.tick({ trigger: "test" });
    assert.equal(result.ok, false);
    assert.equal(result.code, "tick_failed");
    assert.equal(result.failureRecordPersisted, true);
    const state = await ticks.status();
    assert.equal(state.lastStatus, "failed");
    ticks.close?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ 15 */
test("a notification failure degrades the tick and is persisted", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "m021-notify-"));
  try {
    const ticks = createSqliteSchedulerRepository({ filename: path.join(dir, "sched.sqlite") });
    const scheduler = createSchedulerService({
      ticks,
      controls: { snapshot: async () => ({ ok: true, state: "running" }) },
      recovery: {
        scanAndRecord: async () => ({
          ok: true,
          recorded: [{ kind: "task.stalled", severity: "high", subject: "task:1", title: "Task stalled", detail: "no progress" }]
        })
      },
      notifications: { record: async () => { throw new Error("inbox unavailable"); } },
      now: () => NOW,
      nowMs: () => Date.parse(NOW),
      log: QUIET
    });
    const result = await scheduler.tick({ trigger: "test" });
    assert.equal(result.ok, true);
    assert.equal(result.status, "degraded");
    const state = await ticks.status();
    assert.equal(state.lastStatus, "degraded");
    ticks.close?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ 16 */
test("an owner-required recovery decision is recorded and never applied", async () => {
  const db = openDb();
  const query = queryFrom(db);
  const repository = createQuerySupervisorRepository({ query, now: () => NOW });
  await repository.initialize();
  insertDelivery(db, {
    state: "blocked", attempts: 1, lease_owner: "worker-a",
    lease_expires_at: "2026-12-09T19:00:00.000Z"
  });
  const supervisor = createSupervisorService({
    repository,
    listTasks: async () => ({
      tasks: [{
        id: "del_1", status: "recovery_required", attempts: 1, adapter: "eng.repo",
        leaseExpiresAt: "2026-12-09T19:00:00.000Z", updatedAt: "2026-12-09T18:00:00.000Z",
        checkpoints: [{ id: "c1", phase: "after_execution", verified: true, externalEffectCompleted: false }]
      }]
    }),
    applyRecovery: null,
    allowedActions: [],
    now: () => new Date(NOW),
    log: QUIET
  });
  const cycle = await supervisor.cycle({ trigger: "test", autonomyLevel: 0 });
  assert.equal(cycle.ok, true);
  const decision = db.prepare("SELECT decision, reason, applied, requires_owner FROM habitat_ax_recovery_decisions WHERE cycle_id = ?").get(cycle.cycleId);
  assert.equal(decision.requires_owner, 1);
  assert.equal(decision.applied, 0);
  assert.equal(deliveryRow(db).state, "blocked");
});

/* ------------------------------------------------------------------ 17 */
test("a stale worker heartbeat degrades the cycle and the degraded state is persisted", async () => {
  const db = openDb();
  const query = queryFrom(db);
  const repository = createQuerySupervisorRepository({ query, now: () => NOW });
  await repository.initialize();
  const supervisor = createSupervisorService({
    repository,
    collectSignals: async () => ({
      nexus: {
        runtimeEnabled: true, workerMounted: true, liveWorkers: 1,
        lastHeartbeatAt: "2026-12-09T19:00:00.000Z"
      }
    }),
    listTasks: async () => ({ tasks: [] }),
    applyRecovery: null,
    allowedActions: [],
    now: () => new Date(NOW),
    log: QUIET
  });
  const cycle = await supervisor.cycle({ trigger: "test", autonomyLevel: 0 });
  assert.equal(cycle.ok, true);
  assert.equal(cycle.overall, "DEGRADED");
  const row = db.prepare("SELECT overall, outcome FROM habitat_ax_supervisor_cycles WHERE cycle_id = ?").get(cycle.cycleId);
  assert.equal(row.overall, "DEGRADED");
  assert.equal(row.outcome, "ok");
});

/* ------------------------------------------------------------------ 18 */
test("a shutdown with active work is recoverable after restart without a second dispatch", async () => {
  const db = openDb();
  const query = queryFrom(db);
  const store = createProviderExecutionStore({ query, now: () => NOW });
  insertDelivery(db);
  await claimNextTask({ query, owner: "worker-a", now: () => Date.parse(NOW) });
  await startTask({ query, taskId: "del_1", owner: "worker-a", now: () => Date.parse(NOW) });
  const fixture = providerFixture({ state: "running" });
  const first = gatewayFor({ provider: fixture.provider, store });
  const submitted = await first.submit(REQUEST);

  // Restart: a fresh gateway reads the durable row and reports the same execution.
  const second = gatewayFor({ provider: fixture.provider, store });
  const status = await second.status(submitted.executionId);
  assert.equal(status.ok, true);
  assert.equal(status.state, "running");
  assert.equal(fixture.calls.submit, 1);

  // The task can still be closed by its owner after the restart.
  const done = await completeTask({
    query, taskId: "del_1", owner: "worker-a", state: "completed",
    evidence: "fixture completed", now: () => new Date(Date.parse(NOW) + 1_000).toISOString()
  });
  assert.equal(done.ok, true);
  assert.equal(deliveryRow(db).state, "completed");
  // Known gap: the execution row is not closed by task completion; it stays 'running'.
  assert.equal(executionRows(db)[0].state, "running");
});

/* ------------------------------------------------------------------ 19 */
test("recovery refuses a production database identity before any query", async () => {
  let queries = 0;
  const report = await runRecovery({
    env: {
      CLOUDFLARE_ACCOUNT_ID: "e43f2644d05e76ecbcf537d67480d607",
      HABITAT_D1_DATABASE_ID: "0fdf1ac9-65a3-4e83-8042-f3fa52282068",
      HABITAT_EXPECTED_STAGING_D1_DATABASE_ID: "0fdf1ac9-65a3-4e83-8042-f3fa52282068",
      HABITAT_PRODUCTION_D1_DATABASE_ID: "0fdf1ac9-65a3-4e83-8042-f3fa52282068",
      HABITAT_D1_API_TOKEN: "test-token"
    },
    query: async () => { queries += 1; return []; },
    now: () => new Date(NOW),
    log: QUIET
  });
  assert.equal(report.ok, false);
  assert.equal(report.exitCode, 3);
  assert.equal(queries, 0, "no read or write reached the database");
});
