import test from "node:test";
import assert from "node:assert/strict";
import { createSchedulerService } from "../ax-scheduler.mjs";
import { createMemorySchedulerRepository } from "../ax-scheduler-repository.mjs";
import { createNotificationService } from "../ax-notifications.mjs";

const NOW = Date.parse("2026-11-22T12:00:00.000Z");

function memoryNotificationRepository() {
  const rows = new Map();
  return {
    async create(notification) {
      if (rows.has(notification.id)) return { ok: true, created: false, notification: rows.get(notification.id) };
      rows.set(notification.id, notification);
      return { ok: true, created: true, notification };
    },
    async list({ status = null, limit = 50 } = {}) {
      return [...rows.values()]
        .filter(row => !status || row.status === status)
        .slice(0, limit);
    },
    async acknowledge({ id, by, now }) {
      const row = rows.get(id);
      if (!row) return { ok: false, code: "notification_not_found" };
      row.status = "acknowledged";
      row.acknowledgedAt = now;
      row.acknowledgedBy = by;
      return { ok: true, notification: row };
    }
  };
}

function scheduler(overrides = {}) {
  const ticks = createMemorySchedulerRepository();
  const service = createSchedulerService({
    ticks,
    now: () => new Date(NOW).toISOString(),
    nowMs: () => NOW,
    tickIntervalMs: 60_000,
    ...overrides
  });
  return { ticks, service };
}

test("overlapping invocations cannot both run a tick", async () => {
  const runs = [];
  const { service, ticks } = scheduler({
    recovery: {
      async scanAndRecord() {
        runs.push("scan");
        await new Promise(resolve => setTimeout(resolve, 10));
        return { ok: true, recorded: [], report: { summary: { total: 0 } } };
      }
    }
  });
  const [first, second] = await Promise.all([service.tick({ trigger: "cron" }), service.tick({ trigger: "cron" })]);
  const outcomes = [first, second];
  assert.equal(outcomes.filter(item => item.ok === true).length, 1);
  assert.equal(outcomes.filter(item => item.code === "tick_overlap").length, 1);
  assert.equal(runs.length, 1, "the recovery scan ran once");
  const state = await ticks.status();
  assert.equal(state.lease, null, "a finished tick releases its lease");
  assert.equal(state.tickCount, 1);
});

test("a successful tick records last success and a healthy status", async () => {
  const { service } = scheduler();
  const tick = await service.tick();
  assert.equal(tick.ok, true);
  assert.equal(tick.status, "ok");
  const status = await service.status();
  assert.equal(status.scheduler.status, "healthy");
  assert.equal(status.scheduler.healthy, true);
  assert.equal(status.scheduler.lastStatus, "ok");
  assert.equal(status.scheduler.lastSuccessAt, new Date(NOW).toISOString());
  assert.equal(status.scheduler.missedTicks, 0);
});

test("missed ticks are surfaced, not hidden", async () => {
  const ticks = createMemorySchedulerRepository({
    state: {
      lastStartAt: "2026-11-22T11:54:00.000Z",
      lastSuccessAt: "2026-11-22T11:54:00.000Z",
      lastStatus: "ok",
      tickCount: 5
    }
  });
  const service = createSchedulerService({ ticks, now: () => new Date(NOW).toISOString(), nowMs: () => NOW, tickIntervalMs: 60_000 });
  const status = await service.status();
  assert.equal(status.scheduler.missedTicks, 5);
  assert.equal(status.scheduler.status, "degraded");
  assert.equal(status.scheduler.healthy, false);
});

test("a failed tick records failure and never advances last success", async () => {
  const ticks = createMemorySchedulerRepository({
    state: { lastSuccessAt: "2026-11-22T11:59:00.000Z", lastStatus: "ok" }
  });
  const service = createSchedulerService({
    ticks,
    now: () => new Date(NOW).toISOString(),
    nowMs: () => NOW,
    recovery: { async scanAndRecord() { throw new Error("database_unreachable"); } }
  });
  const outcome = await service.tick();
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "tick_failed");
  const state = await ticks.status();
  assert.equal(state.lastStatus, "failed");
  assert.equal(state.lastSuccessAt, "2026-11-22T11:59:00.000Z");
  assert.equal(state.lease, null);
  assert.match(state.lastDetail, /database_unreachable/);
});

test("an expired lease can be taken over; a live one cannot", async () => {
  const ticks = createMemorySchedulerRepository({
    state: { lease: { tickId: "old", owner: "cron", startedAt: "2026-11-22T11:00:00.000Z", expiresAt: "2026-11-22T11:01:00.000Z" } }
  });
  const service = createSchedulerService({ ticks, now: () => new Date(NOW).toISOString(), nowMs: () => NOW });
  const outcome = await service.tick();
  assert.equal(outcome.ok, true, "an expired lease does not block forever");
});

test("stuck objectives and expired approvals become scheduler findings", async () => {
  const objectives = {
    async list({ status } = {}) {
      if (status === "awaiting_approval") {
        return [{
          id: "obj_wait",
          status: "awaiting_approval",
          updatedAt: "2026-11-20T00:00:00.000Z",
          createdAt: "2026-11-20T00:00:00.000Z",
          approval: { requestedAt: "2026-11-20T00:00:00.000Z" }
        }];
      }
      return [{
        id: "obj_stuck",
        status: "executing",
        updatedAt: "2026-11-22T10:00:00.000Z",
        createdAt: "2026-11-22T10:00:00.000Z"
      }];
    }
  };
  const { service } = scheduler({ objectives });
  const tick = await service.tick();
  assert.equal(tick.ok, true);
  assert.equal(tick.status, "degraded");
  assert.ok(tick.findings.some(item => item.kind === "objective.stuck" && item.objectiveId === "obj_stuck"));
  assert.ok(tick.findings.some(item => item.kind === "approval.expired" && item.objectiveId === "obj_wait"));
});

test("scheduler status contains no fabricated health before its first tick", async () => {
  const { service } = scheduler();
  const status = await service.status();
  assert.equal(status.scheduler.status, "never_run");
  assert.equal(status.scheduler.healthy, false);
  assert.equal(status.scheduler.lastSuccessAt, null);
});


test("a tick cannot report success when its durable completion CAS fails", async () => {
  const base = createMemorySchedulerRepository();
  const ticks = {
    ...base,
    async complete() { return { ok: false, code: "lease_lost" }; }
  };
  const service = createSchedulerService({
    ticks,
    now: () => new Date(NOW).toISOString(),
    nowMs: () => NOW,
    tickIntervalMs: 60_000
  });
  const result = await service.tick({ trigger: "cas-conflict" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "tick_completion_not_persisted");
  assert.equal(result.statePersisted, false);
  assert.equal(result.completionCode, "lease_lost");
  assert.equal(result.workMayHaveRun, true);
  const state = await base.status();
  assert.ok(state.lease, "the failed completion must not be presented as a released lease");
  assert.equal(state.lastSuccessAt, null);
});

test("a failed tick reports when its failure record could not be persisted", async () => {
  const base = createMemorySchedulerRepository();
  const ticks = {
    ...base,
    async fail() { return { ok: false, code: "lease_lost" }; }
  };
  const service = createSchedulerService({
    ticks,
    now: () => new Date(NOW).toISOString(),
    nowMs: () => NOW,
    recovery: { async scanAndRecord() { throw new Error("simulated recovery failure"); } }
  });
  const result = await service.tick({ trigger: "failure-record-conflict" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "tick_failed");
  assert.equal(result.failureRecordPersisted, false);
  assert.equal(result.failureRecordCode, "lease_lost");
  assert.ok((await base.status()).lease, "a lease not cleared by the failed CAS remains visible");
});


test("a stale scheduler owner cannot record failure over a newer lease", async () => {
  const ticks = createMemorySchedulerRepository();
  const acquired = await ticks.acquire({
    tickId: "tick-new-owner",
    owner: "new-owner",
    ttlMs: 60_000,
    nowMs: NOW
  });
  assert.equal(acquired.ok, true);
  const result = await ticks.fail({
    tickId: "tick-old-owner",
    error: "stale failure",
    nowIso: new Date(NOW).toISOString()
  });
  assert.deepEqual(result, { ok: false, code: "lease_lost" });
  const state = await ticks.status();
  assert.equal(state.lease.tickId, "tick-new-owner");
  assert.equal(state.lastStatus, null);
  assert.equal(state.failures, 0);
});


test("autonomy lane failure is degraded, unhealthy and sent as an owner warning", async () => {
  const sent = [];
  const { service, ticks } = scheduler({
    autonomy: async () => ({ ok: false, code: "adapter_unavailable" }),
    notifications: {
      async notify(payload) { sent.push(payload); return { ok: true }; }
    }
  });
  const result = await service.tick({ trigger: "autonomy-failure" });
  assert.equal(result.ok, true, "the scheduler pass completed even though its autonomy lane did not");
  assert.equal(result.status, "degraded");
  assert.equal(result.findings.some(item => item.kind === "autonomy.unavailable"), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].severity, "warning");
  assert.match(sent[0].body, /Autonomous execution did not run/);
  const state = await ticks.status();
  assert.equal(state.lastStatus, "degraded");
  const status = await service.status();
  assert.equal(status.scheduler.healthy, false);
  assert.equal(status.scheduler.status, "degraded");
});

test("mission and recovery lane failures are surfaced as owner-attention findings", async () => {
  const sent = [];
  const { service } = scheduler({
    mission: async () => ({ ok: false, code: "mission_schema_missing" }),
    recovery: { async scanAndRecord() { return { ok: false, code: "recovery_store_unavailable" }; } },
    notifications: {
      async notify(payload) { sent.push(payload); return { ok: true }; }
    }
  });
  const result = await service.tick({ trigger: "mission-recovery-failure" });
  assert.equal(result.status, "degraded");
  assert.equal(result.findings.some(item => item.kind === "mission.unavailable"), true);
  assert.equal(result.findings.some(item => item.kind === "recovery.unavailable"), true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].body, /Mission advancement did not run/);
  assert.match(sent[0].body, /Recovery scan did not complete/);
});

test("scheduler owner alerts reach the real durable notification service", async () => {
  const repository = memoryNotificationRepository();
  const notifications = createNotificationService({ repository, project: "habitat" });
  const { service } = scheduler({
    mission: async () => ({ ok: false, code: "mission_schema_missing" }),
    notifications
  });
  const result = await service.tick({ trigger: "real-notification-store" });
  assert.equal(result.status, "degraded");
  const listed = await notifications.list({});
  assert.equal(listed.ok, true);
  assert.equal(listed.notifications.length, 1, "one inbox row was written through record()");
  const note = listed.notifications[0];
  assert.equal(note.type, "system.recovery");
  assert.equal(note.severity, "warning", "mission unavailability maps to the inbox's warning severity");
  assert.match(note.body, /Mission advancement did not run/);
  assert.equal(note.status, "recorded");
});

test("a recent degraded tick is not reported healthy", async () => {
  const ticks = createMemorySchedulerRepository({
    state: {
      lastStartAt: new Date(NOW).toISOString(),
      lastSuccessAt: new Date(NOW).toISOString(),
      lastStatus: "degraded",
      tickCount: 1
    }
  });
  const service = createSchedulerService({
    ticks,
    now: () => new Date(NOW).toISOString(),
    nowMs: () => NOW,
    tickIntervalMs: 60_000
  });
  const status = await service.status();
  assert.equal(status.scheduler.healthy, false);
  assert.equal(status.scheduler.status, "degraded");
});


test("approval expiry and improvement monitor failures reach owner notifications", async () => {
  const sent = [];
  const { service } = scheduler({
    approvalExpiry: async () => ({
      ok: true,
      expired: [],
      expiringSoon: [{
        id: "approval-soon",
        kind: "purchase",
        vendor: "staging-only-test",
        amountCents: 0,
        currency: "USD",
        expiresAt: new Date(NOW + 60_000).toISOString()
      }],
      failed: []
    }),
    improvement: async () => { throw new Error("improvement store unavailable"); },
    notifications: {
      async notify(payload) { sent.push(payload); return { ok: true }; }
    }
  });
  const result = await service.tick({ trigger: "owner-attention-test" });
  assert.equal(result.status, "degraded");
  assert.equal(sent.length, 1);
  assert.match(sent[0].body, /Approval expires soon/);
  assert.match(sent[0].body, /improvement pass did not complete/);
});
