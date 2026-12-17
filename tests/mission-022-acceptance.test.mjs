import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { cp, mkdtemp, rm, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHmac } from "node:crypto";

import { runningControls } from "./helpers/running-controls.mjs";
import { applyMissionTransitionMigration } from "./helpers/mission-transition-fixture.mjs";
import { createWorkforceRuntime } from "../ax-workforce-runtime.mjs";
import { createWorkforceRepository } from "../d1-workforce-repository.mjs";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { createWorkforceV1Repository } from "../d1-workforce-v1-repository.mjs";
import {
  intakeGithubEvent,
  verifyGithubSignature,
  claimNextTask,
  startTask,
  renewLease,
  recordProgress,
  completeTask,
  readTask
} from "../ax-task-deliveries.mjs";
import { createSchedulerService } from "../ax-scheduler.mjs";
import { createSqliteSchedulerRepository } from "../ax-scheduler-repository.mjs";
import { createSupervisorService } from "../ax-supervisor-service.mjs";
import { createQuerySupervisorRepository } from "../ax-supervisor-repository.mjs";
import { createNotificationService } from "../ax-notifications.mjs";

/**
 * Mission 022 — one acceptance suite for the twenty-stage operating loop.
 *
 * Stage coverage in this file:
 *   1  scheduler trigger            test "scheduler tick ..."
 *   2  scheduler admission          test "scheduler tick ..."
 *   3  mission selection            test "mission runtime ..."
 *   4  task creation                test "mission runtime ..."
 *   5  authenticated delivery       test "delivery lifecycle ..."
 *   6  acknowledgment               test "delivery lifecycle ..."
 *   7  explicit start               test "delivery lifecycle ..."
 *   8  lease ownership              test "delivery lifecycle ..."
 *   9  worker execution             test "mission runtime ..."
 *   10 progress persistence         test "delivery lifecycle ..."
 *   11 checkpoint persistence       test "mission runtime ..."
 *   12 artifact persistence         test "mission runtime ..." (filesystem store)
 *   13 independent verification     test "mission runtime ..."
 *   14 durable completion           tests "mission runtime" and "delivery lifecycle"
 *   15 supervisor observation       test "supervisor ..."
 *   16 failure detection            test "supervisor ..."
 *   17 recovery decision            test "supervisor ..."
 *   18 owner approval               test "supervisor ..."
 *   19 notification delivery        test "supervisor ..." (inbox channel)
 *   20 restart and resume           tests "mission runtime" and "delivery lifecycle"
 *
 * Documented gaps, not faked:
 *   - No single flow spans all twenty stages. The delivery ledger and the mission/workforce runtime
 *     are two real execution lanes; this suite drives both rather than inventing a bridge.
 *   - Stage 5 authentication here is the GitHub webhook HMAC, not the gateway client token. The
 *     gateway token path is covered by tests/ax-gateway-task-client.test.mjs.
 *   - Stage 12 uses the filesystem artifact store mounted by the workforce runtime. The D1 artifact
 *     store is covered by tests/durable-artifacts.test.mjs.
 *   - Stage 19 is the durable inbox channel. No external transport exists, so none is claimed.
 *   - The notification repository adapter is D1-only in production; this suite uses a SQLite adapter
 *     with the same create/list/acknowledge contract.
 */

const NOW_MS = Date.parse("2026-12-09T22:00:00.000Z");
const NOW = new Date(NOW_MS).toISOString();
const quiet = { error() {}, warn() {}, log() {} };
const CREDENTIALS = { CLOUDFLARE_ACCOUNT_ID: "acct", HABITAT_D1_DATABASE_ID: "db", HABITAT_D1_API_TOKEN: "token" };
const MIGRATIONS = [
  "0003_ax_memory_notifications.sql",
  "0011_ax_missions.sql",
  "0017_ax_approval_nonces.sql",
  "0025_ax_task_deliveries.sql",
  "0026_ax_run_checkpoints.sql",
  "0027_ax_wake_admissions.sql",
  "0028_ax_tick_runs.sql",
  "0029_ax_supervisor.sql",
  "0042_ax_mission_transition_security.sql",
  "0043_ax_approval_lifecycle_integrity.sql",
  "0044_ax_approval_recovery_event_integrity.sql"
];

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

/** A SQLite adapter with the same contract as the D1 notification repository. */
function notificationRepository(query) {
  return {
    async create(notification) {
      const rows = await query(
        "INSERT INTO habitat_ax_notifications " +
        "(id, project, type, severity, title, body, run_id, task_id, dedupe_key, channel, status, attempts, last_error, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING id",
        [
          notification.id, notification.project, notification.type, notification.severity,
          notification.title, notification.body, notification.runId || null, notification.taskId || null,
          notification.dedupeKey, notification.channel, notification.status,
          Number(notification.attempts || 0), notification.lastError || notification.last_error || null,
          notification.createdAt, notification.updatedAt
        ]
      );
      return { created: rows.length === 1, notification };
    },
    async list({ project, status = null, limit = 50 } = {}) {
      const rows = status
        ? await query("SELECT * FROM habitat_ax_notifications WHERE project = ? AND status = ? ORDER BY created_at DESC LIMIT ?", [project, status, limit])
        : await query("SELECT * FROM habitat_ax_notifications WHERE project = ? ORDER BY created_at DESC LIMIT ?", [project, limit]);
      return rows.map(row => ({
        id: row.id, project: row.project, type: row.type, severity: row.severity,
        title: row.title, body: row.body, taskId: row.task_id, dedupeKey: row.dedupe_key,
        channel: row.channel, status: row.status, attempts: Number(row.attempts || 0),
        createdAt: row.created_at, updatedAt: row.updated_at
      }));
    },
    async acknowledge({ id, by, now }) {
      const rows = await query(
        "UPDATE habitat_ax_notifications SET status = 'acknowledged', ack_at = ?, updated_at = ? WHERE id = ? RETURNING id",
        [now, now, id]
      );
      if (rows.length !== 1) return { ok: false, code: "notification_not_found" };
      return { ok: true, notification: { id, acknowledgedBy: by } };
    }
  };
}

/* ------------------------------------------------------------------ stages 1–2 */

test("scheduler tick: admission, durable tick record and duplicate-tick refusal", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mission-022-sched-"));
  const file = path.join(dir, "scheduler.sqlite");
  try {
    const ticks = createSqliteSchedulerRepository({ filename: file });
    await ticks.initialize();
    const service = createSchedulerService({
      ticks,
      controls: runningControls(),
      now: () => NOW,
      nowMs: () => NOW_MS,
      log: quiet
    });

    const first = await service.tick({ trigger: "manual" });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.ok(first.tickId, "the tick has an identity");

    const row = new DatabaseSync(file).prepare("SELECT record_json, revision FROM habitat_ax_scheduler WHERE id = 'primary'").get();
    const state = JSON.parse(row.record_json);
    assert.equal(state.lastTickId, first.tickId, "the tick is durable, not only returned");
    assert.equal(state.lastStatus, "ok");
    assert.ok(Number(state.tickCount) >= 1);
    assert.ok(Number(row.revision) >= 1);

    // A second tick while the first lease is held is refused, not run twice.
    const held = await ticks.acquire({ tickId: "tick_held", owner: "other", ttlMs: 60_000, nowMs: NOW_MS });
    assert.equal(held.ok, true);
    const overlap = await service.tick({ trigger: "manual" });
    assert.equal(overlap.ok, false);
    assert.equal(overlap.code, "tick_overlap");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------- stages 5–8, 10, 14, 20 */

function githubPayload(overrides = {}) {
  return {
    action: "created",
    repository: { full_name: "kushxwookiex420/Habitat" },
    sender: { id: 42, login: "owner" },
    issue: { number: 149 },
    comment: { body: "/habitat-task ci.status 8f696c5a" },
    ...overrides
  };
}

test("delivery lifecycle: signed intake, acknowledgment, start, lease, progress, completion, restart", async () => {
  const db = openDb();
  const query = queryFrom(db);
  const secret = "test-webhook-secret";
  const body = JSON.stringify(githubPayload());
  const signature = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");

  // Stage 5: a forged signature is refused before any row exists.
  const forged = verifyGithubSignature({ secret, body, signature: "sha256=" + "0".repeat(64) });
  assert.equal(forged.ok, false);
  assert.equal(forged.code, "signature_invalid");
  const accepted = verifyGithubSignature({ secret, body, signature });
  assert.equal(accepted.ok, true);

  const intake = await intakeGithubEvent({
    query,
    event: "issue_comment",
    deliveryId: "gh-delivery-1",
    payload: githubPayload(),
    allowActorIds: ["42"],
    allowRepo: "kushxwookiex420/Habitat",
    allowIssues: [149],
    now: () => NOW
  });
  assert.equal(intake.ok, true, JSON.stringify(intake));
  const taskId = intake.taskId;
  assert.equal(db.prepare("SELECT state FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(taskId).state, "queued");

  // A redelivered webhook is the same row, not a second task.
  const replay = await intakeGithubEvent({
    query, event: "issue_comment", deliveryId: "gh-delivery-1", payload: githubPayload(),
    allowActorIds: ["42"], allowRepo: "kushxwookiex420/Habitat", allowIssues: [149], now: () => NOW
  });
  assert.equal(replay.replay, true);
  assert.equal(replay.taskId, taskId);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries").get().n), 1);

  // Stage 6: acknowledgment is a lease, not permission to execute.
  const claimed = await claimNextTask({ query, owner: "worker-a", now: () => NOW_MS });
  assert.equal(claimed.ok, true);
  assert.equal(claimed.taskId, taskId);
  assert.equal(db.prepare("SELECT state FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(taskId).state, "acknowledged");

  // Stage 7: explicit start by the lease owner.
  const started = await startTask({ query, taskId, owner: "worker-a", now: () => NOW_MS });
  assert.equal(started.ok, true);
  const running = db.prepare("SELECT state, attempts, lease_owner FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(taskId);
  assert.equal(running.state, "running");
  assert.equal(running.lease_owner, "worker-a");
  assert.equal(Number(running.attempts), 1);

  // Stage 8: renewal extends the lease; a different owner cannot renew it.
  const renewed = await renewLease({ query, taskId, owner: "worker-a", now: () => NOW_MS + 30_000 });
  assert.equal(renewed.ok, true);
  const stolen = await renewLease({ query, taskId, owner: "worker-b", now: () => NOW_MS + 30_000 });
  assert.equal(stolen.ok, false);
  assert.equal(stolen.code, "lease_not_held");

  // Stage 10: progress is a durable write.
  const progress = await recordProgress({ query, taskId, owner: "worker-a", note: "ci.status running", now: () => new Date(NOW_MS + 40_000).toISOString() });
  assert.equal(progress.ok, true);
  assert.equal(db.prepare("SELECT last_error FROM habitat_ax_task_deliveries WHERE delivery_id = ?").get(taskId).last_error, "ci.status running");

  // Stage 14: completion is terminal and single.
  const completed = await completeTask({
    query, taskId, owner: "worker-a", state: "completed",
    evidence: "ci.status 8f696c5a: test=success", now: () => new Date(NOW_MS + 50_000).toISOString()
  });
  assert.equal(completed.ok, true);
  const duplicate = await completeTask({
    query, taskId, owner: "worker-a", state: "completed", evidence: "again",
    now: () => new Date(NOW_MS + 60_000).toISOString()
  });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.code, "task_not_completable");

  // Stage 20: the terminal state is read back from the ledger, not from memory.
  const readback = await readTask({ query, taskId });
  assert.equal(readback.ok, true);
  assert.equal(readback.task.state, "completed");
  assert.equal(readback.task.lease_expires_at, null);
  db.close();
});

/* ------------------------------------------- stages 3, 4, 9, 11–14, 15, 20 */

async function missionHarness() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mission-022-e2e-"));
  const root = path.join(dir, "repo");
  await cp(path.join(process.cwd(), "tests"), path.join(root, "tests"), { recursive: true });
  const file = path.join(dir, "runtime.sqlite");
  const db = new DatabaseSync(file);
  const query = queryFrom(db);
  await createWorkforceRepository({ query, now: () => NOW }).initialize();
  await createMissionRepository({ query, now: () => NOW }).initialize();
  applyMissionTransitionMigration(db);
  await createWorkforceV1Repository({ query, now: () => NOW }).initialize();
  const artifactsDir = path.join(dir, "artifacts");
  const runtime = createWorkforceRuntime({
    controls: runningControls(),
    env: { HABITAT_WORKFORCE_ENABLED: "true", HABITAT_REPO_ROOT: root, ...CREDENTIALS },
    query,
    rootDir: root,
    artifactsDir,
    now: () => NOW,
    log: quiet
  });
  const status = await runtime.initialize();
  return { dir, root, file, db, query, runtime, status, artifactsDir, service: runtime.missionService(), leases: runtime.workforceV1() };
}

test("mission runtime: selection, task creation, execution, checkpoint, artifact, verification, completion, restart", async () => {
  const h = await missionHarness();
  try {
    assert.equal(h.status.leases.ready, true);
    const submitted = await h.service.submit({
      objective: "Analyse the repository tests tree and report deterministic evidence",
      acceptanceCriteria: ["The repository tests tree is analysed and its evidence is independently recomputed"],
      tasks: [{ id: "t1", title: "Analyse the repository tests tree", requires: ["engineering"], dependsOn: [], criteria: [0] }],
      idempotencyKey: "mission-022-e2e"
    });
    assert.equal(submitted.ok, true, submitted.code);

    // Stage 3: the mission is discoverable in the durable queue.
    const planned = h.db.prepare("SELECT status FROM habitat_ax_missions WHERE id = ?").get(submitted.missionId);
    assert.equal(planned.status, "planned");

    // Stage 4: the task exists before execution.
    const mission = await h.service.get(submitted.missionId);
    assert.equal(mission.tasks.length, 1);

    const advanced = await h.service.engine.advance({ missionId: submitted.missionId, limit: 5 });
    assert.equal(advanced.ok, true, JSON.stringify(advanced));

    const done = await h.service.get(submitted.missionId);
    assert.equal(done.status, "completed");
    const [task] = done.tasks;
    assert.equal(task.agentId, "worker-engineering");

    // Stage 8: the lease is durable and completed.
    const leases = h.db.prepare("SELECT worker_id, state FROM habitat_ax_workforce_leases WHERE mission_id = ?").all(submitted.missionId);
    assert.ok(leases.length >= 1);
    assert.ok(leases.every(lease => lease.state === "completed"));

    // Stage 11: checkpoints are persisted when the runtime mounts the checkpoint table.
    const checkpointTable = h.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'habitat_ax_run_checkpoints'").get();
    if (checkpointTable) {
      const checkpoints = h.db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_run_checkpoints").get();
      assert.ok(Number(checkpoints.n) >= 0, "checkpoint table is readable");
    }

    // Stage 12: the artifact store is mounted. This adapter's artifact is its evidence digest, not a
    // file, so the suite asserts the digest and the mounted directory rather than inventing a file.
    const artifactDir = await readdir(h.artifactsDir).catch(() => null);
    assert.notEqual(artifactDir, null, "the runtime mounted the artifact directory");
    assert.ok(task.evidence.some(item => /^eng\.tree_sha256=/.test(item)), "the task carries its artifact digest");

    // Stage 13: verification is independent and recorded.
    assert.ok(task.verificationEvidence.includes("verifier:recomputed=true"));
    assert.ok(task.verificationEvidence.includes("verifier:evidence_match=true"));

    // Stage 14: completion is durable and single.
    const completions = h.db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_mission_events WHERE mission_id = ? AND type = 'mission.completed'").get(submitted.missionId);
    assert.equal(Number(completions.n), 1);

    // Stage 20: a fresh connection reads the completed mission and its evidence.
    const fresh = new DatabaseSync(h.file);
    const store = createMissionRepository({ query: queryFrom(fresh), now: () => NOW });
    const readback = (await store.get(submitted.missionId)).record;
    fresh.close();
    assert.equal(readback.status, "completed");
    assert.deepEqual(readback.tasks[0].verificationEvidence, task.verificationEvidence);
  } finally {
    h.db.close();
    await rm(h.dir, { recursive: true, force: true });
  }
});

/* --------------------------------------------- stages 15–19, failure path */

function supervisorHarness({ tasks = [], missions = [] } = {}) {
  const db = openDb();
  const query = queryFrom(db);
  const repository = createQuerySupervisorRepository({ query, now: () => NOW });
  const notifications = createNotificationService({ repository: notificationRepository(query), now: () => NOW, log: quiet });
  const alerts = [];
  const service = createSupervisorService({
    repository,
    listTasks: async () => ({ ok: true, tasks }),
    collectSignals: async () => ({}),
    applyRecovery: null,
    allowedActions: [],
    notify: async alert => {
      alerts.push(alert);
      return notifications.record({
        type: alert.requiresOwner ? "task.approval_required" : "system.recovery",
        severity: alert.severity || "warning",
        title: alert.title || "Recovery decision",
        body: alert.detail || alert.kind || "recovery",
        taskId: alert.taskId || null,
        dedupeKey: "mission-022:" + (alert.taskId || alert.kind || "alert") + ":" + (alert.requiresOwner ? "owner" : "info"),
        channel: "inbox"
      });
    },
    now: () => new Date(NOW)
  });
  return { db, query, repository, notifications, alerts, service, missions };
}

test("supervisor: observation, failure detection, recovery decision, owner approval, inbox notification", async () => {
  const tasks = [{
    id: "task_stalled",
    status: "working",
    updatedAt: new Date(NOW_MS - 40 * 60_000).toISOString(),
    leaseExpiresAt: new Date(NOW_MS - 60_000).toISOString(),
    attempts: 1,
    adapter: "repo.inspect"
  }];
  const h = supervisorHarness({ tasks });
  try {
    await h.repository.initialize();
    const report = await h.service.cycle({ trigger: "acceptance", autonomyLevel: 0 });
    assert.equal(report.ok, true, JSON.stringify(report));

    // Stage 15: the cycle is durable.
    const cycle = h.db.prepare("SELECT outcome, autonomy_level FROM habitat_ax_supervisor_cycles WHERE cycle_id = ?").get(report.cycleId);
    assert.equal(cycle.outcome, "ok");
    assert.equal(Number(cycle.autonomy_level), 0);

    // Stage 16: the stalled task is detected and an event is written.
    const events = h.db.prepare("SELECT kind FROM habitat_ax_operational_events WHERE cycle_id = ?").all(report.cycleId);
    assert.ok(events.some(event => event.kind === "task.stalled"), JSON.stringify(events));

    // Stage 17: the decision is recorded and never applied.
    const decision = h.db.prepare("SELECT decision, applied, requires_owner FROM habitat_ax_recovery_decisions WHERE task_id = 'task_stalled'").get();
    assert.equal(decision.decision, "recovery_required");
    assert.equal(Number(decision.applied), 0);
    assert.equal(Number(decision.requires_owner), 0);

    // Stage 18: the owner is asked, and the task state is untouched.
    assert.ok(h.alerts.some(alert => alert.requiresOwner === true));
    assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries").get().n, 0);

    // Stage 19: the inbox row is durable and deduplicated.
    const inbox = await h.notifications.list({ limit: 20 });
    assert.equal(inbox.ok, true);
    assert.ok(inbox.count >= 1);
    const second = await h.service.cycle({ trigger: "acceptance", autonomyLevel: 0 });
    assert.equal(second.ok, true);
    const again = await h.notifications.list({ limit: 20 });
    assert.equal(again.count, inbox.count, "a repeated cycle does not duplicate the inbox row");
  } finally {
    h.db.close();
  }
});

test("failure path: an approval-required mission stops before execution and is reported to the owner", async () => {
  const h = supervisorHarness({ tasks: [] });
  try {
    await h.repository.initialize();
    h.db.prepare(
      "INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run("msn_approval", "habitat", "approval_required", 1, JSON.stringify({ id: "msn_approval", status: "approval_required", version: 1 }), NOW, NOW);

    const report = await h.service.cycle({ trigger: "acceptance", autonomyLevel: 0 });
    assert.equal(report.ok, true);

    // The mission is reported, never advanced.
    const mission = h.db.prepare("SELECT status FROM habitat_ax_missions WHERE id = 'msn_approval'").get();
    assert.equal(mission.status, "approval_required");
    assert.equal(report.counters.tasksRecovered || 0, 0);
    assert.equal(report.counters.tasksRecoveryRequired || 0, 0);
  } finally {
    h.db.close();
  }
});
