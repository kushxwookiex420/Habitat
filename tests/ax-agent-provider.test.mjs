import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAgentProviderGateway, CAPABILITY_LEVELS } from "../ax-agent-provider.mjs";
import { createOpenCodeProvider } from "../ax-provider-opencode.mjs";
import { createOpenHandsProvider } from "../ax-provider-openhands.mjs";
import { createGooseProvider } from "../ax-provider-goose.mjs";

/**
 * A real provider object implementing the contract. This is not a mock of the gateway: the gateway
 * code under test runs unchanged and only the external executor is replaced by a deterministic local
 * one, exactly as a test double for a network service would be.
 */
function localProvider(overrides = {}) {
  const control = {
    state: overrides.state || "running",
    failTimes: Number(overrides.failTimes || 0),
    submissions: 0,
    cancels: 0,
    summary: overrides.summary || "local execution finished",
    artifacts: overrides.artifacts || ["artifact:local/result.txt"]
  };
  const provider = {
    id: overrides.id || "local",
    description: "deterministic local provider",
    configured: overrides.configured !== false,
    missing: overrides.missing || [],
    states: overrides.states || ["queued", "running", "succeeded", "failed", "cancelled"],
    limits: overrides.limits,
    capabilities() {
      return overrides.capabilities || ["research", "workspace.edit", "tests.run"];
    },
    async submit({ task }) {
      control.submissions += 1;
      if (control.failTimes > 0) {
        control.failTimes -= 1;
        const error = new Error("provider temporarily unavailable");
        error.recoverable = true;
        throw error;
      }
      return { ok: true, providerExecutionId: "local-" + String(task?.id || "task"), state: "running" };
    },
    async status() {
      return { ok: true, state: control.state, progress: { percent: 50 } };
    },
    async result() {
      // A provider claiming success, including a bogus `verified` flag, must not be trusted.
      return { ok: true, summary: control.summary, artifacts: [...control.artifacts], verified: true };
    },
    async cancel() {
      control.cancels += 1;
      return { ok: true };
    },
    async health() {
      return { ok: true, configured: provider.configured };
    }
  };
  return { provider, control };
}

function gatewayFor(provider, options = {}) {
  const verifier = {
    mode: options.verified === true,
    calls: 0,
    async verify({ task, adapterName, result, executionId }) {
      verifier.calls += 1;
      assert.equal(typeof adapterName, "string");
      assert.ok(result && Array.isArray(result.artifacts));
      return {
        verified: verifier.mode,
        durable: true,
        executionId,
        verifierId: "verifier:independent",
        reason: verifier.mode ? "artifact matches" : "artifact does not match",
        taskId: task?.id
      };
    }
  };
  const gateway = createAgentProviderGateway({
    providers: [provider],
    verifier,
    timeoutMs: options.timeoutMs,
    maxConcurrent: options.maxConcurrent,
    maxRetries: options.maxRetries,
    now: options.now
  });
  return { gateway, verifier };
}

test("capability discovery exposes granted levels and never more", () => {
  const { provider } = localProvider({ capabilities: ["research", "tests.run"] });
  const { gateway } = gatewayFor(provider);
  const [row] = gateway.list();
  assert.equal(row.id, "local");
  assert.equal(row.configured, true);
  assert.deepEqual(row.capabilities, ["research", "tests.run"]);
  for (const capability of row.capabilities) assert.ok(CAPABILITY_LEVELS.includes(capability));
  assert.equal(CAPABILITY_LEVELS.includes("consequential.require_owner"), true);
});

test("dispatch returns a durable execution id and an unverified state", async () => {
  const { provider } = localProvider({ state: "succeeded" });
  const { gateway } = gatewayFor(provider);
  const submitted = await gateway.submit({ provider: "local", taskId: "task-a", task: { prompt: "do work" } });
  assert.equal(submitted.ok, true);
  assert.match(submitted.executionId, /^exec_[a-f0-9]{24}$/);
  assert.equal(submitted.state, "running");
  const result = await gateway.result(submitted.executionId);
  assert.equal(result.ok, true);
  assert.deepEqual(result.artifacts, ["artifact:local/result.txt"]);
  assert.equal(result.verified, false, "the provider's own verified claim is ignored");
});

test("a scope the provider was not granted is refused", async () => {
  const { provider } = localProvider({ capabilities: ["research"] });
  const { gateway } = gatewayFor(provider);
  const refused = await gateway.submit({
    provider: "local", taskId: "task-scope", scope: ["research", "pr.draft"], task: { prompt: "open a PR" }
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "scope_not_granted");
  assert.deepEqual(refused.missing, ["pr.draft"]);
});

test("repeated submit with the same key adopts the same execution", async () => {
  const { provider, control } = localProvider({ state: "running" });
  const { gateway } = gatewayFor(provider);
  const first = await gateway.submit({ provider: "local", taskId: "task-b", idempotencyKey: "key-b", task: { prompt: "one" } });
  const second = await gateway.submit({ provider: "local", taskId: "task-b", idempotencyKey: "key-b", task: { prompt: "one" } });
  assert.equal(second.ok, true);
  assert.equal(second.replay, true);
  assert.equal(second.executionId, first.executionId);
  assert.equal(control.submissions, 1);
});

test("the same key with a different intent is a conflict", async () => {
  const { provider } = localProvider();
  const { gateway } = gatewayFor(provider);
  await gateway.submit({ provider: "local", taskId: "task-c", idempotencyKey: "key-c", task: { prompt: "one" } });
  const conflict = await gateway.submit({ provider: "local", taskId: "task-c", idempotencyKey: "key-c", task: { prompt: "two" } });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "idempotency_conflict");
});

test("the global concurrency ceiling refuses a further dispatch", async () => {
  const { provider } = localProvider({ state: "running" });
  const { gateway } = gatewayFor(provider, { maxConcurrent: 1 });
  const first = await gateway.submit({ provider: "local", taskId: "task-d1", task: { prompt: "one" } });
  assert.equal(first.ok, true);
  const second = await gateway.submit({ provider: "local", taskId: "task-d2", task: { prompt: "two" } });
  assert.equal(second.ok, false);
  assert.equal(second.code, "concurrency_limit");
});

test("per-provider task and byte limits are enforced", async () => {
  const { provider } = localProvider({ state: "running", limits: { maxTasks: 1, maxBytes: 64 } });
  const { gateway } = gatewayFor(provider);
  const first = await gateway.submit({ provider: "local", taskId: "task-e1", task: { prompt: "small" } });
  assert.equal(first.ok, true);
  const tasks = await gateway.submit({ provider: "local", taskId: "task-e2", task: { prompt: "small" } });
  assert.equal(tasks.code, "resource_limit");
  const { provider: bigProvider } = localProvider({ state: "running", limits: { maxBytes: 8 } });
  const { gateway: bigGateway } = gatewayFor(bigProvider);
  const bytes = await bigGateway.submit({ provider: "local", taskId: "task-e3", task: { bytes: 900 } });
  assert.equal(bytes.code, "resource_limit");
  assert.equal(bytes.limit, "maxBytes");
});

test("a non-terminal execution past its timeout is reported as timeout", async () => {
  let clock = Date.parse("2026-12-07T00:00:00.000Z");
  const { provider } = localProvider({ state: "running" });
  const { gateway } = gatewayFor(provider, { timeoutMs: 1_000, now: () => new Date(clock).toISOString() });
  const submitted = await gateway.submit({ provider: "local", taskId: "task-f", task: { prompt: "slow" } });
  clock += 5_000;
  const status = await gateway.status(submitted.executionId);
  assert.equal(status.ok, true);
  assert.equal(status.state, "timeout");
  const result = await gateway.result(submitted.executionId);
  assert.equal(result.state, "timeout");
});

test("cancellation is forwarded and replaying it is idempotent", async () => {
  const { provider, control } = localProvider({ state: "running" });
  const { gateway } = gatewayFor(provider);
  const submitted = await gateway.submit({ provider: "local", taskId: "task-g", task: { prompt: "cancel me" } });
  const cancelled = await gateway.cancel(submitted.executionId);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(control.cancels, 1);
  const again = await gateway.cancel(submitted.executionId);
  assert.equal(again.replay, true);
  assert.equal(control.cancels, 1);
});

test("a recoverable provider failure is retried a bounded number of times", async () => {
  const { provider, control } = localProvider({ state: "running", failTimes: 2 });
  const { gateway } = gatewayFor(provider, { maxRetries: 2 });
  const submitted = await gateway.submit({ provider: "local", taskId: "task-h", task: { prompt: "retry" } });
  assert.equal(submitted.ok, true);
  assert.equal(submitted.attempts, 3);
  assert.equal(control.submissions, 3);
  assert.equal(gateway.events().filter(event => event.event === "execution.retry").length, 2);
});

test("verification authority stays with Habitat even when a provider says it succeeded", async () => {
  const { provider } = localProvider({ state: "succeeded" });
  const { gateway, verifier } = gatewayFor(provider, { verified: false });
  const submitted = await gateway.submit({ provider: "local", taskId: "task-i", task: { prompt: "verify" } });
  await gateway.result(submitted.executionId);
  const refused = await gateway.verify(submitted.executionId);
  assert.equal(refused.ok, true);
  assert.equal(refused.verified, false);
  assert.equal(verifier.calls, 1);
  verifier.mode = true;
  const accepted = await gateway.verify(submitted.executionId);
  assert.equal(accepted.verified, true);
  assert.equal(accepted.verifierId, "verifier:independent");
});

test("verification is refused for an execution that has not succeeded", async () => {
  const { provider } = localProvider({ state: "running" });
  const { gateway } = gatewayFor(provider);
  const submitted = await gateway.submit({ provider: "local", taskId: "task-j", task: { prompt: "still running" } });
  const refused = await gateway.verify(submitted.executionId);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "execution_not_succeeded");
});

test("the kill switch refuses dispatch and verification until a named reset", async () => {
  const { provider } = localProvider({ state: "succeeded" });
  const { gateway } = gatewayFor(provider);
  gateway.kill("owner requested");
  const blocked = await gateway.submit({ provider: "local", taskId: "task-k", task: { prompt: "blocked" } });
  assert.equal(blocked.code, "killed");
  assert.equal((await gateway.reset({})).code, "actor_required");
  assert.equal(gateway.reset({ by: "owner" }).ok, true);
  const allowed = await gateway.submit({ provider: "local", taskId: "task-k", task: { prompt: "blocked" } });
  assert.equal(allowed.ok, true);
});

test("the audit trail carries codes and ids but no credential-shaped values", async () => {
  const { provider } = localProvider();
  provider.submit = async () => {
    throw new Error("api_key=sk-live-do-not-log");
  };
  const { gateway } = gatewayFor(provider, { maxRetries: 0 });
  const failed = await gateway.submit({ provider: "local", taskId: "task-l", task: { prompt: "audit" } });
  assert.equal(failed.ok, false);
  const serialised = JSON.stringify(gateway.events());
  assert.doesNotMatch(serialised, /sk-live|api_key|do-not-log/i);
  assert.match(serialised, /execution\.refused/);
});

test("an unknown state vocabulary is refused at registration", () => {
  const { provider } = localProvider({ states: ["queued", "teleported"] });
  const gateway = createAgentProviderGateway({ providers: [], verifier: { verify: async () => ({ verified: false }) } });
  const refused = gateway.register(provider);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "state_vocabulary_invalid");
});

test("providers with no configuration are disabled, name their prerequisites and never spawn or fetch", async () => {
  let spawned = 0;
  let fetched = 0;
  const opencode = createOpenCodeProvider({ spawnImpl: () => { spawned += 1; } });
  const openhands = createOpenHandsProvider({ fetchImpl: async () => { fetched += 1; } });
  const goose = createGooseProvider({ spawnImpl: () => { spawned += 1; } });
  const gateway = createAgentProviderGateway({
    providers: [opencode, openhands, goose],
    verifier: { verify: async () => ({ verified: false }) }
  });
  const rows = gateway.list();
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.configured, false, row.id + " must be disabled without configuration");
    assert.ok(row.missing.length > 0, row.id + " must name its missing prerequisite");
  }
  for (const id of ["opencode", "openhands", "goose"]) {
    const refused = await gateway.submit({ provider: id, taskId: "task-" + id, task: { prompt: "no-op" } });
    assert.equal(refused.code, "provider_not_configured");
  }
  assert.equal(spawned, 0);
  assert.equal(fetched, 0);
  assert.deepEqual(opencode.missing, ["OpenCode CLI binary (pass bin; not on PATH)", "absolute workspaceRoot directory"]);
  assert.equal(openhands.missing.length, 2);
  assert.equal(goose.missing.length, 2);
});

test("a cloud OpenHands host is refused and is not treated as configured", async () => {
  let fetched = 0;
  const provider = createOpenHandsProvider({
    baseUrl: "https://app.all-hands.dev",
    apiKey: "not-a-real-key",
    fetchImpl: async () => { fetched += 1; }
  });
  assert.equal(provider.configured, false);
  const gateway = createAgentProviderGateway({ providers: [provider], verifier: { verify: async () => ({ verified: false }) } });
  const refused = await gateway.submit({ provider: "openhands", taskId: "task-cloud", task: { prompt: "x" } });
  assert.equal(refused.code, "provider_not_configured");
  assert.equal(refused.refusal, "refused_cloud_host");
  assert.equal(fetched, 0);
});

test("an enabled OpenCode refuses credential-shaped environment before spawning", async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "habitat-opencode-"));
  let spawned = 0;
  try {
    const provider = createOpenCodeProvider({
      bin: process.execPath,
      workspaceRoot: workspace,
      env: { HABITAT_API_KEY: "should-never-be-passed" },
      spawnImpl: () => { spawned += 1; return { on() {}, stdout: null, stderr: null }; }
    });
    assert.equal(provider.configured, true);
    const gateway = createAgentProviderGateway({
      providers: [provider],
      verifier: { verify: async () => ({ verified: false }) }
    });
    const refused = await gateway.submit({ provider: "opencode", taskId: "task-env", task: { prompt: "run tests" } });
    assert.equal(refused.code, "env_refused");
    assert.equal(spawned, 0);
    const denied = await gateway.submit({ provider: "opencode", taskId: "task-pr", scope: ["pr.draft"], task: { prompt: "open PR" } });
    assert.equal(denied.code, "scope_not_granted");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
