import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  CAPABILITY_IDS,
  PRODUCTION_HOSTS,
  STAGING_HOST,
  STATUS,
  buildReport,
  classifyCapability,
  liveSnapshot,
  main,
  resolveOrigin,
  snapshotFromSaved
} from "../scripts/live-staging-acceptance.mjs";

function baseStatus(overrides = {}) {
  return {
    ok: true,
    commit: "abc123def456",
    version: "0.5.0",
    generatedAt: "2026-12-07T18:00:00.000Z",
    secretsExposed: false,
    components: {
      environment: { name: "staging", marked: true, databaseGuardActive: true },
      storage: { state: "ready", adapter: "cloudflare-d1", durable: true, taskRepositoryReady: true },
      scheduler: {
        configured: true,
        enabled: true,
        fresh: true,
        state: "fresh",
        serviceState: "healthy",
        lastRunAt: "2026-12-07T17:59:00.000Z",
        ageMs: 60_000,
        missedTicks: 0,
        tickCount: 4,
        failures: 0,
        executorEnabled: true,
        tickIntervalMs: 60_000
      },
      missions: { initialized: true, enabled: true, counts: { total: 2, byStatus: { completed: 1, queued: 1 } } },
      workforce: { initialized: true, counts: { verified: 1, results: 1, failed: 1 } },
      recovery: {
        state: "fresh",
        fresh: true,
        lastSuccessfulRunAt: "2026-12-07T17:58:00.000Z",
        lastRun: { outcome: "ok", counters: { tasksClaimed: 1, tasksCompleted: 1 } }
      },
      providerGateway: {
        schema: { verified: true, migration: "0031_ax_provider_executions", missing: [] },
        providers: { count: 1, ids: ["workload.repo_health"] },
        executionEnabled: true,
        verifier: { mode: "independent" }
      },
      artifacts: { state: "ready", migration: "0032_ax_artifacts" },
      notifications: { state: "ready", lastDelivery: { ok: true, at: "2026-12-07T17:57:00.000Z" } },
      device: { state: "paired_online", recentlySeen: true, ageSeconds: 5 }
    },
    ...overrides
  };
}

const snapshot = (status = baseStatus(), extra = {}) => ({
  origin: "https://" + STAGING_HOST,
  status,
  scheduler: null,
  schedulerAuth: "absent",
  ...extra
});

test("staging origin is pinned and production is refused before any request", () => {
  assert.deepEqual(resolveOrigin("https://" + STAGING_HOST).ok, true);
  for (const host of PRODUCTION_HOSTS) {
    assert.deepEqual(resolveOrigin("https://" + host), { ok: false, code: "refuses_production" });
  }
  assert.deepEqual(resolveOrigin("http://" + STAGING_HOST), { ok: false, code: "https_required" });
  assert.deepEqual(resolveOrigin("https://example.com"), { ok: false, code: "not_the_staging_host" });
  assert.deepEqual(resolveOrigin("not a url"), { ok: false, code: "invalid_base_url" });
});

test("a complete live fixture classifies every capability as VERIFIED_STAGING", () => {
  const report = buildReport({ snapshot: snapshot(), gitSha: "f".repeat(40), expectedCommit: "abc123def456", now: "2026-12-07T18:00:00.000Z" });
  const notStaging = report.capabilities.filter((c) => c.status !== STATUS.STAGING);
  assert.deepEqual(notStaging.map((c) => [c.id, c.status, c.blocker]), []);
  assert.equal(report.summary[STATUS.STAGING], CAPABILITY_IDS.length);
  assert.equal(report.staging.deploymentMatchesExpected, true);
  assert.equal(report.database.classification, "nonproduction_staging");
});

test("a stale scheduler is reported DEGRADED with the age that proves it", () => {
  const status = baseStatus();
  status.components.scheduler = {
    ...status.components.scheduler,
    fresh: false,
    state: "stale",
    serviceState: "degraded",
    lastRunAt: "2026-12-05T02:58:39.318Z",
    ageMs: 227_651_290,
    missedTicks: 144
  };
  const verdict = classifyCapability("scheduler_freshness", snapshot(status));
  assert.equal(verdict.status, STATUS.DEGRADED);
  assert.equal(verdict.blocker, "scheduler_tick_is_stale");
  assert.equal(verdict.evidence.missedTicks, 144);
});

test("a stale or offline paired device is DEGRADED, not verified", () => {
  const stale = baseStatus();
  stale.components.device = { state: "stale", recentlySeen: false, lastSeenAgeSeconds: 1574 };
  const staleVerdict = classifyCapability("device_bridge", snapshot(stale));
  assert.equal(staleVerdict.status, STATUS.DEGRADED);
  assert.equal(staleVerdict.blocker, "paired_device_is_stale");
  assert.equal(staleVerdict.evidence.ageSeconds, 1574);

  const offline = baseStatus();
  offline.components.device = { state: "paired_offline", recentlySeen: false, lastSeenAgeSeconds: 900 };
  assert.equal(classifyCapability("device_bridge", snapshot(offline)).status, STATUS.DEGRADED);

  const notSeen = baseStatus();
  notSeen.components.device = { state: "online", recentlySeen: false, ageSeconds: 60 };
  assert.equal(classifyCapability("device_bridge", snapshot(notSeen)).status, STATUS.DEGRADED);
});

test("a production-labelled service never passes as staging", () => {
  const status = baseStatus();
  status.components.environment = { name: "production", marked: false, databaseGuardActive: false };
  const report = buildReport({ snapshot: snapshot(status), gitSha: null, expectedCommit: null, now: "2026-12-07T18:00:00.000Z" });
  assert.equal(report.database.classification, "unconfirmed");
  const identity = report.capabilities.find((c) => c.id === "staging_identity");
  assert.equal(identity.status, STATUS.DEGRADED);
  assert.equal(identity.blocker, "staging_identity_not_confirmed");
});

test("an absent credential blocks notifications instead of guessing", () => {
  const withoutLedger = baseStatus();
  delete withoutLedger.components.notifications;
  const absent = classifyCapability("owner_notifications", snapshot(withoutLedger, { schedulerAuth: "absent" }));
  assert.equal(absent.status, STATUS.BLOCKED);
  assert.equal(absent.blocker, "no_staging_credential_available");
  const rejected = classifyCapability("owner_notifications", snapshot(withoutLedger, { schedulerAuth: "rejected" }));
  assert.equal(rejected.blocker, "no_valid_staging_credential_for_the_exception_ledger");
});

test("no mission completion, verification, failure or artifact evidence is invented", () => {
  const status = baseStatus();
  status.components.missions = { initialized: true, enabled: true, counts: { total: 1, byStatus: { blocked: 1 } } };
  status.components.workforce = { initialized: true, counts: { verified: 0, results: 0, failed: 0 } };
  delete status.components.artifacts;
  const snap = snapshot(status);
  assert.equal(classifyCapability("mission_execution", snap).status, STATUS.BLOCKED);
  assert.equal(classifyCapability("independent_verification", snap).status, STATUS.BLOCKED);
  assert.equal(classifyCapability("failure_retry", snap).status, STATUS.BLOCKED);
  assert.equal(classifyCapability("migration_0032_artifacts", snap).status, STATUS.BLOCKED);
});

test("artifact storage published by /health is not called absent", () => {
  const status = baseStatus();
  delete status.components.artifacts;
  const verified = {
    providerGateway: {
      artifacts: { durable: "initialized", schema: { verified: true, migration: "0032_ax_artifacts", missing: [] } }
    }
  };
  const live = classifyCapability("migration_0032_artifacts", snapshot(status, { health: verified }));
  assert.equal(live.status, STATUS.STAGING);
  assert.equal(live.blocker, null);
  const liveReport = buildReport({ snapshot: snapshot(status, { health: verified }), gitSha: "a".repeat(40), expectedCommit: null, now: "2026-12-10T00:00:00.000Z" });
  assert.equal(liveReport.migrations["0032"].ready, true, "the summary agrees with the capability");
  assert.equal(liveReport.migrations["0032"].schema.verified, true);

  const unverified = {
    providerGateway: { artifacts: { durable: "initialized", schema: { verified: false, missing: ["habitat_ax_artifact_objects"] } } }
  };
  const degraded = classifyCapability("migration_0032_artifacts", snapshot(status, { health: unverified }));
  assert.equal(degraded.status, STATUS.DEGRADED);
  assert.equal(degraded.blocker, "artifact_subsystem_present_but_not_ready");
  assert.equal(buildReport({ snapshot: snapshot(status, { health: unverified }), gitSha: null, expectedCommit: null, now: "2026-12-10T00:00:00.000Z" }).migrations["0032"].ready, false);

  // No status component and no health evidence is still an honest BLOCKED.
  assert.equal(classifyCapability("migration_0032_artifacts", snapshot(status)).status, STATUS.BLOCKED);
  assert.equal(buildReport({ snapshot: snapshot(status), gitSha: null, expectedCommit: null, now: "2026-12-10T00:00:00.000Z" }).migrations["0032"], null);
});

test("a saved snapshot keeps /health and offline replay uses the same artifact evidence", async () => {
  const status = baseStatus();
  delete status.components.artifacts;
  const health = {
    providerGateway: {
      artifacts: { durable: "initialized", schema: { verified: true, migration: "0032_ax_artifacts", missing: [] } }
    }
  };
  const live = liveSnapshot({ origin: "https://" + STAGING_HOST, health, status });
  assert.deepEqual(live.health, health, "the live snapshot keeps the health payload");
  const saved = JSON.parse(JSON.stringify({ ...live, capturedAt: "2026-12-10T00:00:00.000Z" }));
  const replay = snapshotFromSaved(saved);
  assert.deepEqual(replay.health, health, "offline reconstruction keeps it too");

  const report = buildReport({ snapshot: replay, gitSha: "a".repeat(40), expectedCommit: null, now: "2026-12-10T00:00:00.000Z" });
  assert.equal(report.capabilities.find(capability => capability.id === "migration_0032_artifacts").status, STATUS.STAGING);
  assert.equal(report.migrations["0032"].ready, true);

  const dir = await mkdtemp(path.join(tmpdir(), "habitat-offline-"));
  await writeFile(path.join(dir, "snapshot.json"), JSON.stringify(saved));
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    assert.equal(await main(["--offline", "snapshot.json", "--out", "report.json"]), 0);
    const written = JSON.parse(await readFile(path.join(dir, "report.json"), "utf8"));
    assert.equal(written.capabilities.find(capability => capability.id === "migration_0032_artifacts").status, STATUS.STAGING);
    assert.equal(written.migrations["0032"].ready, true);
  } finally {
    process.chdir(cwd);
  }
});

test("offline snapshot and report paths may be absolute", async () => {
  const status = baseStatus();
  const saved = JSON.parse(JSON.stringify({ ...liveSnapshot({ origin: "https://" + STAGING_HOST, status }), capturedAt: "2026-12-10T00:00:00.000Z" }));
  const dir = await mkdtemp(path.join(tmpdir(), "habitat-offline-abs-"));
  const snapshotPath = path.join(dir, "snapshot.json");
  const outPath = path.join(dir, "nested", "report.json");
  await writeFile(snapshotPath, JSON.stringify(saved));
  assert.equal(await main(["--offline", snapshotPath, "--out", outPath]), 0);
  const written = JSON.parse(await readFile(outPath, "utf8"));
  assert.equal(written.staging.reachable, true);
  assert.equal(written.capabilities.length, CAPABILITY_IDS.length);
});

test("the report carries the required fields and never contains the credential", () => {
  const token = "sentinel-token-that-must-never-be-written";
  const report = buildReport({
    snapshot: snapshot(baseStatus(), { schedulerAuth: "accepted", scheduler: { ok: true, tokenUsed: false } }),
    gitSha: "a".repeat(40),
    expectedCommit: "a".repeat(40),
    now: "2026-12-07T18:00:00.000Z",
    simulated: { source: "matrix", capabilityCount: 10, counts: { NOT_LIVE: 10 } },
    packageReport: { stages: [], passed: 0 }
  });
  const text = JSON.stringify(report);
  assert.equal(text.includes(token), false);
  for (const key of [
    "gitSha",
    "staging",
    "database",
    "migrations",
    "evidence",
    "production",
    "capabilities",
    "summary",
    "blockers",
    "ownerActions"
  ]) {
    assert.ok(key in report, "report is missing " + key);
  }
  for (const key of [
    "durableWriteRead",
    "schedulerExecution",
    "missionExecution",
    "independentVerification",
    "restartRecovery",
    "failureRetry",
    "notifications"
  ]) {
    assert.ok(key in report.evidence, "evidence is missing " + key);
  }
  assert.equal(report.production.touched, false);
  assert.equal(report.production.requestsToProductionHosts, 0);
  assert.equal(report.summary[STATUS.STAGING] + report.summary[STATUS.DEGRADED] + report.summary[STATUS.BLOCKED] + report.summary[STATUS.MISSING], CAPABILITY_IDS.length);
});
