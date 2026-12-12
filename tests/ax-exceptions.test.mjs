import test from "node:test";
import assert from "node:assert/strict";
import { detectExceptions, recordExceptions, EXCEPTION_KINDS } from "../ax-exceptions.mjs";

/**
 * Exceptions are a projection of facts the caller already read. The tests assert three properties:
 * every kind is detected from its real shape, a missing fact produces no claim of health, and
 * recording is idempotent through the notification service's dedupe key.
 */

function statusWith(overrides = {}) {
  return {
    ok: true,
    commit: "abc1234",
    components: {
      backend: { state: "healthy" },
      tasks: { total: 4, queued: 1, claimed: 0, running: 1, failed: 0, completed: 3, blocked: 0 },
      scheduler: { state: "healthy", lastRunAt: new Date().toISOString(), stale: false, missedTicks: 0 },
      workers: { state: "idle", counts: { registered: 2 }, items: [] },
      recovery: { state: "observed", lastRun: { runId: "tick_1", outcome: "ok" } },
      approvals: { pending: 0 },
      api: { routes: { chat: true, systemStatus: true } },
      ...overrides
    }
  };
}

test("a healthy system produces no exceptions", () => {
  const found = detectExceptions({ status: statusWith(), queue: { eligible: 0, blocked: 0 } });
  assert.deepEqual(found, []);
});

test("missing facts produce no exceptions and no health claim", () => {
  assert.deepEqual(detectExceptions({}), []);
  assert.deepEqual(detectExceptions({ status: null, queue: null, controls: null }), []);
});

test("failed tasks are critical and deduplicated by the reported count", () => {
  const found = detectExceptions({ status: statusWith({ tasks: { failed: 2, completed: 10 } }) });
  const failed = found.filter(item => item.kind === "task_failed");
  assert.equal(failed.length, 1);
  assert.equal(failed[0].severity, "critical");
  assert.equal(failed[0].dedupeKey, "task.failed:ledger:2");
  assert.match(failed[0].title, /2 failed/);
  assert.ok(failed[0].action);
});

test("retry exhaustion is detected from the task ledger and from queue health", () => {
  const fromTasks = detectExceptions({ status: statusWith({ tasks: { failed: 0, retrying: 3 } }) });
  assert.equal(fromTasks.some(item => item.kind === "retry_exhausted"), true);

  const fromQueue = detectExceptions({ queue: { eligible: 1, blocked: 0, exhausted: 2 } });
  assert.equal(fromQueue.some(item => item.kind === "retry_exhausted"), true);
});

test("a stale scheduler is reported with its missed tick count", () => {
  const found = detectExceptions({
    status: statusWith({ scheduler: { state: "stale", stale: true, missedTicks: 12, lastRunAt: "2026-12-05T02:58:39.318Z" } })
  });
  const stale = found.find(item => item.kind === "scheduler_stale");
  assert.ok(stale);
  assert.equal(stale.severity, "warning");
  assert.match(stale.detail, /12 missed/);
});

test("a worker that stopped heartbeating mid-execution is a crashed worker", () => {
  const found = detectExceptions({
    status: statusWith({
      workers: {
        state: "degraded",
        items: [
          { id: "nexus-1", state: "executing", heartbeatAt: new Date(Date.now() - 600_000).toISOString() },
          { id: "nexus-2", state: "executing", heartbeatAt: new Date().toISOString() },
          { id: "nexus-3", state: "idle", heartbeatAt: new Date(Date.now() - 600_000).toISOString() }
        ]
      }
    }),
    controls: { state: "running", limits: { staleWorkerMs: 120_000 } }
  });
  const crashed = found.filter(item => item.kind === "worker_crashed");
  assert.equal(crashed.length, 1, "only the executing worker past its heartbeat window");
  assert.equal(crashed[0].dedupeKey, "worker.crashed:nexus-1");
});

test("an interrupted tick run and a degraded recovery state are recovery events", () => {
  const fromLedger = detectExceptions({ tickRuns: [{ runId: "tick_9", outcome: "interrupted", finishedAt: "2026-12-06T18:05:54.439Z" }] });
  assert.equal(fromLedger.some(item => item.kind === "recovery_event"), true);

  const fromStatus = detectExceptions({
    status: statusWith({ recovery: { state: "degraded", lastRun: { runId: "tick_9", outcome: "interrupted" } } })
  });
  const events = fromStatus.filter(item => item.kind === "recovery_event");
  assert.equal(events.length, 1, "the same interruption is not reported twice");
  assert.match(events[0].detail, /tick_9/);
});

test("pending approvals are surfaced as an owner action", () => {
  const found = detectExceptions({ approvals: { pending: 2 } });
  const approval = found.find(item => item.kind === "approval_requested");
  assert.ok(approval);
  assert.equal(approval.severity, "warning");
  assert.match(approval.action, /Approve or deny/);
});

test("emergency stop and pause are distinguished by severity", () => {
  const stopped = detectExceptions({ controls: { state: "stopped", stoppedAt: "2026-12-06T18:00:00.000Z", stopReason: "operator" } });
  const stopItem = stopped.find(item => item.kind === "emergency_stop");
  assert.ok(stopItem);
  assert.equal(stopItem.severity, "critical");
  assert.match(stopItem.detail, /operator/);

  const paused = detectExceptions({ controls: { state: "paused", pausedAt: "2026-12-06T18:00:00.000Z" } });
  const pauseItem = paused.find(item => item.kind === "emergency_stop");
  assert.ok(pauseItem);
  assert.equal(pauseItem.severity, "info");
});

test("queue saturation is measured against the configured maximum", () => {
  const found = detectExceptions({
    queue: { eligible: 90, blocked: 10 },
    controls: { state: "running", limits: { maxQueueSize: 100 } }
  });
  assert.equal(found.some(item => item.kind === "queue_saturated"), true);

  const notSaturated = detectExceptions({
    queue: { eligible: 10, blocked: 0 },
    controls: { state: "running", limits: { maxQueueSize: 100 } }
  });
  assert.equal(notSaturated.some(item => item.kind === "queue_saturated"), false);
});

test("integration failures come from failed integrations and unmounted routes", () => {
  const found = detectExceptions({
    status: statusWith({
      integrations: [{ id: "tiktok", ok: false, detail: "token expired" }],
      api: { routes: { chat: true, nexusRuntime: false } }
    })
  });
  const failures = found.filter(item => item.kind === "integration_failure");
  assert.equal(failures.length, 2);
  assert.ok(failures.every(item => item.severity === "warning"));
});

test("every detection is well formed and every kind is in the exported list", () => {
  const found = detectExceptions({
    status: statusWith({
      tasks: { failed: 1, retrying: 1 },
      scheduler: { state: "stale", stale: true, missedTicks: 3 },
      workers: { items: [{ id: "w1", state: "executing", heartbeatAt: "2026-01-01T00:00:00.000Z" }] },
      recovery: { state: "degraded", lastRun: { runId: "tick_2", outcome: "interrupted" } },
      approvals: { pending: 1 },
      integrations: [{ id: "x", ok: false }]
    }),
    queue: { eligible: 100, blocked: 0 },
    controls: { state: "stopped", limits: { maxQueueSize: 100, staleWorkerMs: 120_000 } },
    tickRuns: [{ runId: "tick_2", outcome: "interrupted" }]
  });
  assert.ok(found.length >= 8);
  for (const item of found) {
    assert.equal(EXCEPTION_KINDS.includes(item.kind), true, item.kind + " is a known kind");
    assert.equal(["info", "warning", "critical"].includes(item.severity), true);
    assert.equal(typeof item.dedupeKey, "string");
    assert.ok(item.dedupeKey.length > 0);
    assert.equal(item.title.length <= 80, true, "titles stay concise");
    assert.equal(item.detail.length <= 240, true, "details stay concise");
  }
  assert.equal(new Set(found.map(item => item.dedupeKey)).size, found.length, "dedupe keys are unique");
});

test("recording is idempotent through the notification service and counts duplicates", async () => {
  const seen = new Set();
  const recorded = [];
  const notifications = {
    async record(input) {
      recorded.push(input);
      if (seen.has(input.dedupeKey)) return { ok: true, created: false, notification: { id: "ntf_dup" } };
      seen.add(input.dedupeKey);
      return { ok: true, created: true, notification: { id: "ntf_" + seen.size } };
    }
  };
  const detections = detectExceptions({ status: statusWith({ tasks: { failed: 1 } }) });

  const first = await recordExceptions({ notifications, detections });
  assert.equal(first.ok, true);
  assert.equal(first.created, detections.length);
  assert.equal(first.duplicates, 0);

  const second = await recordExceptions({ notifications, detections });
  assert.equal(second.ok, true);
  assert.equal(second.created, 0);
  assert.equal(second.duplicates, detections.length);

  assert.equal(recorded[0].type, "task.failed", "the exception maps onto a real notification type");
  assert.match(recorded[0].dedupeKey, /^task\.failed:/);
});

test("recording without a notification service never claims an event was kept", async () => {
  const result = await recordExceptions({ notifications: null, detections: [{ kind: "task_failed", dedupeKey: "x", title: "t", detail: "d" }] });
  assert.equal(result.ok, false);
  assert.equal(result.code, "notifications_not_configured");
  assert.equal(result.created, 0);
  assert.equal(result.failed, 1);
});

test("a failing notification store is reported as failed, not created", async () => {
  const notifications = { async record() { throw new Error("d1 down"); } };
  const result = await recordExceptions({
    notifications,
    detections: [{ kind: "scheduler_stale", dedupeKey: "scheduler.stale:x", title: "t", detail: "d", severity: "warning" }]
  });
  assert.equal(result.ok, false);
  assert.equal(result.created, 0);
  assert.equal(result.failed, 1);
});
