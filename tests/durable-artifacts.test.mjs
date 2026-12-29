import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createArtifactStore, createLocalFsBackend } from "../ax-artifact-store.mjs";
import { createD1ArtifactBackend } from "../d1-artifact-store.mjs";
import { createDurableArtifactVerifier } from "../ax-durable-artifact-verifier.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATION = path.join(ROOT, "migrations", "0032_ax_artifacts.sql");
const TASK = Object.freeze({ id: "task_artifact_1", objective: "produce a durable result" });
const CONTENT = JSON.stringify({
  version: 1,
  taskId: TASK.id,
  provider: "contained.artifact",
  executionId: "exec_1",
  summary: "done",
  artifacts: []
}) + "\n";

function createQuery(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/returning/i.test(sql) || /^\s*(select|with)/i.test(sql)) return statement.all(...params);
    statement.run(...params);
    return [];
  };
}

function migratedDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(MIGRATION, "utf8"));
  return db;
}

function harness({ db = migratedDb(), maxBytes = 262_144, query = null } = {}) {
  const backend = createD1ArtifactBackend({
    query: query || createQuery(db),
    maxBytes,
    chunkBytes: 4_096
  });
  const store = createArtifactStore({ backend, maxBytes });
  const verifier = createDurableArtifactVerifier({ store, backend });
  return { db, backend, store, verifier };
}

async function seed(ctx, { content = CONTENT, name = "provider-result.json", contentType = null } = {}) {
  const written = await ctx.store.put({ taskId: TASK.id, objective: TASK.objective, name, content, contentType });
  assert.equal(written.ok, true, JSON.stringify(written));
  return written;
}

test("local filesystem backend refuses a symlinked directory instead of writing outside the root", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "habitat-artifact-symlink-"));
  const root = path.join(workspace, "artifacts");
  const outside = path.join(workspace, "outside");
  try {
    await mkdir(root, { recursive: true });
    await mkdir(outside, { recursive: true });
    await symlink(outside, path.join(root, "sha256"), "dir");
    const backend = createLocalFsBackend({ root, maxBytes: 4_096 });
    const store = createArtifactStore({ backend, maxBytes: 4_096 });
    const written = await store.put({ taskId: "task_symlink", objective: "x", name: "out.txt", content: "hello" });
    assert.equal(written.ok, false);
    assert.equal(written.code, "write_failed");
    assert.deepEqual(await readdir(outside), [], "nothing may be written through the symlink");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("orphan cleanup never deletes chunks while an object row remains present", async () => {
  const ctx = harness();
  const written = await seed(ctx);
  const before = ctx.db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_artifact_chunks WHERE object_key = ?").get(written.manifest.key).n;
  const cleanup = await ctx.backend.cleanupUnreferencedObject(written.manifest.key);
  assert.equal(cleanup.ok, true);
  const after = ctx.db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_artifact_chunks WHERE object_key = ?").get(written.manifest.key).n;
  assert.equal(after, before, "chunk deletion is guarded by the object row and manifest reference");
  const read = await ctx.store.get({ artifactId: written.manifest.artifactId });
  assert.equal(read.ok, true);
});

test("stores and retrieves a durable artifact with a verified digest", async () => {
  const ctx = harness();
  const written = await seed(ctx);
  const read = await ctx.store.get({ artifactId: written.manifest.artifactId });
  assert.equal(read.ok, true);
  assert.equal(read.text, CONTENT);
  assert.equal(read.digest, written.manifest.sha256);
  assert.equal(read.length, Buffer.byteLength(CONTENT));

  const verdict = await ctx.store.verify({ taskId: TASK.id, objective: TASK.objective, artifactId: written.manifest.artifactId });
  assert.equal(verdict.verified, true, verdict.reason);
  assert.equal(verdict.durable, true);
  assert.equal(ctx.backend.durable, true);
});

test("artifact retrieval and verification survive a new process against the same D1 rows", async () => {
  const db = migratedDb();
  const first = harness({ db });
  const written = await seed(first);
  assert.equal((await first.verifier.verify({ task: TASK })).state, "verified");

  // New backend/store/verifier objects, same durable rows: no process-local state is reused.
  const second = harness({ db });
  const read = await second.store.get({ artifactId: written.manifest.artifactId });
  assert.equal(read.ok, true);
  assert.equal(read.text, CONTENT);
  const verdict = await second.verifier.verify({ task: TASK });
  assert.equal(verdict.verified, true, verdict.reason);
  const status = await second.verifier.status({ taskId: TASK.id });
  assert.equal(status.record.state, "verified");
});

test("duplicate submissions of the same bytes are idempotent", async () => {
  const ctx = harness();
  const first = await seed(ctx);
  const second = await seed(ctx);
  assert.equal(second.ok, true);
  assert.equal(second.reused, true);
  assert.equal(second.manifest.sha256, first.manifest.sha256);
  const counts = await ctx.backend.counts();
  assert.equal(counts.objects, 1, "one content object");
  assert.equal(counts.manifests, 1, "one immutable manifest");
  assert.equal((await ctx.verifier.verify({ task: TASK })).state, "verified");
});

test("concurrent identical writes converge on one object and one verified manifest", async () => {
  const ctx = harness();
  const results = await Promise.all(Array.from({ length: 6 }, () => seed(ctx)));
  assert.equal(results.every(result => result.ok === true), true);
  assert.equal(new Set(results.map(result => result.manifest.sha256)).size, 1);
  assert.equal((await ctx.backend.counts()).objects, 1);
  assert.equal((await ctx.backend.counts()).manifests, 1);
  const verdict = await ctx.verifier.verify({ task: TASK });
  assert.equal(verdict.verified, true, verdict.reason);
});

test("a hash mismatch is detected on read and refused by the verifier", async () => {
  const ctx = harness();
  const written = await seed(ctx);
  ctx.db.prepare("UPDATE habitat_ax_artifact_chunks SET content_b64 = ? WHERE object_key = ? AND seq = 0")
    .run(Buffer.from("tampered bytes").toString("base64"), written.manifest.key);

  const read = await ctx.store.get({ artifactId: written.manifest.artifactId });
  assert.equal(read.ok, false);
  assert.equal(read.code, "corrupt");

  const verdict = await ctx.verifier.verify({ task: TASK, result: { verified: true, summary: "provider says success" } });
  assert.equal(verdict.verified, false);
  assert.equal(verdict.state, "rejected");
  assert.match(verdict.reason, /artifact corrupt|artifact\./);
});

test("a missing artifact is rejected, not treated as never-produced success", async () => {
  const ctx = harness();
  const written = await seed(ctx);
  ctx.db.prepare("DELETE FROM habitat_ax_artifact_chunks WHERE object_key = ?").run(written.manifest.key);

  const verdict = await ctx.verifier.verify({ task: TASK });
  assert.equal(verdict.verified, false);
  assert.equal(verdict.state, "rejected");
  assert.match(verdict.reason, /artifact|incomplete/);
  const status = await ctx.verifier.status({ taskId: TASK.id });
  assert.equal(status.record.state, "rejected");
});

test("wrong task and wrong objective bindings are rejected", async () => {
  const ctx = harness();
  await seed(ctx);

  const wrongTask = await ctx.verifier.verify({ task: { id: "task_other", objective: TASK.objective } });
  assert.equal(wrongTask.verified, false);
  assert.equal(wrongTask.reason, "artifact_missing");

  const wrongObjective = await ctx.verifier.verify({ task: { id: TASK.id, objective: "a different objective" } });
  assert.equal(wrongObjective.verified, false);
  assert.equal(wrongObjective.state, "rejected");
  assert.match(wrongObjective.reason, /manifest\.objective|artifact\./);
});

test("incomplete content is rejected", async () => {
  const ctx = harness();
  const written = await seed(ctx, { content: "x".repeat(10_000) });
  const last = ctx.db.prepare("SELECT MAX(seq) AS seq FROM habitat_ax_artifact_chunks WHERE object_key = ?").get(written.manifest.key);
  ctx.db.prepare("DELETE FROM habitat_ax_artifact_chunks WHERE object_key = ? AND seq = ?").run(written.manifest.key, last.seq);

  const read = await ctx.store.get({ artifactId: written.manifest.artifactId });
  assert.equal(read.ok, false);
  assert.equal(read.code, "incomplete");
  const verdict = await ctx.verifier.verify({ task: TASK });
  assert.equal(verdict.verified, false);
  assert.equal(verdict.state, "rejected");
});

test("invalid content type is rejected even when bytes and digest match", async () => {
  const ctx = harness();
  await seed(ctx, { contentType: "application/pdf" });
  const verdict = await ctx.verifier.verify({ task: TASK });
  assert.equal(verdict.verified, false);
  assert.equal(verdict.state, "rejected");
  assert.match(verdict.reason, /content\.type_allowed/);
});

test("oversized artifacts are refused before any bytes are written", async () => {
  const ctx = harness({ maxBytes: 1_024 });
  const written = await ctx.store.put({ taskId: TASK.id, objective: TASK.objective, name: "big.txt", content: "y".repeat(2_000) });
  assert.equal(written.ok, false);
  assert.equal(written.code, "too_large");
  assert.equal((await ctx.backend.counts()).objects, 0);
  const verdict = await ctx.verifier.verify({ task: TASK });
  assert.equal(verdict.verified, false);
  assert.equal(verdict.reason, "artifact_missing");
});

test("verification state is persisted and reproducible after restart", async () => {
  const db = migratedDb();
  const first = harness({ db });
  await seed(first);
  const verdict = await first.verifier.verify({ task: TASK });
  assert.equal(verdict.persisted, true);

  const stored = await first.backend.getVerification({ taskId: TASK.id, artifactId: verdict.artifactId });
  assert.equal(stored.state, "verified");
  assert.equal(stored.verifierId, "verifier:durable-artifacts");
  assert.ok(stored.checks.length >= 5);

  const second = harness({ db });
  const reproduced = await second.verifier.verify({ task: TASK });
  assert.equal(reproduced.verified, true);
  const status = await second.verifier.status({ taskId: TASK.id, artifactId: verdict.artifactId });
  assert.equal(status.record.state, "verified");
});

test("schema mismatch is reported without inventing durability", async () => {
  const db = new DatabaseSync(":memory:");
  const backend = createD1ArtifactBackend({ query: createQuery(db) });
  const schema = await backend.verifySchema();
  assert.equal(schema.ok, false);
  assert.deepEqual(schema.missing.sort(), [
    "habitat_ax_artifact_chunks",
    "habitat_ax_artifact_manifests",
    "habitat_ax_artifact_objects",
    "habitat_ax_artifact_verifications"
  ]);
  const health = await backend.health();
  assert.equal(health.state, "unavailable");
});

test("D1 unavailability fails closed as verification_error", async () => {
  const backend = createD1ArtifactBackend({ query: async () => { throw new Error("D1 unavailable"); } });
  const store = createArtifactStore({ backend });
  const verifier = createDurableArtifactVerifier({ store, backend });
  assert.equal((await backend.health()).state, "unavailable");
  const verdict = await verifier.verify({ task: TASK });
  assert.equal(verdict.verified, false);
  assert.equal(verdict.state, "verification_error");
  assert.equal(verdict.persisted, false);
});

test("a provider's own success claim never makes a bad artifact verified", async () => {
  const ctx = harness();
  await seed(ctx, { content: "{\"not\":\"the expected structure\"}" });
  const verdict = await ctx.verifier.verify({
    task: TASK,
    adapterName: "contained.artifact",
    result: { verified: true, summary: "success", artifacts: ["provider-result.json"] }
  });
  assert.equal(verdict.verified, false);
  assert.equal(verdict.providerClaimIgnored, true);
});

test("a different payload for the same task is an immutable-artifact conflict", async () => {
  const ctx = harness();
  await seed(ctx);
  const conflicting = await ctx.store.put({
    taskId: TASK.id,
    objective: TASK.objective,
    name: "provider-result.json",
    content: JSON.stringify({ version: 1, taskId: TASK.id, summary: "different", artifacts: [] })
  });
  assert.equal(conflicting.ok, false);
  assert.equal(conflicting.code, "artifact_conflict");
  assert.equal((await ctx.verifier.verify({ task: TASK })).state, "verified", "the original verdict still describes the stored bytes");
});
