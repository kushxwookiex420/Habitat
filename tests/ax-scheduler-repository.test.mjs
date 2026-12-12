import test from "node:test";
import assert from "node:assert/strict";
import { createD1SchedulerRepository } from "../ax-scheduler-repository.mjs";

test("D1 scheduler failure recording reports a lost revision CAS", async () => {
  const lease = {
    tickId: "tick-owned",
    owner: "test",
    startedAt: "2026-12-07T10:00:00.000Z",
    expiresAt: "2026-12-07T10:01:00.000Z"
  };
  const statements = [];
  const fetchImpl = async (_url, options) => {
    const { sql } = JSON.parse(options.body);
    statements.push(sql);
    let results = [];
    if (sql.startsWith("SELECT record_json")) {
      results = [{ record_json: JSON.stringify({
        lease,
        lastStartAt: lease.startedAt,
        lastSuccessAt: null,
        lastStatus: null,
        lastDetail: null,
        lastTickId: lease.tickId,
        tickCount: 1,
        failures: 0
      }), revision: 7 }];
    }
    // Simulate another writer winning after readRow: the guarded UPDATE returns no rows.
    return new Response(JSON.stringify({ success: true, result: [{ results }] }), { status: 200 });
  };
  const repository = createD1SchedulerRepository({
    accountId: "a".repeat(32),
    databaseId: "b".repeat(8) + "-1111-4111-8111-111111111111",
    apiToken: "test-token",
    fetchImpl
  });
  const result = await repository.fail({
    tickId: "tick-owned",
    error: "simulated scheduler failure",
    nowIso: "2026-12-07T10:00:30.000Z"
  });
  assert.deepEqual(result, { ok: false, code: "lease_lost" });
  assert.match(statements.at(-1), /RETURNING revision/);
  assert.match(statements.at(-1), /lease_expires_at = \?/);
});

test("D1 scheduler failure recording cannot clear another tick's lease", async () => {
  const lease = {
    tickId: "tick-new-owner",
    owner: "new-owner",
    startedAt: "2026-12-07T10:00:00.000Z",
    expiresAt: "2026-12-07T10:01:00.000Z"
  };
  let updateCalls = 0;
  const fetchImpl = async (_url, options) => {
    const { sql } = JSON.parse(options.body);
    if (sql.startsWith("SELECT record_json")) {
      return new Response(JSON.stringify({ success: true, result: [{ results: [{
        record_json: JSON.stringify({ lease, failures: 0 }), revision: 9
      }] }] }), { status: 200 });
    }
    if (sql.startsWith("UPDATE habitat_ax_scheduler")) updateCalls += 1;
    return new Response(JSON.stringify({ success: true, result: [{ results: [] }] }), { status: 200 });
  };
  const repository = createD1SchedulerRepository({
    accountId: "a".repeat(32),
    databaseId: "b".repeat(8) + "-1111-4111-8111-111111111111",
    apiToken: "test-token",
    fetchImpl
  });
  const result = await repository.fail({
    tickId: "tick-old-owner",
    error: "stale failure",
    nowIso: "2026-12-07T10:00:30.000Z"
  });
  assert.deepEqual(result, { ok: false, code: "lease_lost" });
  assert.equal(updateCalls, 0, "a stale owner must not write over the new lease");
});
