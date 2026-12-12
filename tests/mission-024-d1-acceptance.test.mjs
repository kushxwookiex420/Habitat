import test from "node:test";
import assert from "node:assert/strict";

import {
  GATES,
  REQUIRED_TABLES,
  WRITE_TABLES,
  ACCEPTANCE_STEPS,
  approvalPhrase,
  buildPlan,
  evaluateTarget,
  executePlan,
  gateApproval
} from "../scripts/mission-024-d1-acceptance.mjs";

const ENV = Object.freeze({
  CLOUDFLARE_ACCOUNT_ID: "e43f2644d05e76ecbcf537d67480d607",
  HABITAT_D1_DATABASE_ID: "0fdf1ac9-65a3-4e83-8042-f3fa52282068",
  HABITAT_EXPECTED_STAGING_D1_DATABASE_ID: "0fdf1ac9-65a3-4e83-8042-f3fa52282068",
  HABITAT_PRODUCTION_D1_DATABASE_ID: "3a906029-bc64-4e2a-b648-163e34a2d502",
  HABITAT_ENVIRONMENT: "staging"
});

test("a complete staging identity is accepted", () => {
  const target = evaluateTarget(ENV);
  assert.equal(target.ok, true);
  assert.equal(target.code, "staging_target_confirmed");
  assert.equal(target.productionIdDiffers, true);
  assert.equal(target.accountIdSuffix, "d607");
});

test("a production target is refused", () => {
  const target = evaluateTarget({ ...ENV, HABITAT_D1_DATABASE_ID: ENV.HABITAT_PRODUCTION_D1_DATABASE_ID });
  assert.equal(target.ok, false);
  assert.equal(target.code, "staging_target_equals_production");
});

test("a target that is not the declared staging database is refused", () => {
  const target = evaluateTarget({ ...ENV, HABITAT_D1_DATABASE_ID: "11111111-2222-3333-4444-555555555555" });
  assert.equal(target.ok, false);
  assert.equal(target.code, "staging_target_mismatch");
});

test("a missing environment declaration is refused", () => {
  const target = evaluateTarget({ ...ENV, HABITAT_ENVIRONMENT: "" });
  assert.equal(target.ok, false);
  assert.equal(target.code, "environment_not_declared_staging");
});

test("a missing production id is refused, not skipped", () => {
  const target = evaluateTarget({ ...ENV, HABITAT_PRODUCTION_D1_DATABASE_ID: "" });
  assert.equal(target.ok, false);
  assert.equal(target.code, "production_database_missing");
});

test("each gate has an exact approval phrase and one phrase never approves another gate", () => {
  assert.equal(GATES.length, 7);
  for (const gate of GATES) {
    assert.equal(approvalPhrase(gate), "approve-mission-024-gate-" + gate);
    const approved = gateApproval({ HABITAT_ACCEPTANCE_APPROVAL: approvalPhrase(gate) }, gate);
    assert.equal(approved.approved, true);
    const other = gate === "A" ? "B" : "A";
    assert.equal(gateApproval({ HABITAT_ACCEPTANCE_APPROVAL: approvalPhrase(gate) }, other).approved, false);
  }
});

test("a near-miss approval phrase is not accepted", () => {
  for (const value of ["approve-mission-024-gate-a", "approve-mission-024-gate-A ", "APPROVE-MISSION-024-GATE-A", ""]) {
    const result = gateApproval({ HABITAT_ACCEPTANCE_APPROVAL: value }, "A");
    assert.equal(result.approved, false);
  }
});

test("the plan lists no writes and no network calls by the planner", () => {
  const plan = buildPlan({ env: ENV });
  assert.equal(plan.ok, true);
  assert.equal(plan.plannerWrites, 0);
  assert.equal(plan.plannerNetworkCalls, 0);
  assert.equal(plan.steps.length, 7);
});

test("only gate G is blocked, and every gate states a stop condition", () => {
  const plan = buildPlan({ env: ENV });
  assert.deepEqual(plan.blockedGates, ["G"]);
  for (const step of plan.steps) {
    assert.ok(step.stopOn.length > 0, step.gate + " needs a stop condition");
    assert.ok(step.rollback.length > 0, step.gate + " needs a rollback note");
    assert.ok(Object.prototype.hasOwnProperty.call(step, "timeoutSeconds"), step.gate + " needs a timeout");
  }
});

test("every gate names the tables it expects to write, or names none", () => {
  for (const step of ACCEPTANCE_STEPS) {
    assert.ok(Array.isArray(step.writes), step.gate + " needs a write list");
    for (const write of step.writes) {
      assert.ok(WRITE_TABLES.includes(write.table), step.gate + " writes an unexpected table " + write.table);
      assert.ok(String(write.rows || "").length > 0, step.gate + " needs a row estimate for " + write.table);
    }
  }
});

test("the planner cannot execute a write even with an approved environment", () => {
  const result = executePlan({ ...ENV, HABITAT_ACCEPTANCE_APPROVAL: approvalPhrase("A") }, "A");
  assert.equal(result.ok, false);
  assert.equal(result.code, "owner_execution_required");
  assert.equal(result.writes, 0);
});

test("an unknown gate is refused", () => {
  const plan = buildPlan({ env: ENV, gate: "H" });
  assert.equal(plan.ok, false);
  assert.equal(plan.code, "gate_unknown");
});
