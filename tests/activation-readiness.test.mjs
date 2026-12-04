import test from "node:test";
import assert from "node:assert/strict";
import {
  describeFlag,
  describeNexusActivation,
  summarizeProviderReadiness
} from "../activation-readiness.mjs";
import { buildSystemStatus, formatSystemStatus } from "../system-status.mjs";

/**
 * These tests pin the two honesty rules this module exists for:
 *   - presence is not activation, and a mistyped gate must not look green;
 *   - "no credential", "rejected credential" and "missing model" are three different states.
 */

const D1 = {
  CLOUDFLARE_ACCOUNT_ID: "account-id",
  HABITAT_D1_DATABASE_ID: "database-id",
  HABITAT_D1_API_TOKEN: "d1-token-value"
};

test("only the exact value \"true\" enables a gate, at any case and with padding", () => {
  assert.equal(describeFlag({ NEXUS_RUNTIME_ENABLED: "true" }, "NEXUS_RUNTIME_ENABLED").enabled, true);
  assert.equal(describeFlag({ NEXUS_RUNTIME_ENABLED: "TRUE" }, "NEXUS_RUNTIME_ENABLED").enabled, true);
  assert.equal(describeFlag({ NEXUS_RUNTIME_ENABLED: " true " }, "NEXUS_RUNTIME_ENABLED").enabled, true);
  for (const value of ["1", "yes", "on", "false", "enabled", "0"]) {
    assert.equal(describeFlag({ NEXUS_RUNTIME_ENABLED: value }, "NEXUS_RUNTIME_ENABLED").enabled, false, value);
  }
});

test("a gate set to something other than \"true\" is reported as set_but_not_true, not as enabled", () => {
  const flag = describeFlag({ NEXUS_RUNTIME_ENABLED: "1" }, "NEXUS_RUNTIME_ENABLED");
  assert.equal(flag.configured, true);
  assert.equal(flag.enabled, false);
  assert.equal(flag.state, "set_but_not_true");
  assert.match(flag.detail, /other than "true"/);
});

test("a gate value is never echoed, so a credential pasted into a flag cannot leak", () => {
  const pasted = "sk-or-v1-somebody-pasted-a-key-here";
  const flag = describeFlag({ NEXUS_RUNTIME_ENABLED: pasted }, "NEXUS_RUNTIME_ENABLED");
  assert.equal(flag.value, "other");
  assert.equal(JSON.stringify(flag).includes(pasted), false);
});

test("NEXUS_FREE_ONLY defaults to enforced, so an unset variable is not a missing gate", () => {
  const freeOnly = describeFlag({}, "NEXUS_FREE_ONLY", { defaultOn: true });
  assert.equal(freeOnly.configured, false);
  assert.equal(freeOnly.enabled, true);
  assert.equal(freeOnly.state, "enforced_by_default");
  assert.equal(describeFlag({ NEXUS_FREE_ONLY: "false" }, "NEXUS_FREE_ONLY", { defaultOn: true }).enabled, false);
});

test("a provider with no credential names the exact variable to set", () => {
  const readiness = summarizeProviderReadiness({ env: {} });
  const openrouter = readiness.providers.find(entry => entry.provider === "openrouter");
  assert.equal(openrouter.state, "missing_credentials");
  assert.equal(openrouter.keyEnv, "OPENROUTER_API_KEY");
  assert.equal(readiness.state, "unconfigured");
  assert.match(readiness.nextAction, /OPENROUTER_API_KEY/);
  assert.equal(readiness.inferenceVerified, false);
});

test("an accepted credential is unverified until a real probe confirms it", () => {
  const readiness = summarizeProviderReadiness({ env: { OPENROUTER_API_KEY: "present" } });
  const openrouter = readiness.providers.find(entry => entry.provider === "openrouter");
  assert.equal(openrouter.state, "credentials_present_unverified");
  assert.equal(openrouter.configured, true);
  assert.equal(readiness.inferenceVerified, false);
});

test("a rejected credential is provider_error, not a missing credential", () => {
  const readiness = summarizeProviderReadiness({
    env: { OPENROUTER_API_KEY: "present" },
    probe: { provider: "openrouter", ok: false, status: 401, modelRequested: "openrouter/free", modelListed: null }
  });
  const openrouter = readiness.providers.find(entry => entry.provider === "openrouter");
  assert.equal(openrouter.state, "provider_error");
  assert.equal(openrouter.providerStatus, 401);
  assert.equal(readiness.state, "degraded");
  assert.match(readiness.nextAction, /valid key/);
});

test("a working credential pointed at a missing model is model_unavailable, not ready", () => {
  const readiness = summarizeProviderReadiness({
    env: { OPENROUTER_API_KEY: "present" },
    probe: { provider: "openrouter", ok: true, status: 200, modelRequested: "openrouter/free", modelListed: false }
  });
  const openrouter = readiness.providers.find(entry => entry.provider === "openrouter");
  assert.equal(openrouter.state, "model_unavailable");
  assert.equal(readiness.inferenceVerified, false);
  assert.match(openrouter.nextAction, /AX_OPENROUTER_MODEL/);
});

test("a probe that authenticates and lists the model is the only ready state", () => {
  const readiness = summarizeProviderReadiness({
    env: { OPENROUTER_API_KEY: "present" },
    probe: { provider: "openrouter", ok: true, status: 200, modelRequested: "openrouter/free", modelListed: true }
  });
  const openrouter = readiness.providers.find(entry => entry.provider === "openrouter");
  assert.equal(openrouter.state, "ready");
  assert.equal(readiness.inferenceVerified, true);
  assert.equal(readiness.freeRoute, true);
  assert.equal(readiness.state, "configured");
});

test("a paid provider with a credential stays blocked until the paid flag is true", () => {
  const readiness = summarizeProviderReadiness({ env: { CEREBRAS_API_KEY: "present" } });
  const cerebras = readiness.providers.find(entry => entry.provider === "cerebras");
  assert.equal(cerebras.configured, true);
  assert.equal(cerebras.state, "blocked_by_policy");
  assert.deepEqual(readiness.blockedByPolicy, ["cerebras"]);
});

test("the executor is reported blocked by its flag alone when everything else is ready", () => {
  const activation = describeNexusActivation({ env: D1, storage: { taskRepositoryReady: true } });
  assert.equal(activation.enabled, false);
  assert.equal(activation.state, "disabled");
  assert.equal(activation.safeToEnable, false);
  assert.deepEqual(activation.blockers, ["NEXUS_RUNTIME_ENABLED"]);
  assert.match(activation.nextAction, /NEXUS_RUNTIME_ENABLED="true"/);
});

test("a free-only default does not count as a blocked gate", () => {
  const activation = describeNexusActivation({ env: { ...D1, NEXUS_RUNTIME_ENABLED: "true" }, storage: { taskRepositoryReady: true } });
  assert.equal(activation.freeOnly, true);
  assert.equal(activation.safeToEnable, true);
  assert.deepEqual(activation.blockers, []);
  assert.equal(activation.state, "enabled_not_started");
});

test("missing storage and a missing command store are separate blockers", () => {
  const activation = describeNexusActivation({ env: { NEXUS_RUNTIME_ENABLED: "true" }, storage: { taskRepositoryReady: false } });
  const gates = Object.fromEntries(activation.gates.map(gate => [gate.gate, gate]));
  assert.equal(gates.command_store.satisfied, false);
  assert.equal(gates.task_storage.satisfied, false);
  assert.equal(activation.safeToEnable, false);
  assert.equal(activation.blockers.length, 2);
});

test("the safety invariants are reported as code properties, not as settings", () => {
  const activation = describeNexusActivation({ env: D1, storage: { taskRepositoryReady: true } });
  assert.equal(activation.safetyInvariants.every(entry => entry.enforced === true), true);
  const names = activation.safetyInvariants.map(entry => entry.invariant);
  assert.deepEqual(names, ["owner_approval", "side_effecting_adapters", "bypass_flag"]);
});

test("system status separates a present gate from an effective one and says so in the report", () => {
  const env = { ...D1, NEXUS_RUNTIME_ENABLED: "false", HABITAT_AX_BRIDGE_TOKEN: "set" };
  const status = buildSystemStatus({
    env,
    now: Date.parse("2026-12-04T18:00:00.000Z"),
    registry: new Map(),
    tasks: [],
    deviceBridge: { durable: true, nexus: { configured: false, reason: "disabled_by_config" } },
    storage: { taskRepositoryReady: true, contentJobRepositoryReady: true, dispatchLeaseReady: true },
    providers: { openrouter: false },
    execution: { configured: false, reason: "disabled_by_config" }
  });
  const entry = status.requiredConfiguration.keys.find(key => key.key === "NEXUS_RUNTIME_ENABLED");
  assert.equal(entry.configured, true, "presence keeps its original meaning");
  assert.equal(status.requiredConfiguration.allEnabled, false);
  assert.equal(status.requiredConfiguration.notEnabled.includes("NEXUS_RUNTIME_ENABLED"), true);
  // NEXUS_FREE_ONLY is unset, and that default is already safe, so it must not be listed as off.
  assert.equal(status.requiredConfiguration.notEnabled.includes("NEXUS_FREE_ONLY"), false);
  const report = formatSystemStatus(status);
  assert.match(report, /Present but not enabled: NEXUS_RUNTIME_ENABLED/);
  assert.match(report, /NEXUS activation: DISABLED/);
});

test("system status reports provider readiness without copying any credential", () => {
  const secret = "sk-or-v1-should-never-appear";
  const status = buildSystemStatus({
    env: { OPENROUTER_API_KEY: secret },
    now: Date.parse("2026-12-04T18:00:00.000Z"),
    storage: { taskRepositoryReady: true },
    providers: { openrouter: true },
    providerProbe: { provider: "openrouter", ok: true, status: 200, modelRequested: "openrouter/free", modelListed: true }
  });
  assert.equal(status.components.providers.readiness.inferenceVerified, true);
  assert.equal(JSON.stringify(status).includes(secret), false);
  assert.match(formatSystemStatus(status), /Provider readiness: CONFIGURED/);
});

test("a real inference makes its provider ready instead of merely configured", () => {
  const readiness = summarizeProviderReadiness({
    env: { GEMINI_API_KEY: "present" },
    observedInference: { provider: "gemini", model: "gemini-3.5-flash-lite", ok: true }
  });
  const gemini = readiness.providers.find(entry => entry.provider === "gemini");
  assert.equal(gemini.state, "ready");
  assert.equal(gemini.servedModel, "gemini-3.5-flash-lite");
  assert.equal(readiness.inferenceVerified, true);
  assert.equal(readiness.activeProvider, "gemini");
  assert.match(readiness.nextAction, /no configuration change is needed/);
});

test("the operator action names the active provider, not a missing preferred one", () => {
  const readiness = summarizeProviderReadiness({ env: { GEMINI_API_KEY: "present" } });
  assert.equal(readiness.activeProvider, "gemini");
  assert.equal(readiness.inferenceVerified, false);
  assert.match(readiness.nextAction, /verify gemini/);
  assert.doesNotMatch(readiness.nextAction, /OPENROUTER_API_KEY/);
});

test("a failed inference is never reported as a verified one", () => {
  const readiness = summarizeProviderReadiness({
    env: { GEMINI_API_KEY: "present" },
    observedInference: { provider: "gemini", model: "gemini-2.5-flash", ok: false }
  });
  assert.equal(readiness.inferenceVerified, false);
  assert.equal(readiness.providers.find(entry => entry.provider === "gemini").state, "credentials_present_unverified");
});

test("NEXUS readiness carries a verified inference from a real call", () => {
  const activation = describeNexusActivation({
    env: { ...D1, NEXUS_RUNTIME_ENABLED: "true", GEMINI_API_KEY: "present" },
    storage: { taskRepositoryReady: true },
    observedInference: { provider: "gemini", model: "gemini-3.5-flash-lite", ok: true }
  });
  assert.equal(activation.modelProvider.provider, "gemini");
  assert.equal(activation.modelProvider.inferenceVerified, true);
});

test("the owner approval path is reported separately from the safety gates", () => {
  const activation = describeNexusActivation({
    env: { ...D1, NEXUS_RUNTIME_ENABLED: "true" },
    storage: { taskRepositoryReady: true }
  });
  assert.equal(activation.ownerApprovalPath.configured, false);
  assert.match(activation.ownerApprovalPath.nextAction, /HABITAT_OWNER_DEVICE_IDS/);
  assert.match(activation.ownerApprovalPath.detail, /needs_approval/);
  // The fail-closed gate answer is untouched: an owner device does not satisfy the executor flag.
  assert.equal(activation.safeToEnable, true);
  assert.deepEqual(activation.blockers, []);

  const withOwner = describeNexusActivation({
    env: { ...D1, NEXUS_RUNTIME_ENABLED: "true", HABITAT_OWNER_DEVICE_IDS: "android-b01dcf50, owner-2" },
    storage: { taskRepositoryReady: true }
  });
  assert.equal(withOwner.ownerApprovalPath.configured, true);
  assert.equal(withOwner.ownerApprovalPath.count, 2);
  assert.doesNotMatch(withOwner.nextAction, /undecidable/);

  // While the flag is the only uncrossed gate, the action names both the flag and the approval gap.
  const flagOnly = describeNexusActivation({ env: D1, storage: { taskRepositoryReady: true } });
  assert.deepEqual(flagOnly.blockers, ["NEXUS_RUNTIME_ENABLED"]);
  assert.equal(flagOnly.safeToEnable, false);
  assert.equal(flagOnly.ownerApprovalPath.configured, false);
  assert.match(flagOnly.nextAction, /NEXUS_RUNTIME_ENABLED="true"/);
  assert.match(flagOnly.nextAction, /undecidable/);
});
