import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runD1AssuranceChecks } from "../scripts/mission-198-d1-assurance.mjs";
import { runRollbackChecks, missionIntegrityRollbackStatements } from "../scripts/migration-rollback-check.mjs";

// Mission 198 migration 0044 and D1-compatible assurance. This is local isolated SQLite evidence,
// not remote D1 execution; the staging plan remains owner-gated.
test("M198 D1 assurance: 0044 fresh, upgrade, reapply, rollback and export-restore checks pass locally", async () => {
  const report = await runD1AssuranceChecks();
  assert.equal(report.ok, true, JSON.stringify(report.checks.filter((item) => !item.ok), null, 2));
  assert.ok(report.checks.length >= 30, "assurance script executes the full check set");
  assert.equal(report.checks.filter((item) => !item.ok).length, 0);
  assert.ok(report.checks.some((item) => item.name.includes("fresh install") && item.ok));
  assert.ok(report.checks.some((item) => item.name.includes("upgrade preserves existing") && item.ok));
  assert.ok(report.checks.some((item) => item.name.includes("re-applying 0044 preserves exact") && item.ok));
  assert.ok(report.checks.some((item) => item.name.includes("0044 rollback preserves missions") && item.ok));
  assert.ok(report.checks.some((item) => item.name.includes("without export rebuilds approval ids") && item.ok));
  assert.ok(report.checks.some((item) => item.name.includes("export restore recovers exact") && item.ok));
  assert.ok(report.checks.some((item) => item.name.includes("payload digest that does not match canonical payload") && item.ok));
  assert.match(report.summary.exportChecksum, /^[0-9a-f]{64}$/);
  assert.deepEqual(report.summary.rollbackTables, [
    "habitat_ax_mission_approval_ids",
    "habitat_ax_mission_intake_outbox"
  ]);
  assert.match(report.summary.remoteValidation, /NOT EXECUTED/);

  // The 0044 rollback instructions in the migration header must cover every replaced trigger plus
  // the 0044 recovery tables, and must require export before rollback.
  const migration0044 = readFileSync(new URL("../migrations/0044_ax_approval_recovery_event_integrity.sql", import.meta.url), "utf8");
  const header = migration0044.split("CREATE TABLE IF NOT EXISTS")[0];
  for (const statement of missionIntegrityRollbackStatements()) {
    const name = statement.replace(/^DROP\s+(TRIGGER|INDEX|TABLE)\s+IF\s+EXISTS\s+/i, "").replace(/;$/, "");
    assert.ok(header.includes(name), "0044 rollback header names " + name);
  }
  assert.match(header, /BEFORE ANY ROLLBACK.*export both 0044 recovery tables/si);
  assert.match(header, /habitat_ax_mission_approval_ids/);
  assert.match(header, /habitat_ax_mission_intake_outbox/);
  assert.match(header, /payload_digest/);
});

test("M198 rollback report explicitly discloses 0044 recovery table export requirement", async () => {
  const report = await runRollbackChecks();
  assert.equal(report.ok, true, JSON.stringify(report.checks.filter((item) => !item.ok), null, 2));
  assert.equal(report.summary.droppedMissionIntegrityTables, 2);
  assert.match(report.summary.dataLoss, /0044 approval recovery tables/);
  assert.match(report.summary.dataLoss, /habitat_ax_mission_intake_outbox/);
  assert.match(report.summary.dataLoss, /scripts\/mission-198-d1-assurance\.mjs/);
});
