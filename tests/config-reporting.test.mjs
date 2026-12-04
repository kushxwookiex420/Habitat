import test from "node:test";
import assert from "node:assert/strict";
import { buildSystemStatus, describeConfigurationEntry, REQUIRED_CONFIGURATION } from "../system-status.mjs";
import { describeNexusActivation } from "../activation-readiness.mjs";
import { registerUniversalCommandRoutes } from "../command-routes.mjs";

// The staging deployment sets HABITAT_OWNER_DEVICE_IDS while the readiness checklist only knew the
// singular name, so a working deployment reported "HABITAT_OWNER_DEVICE_ID missing" next to
// "ownerDeviceConfigured: true". These tests pin the corrected contract: one state per key, and every
// reader agreeing about the same environment.

const OWNER = "android-b01dcf50-4053-41af-ac89-ebfc1260cb70";

function d1Env(overrides = {}) {
  return {
    HABITAT_ENVIRONMENT: "staging",
    CLOUDFLARE_ACCOUNT_ID: "account-id",
    HABITAT_D1_DATABASE_ID: "database-id",
    HABITAT_D1_API_TOKEN: "d1-token-value",
    HABITAT_AX_BRIDGE_TOKEN: "bridge-token-value",
    ...overrides
  };
}

function statusFor(env) {
  return buildSystemStatus({
    env,
    now: Date.parse("2026-12-04T22:00:00.000Z"),
    storage: { taskRepositoryReady: true },
    deviceBridge: { axTokenConfigured: true, durable: true, perDeviceTokens: true }
  });
}

function entryFor(status, key) {
  return status.requiredConfiguration.keys.find(entry => entry.key === key);
}

test("an owner id supplied through the documented alias is configured, not missing", () => {
  const status = statusFor(d1Env({ HABITAT_OWNER_DEVICE_IDS: OWNER }));

  const owner = entryFor(status, "HABITAT_OWNER_DEVICE_ID");
  assert.equal(owner.configured, true);
  assert.equal(owner.state, "configured_via_alias");
  assert.equal(owner.via, "HABITAT_OWNER_DEVICE_IDS");
  assert.deepEqual(owner.aliases, ["HABITAT_OWNER_DEVICE_IDS"]);
  assert.equal(status.requiredConfiguration.missing.includes("HABITAT_OWNER_DEVICE_ID"), false);

  // The two readers that previously disagreed now agree, and the count proves "exactly one".
  assert.equal(status.components.authentication.ownerDeviceConfigured, true);
  assert.equal(status.components.authentication.ownerDeviceCount, 1);
  assert.equal(status.requiredConfiguration.nexus.ownerApprovalPath.configured, true);
  assert.equal(status.requiredConfiguration.nexus.ownerApprovalPath.count, 1);
});

test("the singular owner id still reports as plainly configured", () => {
  const status = statusFor(d1Env({ HABITAT_OWNER_DEVICE_ID: OWNER }));
  const owner = entryFor(status, "HABITAT_OWNER_DEVICE_ID");
  assert.equal(owner.state, "configured");
  assert.equal(owner.via, "HABITAT_OWNER_DEVICE_ID");
  assert.equal(status.components.authentication.ownerDeviceCount, 1);
});

test("both spellings with whitespace and duplicates still count one owner", () => {
  const status = statusFor(d1Env({
    HABITAT_OWNER_DEVICE_ID: " " + OWNER + " ",
    HABITAT_OWNER_DEVICE_IDS: OWNER + ", ," + OWNER
  }));
  assert.equal(status.components.authentication.ownerDeviceCount, 1);
  assert.equal(status.requiredConfiguration.nexus.ownerApprovalPath.count, 1);
});

test("a defaulted flag is reported as in force, not as a missing setting", () => {
  const status = statusFor(d1Env({ HABITAT_OWNER_DEVICE_IDS: OWNER }));
  const freeOnly = entryFor(status, "NEXUS_FREE_ONLY");
  assert.equal(freeOnly.configured, false, "nothing is set");
  assert.equal(freeOnly.state, "defaulted");
  assert.equal(status.requiredConfiguration.missing.includes("NEXUS_FREE_ONLY"), false);

  const gate = status.requiredConfiguration.nexus.gates.find(item => item.gate === "free_only");
  assert.equal(gate.satisfied, true);
  assert.equal(status.requiredConfiguration.nexus.freeOnly, true);
});

test("a genuinely absent key is still missing, and the executor flag stays visible", () => {
  const status = statusFor(d1Env({ HABITAT_OWNER_DEVICE_IDS: OWNER }));
  assert.ok(status.requiredConfiguration.missing.includes("NEXUS_RUNTIME_ENABLED"));
  assert.equal(entryFor(status, "NEXUS_RUNTIME_ENABLED").state, "missing");
  assert.equal(status.requiredConfiguration.allPresent, false);
  assert.deepEqual(
    status.requiredConfiguration.nexus.blockers,
    ["NEXUS_RUNTIME_ENABLED"],
    "the owner device does not satisfy the executor gate"
  );
});

test("the configuration summary accounts for every key exactly once", () => {
  const status = statusFor(d1Env({ HABITAT_OWNER_DEVICE_IDS: OWNER }));
  const { summary, keys, missing } = status.requiredConfiguration;
  assert.equal(summary.total, REQUIRED_CONFIGURATION.length);
  assert.equal(keys.length, summary.total);
  assert.equal(summary.configured + summary.configuredViaAlias + summary.defaulted + summary.missing, summary.total);
  assert.equal(summary.missing, missing.length);
});

test("every readiness reader agrees when only the alias is set", () => {
  const env = d1Env({ HABITAT_OWNER_DEVICE_IDS: OWNER });
  const activation = describeNexusActivation({
    env,
    storage: { taskRepositoryReady: true }
  });
  const status = statusFor(env);
  assert.equal(activation.ownerApprovalPath.configured, status.requiredConfiguration.nexus.ownerApprovalPath.configured);
  assert.equal(activation.ownerApprovalPath.count, status.requiredConfiguration.nexus.ownerApprovalPath.count);
  assert.equal(activation.nextAction.includes("HABITAT_OWNER_DEVICE_IDS is set"), false);
});

test("the command routes accept the alias as the owner allowlist", async () => {
  const routes = new Map();
  const app = {
    get(path, ...handlers) { routes.set("GET " + path, handlers); },
    post(path, ...handlers) { routes.set("POST " + path, handlers); }
  };
  const rows = new Map();
  const repository = {
    async initialize() {},
    async create(task) { rows.set(task.id, structuredClone(task)); return structuredClone(task); },
    async get(id) { return rows.get(id) ? structuredClone(rows.get(id)) : null; },
    async update(id, task) { rows.set(id, structuredClone(task)); return structuredClone(task); },
    async list() { return [...rows.values()].map(task => structuredClone(task)); }
  };
  const at = "2026-12-04T22:00:00.000Z";
  rows.set("cmd_alias", {
    id: "cmd_alias", objective: "alias owner", status: "needs_approval",
    createdAt: at, updatedAt: at, attempts: 0,
    approvals: [{ state: "requested", reason: "check", requestedAt: at, requestedBy: "ax" }],
    statusHistory: []
  });

  registerUniversalCommandRoutes(app, {
    env: { HABITAT_AX_BRIDGE_TOKEN: "bridge", HABITAT_OWNER_DEVICE_IDS: OWNER },
    repository,
    registry: {
      get(name) { return { name, roles: ["ax"], availability: { state: "available", detail: "local" } }; },
      approvalRequiredFor() { return { required: true, known: true }; },
      summary() { return { ok: true, count: 0, tools: [] }; }
    },
    verifyDevice: async (token, deviceId) => token === "device-token" && deviceId === OWNER
  });

  const res = {
    statusCode: 200, body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
  for (const handler of routes.get("POST /ax/command/tasks/:id/approve")) {
    let advanced = false;
    await handler({
      headers: {
        authorization: "Bearer bridge",
        "x-owner-device-id": OWNER,
        "x-owner-device-token": "device-token"
      },
      params: { id: "cmd_alias" },
      body: {}
    }, res, () => { advanced = true; });
    if (!advanced) break;
  }
  assert.equal(res.statusCode, 200, "the alias must authorize the owner decision");
  assert.equal(res.body.task.status, "working");
  assert.equal(rows.get("cmd_alias").approvals[0].decidedBy, "owner:" + OWNER);
});

test("the status payload never carries configured values", () => {
  const status = statusFor(d1Env({
    HABITAT_OWNER_DEVICE_IDS: OWNER,
    OPENROUTER_API_KEY: "sk-or-v1-should-never-appear",
    HABITAT_D1_API_TOKEN: "d1-secret-should-never-appear"
  }));
  const text = JSON.stringify(status);
  for (const secret of ["sk-or-v1-should-never-appear", "d1-secret-should-never-appear", "bridge-token-value", OWNER]) {
    assert.equal(text.includes(secret), false, "leaked: " + secret.slice(0, 12) + "…");
  }
  assert.equal(status.secretsExposed, false);
});

test("describeConfigurationEntry is total: every entry lands in exactly one state", () => {
  for (const entry of REQUIRED_CONFIGURATION) {
    const described = describeConfigurationEntry({}, entry);
    assert.ok(["configured", "configured_via_alias", "defaulted", "missing"].includes(described.state), entry.key);
  }
  const owner = REQUIRED_CONFIGURATION.find(entry => entry.key === "HABITAT_OWNER_DEVICE_ID");
  assert.equal(describeConfigurationEntry({}, owner).state, "missing");
  assert.equal(describeConfigurationEntry({ HABITAT_OWNER_DEVICE_IDS: " x " }, owner).state, "configured_via_alias");
});
