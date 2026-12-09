import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createUniversalCommandEngine, SUBMIT_ADAPTER_NAMES } from "../universal-command-engine.mjs";
import { createAgentProviderGateway } from "../ax-agent-provider.mjs";
import { AGENT_PROVIDER_ADAPTER, createProviderCommandAdapter } from "../ax-provider-command-adapter.mjs";
import { createTaskVerifier } from "../ax-task-verifier.mjs";
import { createMissionGraphRuntime } from "../ax-mission-graph-runtime.mjs";
import { objectiveDigest } from "../ax-mission-graph.mjs";

const QUIET = { warn() {}, error() {}, info() {}, log() {} };

function memoryRepository() {
  const tasks = new Map();
  return {
    tasks,
    async create(task) { tasks.set(task.id, task); },
    async get(id) { return tasks.get(id) || null; },
    async update(id, task) { tasks.set(id, task); return task; },
    async transition() { return null; },
    async list() { return [...tasks.values()]; }
  };
}

function fixtureProvider({
  id = "fixture.agent",
  configured = true,
  capabilities = ["research", "branch.create", "workspace.edit", "tests.run"],
  state = "succeeded",
  summary = "fixture produced the requested report",
  artifacts = ["notes/fixture.txt"],
  missing = []
} = {}) {
  const executions = new Map();
  const calls = { submit: 0, status: 0, result: 0, cancel: 0 };
  return {
    calls,
    id, configured, missing,
    description: "in-process fixture provider",
    states: ["queued", "running", "succeeded", "failed", "cancelled"],
    limits: { maxTasks: 4 },
    capabilities: () => [...capabilities],
    async submit({ task }) {
      calls.submit += 1;
      const executionId = "fx_" + calls.submit;
      executions.set(executionId, { state, task });
      return { ok: true, providerExecutionId: executionId, state };
    },
    async status(executionId) {
      calls.status += 1;
      const execution = executions.get(executionId);
      return execution ? { ok: true, state: execution.state } : { ok: false, code: "execution_not_found" };
    },
    async result(executionId) {
      calls.result += 1;
      const execution = executions.get(executionId);
      return execution
        ? { ok: true, summary, artifacts: [...artifacts] }
        : { ok: false, code: "execution_not_found" };
    },
    async cancel(executionId) {
      calls.cancel += 1;
      const execution = executions.get(executionId);
      if (execution) execution.state = "cancelled";
      return { ok: true };
    },
    async health() { return { ok: configured, configured, missing }; }
  };
}

async function harness({ provider = fixtureProvider(), timeoutMs = 60_000 } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "habitat-provider-cmd-"));
  const artifactsDir = path.join(dir, "artifacts");
  await mkdir(artifactsDir, { recursive: true });
  const verifier = createTaskVerifier({ artifactsDir, rootDir: path.resolve(".") });
  const gateway = createAgentProviderGateway({
    providers: [provider], verifier, timeoutMs, maxConcurrent: 2, maxRetries: 0, audit: []
  });
  const adapter = createProviderCommandAdapter({ gateway, artifactsDir, pollMs: 5, maxWaitMs: 1_000, log: QUIET });
  return { dir, artifactsDir, verifier, gateway, adapter, provider };
}

const taskRecord = (input, overrides = {}) => ({
  id: "cmd_provider_test",
  objective: "Summarise the provider acceptance report safely",
  attempts: 0,
  input,
  ...overrides
});

test("the engine allowlist admits agent.provider and keeps the read-only names", () => {
  assert.ok(SUBMIT_ADAPTER_NAMES.includes(AGENT_PROVIDER_ADAPTER));
  for (const legacy of ["repo.inspect", "task.inspect", "runtime.health", "contained.artifact"]) {
    assert.ok(SUBMIT_ADAPTER_NAMES.includes(legacy), legacy + " must stay allowed");
  }
  assert.ok(!SUBMIT_ADAPTER_NAMES.includes("shell.exec"));
});

test("the engine validates agent.provider input and refuses an unknown field", async () => {
  const repository = memoryRepository();
  const engine = createUniversalCommandEngine({ repository, registry: { get: () => null, list: () => [] } });
  const base = { objective: "Run an approved provider task", role: "ax", adapter: AGENT_PROVIDER_ADAPTER };
  const accepted = await engine.submit({ ...base, input: { provider: "fixture.agent", prompt: "Inspect the report", scope: ["research"] } });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.task.adapter, AGENT_PROVIDER_ADAPTER);
  assert.equal(accepted.task.input.provider, "fixture.agent");

  const unknownField = await engine.submit({ ...base, input: { provider: "fixture.agent", prompt: "Inspect", command: "rm -rf" } });
  assert.equal(unknownField.ok, false);
  assert.equal(unknownField.code, "invalid_input");

  const shortPrompt = await engine.submit({ ...base, input: { provider: "fixture.agent", prompt: "x" } });
  assert.equal(shortPrompt.ok, false);
  assert.equal(shortPrompt.code, "invalid_input");

  const badScope = await engine.submit({ ...base, input: { provider: "fixture.agent", prompt: "Inspect", scope: "research" } });
  assert.equal(badScope.ok, false);

  const unknownAdapter = await engine.submit({ ...base, adapter: "shell.exec", input: { prompt: "Inspect" } });
  assert.equal(unknownAdapter.code, "adapter_not_allowed");
});

test("a provider result is written through the contained artifact capability and independently verifies", async () => {
  const h = await harness();
  try {
    const task = taskRecord({ provider: "fixture.agent", prompt: "Write the report", scope: ["research", "workspace.edit"] });
    const result = await h.adapter[AGENT_PROVIDER_ADAPTER](task, { timeoutMs: 5_000 });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.match(result.summary, /Provider fixture\.agent/);
    assert.ok(result.evidence.some(entry => entry.startsWith("artifact:cmd_provider_test/")));

    const record = JSON.parse(await readFile(path.join(h.artifactsDir, task.id, "provider-result.json"), "utf8"));
    assert.equal(record.provider, "fixture.agent");
    assert.equal(record.taskId, task.id);
    assert.match(record.executionId, /^exec_[a-f0-9]{24}$/);
    assert.equal(record.providerExecutionId, "fx_1");

    const verdict = await h.verifier.verify({
      task: { id: task.id, objective: task.objective },
      adapterName: AGENT_PROVIDER_ADAPTER,
      result
    });
    assert.equal(verdict.verified, true, JSON.stringify(verdict));
    assert.equal(verdict.verifierId, "verifier:independent");
    assert.equal(verdict.capability, "output");
  } finally {
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("tampering with the recorded bytes fails independent verification even though the provider succeeded", async () => {
  const h = await harness();
  try {
    const task = taskRecord({ provider: "fixture.agent", prompt: "Write the report" });
    const result = await h.adapter[AGENT_PROVIDER_ADAPTER](task, { timeoutMs: 5_000 });
    assert.equal(result.ok, true);
    await writeFile(path.join(h.artifactsDir, task.id, "provider-result.json"), "{\"forged\":true}\n", "utf8");
    const verdict = await h.verifier.verify({ task: { id: task.id, objective: task.objective }, adapterName: AGENT_PROVIDER_ADAPTER, result });
    assert.equal(verdict.verified, false);
    assert.ok(verdict.checks.some(entry => entry.name.startsWith("artifact.sha256:") && entry.ok === false));
  } finally {
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("artifact symlinks that resolve outside the task artifact root are refused", async () => {
  const h = await harness();
  try {
    const task = taskRecord({ provider: "fixture.agent", prompt: "Write the report" });
    const result = await h.adapter[AGENT_PROVIDER_ADAPTER](task, { timeoutMs: 5_000 });
    assert.equal(result.ok, true);
    const artifactPath = path.join(h.artifactsDir, task.id, "provider-result.json");
    const outsidePath = path.join(h.dir, "outside-provider-result.json");
    await writeFile(outsidePath, await readFile(artifactPath));
    await rm(artifactPath);
    await symlink(outsidePath, artifactPath);
    const verdict = await h.verifier.verify({ task, adapterName: AGENT_PROVIDER_ADAPTER, result });
    assert.equal(verdict.verified, false);
    assert.ok(verdict.checks.some(entry => entry.name.startsWith("artifact.exists:") && entry.ok === false && /symlink|outside_root/.test(entry.detail)));
  } finally {
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("a scope the provider was not granted is refused before any output is written", async () => {
  const h = await harness({ provider: fixtureProvider({ capabilities: ["research"] }) });
  try {
    const task = taskRecord({ provider: "fixture.agent", prompt: "Edit the workspace", scope: ["workspace.edit"] });
    const result = await h.adapter[AGENT_PROVIDER_ADAPTER](task, { timeoutMs: 5_000 });
    assert.equal(result.ok, false);
    assert.match(result.error, /scope_not_granted/);
    assert.equal(h.provider.calls.submit, 0, "a denied scope must not reach the provider");
    await assert.rejects(readFile(path.join(h.artifactsDir, task.id, "provider-result.json")));
  } finally {
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("an unconfigured provider fails closed and names its prerequisite", async () => {
  const h = await harness({ provider: fixtureProvider({ configured: false, missing: ["OpenCode CLI binary"] }) });
  try {
    const result = await h.adapter[AGENT_PROVIDER_ADAPTER](taskRecord({ provider: "fixture.agent", prompt: "Do work" }), { timeoutMs: 5_000 });
    assert.equal(result.ok, false);
    assert.match(result.error, /provider_not_configured/);
    assert.match(result.error, /OpenCode CLI binary/);
    assert.equal(h.provider.calls.submit, 0);
  } finally {
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("a hung provider is cancelled at the deadline and the task fails", async () => {
  const h = await harness({ provider: fixtureProvider({ state: "running" }) });
  try {
    const result = await h.adapter[AGENT_PROVIDER_ADAPTER](taskRecord({ provider: "fixture.agent", prompt: "Hang" }), { timeoutMs: 1_000 });
    assert.equal(result.ok, false);
    assert.match(result.error, /timed out/);
    assert.equal(h.provider.calls.cancel, 1);
    assert.equal(h.gateway.executions()[0].state, "cancelled");
  } finally {
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("an aborted task cancels an in-flight provider execution", async () => {
  const h = await harness({ provider: fixtureProvider({ state: "running" }) });
  try {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 25);
    const result = await h.adapter[AGENT_PROVIDER_ADAPTER](
      taskRecord({ provider: "fixture.agent", prompt: "Cancel me" }),
      { timeoutMs: 5_000, signal: controller.signal }
    );
    assert.equal(result.ok, false);
    assert.match(result.error, /cancelled/);
    assert.equal(h.provider.calls.cancel, 1);
    assert.equal(h.gateway.executions()[0].state, "cancelled");
  } finally {
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("an already-aborted task dispatches nothing", async () => {
  const h = await harness();
  try {
    const controller = new AbortController();
    controller.abort();
    const result = await h.adapter[AGENT_PROVIDER_ADAPTER](
      taskRecord({ provider: "fixture.agent", prompt: "Do not start" }),
      { timeoutMs: 5_000, signal: controller.signal }
    );
    assert.equal(result.ok, false);
    assert.match(result.error, /cancelled/);
    assert.equal(h.provider.calls.submit, 0);
    assert.equal(h.gateway.executions().length, 0);
  } finally {
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("redelivering the same attempt adopts one execution and one artifact", async () => {
  const h = await harness();
  try {
    const task = taskRecord({ provider: "fixture.agent", prompt: "Be idempotent" });
    const first = await h.adapter[AGENT_PROVIDER_ADAPTER](task, { timeoutMs: 5_000 });
    const bytes = await readFile(path.join(h.artifactsDir, task.id, "provider-result.json"));
    const second = await h.adapter[AGENT_PROVIDER_ADAPTER](task, { timeoutMs: 5_000 });
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(h.provider.calls.submit, 1, "a redelivery must not start a second execution");
    assert.deepEqual(await readFile(path.join(h.artifactsDir, task.id, "provider-result.json")), bytes);
  } finally {
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("the graph runtime routes tasks to the provider adapter and keeps contained.artifact the default", async () => {
  const submitted = [];
  const graphTasks = [
    { missionTaskId: "mt_1", taskKey: "collect", state: "planned", dependsOn: [], commandTaskId: null }
  ];
  const graph = {
    async get() { return { objectiveDigest: objectiveDigest("objective") }; },
    async tasks() { return graphTasks.map(task => ({ ...task })); },
    async transitionTask({ missionTaskId, to, commandTaskId }) {
      const task = graphTasks.find(entry => entry.missionTaskId === missionTaskId);
      task.state = to;
      if (commandTaskId) task.commandTaskId = commandTaskId;
      return { changed: true, task: { ...task } };
    }
  };
  const missions = {
    async get() { return { record: { id: "msn_1", objective: "objective", status: "planned" }, version: 1 }; },
    async save(record, version) { return { ok: true, version: version + 1 }; },
    async appendEvent() {},
    async list() { return []; }
  };
  const commands = {
    async submit(args) { submitted.push(args); return { ok: true, task: { id: "cmd_1" } }; },
    async get() { return { ok: false }; }
  };
  const verifier = { async verify() { return { verified: true, verifierId: "verifier:independent" }; } };

  const routed = createMissionGraphRuntime({
    graph, missions, commands, verifier,
    adapter: AGENT_PROVIDER_ADAPTER,
    inputFor: ({ graphTask }) => ({ provider: "fixture.agent", prompt: "Run " + graphTask.taskKey, scope: ["research"] })
  });
  const advanced = await routed.advance("msn_1");
  assert.equal(advanced.ok, true, JSON.stringify(advanced));
  assert.equal(submitted[0].adapter, AGENT_PROVIDER_ADAPTER);
  assert.equal(submitted[0].input.provider, "fixture.agent");
  assert.equal(submitted[0].input.prompt, "Run collect");

  submitted.length = 0;
  graphTasks[0].state = "planned";
  graphTasks[0].commandTaskId = null;
  const defaulted = createMissionGraphRuntime({ graph, missions, commands, verifier });
  await defaulted.advance("msn_1");
  assert.equal(submitted[0].adapter, "contained.artifact");
  assert.equal(submitted[0].input.name, "result.txt");
});
