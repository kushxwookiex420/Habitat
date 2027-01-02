import test from "node:test";
import assert from "node:assert/strict";
import {
  assessSchedulerHealth,
  resolveHealthConfig,
  checkSchedulerHealth,
  DEFAULT_INTERVAL_MS,
  DEFAULT_MAX_AGE_MS,
  DEFAULT_SUCCESS_MAX_AGE_MS
} from "../scripts/scheduler-health.mjs";

const NOW = Date.parse("2026-12-07T02:00:00Z");
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();
const STAGING = "11111111-1111-4111-8111-111111111111";
const PRODUCTION = "22222222-2222-4222-8222-222222222222";
const VALID_ENV = Object.freeze({
  STAGING_D1_DATABASE_ID: STAGING,
  PRODUCTION_D1_DATABASE_ID: PRODUCTION,
  CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  HABITAT_D1_API_TOKEN: "token-value",
  GITHUB_REPOSITORY: "owner/repo",
  GITHUB_TOKEN: "github-token",
  SCHEDULER_WORKFLOW_FILE: "staging-scheduler-recurring.yml"
});

test("a fresh row and a recent successful tick are healthy", () => {
  const report = assessSchedulerHealth({
    now: NOW,
    schedulerRow: { updated_at: iso(2 * 60 * 1000), revision: 9 },
    lastSuccessAt: iso(5 * 60 * 1000)
  });
  assert.equal(report.ok, true);
  assert.deepEqual(report.reasons, []);
  assert.equal(report.ageMs, 2 * 60 * 1000);
  assert.equal(report.missedTicks, 0);
});

test("a stale scheduler row is reported with missed ticks", () => {
  const report = assessSchedulerHealth({
    now: NOW,
    schedulerRow: { updated_at: iso(25 * 60 * 1000), revision: 3 },
    lastSuccessAt: iso(5 * 60 * 1000)
  });
  assert.equal(report.ok, false);
  assert.deepEqual(report.reasons, ["scheduler_stale"]);
  assert.equal(report.missedTicks, 2);
});

test("a missing or malformed scheduler row fails closed", () => {
  assert.deepEqual(assessSchedulerHealth({ now: NOW, lastSuccessAt: iso(1000) }).reasons, ["scheduler_row_missing"]);
  assert.deepEqual(
    assessSchedulerHealth({ now: NOW, schedulerRow: { updated_at: "not-a-date" }, lastSuccessAt: iso(1000) }).reasons,
    ["scheduler_row_timestamp_invalid"]
  );
});

test("no successful tick, an old success, or unreadable history each fail", () => {
  const base = { now: NOW, schedulerRow: { updated_at: iso(60 * 1000) } };
  assert.deepEqual(assessSchedulerHealth({ ...base, lastSuccessAt: null }).reasons, ["no_successful_tick"]);
  assert.deepEqual(assessSchedulerHealth({ ...base, lastSuccessAt: iso(30 * 60 * 1000) }).reasons, ["tick_workflow_stale"]);
  assert.deepEqual(
    assessSchedulerHealth({ ...base, lastSuccessAt: null, tickHistoryAvailable: false }).reasons,
    ["tick_history_unavailable"]
  );
});

test("thresholds default to 10/15/25 minutes and are reported", () => {
  const report = assessSchedulerHealth({ now: NOW, schedulerRow: { updated_at: iso(0) }, lastSuccessAt: iso(0) });
  assert.deepEqual(report.limits, {
    maxAgeMs: DEFAULT_MAX_AGE_MS,
    successMaxAgeMs: DEFAULT_SUCCESS_MAX_AGE_MS,
    intervalMs: DEFAULT_INTERVAL_MS
  });
});

test("configuration rejects a production target, malformed ids and missing credentials", () => {
  assert.equal(resolveHealthConfig(VALID_ENV).ok, true);

  const same = resolveHealthConfig({ ...VALID_ENV, STAGING_D1_DATABASE_ID: PRODUCTION });
  assert.equal(same.ok, false);
  assert.ok(same.errors.includes("staging_equals_production"));

  const malformed = resolveHealthConfig({ ...VALID_ENV, STAGING_D1_DATABASE_ID: "not-a-uuid" });
  assert.equal(malformed.ok, false);
  assert.ok(malformed.errors.includes("staging_database_id_missing_or_malformed"));

  const noToken = resolveHealthConfig({ ...VALID_ENV, HABITAT_D1_API_TOKEN: "", CLOUDFLARE_API_TOKEN: "" });
  assert.ok(noToken.errors.includes("d1_token_missing"));

  const noRepo = resolveHealthConfig({ ...VALID_ENV, GITHUB_REPOSITORY: "" });
  assert.ok(noRepo.errors.includes("github_repository_missing"));
});

test("the checker reads only the staging database and combines both signals", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes("/d1/database/")) {
      return {
        ok: true,
        json: async () => ({
          success: true,
          result: [{ results: [{ updated_at: iso(60 * 1000), revision: 12 }] }]
        })
      };
    }
    return {
      ok: true,
      json: async () => ({
        workflow_runs: [
          { run_started_at: iso(3 * 60 * 1000), conclusion: "success" },
          { run_started_at: iso(13 * 60 * 1000), conclusion: "success" }
        ]
      })
    };
  };

  const report = await checkSchedulerHealth({ env: VALID_ENV, fetchImpl, now: NOW });
  assert.equal(report.ok, true);
  assert.equal(report.stage, "checked");
  assert.equal(report.lastSuccessAt, iso(3 * 60 * 1000));
  assert.equal(report.databaseIsStaging, true);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes(`/d1/database/${STAGING}/query`));
  assert.equal(calls.some(url => url.includes(PRODUCTION)), false);
});

test("a D1 failure fails closed without printing the token or ids", async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 403,
    json: async () => ({ success: false, errors: [{ code: 7403 }] })
  });
  const report = await checkSchedulerHealth({ env: VALID_ENV, fetchImpl, now: NOW });
  assert.equal(report.ok, false);
  assert.equal(report.stage, "d1");
  assert.deepEqual(report.reasons, ["scheduler_row_unreadable"]);
  const text = JSON.stringify(report);
  assert.equal(text.includes("token-value"), false);
  assert.equal(text.includes(STAGING), false);
});

test("a configuration failure performs no network call", async () => {
  let called = false;
  const report = await checkSchedulerHealth({
    env: { ...VALID_ENV, STAGING_D1_DATABASE_ID: PRODUCTION },
    fetchImpl: async () => { called = true; },
    now: NOW
  });
  assert.equal(report.ok, false);
  assert.equal(report.stage, "config");
  assert.equal(called, false);
});
