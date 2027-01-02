import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createArtifactStore, createLocalFsBackend } from "../ax-artifact-store.mjs";
import { CONTAINED_ARTIFACT_ADAPTER, createContainedArtifactAdapter } from "../ax-artifact-adapter.mjs";
import { createTaskVerifier } from "../ax-task-verifier.mjs";

async function stack() {
  const root = await mkdtemp(path.join(tmpdir(), "habitat-store-wiring-"));
  const backend = createLocalFsBackend({ root: path.join(root, "objects") });
  const store = createArtifactStore({ backend });
  return { store, root };
}

test("the adapter writes through the store and the verifier delegates to it", async () => {
  const { store } = await stack();
  const adapter = createContainedArtifactAdapter({ store })[CONTAINED_ARTIFACT_ADAPTER];
  const task = { id: "cmd_store_1", objective: "wire the store to the lifecycle", input: { content: "stored evidence\n" } };
  const result = await adapter(task);
  assert.equal(result.ok, true);
  assert.match(result.evidence[0], /^artifact:sha256\/[a-f0-9]{2}\/[a-f0-9]{64}#sha256:[a-f0-9]{64}#bytes:16$/);

  const verifier = createTaskVerifier({ store });
  const verdict = await verifier.verify({ task, adapterName: CONTAINED_ARTIFACT_ADAPTER, result });
  assert.equal(verdict.verified, true, verdict.reason);
  assert.equal(verdict.verifierId, "verifier:independent");
  assert.equal(verdict.capability, "output");
  assert.equal(verdict.durable, false, "the local backend must not claim durability");
});

test("a store-backed artifact is rejected when its bytes are replaced", async () => {
  const { store, root } = await stack();
  const adapter = createContainedArtifactAdapter({ store })[CONTAINED_ARTIFACT_ADAPTER];
  const task = { id: "cmd_store_2", objective: "reject tampering", input: { content: "original\n" } };
  const result = await adapter(task);
  const digest = result.artifacts[0].sha256;
  const { writeFile } = await import("node:fs/promises");
  await writeFile(path.join(root, "objects", "sha256", digest.slice(0, 2), digest), "tampered\n");
  const verdict = await createTaskVerifier({ store }).verify({ task, adapterName: CONTAINED_ARTIFACT_ADAPTER, result });
  assert.equal(verdict.verified, false);
  assert.match(verdict.reason, /corrupt|artifact\./);
});

test("a store-backed artifact bound to another objective is rejected", async () => {
  const { store } = await stack();
  const adapter = createContainedArtifactAdapter({ store })[CONTAINED_ARTIFACT_ADAPTER];
  const task = { id: "cmd_store_3", objective: "objective A", input: { content: "a\n" } };
  const result = await adapter(task);
  const verdict = await createTaskVerifier({ store }).verify({ task: { ...task, objective: "objective B" }, adapterName: CONTAINED_ARTIFACT_ADAPTER, result });
  assert.equal(verdict.verified, false);
  assert.match(verdict.reason, /manifest\.objective/);
});
