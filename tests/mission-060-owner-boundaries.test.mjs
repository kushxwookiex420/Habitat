import test from "node:test";
import assert from "node:assert/strict";

import { APPROVAL_KINDS } from "../ax-approval-gate.mjs";
import { canExecuteWithoutApproval, riskClassForTask, APPROVAL_REQUIRED_RISK } from "../ax-task-risk.mjs";
import { DEVICE_COMMAND_TYPES, isDeviceCommandApproved, isSensitiveDeviceCommand } from "../device-commands.mjs";
import { PRODUCTION_HOSTS, resolveOrigin } from "../scripts/staging-first-mission.mjs";

/**
 * Mission 060 — the owner-supervision boundary, audited action by action.
 *
 * Each consequential category must fail closed without an explicit owner grant. This test proves the
 * local contracts; it sends nothing and performs no external action.
 */

test("an unknown or consequential adapter never runs without an owner approval", () => {
  for (const adapter of ["deploy.render", "d1.migrate", "provider.activate", "publish.external", "purchase.supplier", "device.tap"]) {
    const task = { id: "t", adapter };
    assert.equal(riskClassForTask(task), "consequential_external", adapter);
    assert.equal(canExecuteWithoutApproval(task).ok, false, adapter);
    assert.equal(canExecuteWithoutApproval(task).code, "approval_required", adapter);
  }
  assert.ok(APPROVAL_REQUIRED_RISK.includes("consequential_external"));
  assert.ok(APPROVAL_REQUIRED_RISK.includes("destructive_irreversible"));
  assert.equal(canExecuteWithoutApproval({ adapter: "repo.inspect" }).ok, true, "read-only inspection stays autonomous");
});

test("a granted approval must be current, matching and unconsumed", () => {
  const task = { id: "t1", adapter: "deploy.render", action: "deploy" };
  const base = { taskId: "t1", action: "deploy", state: "approved" };
  assert.equal(canExecuteWithoutApproval(task, { approvals: [base] }).ok, true);
  assert.equal(canExecuteWithoutApproval(task, { approvals: [{ ...base, state: "consumed" }] }).code, "approval_consumed");
  assert.equal(canExecuteWithoutApproval(task, { approvals: [{ ...base, state: "denied" }] }).code, "approval_rejected");
  assert.equal(canExecuteWithoutApproval(task, { approvals: [{ ...base, state: "expired" }] }).code, "approval_expired");
  assert.equal(canExecuteWithoutApproval(task, { approvals: [{ ...base, taskId: "other" }] }).code, "approval_required");
});

test("every paid, publishing or provider-activation action has an approval kind", () => {
  for (const kind of ["purchase", "subscription", "api_credit", "transfer", "publish", "oauth_connection", "install"]) {
    assert.ok(APPROVAL_KINDS.includes(kind), kind);
  }
});

test("sensitive device actions require the owner's explicit approval", () => {
  const sensitive = DEVICE_COMMAND_TYPES.filter((type) => isSensitiveDeviceCommand(type));
  assert.ok(sensitive.length > 0);
  for (const type of sensitive) {
    assert.equal(isDeviceCommandApproved(type, false), false, type);
    assert.equal(isDeviceCommandApproved(type, undefined), false, type);
    assert.equal(isDeviceCommandApproved(type, true), true, type);
  }
});

test("staging access refuses plaintext and every production host", () => {
  assert.equal(resolveOrigin("http://habitat-staging-e3ie.onrender.com").code, "https_required");
  for (const host of PRODUCTION_HOSTS) {
    assert.equal(resolveOrigin("https://" + host).code, "refuses_production", host);
  }
  assert.equal(resolveOrigin("https://example.com").code, "not_the_staging_host");
  assert.equal(resolveOrigin("https://habitat-staging-e3ie.onrender.com").ok, true);
});