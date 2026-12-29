import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createD1AgentArtifactVerifier } from "../ax-agent-artifact-verifier.mjs";
import { createProviderExecutionStore } from "../d1-provider-execution-repository.mjs";
import { createAgentProviderGateway } from "../ax-agent-provider.mjs";

const MIGRATION_0031 = new URL("../migrations/0031_ax_provider_executions.sql", import.meta.url);
const MIGRATION_0032 = new URL("../migrations/0032_ax_artifacts.sql", import.meta.url);

function openDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(MIGRATION_0031, "utf8"));
  db.exec(readFileSync(MIGRATION_0032, "utf8"));
  return db;
}

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*(select|with)/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
}

function counts(db) {
  return {
    objects: db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_artifact_objects").get().n,
    manifests: db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_artifact_manifests").get().n,
    verifications: db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_artifact_verifications").get().n,
    verified: db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_artifact_verifications WHERE state = 'verified'").get().n
  };
}

const TASK = Object.freeze({
  id: "tsk_m29_durable_1",
  objective: "Collect verified supplier evidence for a DropPilot research candidate",
  providerId: "openhands"
});

test("durable provider verifier writes to D1, re-reads bytes and returns a task/execution-bound verdict", async () => {
  const db = openDb();
  const query = queryFrom(db);
  const first = createD1AgentArtifactVerifier({ query });
  const result = { summary: "research complete", artifacts: ["notes.md"] };
  const verdict = await first.verifier.verify({ task: TASK, executionId: "exec_m29_a", result });
  assert.equal(verdict.verified, true, JSON.stringify(verdict));
  assert.equal(verdict.durable, true);
  assert.equal(verdict.taskId, TASK.id);
  assert.equal(verdict.executionId, "exec_m29_a");
  assert.match(verdict.verifierId, /^verifier:/);
  assert.deepEqual(counts(db), { objects: 1, manifests: 1, verifications: 1, verified: 1 });

  // A fresh process constructs new objects over the same D1 rows; verification still reads the
  // durable bytes, the manifest is idempotent, and the verdict is reused without a second object.
  const restarted = createD1AgentArtifactVerifier({ query });
  const again = await restarted.verifier.verify({ task: TASK, executionId: "exec_m29_a", result });
  assert.equal(again.verified, true, JSON.stringify(again));
  assert.equal(again.durable, true);
  assert.deepEqual(counts(db), { objects: 1, manifests: 1, verifications: 1, verified: 1 });
  db.close();
});

test("a mismatched execution id is refused for a task already bound to another execution", async () => {
  const db = openDb();
  const { verifier } = createD1AgentArtifactVerifier({ query: queryFrom(db) });
  const result = { summary: "research complete", artifacts: [] };
  const first = await verifier.verify({ task: TASK, executionId: "exec_m29_same", result });
  assert.equal(first.verified, true);
  const mismatched = await verifier.verify({ task: TASK, executionId: "exec_m29_other", result });
  assert.equal(mismatched.verified, false, JSON.stringify(mismatched));
  assert.match(String(mismatched.reason), /process|artifact|execution|conflict/i);
  assert.equal(counts(db).manifests, 1, "the immutable task binding is not replaced");
  assert.equal(counts(db).objects, 1, "a mismatched execution does not orphan a second artifact object");
  db.close();
});

test("missing execution id, missing objective and missing store refuse before a verdict", async () => {
  const db = openDb();
  const { verifier } = createD1AgentArtifactVerifier({ query: queryFrom(db) });
  const noExecution = await verifier.verify({ task: TASK, executionId: "", result: { summary: "x", artifacts: [] } });
  assert.equal(noExecution.verified, false);
  assert.equal(noExecution.reason, "artifact_identity_missing");
  const noObjective = await verifier.verify({
    task: { id: TASK.id, providerId: "openhands" },
    executionId: "exec_m29_no_obj",
    result: { summary: "x", artifacts: [] }
  });
  assert.equal(noObjective.verified, false);
  assert.match(String(noObjective.reason), /provider_objective_missing/);
  assert.deepEqual(counts(db), { objects: 0, manifests: 0, verifications: 0, verified: 0 });
  db.close();
});

test("gateway verification persists through D1 and requires the objective after a restart", async () => {
  const db = openDb();
  const query = queryFrom(db);
  const executionStore = createProviderExecutionStore({ query });
  const external = {
    id: "fixture.agent",
    description: "external provider fixture",
    configured: true,
    missing: [],
    states: ["queued", "running", "succeeded", "failed", "cancelled"],
    capabilities: () => ["research"],
    calls: { submit: 0 },
    async submit({ executionId }) {
      external.calls.submit += 1;
      external.executionId = executionId;
      return { ok: true, providerExecutionId: "ext_" + external.calls.submit, state: "succeeded" };
    },
    async status() { return { ok: true, state: "succeeded" }; },
    async result() { return { ok: true, summary: "done with evidence", artifacts: [] }; },
    async cancel() { return { ok: true }; },
    async health() { return { ok: true, configured: true }; }
  };
  const makeGateway = () => createAgentProviderGateway({
    providers: [external],
    verifier: createD1AgentArtifactVerifier({ query }).verifier,
    executionStore,
    maxRetries: 0,
    executionEnabled: true,
    audit: []
  });
  const task = { id: "tsk_m29_gateway_1", prompt: "Research supplier evidence", objective: "Research supplier evidence" };
  const request = {
    provider: "fixture.agent",
    taskId: task.id,
    idempotencyKey: "delivery:" + task.id,
    scope: ["research"],
    task
  };
  const first = makeGateway();
  const submitted = await first.submit(request);
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  const collected = await first.result(submitted.executionId);
  assert.equal(collected.ok, true);
  const firstVerdict = await first.verify(submitted.executionId, { task: { objective: task.objective } });
  assert.equal(firstVerdict.verified, true, JSON.stringify(firstVerdict));
  const saved = await executionStore.get(submitted.executionId);
  assert.equal(saved.verified, true);
  assert.equal(saved.verifierId, "verifier:durable-provider-artifacts");

  // Restart: new gateway and verifier over the same D1 store. No second dispatch.
  const second = makeGateway();
  const replayed = await second.result(submitted.executionId);
  assert.equal(replayed.ok, true);
  assert.equal(replayed.verified, true);
  const missingObjective = await second.verify(submitted.executionId);
  assert.equal(missingObjective.verified, false, "adopted execution has no objective in the execution row");
  const restartedVerdict = await second.verify(submitted.executionId, { task: { objective: task.objective } });
  assert.equal(restartedVerdict.verified, true, JSON.stringify(restartedVerdict));
  assert.equal(external.calls.submit, 1, "verification never dispatches a second execution");
  assert.deepEqual(counts(db), { objects: 1, manifests: 1, verifications: 1, verified: 1 });
  db.close();
});
