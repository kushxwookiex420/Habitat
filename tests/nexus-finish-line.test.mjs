import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { classifyFinishLine, parseArgs, scrubDiagnostic } from "../scripts/nexus-finish-line.mjs";

const passingStages = [
  "syntax-and-contracts",
  "full-test-suite",
  "migration-graph",
  "migration-rollback-contract",
  "openapi-contract"
].map(id => ({ id, ok: true }));

test("finish-line parser accepts only the optional read-only live flag", () => {
  assert.deepEqual(parseArgs([]), { ok: true, live: false, unknown: [] });
  assert.deepEqual(parseArgs(["--live"]), { ok: true, live: true, unknown: [] });
  assert.equal(parseArgs(["--apply"]).ok, false);
});

test("source pass never claims live readiness without live proof", () => {
  const result = classifyFinishLine({ stages: passingStages });
  assert.equal(result.source, "PASS");
  assert.equal(result.live, "NOT_RUN");
  assert.equal(result.verdict, "SOURCE_READY_LIVE_PROOF_REQUIRED");
});

test("any failed source stage blocks the finish line", () => {
  const stages = passingStages.map(stage => ({ ...stage }));
  stages[1].ok = false;
  const result = classifyFinishLine({ stages });
  assert.equal(result.source, "FAIL");
  assert.equal(result.verdict, "SOURCE_GATES_FAILED");
  assert.deepEqual(result.failedStages, ["full-test-suite"]);
});

function passingLiveReport() {
  return {
    at: "2027-01-01T00:00:02.000Z",
    expectedCommit: "abc123",
    staging: { reachable: true, commit: "abc123", expectedCommit: "abc123", deploymentMatchesExpected: true },
    capabilities: [{ status: "VERIFIED_STAGING" }, { status: "VERIFIED_STAGING" }],
    summary: { VERIFIED_STAGING: 2, VERIFIED_SIMULATED: 0, BLOCKED: 0, DEGRADED: 0, NOT_IMPLEMENTED: 0 }
  };
}

const LIVE_OK = { id: "live-staging-read-only", ok: true };
const STARTED_AT = "2027-01-01T00:00:00.000Z";

test("live pass requires every capability to be verified on staging", () => {
  const report = passingLiveReport();
  assert.equal(classifyFinishLine({
    stages: passingStages, liveReport: report, liveRequested: true, liveStage: LIVE_OK, startedAt: STARTED_AT
  }).liveVerified, true);
  report.capabilities.push({ status: "BLOCKED" });
  report.summary.VERIFIED_STAGING = 2;
  report.summary.BLOCKED = 1;
  const blocked = classifyFinishLine({
    stages: passingStages, liveReport: report, liveRequested: true, liveStage: LIVE_OK, startedAt: STARTED_AT
  });
  assert.equal(blocked.live, "NOT_READY");
  assert.equal(blocked.verdict, "STAGING_NOT_READY");
});

test("a failed live read cannot pass by reusing an older passing report", () => {
  const result = classifyFinishLine({
    stages: passingStages, liveReport: passingLiveReport(), liveRequested: true,
    liveStage: { id: "live-staging-read-only", ok: false, exitCode: 2 }, startedAt: STARTED_AT
  });
  assert.equal(result.liveVerified, false);
  assert.equal(result.verdict, "STAGING_NOT_READY");
  assert.equal(classifyFinishLine({
    stages: passingStages, liveReport: passingLiveReport(), liveRequested: true
  }).liveVerified, false, "a report without a successful live stage is not proof");
});

test("a stale live report or deployed commit mismatch cannot pass the finish line", () => {
  const stale = passingLiveReport();
  stale.at = "2026-12-31T23:59:59.000Z";
  assert.equal(classifyFinishLine({
    stages: passingStages, liveReport: stale, liveRequested: true, liveStage: LIVE_OK, startedAt: STARTED_AT
  }).liveVerified, false);
  const mismatch = passingLiveReport();
  mismatch.staging.deploymentMatchesExpected = false;
  const result = classifyFinishLine({
    stages: passingStages, liveReport: mismatch, liveRequested: true, liveStage: LIVE_OK, startedAt: STARTED_AT
  });
  assert.equal(result.liveVerified, false);
  assert.equal(result.verdict, "STAGING_NOT_READY");
  const unreachable = passingLiveReport();
  unreachable.staging.reachable = false;
  assert.equal(classifyFinishLine({
    stages: passingStages, liveReport: unreachable, liveRequested: true, liveStage: LIVE_OK, startedAt: STARTED_AT
  }).liveVerified, false);
  const otherCommit = passingLiveReport();
  assert.equal(classifyFinishLine({
    stages: passingStages, liveReport: otherCommit, liveRequested: true, liveStage: LIVE_OK, startedAt: STARTED_AT,
    expectedCommit: "different-commit"
  }).liveVerified, false, "a report for another commit is not proof");
});

test("live acceptance is pinned to the current commit and secrets are scrubbed from diagnostics", () => {
  const source = readFileSync(new URL("../scripts/nexus-finish-line.mjs", import.meta.url), "utf8");
  assert.match(source, /--expected-commit/);
  const secret = "staging-token-value-1234567890";
  const cleaned = scrubDiagnostic("Authorization: Bearer " + secret + " token=" + secret, { HABITAT_AX_COMMAND_TOKEN: secret });
  assert.equal(cleaned.includes(secret), false);
  assert.match(cleaned, /Bearer \[REDACTED\]/);
});

test("script has no deployment, migration, scheduler, recovery or activation command", () => {
  const source = readFileSync(new URL("../scripts/nexus-finish-line.mjs", import.meta.url), "utf8");
  for (const forbidden of [
    "wrangler d1 execute",
    "scripts/staging-migrate.mjs",
    "scripts/nexus-tick.mjs",
    "scripts/nexus-recovery.mjs",
    "scripts/live-mission.mjs"
  ]) assert.equal(source.includes(forbidden), false, forbidden + " must not be invoked");
  assert.match(source, /scripts\/live-staging-acceptance\.mjs/);
});
