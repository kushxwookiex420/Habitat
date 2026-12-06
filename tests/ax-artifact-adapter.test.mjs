import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CONTAINED_ARTIFACT_ADAPTER, createContainedArtifactAdapter, objectiveDigest, sha256 } from "../ax-artifact-adapter.mjs";

async function adapterDir() {
  const base = await mkdtemp(path.join(tmpdir(), "habitat-artifact-"));
  return { base, artifactsDir: path.join(base, "artifacts") };
}

test("writes a contained artifact with digest evidence and a manifest", async () => {
  const { artifactsDir } = await adapterDir();
  const adapter = createContainedArtifactAdapter({ artifactsDir })[CONTAINED_ARTIFACT_ADAPTER];
  const task = { id: "cmd_demo_1", objective: "produce a harmless staging artifact", input: { name: "result.txt", content: "hello habitat\n" } };
  const result = await adapter(task);
  assert.equal(result.ok, true);
  const digest = sha256("hello habitat\n");
  assert.deepEqual(result.evidence, [
    "artifact:cmd_demo_1/result.txt#sha256:" + digest + "#bytes:14",
    "artifact.manifest:cmd_demo_1#objective_sha256:" + objectiveDigest(task.objective)
  ]);
  assert.equal(await readFile(path.join(artifactsDir, "cmd_demo_1", "result.txt"), "utf8"), "hello habitat\n");
  const manifest = JSON.parse(await readFile(path.join(artifactsDir, "cmd_demo_1", "manifest.json"), "utf8"));
  assert.equal(manifest.taskId, "cmd_demo_1");
  assert.equal(manifest.sha256, digest);
  assert.equal(manifest.objectiveSha256, objectiveDigest(task.objective));
});

test("a retried run is idempotent: same bytes, same digest, no second file", async () => {
  const { artifactsDir } = await adapterDir();
  const adapter = createContainedArtifactAdapter({ artifactsDir })[CONTAINED_ARTIFACT_ADAPTER];
  const task = { id: "cmd_demo_2", objective: "retry safely", input: { content: "same" } };
  const first = await adapter(task);
  const second = await adapter(task);
  assert.deepEqual(first.evidence, second.evidence);
  assert.deepEqual(await readdir(path.join(artifactsDir, "cmd_demo_2")), ["manifest.json", "result.txt"]);
});

test("refuses traversal, oversized content and a missing content field", async () => {
  const { artifactsDir } = await adapterDir();
  const adapter = createContainedArtifactAdapter({ artifactsDir, maxBytes: 8 })[CONTAINED_ARTIFACT_ADAPTER];
  const traversal = await adapter({ id: "cmd_1", objective: "x", input: { name: "../escape.txt", content: "x" } });
  assert.equal(traversal.ok, false);
  const badTask = await adapter({ id: "../../etc", objective: "x", input: { content: "x" } });
  assert.equal(badTask.ok, false);
  const tooBig = await adapter({ id: "cmd_2", objective: "x", input: { content: "0123456789" } });
  assert.equal(tooBig.ok, false);
  const missing = await adapter({ id: "cmd_3", objective: "x", input: {} });
  assert.equal(missing.ok, false);
});

test("construction refuses a relative artifacts directory", async () => {
  assert.throws(() => createContainedArtifactAdapter({ artifactsDir: "relative/artifacts" }), /absolute artifactsDir/);
});
