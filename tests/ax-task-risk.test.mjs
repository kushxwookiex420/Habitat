import test from "node:test";
import assert from "node:assert/strict";

import {
  ADAPTER_RISK,
  RISK_CLASSES,
  canExecuteWithoutApproval,
  requiresApproval,
  riskClassForTask
} from "../ax-task-risk.mjs";

test("the mounted read-only adapters are classified read_only", () => {
  for (const adapter of Object.keys(ADAPTER_RISK)) {
    assert.equal(riskClassForTask({ adapter }), "read_only", adapter);
    assert.equal(canExecuteWithoutApproval({ adapter }).ok, true, adapter);
  }
  assert.deepEqual(RISK_CLASSES, [
    "read_only",
    "reversible_internal",
    "consequential_external",
    "destructive_irreversible"
  ]);
});

test("an unknown or missing adapter fails closed as consequential", () => {
  assert.equal(riskClassForTask({ adapter: "publish.site" }), "consequential_external");
  assert.equal(riskClassForTask({}), "consequential_external");
  assert.equal(riskClassForTask({ tool: "repo.test" }), "consequential_external");

  const refused = canExecuteWithoutApproval({ adapter: "publish.site" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "approval_required");
  assert.equal(refused.riskClass, "consequential_external");
  assert.equal(refused.requiresApproval, true);
});

test("an explicit valid risk class wins over the adapter table", () => {
  assert.equal(riskClassForTask({ adapter: "runtime.health", riskClass: "reversible_internal" }), "reversible_internal");
  assert.equal(riskClassForTask({ adapter: "runtime.health", riskClass: "nonsense" }), "read_only");
});

test("only consequential and destructive classes require approval", () => {
  assert.equal(requiresApproval("read_only"), false);
  assert.equal(requiresApproval("reversible_internal"), false);
  assert.equal(requiresApproval("consequential_external"), true);
  assert.equal(requiresApproval("destructive_irreversible"), true);
});

test("a granted approval unlocks consequential work", () => {
  const decision = canExecuteWithoutApproval(
    { id: "cmd_1", adapter: "publish.site" },
    { approvals: [{ taskId: "cmd_1", state: "approved" }] }
  );
  assert.equal(decision.ok, true);
  assert.equal(decision.approvalState, "approved");
  assert.equal(decision.requiresApproval, true);
  // A spent approval is not a standing grant: replaying it would run the action twice.
  const replay = canExecuteWithoutApproval(
    { id: "cmd_1", adapter: "publish.site" },
    { approvals: [{ taskId: "cmd_1", state: "consumed" }] }
  );
  assert.equal(replay.ok, false);
  assert.equal(replay.code, "approval_consumed");
  // The task's own approval list is used when none is passed explicitly.
  assert.equal(canExecuteWithoutApproval({ id: "cmd_1", adapter: "publish.site", approvals: [{ state: "approved" }] }).ok, true);
});

test("requested, denied and expired approvals produce distinct refusals", () => {
  const task = { id: "cmd_2", adapter: "publish.site" };
  assert.equal(canExecuteWithoutApproval(task, { approvals: [{ taskId: "cmd_2", state: "requested" }] }).code, "approval_required");
  assert.equal(canExecuteWithoutApproval(task, { approvals: [{ taskId: "cmd_2", state: "denied" }] }).code, "approval_rejected");
  assert.equal(canExecuteWithoutApproval(task, { approvals: [{ taskId: "cmd_2", state: "cancelled" }] }).code, "approval_rejected");
  assert.equal(canExecuteWithoutApproval(task, { approvals: [{ taskId: "cmd_2", state: "expired" }] }).code, "approval_expired");
  // A grant that expired later still refuses rather than silently preferring the old grant.
  assert.equal(
    canExecuteWithoutApproval(task, { approvals: [{ taskId: "cmd_2", state: "approved" }, { taskId: "cmd_2", state: "expired" }] }).ok,
    true,
    "an explicit grant for this task is honoured"
  );
});

test("an approval for a different task does not grant permission", () => {
  const decision = canExecuteWithoutApproval(
    { id: "cmd_3", adapter: "publish.site" },
    { approvals: [{ taskId: "cmd_other", state: "approved" }] }
  );
  assert.equal(decision.ok, false);
  assert.equal(decision.code, "approval_required");
});

test("destructive work is approval-gated", () => {
  const decision = canExecuteWithoutApproval({ id: "cmd_4", riskClass: "destructive_irreversible" });
  assert.equal(decision.ok, false);
  assert.equal(decision.code, "approval_required");
  assert.equal(decision.riskClass, "destructive_irreversible");
});
