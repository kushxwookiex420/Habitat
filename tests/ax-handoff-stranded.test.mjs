import test from "node:test";
import assert from "node:assert/strict";
import { reconcileCommandHandoffs } from "../ax-command-intake.mjs";

// Regression: a delivery that reached `dispatched` without a stored lease used to match neither branch
// of the sweep's WHERE clause, so it was never recovered and the tick still reported success. The sweep
// now selects it once it has not moved for one lease window, and reports it as `stranded`.

function capture() {
  const seen = [];
  const query = async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.includes("UPDATE")) return [];
    return [{ delivery_id: "d-null", github_delivery_id: "gh-null", lease_expires_at: null }];
  };
  return { query, seen };
}

test("a dispatched delivery with no lease is selected once it is stale", async () => {
  const { query, seen } = capture();
  const now = () => "2026-12-06T08:00:00.000Z";
  const engine = { async submit() { return { ok: true, taskId: "t-1" }; } };

  const report = await reconcileCommandHandoffs({ query, engine, now, leaseMs: 60_000 });

  const select = seen.find(entry => entry.sql.includes("FROM habitat_ax_task_deliveries"));
  assert.ok(select, "the sweep issues a selection query");
  assert.match(select.sql, /lease_expires_at IS NULL AND updated_at <= \?/, "a missing lease is recoverable, not invisible");
  assert.match(select.sql, /lease_expires_at IS NOT NULL AND lease_expires_at <= \?/, "an expired lease still recovers");
  // The null-lease cutoff is one lease window before now, so a delivery that is genuinely mid-dispatch
  // is not stolen.
  assert.equal(select.params[2], "2026-12-06T08:00:00.000Z");
  assert.equal(select.params[3], "2026-12-06T07:59:00.000Z");

  assert.equal(report.ok, true);
  assert.equal(report.attempted, 1);
  assert.equal(report.strandedWithoutLease, 1, "the stranded row is counted separately");
  assert.equal(report.results[0].stranded, "lease_missing");
});

test("an expired-lease row is labelled expired, not stranded", async () => {
  const query = async sql => {
    if (sql.includes("UPDATE")) return [];
    return [{ delivery_id: "d-exp", github_delivery_id: "gh-exp", lease_expires_at: "2026-12-06T07:00:00.000Z" }];
  };
  const engine = { async submit() { return { ok: true, taskId: "t-2" }; } };
  const report = await reconcileCommandHandoffs({ query, engine, now: () => "2026-12-06T08:00:00.000Z" });
  assert.equal(report.results[0].stranded, "lease_expired");
  assert.equal(report.strandedWithoutLease, 0);
});

test("no engine means nothing is attempted and the reason is stated", async () => {
  const report = await reconcileCommandHandoffs({ query: async () => [], engine: null });
  assert.equal(report.ok, false);
  assert.equal(report.code, "command_engine_unavailable");
});
