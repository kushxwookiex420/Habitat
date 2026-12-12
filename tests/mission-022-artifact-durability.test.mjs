import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createArtifactStore, createLocalFsBackend, sha256Hex } from "../ax-artifact-store.mjs";
import { createD1ArtifactBackend } from "../d1-artifact-store.mjs";
import { createDurableArtifactVerifier } from "../ax-durable-artifact-verifier.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATION = path.join(ROOT, "migrations", "0032_ax_artifacts.sql");
const TASK = Object.freeze({ id: "task_022_art", objective: "produce a durable result" });
const OTHER = Object.freeze({ id: "task_022_other", objective: "produce another result" });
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

async function localHarness() {
  const root = await mkdtemp(path.join(tmpdir(), "habitat-artifact-022-"));
  const backend = createLocalFsBackend({ root });
  const store = createArtifactStore({ backend });
  return { root, backend, store, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function d1Harness({ query = null } = {}) {
  const db = migratedDb();
  const backend = createD1ArtifactBackend({ query: query || createQuery(db), chunkBytes: 4_096 });
  const store = createArtifactStore({ backend });
  const verifier = createDurableArtifactVerifier({ store, backend, requireDurable: true });
  return { db, backend, store, verifier };
}

test("the local backend is never reported as durable", async () => {
  const ctx = await localHarness();
  try {
    assert.equal(ctx.store.durable, false);
    assert.equal(ctx.store.authoritative, null);
    const health = await ctx.store.health();
    assert.equal(health.durable, false);
  } finally {
    await ctx.cleanup();
  }
});

test("the D1 backend is the authoritative durable store", async () => {
  const ctx = d1Harness();
  assert.equal(ctx.store.durable, true);
  assert.equal(ctx.store.authoritative, "cloudflare-d1");
  const health = await ctx.store.health();
  assert.equal(health.state, "ready");
  assert.equal(health.durable, true);
});

test("a different payload for the same task is a conflict and never replaces the winner", async () => {
  const ctx = await localHarness();
  try {
    const first = await ctx.store.put({ taskId: TASK.id, objective: TASK.objective, name: "result.json", content: CONTENT });
    assert.equal(first.ok, true, JSON.stringify(first));
    const second = await ctx.store.put({ taskId: TASK.id, objective: TASK.objective, name: "result.json", content: CONTENT + " " });
    assert.equal(second.ok, false);
    assert.equal(second.code, "artifact_conflict");
    assert.equal(second.winner.sha256, first.manifest.sha256);

    const bound = await ctx.store.manifest({ taskId: TASK.id });
    assert.equal(bound.ok, true);
    assert.equal(bound.manifest.sha256, first.manifest.sha256);
    const read = await ctx.store.get({ artifactId: first.manifest.sha256, taskId: TASK.id });
    assert.equal(read.ok, true);
    assert.equal(read.text, CONTENT);
  } finally {
    await ctx.cleanup();
  }
});

test("the same payload is idempotent on the local backend", async () => {
  const ctx = await localHarness();
  try {
    const first = await ctx.store.put({ taskId: TASK.id, objective: TASK.objective, name: "result.json", content: CONTENT });
    const second = await ctx.store.put({ taskId: TASK.id, objective: TASK.objective, name: "result.json", content: CONTENT });
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(second.reused, true);
    assert.equal(second.manifest.sha256, first.manifest.sha256);
  } finally {
    await ctx.cleanup();
  }
});

test("a failed manifest write is reported as failure, not success", async () => {
  const ctx = await localHarness();
  try {
    const failing = {
      ...ctx.backend,
      putIfAbsent: async () => { throw new Error("disk full"); }
    };
    const store = createArtifactStore({ backend: failing });
    const written = await store.put({ taskId: TASK.id, objective: TASK.objective, name: "result.json", content: CONTENT });
    assert.equal(written.ok, false);
    assert.equal(written.code, "manifest_write_failed");
    const bound = await store.manifest({ taskId: TASK.id });
    assert.equal(bound.ok, false);
  } finally {
    await ctx.cleanup();
  }
});

test("a corrupted local object is reported as corrupt and never verifies", async () => {
  const ctx = await localHarness();
  try {
    const written = await ctx.store.put({ taskId: TASK.id, objective: TASK.objective, name: "result.json", content: CONTENT });
    assert.equal(written.ok, true);
    const digest = written.manifest.sha256;
    const objectPath = path.join(ctx.root, "sha256", digest.slice(0, 2), digest);
    await writeFile(objectPath, "tampered bytes");
    const read = await ctx.store.get({ artifactId: digest });
    assert.equal(read.ok, false);
    assert.equal(read.code, "corrupt");
    const verdict = await ctx.store.verify({ taskId: TASK.id, objective: TASK.objective, artifactId: digest });
    assert.equal(verdict.verified, false);
  } finally {
    await ctx.cleanup();
  }
});

test("an unavailable database is reported, not treated as a successful write", async () => {
  const db = migratedDb();
  const base = createQuery(db);
  const offline = async (sql, params = []) => {
    if (/INSERT INTO habitat_ax_artifact_objects/i.test(sql)) throw new Error("D1 unavailable");
    return base(sql, params);
  };
  const backend = createD1ArtifactBackend({ query: offline, chunkBytes: 4_096 });
  const store = createArtifactStore({ backend });
  const written = await store.put({ taskId: TASK.id, objective: TASK.objective, name: "result.json", content: CONTENT });
  assert.equal(written.ok, false);
  assert.equal(written.code, "storage_unavailable");
});

test("verification refuses a local-only artifact when durability is required", async () => {
  const local = await localHarness();
  try {
    const written = await local.store.put({ taskId: TASK.id, objective: TASK.objective, name: "result.json", content: CONTENT });
    assert.equal(written.ok, true);
    const durable = d1Harness();
    const verifier = createDurableArtifactVerifier({ store: local.store, backend: durable.backend, requireDurable: true });
    const verdict = await verifier.verify({ task: TASK });
    assert.equal(verdict.verified, false);
    assert.equal(verdict.state, "rejected");
    assert.equal(verdict.reason, "durability_required");
    assert.equal(verdict.persisted, true);
    const status = await verifier.status({ taskId: TASK.id });
    assert.equal(status.record.state, "rejected");
  } finally {
    await local.cleanup();
  }
});

test("ownership is enforced on read", async () => {
  const ctx = await localHarness();
  try {
    const first = await ctx.store.put({ taskId: TASK.id, objective: TASK.objective, name: "result.json", content: CONTENT });
    const other = await ctx.store.put({ taskId: OTHER.id, objective: OTHER.objective, name: "result.json", content: CONTENT + "other" });
    assert.equal(first.ok, true);
    assert.equal(other.ok, true);
    const wrong = await ctx.store.get({ artifactId: first.manifest.sha256, taskId: OTHER.id });
    assert.equal(wrong.ok, false);
    assert.equal(wrong.code, "artifact_not_owned");
    const right = await ctx.store.get({ artifactId: first.manifest.sha256, taskId: TASK.id });
    assert.equal(right.ok, true);
  } finally {
    await ctx.cleanup();
  }
});

test("a restart re-reads the local manifest and verifies the same bytes", async () => {
  const ctx = await localHarness();
  try {
    const written = await ctx.store.put({ taskId: TASK.id, objective: TASK.objective, name: "result.json", content: CONTENT });
    assert.equal(written.ok, true);
    const restarted = createArtifactStore({ backend: createLocalFsBackend({ root: ctx.root }) });
    const verdict = await restarted.verify({ taskId: TASK.id, objective: TASK.objective, artifactId: written.manifest.sha256 });
    assert.equal(verdict.verified, true, verdict.reason);
    assert.equal(verdict.durable, false);
  } finally {
    await ctx.cleanup();
  }
});

test("a duplicate D1 manifest cannot overwrite authoritative evidence", async () => {
  const ctx = d1Harness();
  const first = await ctx.store.put({ taskId: TASK.id, objective: TASK.objective, name: "result.json", content: CONTENT });
  assert.equal(first.ok, true, JSON.stringify(first));
  const second = await ctx.store.put({ taskId: TASK.id, objective: TASK.objective, name: "result.json", content: CONTENT + " " });
  assert.equal(second.ok, false);
  assert.equal(second.code, "artifact_conflict");
  const row = ctx.db.prepare("SELECT sha256 FROM habitat_ax_artifact_manifests WHERE task_id = ?").get(TASK.id);
  assert.equal(row.sha256, sha256Hex(Buffer.from(CONTENT, "utf8")));
});
