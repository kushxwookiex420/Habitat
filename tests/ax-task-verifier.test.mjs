import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CONTAINED_ARTIFACT_ADAPTER, createContainedArtifactAdapter, objectiveDigest, sha256 } from "../ax-artifact-adapter.mjs";
import { createTaskVerifier } from "../ax-task-verifier.mjs";
import { assertReadOnlyAdapters } from "../nexus-runtime.mjs";

async function environment() {
  const base = await mkdtemp(path.join(tmpdir(), "habitat-verify-"));
  const artifactsDir = path.join(base, "artifacts");
  return { base, rootDir: base, artifactsDir };
}

async function producedTask(env, { id = "cmd_verify_1", content = "verified output\n", objective = "produce a verifiable artifact" } = {}) {
  const adapter = createContainedArtifactAdapter({ artifactsDir: env.artifactsDir })[CONTAINED_ARTIFACT_ADAPTER];
  const task = { id, objective, input: { name: "result.txt", content } };
  const result = await adapter(task);
  assert.equal(result.ok, true);
  return { task, result };
}

test("verifies an artifact that exists and matches its manifest", async () => {
  const env = await environment();
  const { task, result } = await producedTask(env);
  const verdict = await createTaskVerifier(env).verify({ task, adapterName: CONTAINED_ARTIFACT_ADAPTER, result });
  assert.equal(verdict.verified, true, verdict.reason);
  assert.equal(verdict.capability, "output");
  assert.equal(verdict.verifierId, "verifier:independent");
  assert.ok(verdict.checks.every(entry => entry.ok));
});

test("rejects an artifact whose bytes no longer match the declared digest", async () => {
  const env = await environment();
  const { task, result } = await producedTask(env);
  await writeFile(path.join(env.artifactsDir, task.id, "result.txt"), "tampered\n", "utf8");
  const verdict = await createTaskVerifier(env).verify({ task, adapterName: CONTAINED_ARTIFACT_ADAPTER, result });
  assert.equal(verdict.verified, false);
  assert.match(verdict.reason, /artifact\.sha256/);
});

test("rejects a missing artifact even when the evidence string is well formed", async () => {
  const env = await environment();
  await mkdir(env.artifactsDir, { recursive: true });
  const task = { id: "cmd_missing", objective: "nothing was written" };
  const result = { summary: "claims success", evidence: ["artifact:cmd_missing/result.txt#sha256:" + sha256("x") + "#bytes:1"] };
  const verdict = await createTaskVerifier(env).verify({ task, adapterName: CONTAINED_ARTIFACT_ADAPTER, result });
  assert.equal(verdict.verified, false);
  assert.match(verdict.reason, /artifact\.exists/);
});

test("rejects an artifact produced for a different objective", async () => {
  const env = await environment();
  const { task, result } = await producedTask(env, { objective: "objective A" });
  const other = { ...task, objective: "objective B" };
  const verdict = await createTaskVerifier(env).verify({ task: other, adapterName: CONTAINED_ARTIFACT_ADAPTER, result });
  assert.equal(verdict.verified, false);
  assert.match(verdict.reason, /artifact\.objective/);
});

test("binds provider artifact records to the exact task and execution", async () => {
  const env = await environment();
  const task = { id: "cmd_provider_1", objective: "produce provider evidence" };
  const record = { taskId: task.id, executionId: "exec_provider_1" };
  const adapter = createContainedArtifactAdapter({ artifactsDir: env.artifactsDir })[CONTAINED_ARTIFACT_ADAPTER];
  const written = await adapter({ ...task, input: { name: "provider-result.json", content: JSON.stringify(record) } });
  const verifier = createTaskVerifier(env);
  const accepted = await verifier.verify({
    task,
    adapterName: "agent.provider",
    result: { ...written, providerExecutionId: "exec_provider_1" }
  });
  assert.equal(accepted.verified, true, accepted.reason);
  const refused = await verifier.verify({
    task,
    adapterName: "agent.provider",
    result: { ...written, providerExecutionId: "exec_other" }
  });
  assert.equal(refused.verified, false);
  assert.match(refused.reason, /provider\.record_execution/);
});

test("re-hashes repo.file evidence and rejects a wrong digest", async () => {
  const env = await environment();
  const file = path.join(env.rootDir, "README.md");
  await writeFile(file, "hello repo\n", "utf8");
  const good = { summary: "read it", evidence: ["repo.file:README.md#bytes=0-11@sha256:" + sha256("hello repo\n")] };
  const verifier = createTaskVerifier(env);
  const pass = await verifier.verify({ task: { id: "cmd_r", objective: "read" }, adapterName: "repo.inspect", result: good });
  assert.equal(pass.capability, "evidence_only");
  assert.equal(pass.verified, true, pass.reason);
  const bad = { summary: "read it", evidence: ["repo.file:README.md#bytes=0-11@sha256:" + sha256("other")] };
  const fail = await verifier.verify({ task: { id: "cmd_r", objective: "read" }, adapterName: "repo.inspect", result: bad });
  assert.equal(fail.verified, false);
  assert.match(fail.reason, /repo\.sha256/);
});

test("rejects an artifact symlink that resolves outside the configured task directory", async () => {
  const env = await environment();
  const { task, result } = await producedTask(env);
  const artifact = path.join(env.artifactsDir, task.id, "result.txt");
  const outside = path.join(env.base, "outside.txt");
  await writeFile(outside, "unrelated host file\n", "utf8");
  await rm(artifact);
  await symlink(outside, artifact);
  const verdict = await createTaskVerifier(env).verify({ task, adapterName: CONTAINED_ARTIFACT_ADAPTER, result });
  assert.equal(verdict.verified, false);
  assert.match(verdict.reason, /artifact\.exists/);
  assert.ok(verdict.checks.some(entry => entry.detail.includes("artifact_symlink_outside_root")));
});

test("rejects repo evidence path traversal before reading outside the repository", async () => {
  const env = await environment();
  const outside = path.join(env.base, "outside.txt");
  await writeFile(outside, "not repository evidence\n", "utf8");
  const result = {
    summary: "read an outside file",
    evidence: ["repo.file:../outside.txt#bytes=0-24@sha256:" + sha256("not repository evidence\n")]
  };
  const verdict = await createTaskVerifier(env).verify({
    task: { id: "cmd_traversal", objective: "read" }, adapterName: "repo.inspect", result
  });
  assert.equal(verdict.verified, false);
  assert.match(verdict.reason, /repo\.contained/);
});

test("no evidence is never verified, whatever the summary says", async () => {
  const env = await environment();
  const verdict = await createTaskVerifier(env).verify({ task: { id: "cmd_x" }, adapterName: "repo.inspect", result: { summary: "everything is fine", evidence: [] } });
  assert.equal(verdict.verified, false);
});

test("the contained adapter is permitted by the read-only policy, an unknown writer is not", async () => {
  assert.doesNotThrow(() => assertReadOnlyAdapters({ "repo.inspect": () => {}, "contained.artifact": () => {} }));
  assert.throws(() => assertReadOnlyAdapters({ "repo.patch": () => {} }), /Side-effecting adapters are disabled/);
});

test("the verifier refuses a relative artifacts directory", () => {
  assert.throws(() => createTaskVerifier({ artifactsDir: "relative" }), /absolute artifactsDir/);
});
