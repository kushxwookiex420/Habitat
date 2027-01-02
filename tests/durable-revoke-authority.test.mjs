import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { buildMissionEnvironment, DEFAULT_OWNER_DEVICE } from "../mission-harness.mjs";

/**
 * AUTH-002: mission revocation is an owner decision at the durable execution boundary.
 *
 * AUTH-001 checked the owner device in the HTTP route only. The engine then accepted a caller-supplied
 * `by` value, so any other caller of the mission service could withdraw a grant with no proof at all.
 * These tests speak to the engine directly, which is the boundary that persists the change.
 */

const ROOT = process.cwd();

const TASKS = [
  {
    id: "t2",
    title: "Deploy release 9.9.9 to staging",
    requires: ["engineering"],
    criteria: [0],
    approvalRequired: true,
    action: "deploy release 9.9.9",
    target: "staging",
    params: { region: "iad" }
  }
];

async function setup({ verifyOwnerDevice, ownerDeviceIds } = {}) {
  const base = await mkdtemp(path.join(os.tmpdir(), "habitat-durable-revoke-"));
  const calls = { executed: 0 };
  const env = await buildMissionEnvironment({
    rootDir: ROOT,
    artifactsDir: path.join(base, "artifacts"),
    dbPath: path.join(base, "db.sqlite"),
    ...(verifyOwnerDevice !== undefined ? { verifyOwnerDevice } : {}),
    ...(ownerDeviceIds !== undefined ? { ownerDeviceIds } : {}),
    executorOverrides: {
      "eng.repo": async () => {
        calls.executed += 1;
        return { result: { status: "completed", evidence: ["spy:ran"], changedFiles: [], tests: { ran: 1, passed: 1, failed: 0 } } };
      }
    }
  });
  const submitted = await env.pipeline.submit({
    objective: "Deploy release 9.9.9 to staging",
    acceptanceCriteria: ["Release prepared"],
    tasks: TASKS,
    idempotencyKey: "durable-revoke-" + Math.random()
  });
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  const missionId = submitted.missionId;
  const ran = await env.pipeline.run(missionId, { maxRounds: 1 });
  assert.equal(ran.status, "approval_required", JSON.stringify(ran));
  return {
    env,
    calls,
    missionId,
    base,
    dbPath: path.join(base, "db.sqlite"),
    close: async () => { env.close?.(); await rm(base, { recursive: true, force: true }); }
  };
}

async function approvalFor(env, missionId) {
  const loaded = await env.missions.get(missionId);
  return (loaded?.record?.approvals || []).find((item) => item.taskId === "t2") || null;
}

test("AUTH-002: a revocation with no owner device is refused and changes nothing", async () => {
  const h = await setup();
  try {
    const refused = await h.env.missions.revoke({ missionId: h.missionId, taskId: "t2", reason: "no proof" });
    assert.equal(refused.ok, false);
    assert.equal(refused.refused, true);
    assert.equal(refused.code, "owner_device_required");
    assert.equal((await approvalFor(h.env, h.missionId)).status, "pending");
  } finally { await h.close(); }
});

test("AUTH-002: a caller-supplied actor cannot stand in for the owner", async () => {
  const h = await setup();
  try {
    const refused = await h.env.missions.revoke({
      missionId: h.missionId, taskId: "t2", by: "owner", reason: "forged actor"
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "owner_device_required");
    assert.equal((await approvalFor(h.env, h.missionId)).status, "pending");
  } finally { await h.close(); }
});

test("AUTH-002: an invalid, unknown, or non-owner device is refused", async () => {
  const h = await setup();
  try {
    const wrongToken = await h.env.missions.revoke({
      missionId: h.missionId, taskId: "t2",
      ownerDevice: { deviceId: DEFAULT_OWNER_DEVICE.deviceId, token: "not-the-device-token" }
    });
    assert.equal(wrongToken.code, "owner_invalid");

    const notOwner = await h.env.missions.revoke({
      missionId: h.missionId, taskId: "t2",
      ownerDevice: { deviceId: "stranger", token: DEFAULT_OWNER_DEVICE.token }
    });
    assert.ok(["owner_invalid", "not_owner"].includes(notOwner.code), notOwner.code);
    assert.equal((await approvalFor(h.env, h.missionId)).status, "pending");
  } finally { await h.close(); }
});

test("AUTH-002: a cryptographically valid device outside the owner allowlist is refused", async () => {
  // This verifier deliberately accepts the stranger's credential. The configured owner list remains
  // the harness default ([owner-1]), so the engine must reach and enforce the not_owner check.
  const h = await setup({
    verifyOwnerDevice: async (deviceId, token) => deviceId === "stranger" && token === "valid-stranger-token"
  });
  try {
    const refused = await h.env.missions.revoke({
      missionId: h.missionId,
      taskId: "t2",
      ownerDevice: { deviceId: "stranger", token: "valid-stranger-token" }
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.refused, true);
    assert.equal(refused.code, "not_owner");
    assert.equal((await approvalFor(h.env, h.missionId)).status, "pending");
    assert.equal(h.calls.executed, 0);
  } finally { await h.close(); }
});

test("AUTH-002: a verified owner device revokes the grant and the actor comes from the device", async () => {
  const h = await setup();
  try {
    const revoked = await h.env.missions.revoke({
      missionId: h.missionId,
      taskId: "t2",
      by: "owner:forged",
      reason: "owner withdrew the release",
      ownerDevice: DEFAULT_OWNER_DEVICE
    });
    assert.equal(revoked.ok, true, JSON.stringify(revoked));
    const approval = await approvalFor(h.env, h.missionId);
    assert.equal(approval.status, "revoked");
    assert.equal(approval.revokedBy, "owner:" + DEFAULT_OWNER_DEVICE.deviceId);

    // The withdrawn grant stays withdrawn: the protected task never executes.
    await h.env.pipeline.run(h.missionId, { maxRounds: 1 });
    assert.equal(h.calls.executed, 0, "a revoked approval released work");
  } finally { await h.close(); }
});

test("AUTH-002: a missing device verifier or owner list fails closed", async () => {
  const noVerifier = await setup({ verifyOwnerDevice: null });
  try {
    const refused = await noVerifier.env.missions.revoke({
      missionId: noVerifier.missionId, taskId: "t2", ownerDevice: DEFAULT_OWNER_DEVICE
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "owner_verification_unavailable");
  } finally { await noVerifier.close(); }

  const noOwners = await setup({ ownerDeviceIds: [] });
  try {
    const refused = await noOwners.env.missions.revoke({
      missionId: noOwners.missionId, taskId: "t2", ownerDevice: DEFAULT_OWNER_DEVICE
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "owner_unconfigured");
  } finally { await noOwners.close(); }
});

// Restart durability of a revoked grant is covered where the store is reopened on purpose:
// tests/mission-approval-gate.test.mjs (expiry across restart) and
// tests/mission-approval-nonces.test.mjs (registry state). This suite owns the boundary decision.
