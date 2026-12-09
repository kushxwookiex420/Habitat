import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { SCHEDULER_STATE_TABLE_SQL } from "../ax-bounded-scheduler.mjs";
import { createOperationalSignalReader, operationalVerdict, OPERATIONAL_LIMITS } from "../ax-supervisor-operational-reader.mjs";

/**
 * Mission 075 — the read-only operational reader.
 *
 * This reader is the evidence surface for the owner. It must report what the durable store actually
 * holds and must never present an unavailable read as healthy. Every test here is about a hostile or
 * incomplete store, because a happy-path-only reader is how a green board lies.
 */

const quietNow = () => "2026-12-09T03:00:00.000Z";

/** Routes a SQL statement to a canned answer. Anything unlisted throws a missing-table error. */
function fakeQuery(handlers = {}, { missing = true } = {}) {
  const calls = [];
  const query = async (sql, params) => {
    calls.push({ sql, params });
    const key = Object.keys(handlers).find(name => sql.includes(name));
    if (!key) {
      if (missing) throw new Error("no such table: " + sql.slice(0, 40));
      return [];
    }
    const value = handlers[key];
    return typeof value === "function" ? value(sql, params) : value;
  };
  return { query, calls };
}

function healthyHandlers() {
  return {
    "FROM habitat_ax_missions": [{ id: "msn_1", status: "completed", updated_at: "2026-12-09T02:59:30.000Z", record_json: JSON.stringify({ id: "msn_1", status: "completed", tasks: [] }), last_event_at: "2026-12-09T02:59:30.000Z", last_event_type: "mission.completed" }],
    "FROM habitat_ax_workforce_leases": [],
    "FROM habitat_ax_workforce_executions": [],
    "FROM habitat_ax_workforce_workers": [],
    "FROM habitat_ax_access_requests": [{ pending: 0, oldest_at: null }],
    "FROM habitat_ax_tick_runs": [{ run_id: "tick_1", lane: "nexus_tick", owner: "o", started_at: "2026-12-09T02:59:00.000Z", finished_at: "2026-12-09T02:59:30.000Z", outcome: "ok", stage: null, code: null, detail: null }],
    "FROM habitat_ax_scheduler_state": [{ enabled: 1, interval_ms: 60000, consecutive_failures: 0, lock_owner: null, lock_expires_at: null }],
    "FROM habitat_paired_devices": [{ paired: 1, last_seen_at: "2026-12-09T02:59:50.000Z" }]
  };
}

test("a readable store reports every domain, and the scheduler is healthy only when fresh", async () => {
  const { query } = fakeQuery(healthyHandlers());
  const reader = createOperationalSignalReader({ query, now: quietNow });
  assert.equal(reader.available, true);
  const result = await reader.collect();
  assert.equal(result.ok, true);
  assert.equal(result.source, "durable-store");
  assert.equal(result.scheduler.state.state, "healthy", "enabled + fresh ok tick");
  assert.equal(result.bridge.state.state, "healthy");
  assert.equal(result.approvals.state.state !== "unavailable", true);
  assert.equal(result.missions.rows[0].id, "msn_1");
});

test("no query function degrades every domain and never throws", async () => {
  const reader = createOperationalSignalReader({ now: quietNow });
  assert.equal(reader.available, false);
  const result = await reader.collect();
  assert.equal(result.ok, true, "the call itself succeeds; the domains say unavailable");
  for (const name of ["missions", "leases", "workers", "approvals", "scheduler", "bridge"]) {
    assert.equal(result[name].state.state, "unavailable", name);
    assert.equal(result[name].state.evidence.code, "operational_query_unavailable", name);
  }
});

test("a store with missing tables reports unavailable, not healthy", async () => {
  const { query } = fakeQuery({});
  const reader = createOperationalSignalReader({ query, now: quietNow });
  const result = await reader.collect();
  assert.equal(result.ok, true);
  for (const name of ["missions", "leases", "workers", "approvals", "scheduler", "bridge"]) {
    assert.equal(result[name].state.state, "unavailable", name);
    assert.equal(result[name].state.evidence.code, "operational_query_failed", name);
  }
  const verdict = operationalVerdict(result, null);
  assert.equal(verdict.ok, false, "an unreadable store is not a healthy board");
  assert.equal(verdict.state, "degraded");
});

test("one failing table does not poison the domains that answered", async () => {
  const handlers = healthyHandlers();
  const { query } = fakeQuery({ ...handlers, "FROM habitat_ax_workforce_leases": () => { throw new Error("d1 timeout"); } });
  const reader = createOperationalSignalReader({ query, now: quietNow });
  const result = await reader.collect();
  assert.equal(result.leases.state.state, "unavailable");
  assert.equal(result.leases.state.evidence.code, "operational_query_failed");
  assert.equal(result.scheduler.state.state, "healthy", "an unrelated table still reports");
  const verdict = operationalVerdict(result, null);
  assert.equal(verdict.state, "degraded");
  assert.equal(verdict.reason, "domain_unavailable");
});

test("malformed records are reported, not trusted", async () => {
  const handlers = healthyHandlers();
  handlers["FROM habitat_ax_missions"] = [
    { id: null, status: null, updated_at: "not-a-date", record_json: "{not json", last_event_at: null, last_event_type: null },
    { id: "msn_2", status: "running", updated_at: null, record_json: null, last_event_at: null, last_event_type: null }
  ];
  handlers["FROM habitat_ax_tick_runs"] = [{ run_id: "tick_2", lane: "nexus_tick", started_at: "not-a-date", finished_at: null, outcome: null }];
  const { query } = fakeQuery(handlers);
  const reader = createOperationalSignalReader({ query, now: quietNow });
  const result = await reader.collect();
  assert.equal(result.ok, true);
  assert.equal(result.missions.rows.length, 2);
  assert.notEqual(result.scheduler.state.state, "healthy", "an unparseable tick is not healthy");
  assert.equal(operationalVerdict(result, null).state === "healthy", false);
});

test("a truncated lease inventory is flagged, not silently partial", async () => {
  const handlers = healthyHandlers();
  const limit = OPERATIONAL_LIMITS.leaseLimit;
  handlers["FROM habitat_ax_workforce_leases"] = Array.from({ length: limit + 1 }, (_, index) => ({
    lease_id: "lease_" + index, task_id: "t" + index, mission_id: "msn_1", worker_id: "w",
    state: "active", expires_at: "2026-12-09T04:00:00.000Z", released_at: null
  }));
  const { query } = fakeQuery(handlers);
  const reader = createOperationalSignalReader({ query, now: quietNow });
  const result = await reader.collect();
  assert.equal(result.leases.signals.truncated, true);
  assert.equal(result.leases.signals.inventoryComplete, false);
  assert.equal(result.leases.rows.length, limit);
});

test("the verdict refuses to be green while the control plane is not affirmatively running", async () => {
  const { query } = fakeQuery(healthyHandlers());
  const reader = createOperationalSignalReader({ query, now: quietNow });
  const result = await reader.collect();
  for (const code of ["paused", "stopped"]) {
    const verdict = operationalVerdict(result, { ok: false, code, state: code });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.state, code);
  }
  const unknown = operationalVerdict(result, { ok: false, code: "control_state_unknown", state: null });
  assert.equal(unknown.state, "unknown");
  assert.equal(unknown.ok, false);
  const unavailable = operationalVerdict(null, { ok: false, code: "control_unavailable", state: null });
  assert.equal(unavailable.state, "unknown");
  assert.equal(unavailable.ok, false);
});

test("the reader cannot write", async () => {
  const handlers = healthyHandlers();
  const { query, calls } = fakeQuery(handlers);
  const reader = createOperationalSignalReader({ query, now: quietNow });
  await reader.collect();
  assert.ok(calls.length > 0);
  for (const call of calls) {
    assert.match(call.sql.trim(), /^SELECT/i, "only SELECT is issued: " + call.sql.slice(0, 60));
  }
});


test("scheduler policy query matches the bounded scheduler's authoritative DDL", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEDULER_STATE_TABLE_SQL);
  db.prepare(
    "INSERT INTO habitat_ax_scheduler_state (id, enabled, interval_ms, consecutive_failures, lock_owner, lock_expires_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).run("global", 1, 60000, 0, null, null, "2026-12-09T02:59:00.000Z");
  const handlers = healthyHandlers();
  const queries = [];
  const query = async (sql, params = []) => {
    queries.push(sql);
    if (sql.includes("FROM habitat_ax_scheduler_state")) {
      return db.prepare(sql).all(...params);
    }
    const key = Object.keys(handlers).find(name => sql.includes(name));
    if (!key) throw new Error("unexpected query: " + sql);
    return handlers[key];
  };
  const reader = createOperationalSignalReader({ query, now: quietNow });
  const result = await reader.collect();
  assert.equal(result.scheduler.state.state, "healthy");
  assert.equal(result.scheduler.signals.enabled, true);
  assert.equal(result.scheduler.signals.consecutiveFailures, 0);
  assert.ok(queries.some(sql => sql.includes("FROM habitat_ax_scheduler_state")));
  assert.ok(queries.every(sql => /^SELECT/i.test(sql.trim())), "reader remains SELECT-only");
  db.close();
});


test("malformed scheduler policy is unknown, never defaulted into a plausible healthy configuration", async () => {
  for (const policy of [
    { enabled: 2, interval_ms: 60000, consecutive_failures: 0, lock_owner: null, lock_expires_at: null },
    { enabled: 1, interval_ms: 0, consecutive_failures: 0, lock_owner: null, lock_expires_at: null },
    { enabled: 1, interval_ms: 60000, consecutive_failures: "not-a-number", lock_owner: null, lock_expires_at: null },
    { enabled: 1, interval_ms: 60000, consecutive_failures: 0, lock_owner: "owner-a", lock_expires_at: null }
  ]) {
    const handlers = healthyHandlers();
    handlers["FROM habitat_ax_scheduler_state"] = [policy];
    const { query } = fakeQuery(handlers);
    const result = await createOperationalSignalReader({ query, now: quietNow }).collect();
    assert.equal(result.scheduler.state.state, "unknown");
    assert.equal(result.scheduler.state.reason, "scheduler_policy_invalid");
    assert.equal(result.scheduler.signals.enabled, null);
    assert.equal(result.scheduler.signals.consecutiveFailures, null);
    assert.equal(operationalVerdict(result, null).ok, false);
  }
});

test("a failed scheduler-policy read cannot be reported as disabled or healthy", async () => {
  const handlers = healthyHandlers();
  handlers["FROM habitat_ax_scheduler_state"] = () => { throw new Error("policy read failed"); };
  const { query } = fakeQuery(handlers);
  const result = await createOperationalSignalReader({ query, now: quietNow }).collect();
  assert.equal(result.scheduler.state.state, "unknown");
  assert.equal(result.scheduler.state.reason, "scheduler_policy_unavailable");
  assert.equal(result.scheduler.signals.enabled, null);
  assert.equal(operationalVerdict(result, null).ok, false);
});
