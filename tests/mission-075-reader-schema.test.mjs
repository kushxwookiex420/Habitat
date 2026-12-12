import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createOperationalSignalReader } from "../ax-supervisor-operational-reader.mjs";
import { SCHEDULER_STATE_TABLE_SQL, SCHEDULER_DEFAULTS } from "../ax-bounded-scheduler.mjs";

/**
 * Mission 075-R — the reader against the real DDL, not a hand-written fake.
 *
 * The authoritative recurring-policy store is `habitat_ax_scheduler_state`, one row `id='global'`,
 * created by the bounded scheduler's own idempotent DDL (SCHEDULER_STATE_TABLE_SQL). Tick history is
 * `habitat_ax_tick_runs` (migration 0028). `habitat_ax_scheduler` is the legacy tick record and is
 * never read for policy here.
 *
 * These tests answer one question: can the owner's surface ever show "healthy" when the persisted
 * policy is missing, disabled, malformed, or when the runtime evidence is stale? It must not.
 */

const TICK_RUNS_DDL = readFileSync(new URL("../migrations/0028_ax_tick_runs.sql", import.meta.url), "utf8");
const NOW = () => "2026-12-09T04:00:00.000Z";
const NOW_MS = Date.parse(NOW());

function db({ policy = true, tickRuns = true } = {}) {
  const database = new DatabaseSync(":memory:");
  if (policy) database.exec(SCHEDULER_STATE_TABLE_SQL);
  if (tickRuns) database.exec(TICK_RUNS_DDL);
  const query = async (sql, params = []) => {
    assert.match(sql.trim(), /^SELECT/i, "the reader must only SELECT: " + sql.slice(0, 60));
    return database.prepare(sql).all(...params);
  };
  return { database, query };
}

function setPolicy(database, { enabled = 1, intervalMs = SCHEDULER_DEFAULTS.intervalMs, failures = 0, lockOwner = null, lockExpiresAt = null } = {}) {
  database.prepare("DELETE FROM habitat_ax_scheduler_state").run();
  database.prepare(
    "INSERT INTO habitat_ax_scheduler_state (id, enabled, interval_ms, consecutive_failures, lock_owner, lock_expires_at, updated_at) VALUES ('global', ?, ?, ?, ?, ?, ?)"
  ).run(enabled, intervalMs, failures, lockOwner, lockExpiresAt, NOW());
}

function addTick(database, { outcome = "ok", ageMs = 20_000, runId = "tick_1" } = {}) {
  const started = new Date(NOW_MS - ageMs).toISOString();
  const finished = new Date(NOW_MS - ageMs + 5_000).toISOString();
  database.prepare(
    "INSERT INTO habitat_ax_tick_runs (run_id, lane, owner, started_at, finished_at, outcome, created_at) VALUES (?, 'nexus_tick', 'test', ?, ?, ?, ?)"
  ).run(runId, started, finished, outcome, started);
}

async function readScheduler(harness) {
  const reader = createOperationalSignalReader({ query: harness.query, now: NOW });
  const result = await reader.collect();
  return { scheduler: result.scheduler, all: result };
}

test("a fresh enabled policy with a recent ok tick is the only healthy reading", async () => {
  const h = db();
  setPolicy(h.database);
  addTick(h.database, { ageMs: 20_000 });
  const { scheduler } = await readScheduler(h);
  assert.equal(scheduler.state.state, "healthy");
  assert.equal(scheduler.signals.enabled, true);
  assert.equal(scheduler.signals.fresh, true);
  assert.equal(scheduler.state.evidence.intervalMs, SCHEDULER_DEFAULTS.intervalMs);
});

test("a disabled policy is never healthy, even with a fresh tick", async () => {
  const h = db();
  setPolicy(h.database, { enabled: 0 });
  addTick(h.database, { ageMs: 5_000 });
  const { scheduler } = await readScheduler(h);
  assert.notEqual(scheduler.state.state, "healthy");
  assert.equal(scheduler.signals.enabled, false);
  assert.equal(scheduler.state.reason, "scheduler_disabled");
});

test("stale runtime evidence is stalled while the persisted policy still reads", async () => {
  const h = db();
  setPolicy(h.database);
  addTick(h.database, { ageMs: 30 * 60_000 });
  const { scheduler } = await readScheduler(h);
  assert.equal(scheduler.state.state, "stalled");
  assert.equal(scheduler.signals.enabled, true, "the policy is still read and reported");
  assert.equal(scheduler.signals.fresh, false);
  assert.ok(scheduler.signals.missedTicks >= 1);
});

test("a failed or interrupted last tick is failed/stalled, not healthy", async () => {
  for (const [outcome, expected] of [["failed", "failed"], ["interrupted", "stalled"]]) {
    const h = db();
    setPolicy(h.database);
    addTick(h.database, { outcome, ageMs: 5_000 });
    const { scheduler } = await readScheduler(h);
    assert.equal(scheduler.state.state, expected, outcome);
  }
});

test("a malformed policy row is unknown and never healthy", async () => {
  const h = db();
  setPolicy(h.database);
  h.database.prepare("UPDATE habitat_ax_scheduler_state SET enabled = 'yes'").run();
  addTick(h.database, { ageMs: 5_000 });
  const { scheduler } = await readScheduler(h);
  assert.notEqual(scheduler.state.state, "healthy");
});

test("a missing policy table is unavailable, and missing tick history never becomes healthy", async () => {
  const noPolicy = db({ policy: false });
  addTick(noPolicy.database, { ageMs: 5_000 });
  const first = await readScheduler(noPolicy);
  assert.equal(first.scheduler.state.state, "unknown");
  assert.equal(first.scheduler.state.reason, "scheduler_policy_unavailable");
  assert.equal(first.scheduler.signals.enabled, null, "missing policy is unknown, not explicitly disabled");

  const noTicks = db({ tickRuns: false });
  setPolicy(noTicks.database);
  const second = await readScheduler(noTicks);
  assert.notEqual(second.scheduler.state.state, "healthy");
});

test("a policy row that has never ticked is unknown, not healthy", async () => {
  const h = db();
  setPolicy(h.database);
  const { scheduler } = await readScheduler(h);
  assert.equal(scheduler.state.state, "unknown");
  assert.equal(scheduler.state.reason, "scheduler_never_ran");
});

test("a lock owner is reported without changing the health classification", async () => {
  const h = db();
  setPolicy(h.database, { lockOwner: "worker-a", lockExpiresAt: new Date(NOW_MS + 120_000).toISOString() });
  addTick(h.database, { ageMs: 5_000 });
  const { scheduler } = await readScheduler(h);
  assert.equal(scheduler.signals.lockOwner, "worker-a");
  assert.equal(scheduler.signals.enabled, true);
  assert.equal(scheduler.state.state, "healthy");
});

test("every statement the reader issues is a SELECT", async () => {
  const h = db();
  setPolicy(h.database);
  addTick(h.database);
  const seen = [];
  const query = async (sql, params = []) => {
    seen.push(sql.trim());
    return h.database.prepare(sql).all(...params);
  };
  const reader = createOperationalSignalReader({ query, now: NOW });
  await reader.collect();
  assert.ok(seen.length > 0);
  for (const sql of seen) assert.match(sql, /^SELECT/i);
});
