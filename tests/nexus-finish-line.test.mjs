import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { classifyFinishLine, parseArgs } from "../scripts/nexus-finish-line.mjs";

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

test("live pass requires every capability to be verified on staging", () => {
  const report = {
    capabilities: [{ status: "VERIFIED_STAGING" }, { status: "VERIFIED_STAGING" }],
    summary: { VERIFIED_STAGING: 2, VERIFIED_SIMULATED: 0, BLOCKED: 0, DEGRADED: 0, NOT_IMPLEMENTED: 0 }
  };
  assert.equal(classifyFinishLine({ stages: passingStages, liveReport: report, liveRequested: true }).liveVerified, true);
  report.capabilities.push({ status: "BLOCKED" });
  report.summary.VERIFIED_STAGING = 2;
  report.summary.BLOCKED = 1;
  const blocked = classifyFinishLine({ stages: passingStages, liveReport: report, liveRequested: true });
  assert.equal(blocked.live, "NOT_READY");
  assert.equal(blocked.verdict, "STAGING_NOT_READY");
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
