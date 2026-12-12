import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createArtifactStore, artifactObjectiveDigest } from "../ax-artifact-store.mjs";
import { createD1ArtifactBackend } from "../d1-artifact-store.mjs";
import { createDurableArtifactVerifier } from "../ax-durable-artifact-verifier.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATION = path.join(ROOT, "migrations", "0032_ax_artifacts.sql");
const TASK = Object.freeze({ id: "task_concurrent_1", objective: "concurrent durable artifact" });

function payload(summary, pad = 0) {
  return JSON.stringify({
    version: 1,
    taskId: TASK.id,
    provider: "contained.artifact",
    executionId: "exec_" + summary,
    summary,
    padding: pad > 0 ? "x".repeat(pad) : undefined,
    artifacts: []
  }) + "\n";
}

function barrier(parties = 2) {
  let arrived = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  return {
    async wait() {
      arrived += 1;
      if (arrived >= parties) release();
      await gate;
    }
  };
}

function open(file, { gate = null, failOn = null } = {}) {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 10000");
  let failed = false;
  const query = async (sql, params = []) => {
    if (failOn && !failed && failOn(sql)) {
      failed = true;
      throw new Error("injected D1 failure");
    }
    if (gate && sql.includes("INSERT INTO habitat_ax_artifact_manifests")) await gate.wait();
    const statement = db.prepare(sql);
    if (/returning/i.test(sql) || /^\s*(select|with)/i.test(sql)) return statement.all(...params);
    statement.run(...params);
    return [];
  };
  const backend = createD1ArtifactBackend({ query, chunkBytes: 4_096 });
  const store = createArtifactStore({ backend, maxBytes: 65_536 });
  const verifier = createDurableArtifactVerifier({ store, backend });
  return { db, backend, store, verifier };
}

function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "habitat-artifact-"));
  const file = path.join(dir, "d1.sqlite");
  const first = new DatabaseSync(file);
  first.exec(readFileSync(MIGRATION, "utf8"));
  first.close();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return file;
}

async function put(store, { summary = "winner", objective = TASK.objective, pad = 0 } = {}) {
  return store.put({
    taskId: TASK.id,
    objective,
    name: "provider-result.json",
    content: payload(summary, pad)
  });
}

test("two simultaneous identical writes converge on one immutable manifest", async t => {
  const file = fixture(t);
  const gate = barrier(2);
  const a = open(file, { gate });
  const b = open(file, { gate });
  const [left, right] = await Promise.all([
    a.store.put({ taskId: TASK.id, objective: TASK.objective, name: "provider-result.json", content: payload("same") }),
    b.store.put({ taskId: TASK.id, objective: TASK.objective, name: "provider-result.json", content: payload("same") })
  ]);
  assert.equal(left.ok, true, JSON.stringify(left));
  assert.equal(right.ok, true, JSON.stringify(right));
  const counts = await a.backend.counts();
  assert.equal(counts.objects, 1);
  assert.equal(counts.manifests, 1);
  const manifest = await a.store.manifest({ taskId: TASK.id });
  assert.equal(manifest.ok, true);
  assert.equal(manifest.manifest.sha256, left.manifest.sha256);
  assert.equal((await b.store.get({ artifactId: manifest.manifest.sha256 })).text, payload("same"));
  a.db.close();
  b.db.close();
});

test("two simultaneous different writes produce one winner and one explicit conflict", async t => {
  const file = fixture(t);
  const gate = barrier(2);
  const a = open(file, { gate });
  const b = open(file, { gate });
  const [left, right] = await Promise.all([put(a.store, { summary: "left" }), put(b.store, { summary: "right" })]);
  const winner = [left, right].find(result => result.ok === true);
  const loser = [left, right].find(result => result.ok === false);
  assert.ok(winner, "one writer wins");
  assert.ok(loser, "one writer loses");
  assert.equal(loser.code, "artifact_conflict");
  const manifest = await a.store.manifest({ taskId: TASK.id });
  assert.equal(manifest.manifest.sha256, winner.manifest.sha256);
  assert.equal((await a.store.get({ artifactId: manifest.manifest.sha256 })).text, winner.manifest ? payload(winner === left ? "left" : "right") : "");
  assert.equal((await a.backend.counts()).manifests, 1);
  const verdict = await a.verifier.verify({ task: TASK });
  assert.equal(verdict.verified, true, verdict.reason);
  assert.equal(verdict.artifactId, winner.manifest.sha256);
  a.db.close();
  b.db.close();
});

test("different objective bindings cannot replace the first winner", async t => {
  const file = fixture(t);
  const gate = barrier(2);
  const a = open(file, { gate });
  const b = open(file, { gate });
  const [left, right] = await Promise.all([
    put(a.store, { summary: "objective-a", objective: "objective A" }),
    put(b.store, { summary: "objective-b", objective: "objective B" })
  ]);
  assert.equal([left, right].filter(result => result.ok).length, 1);
  assert.equal([left, right].filter(result => result.code === "artifact_conflict").length, 1);
  const manifest = await a.store.manifest({ taskId: TASK.id });
  const winnerObjective = manifest.manifest.objectiveSha256 === artifactObjectiveDigest("objective A") ? "objective A" : "objective B";
  const good = await a.verifier.verify({ task: { id: TASK.id, objective: winnerObjective } });
  assert.equal(good.verified, true, good.reason);
  a.db.close();
  b.db.close();
});

test("an established manifest can never be replaced, even after a restart", async t => {
  const file = fixture(t);
  const first = open(file);
  const seeded = await put(first.store, { summary: "first" });
  assert.equal(seeded.ok, true);
  const digest = seeded.manifest.sha256;
  first.db.close();

  const second = open(file);
  const blocked = await put(second.store, { summary: "second" });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "artifact_conflict");
  const manifest = await second.store.manifest({ taskId: TASK.id });
  assert.equal(manifest.manifest.sha256, digest);
  assert.equal((await second.store.get({ artifactId: digest })).text, payload("first"));
  const verdict = await second.verifier.verify({ task: TASK });
  assert.equal(verdict.verified, true);
  assert.equal(verdict.artifactId, digest);
  second.db.close();
});

test("an interrupted object write is completed by retry without changing the binding", async t => {
  const file = fixture(t);
  const first = open(file);
  const seeded = await put(first.store, { summary: "resume", pad: 9_000 });
  const key = seeded.manifest.key;
  first.db.prepare("DELETE FROM habitat_ax_artifact_chunks WHERE object_key = ? AND seq = 1").run(key);
  assert.equal((await first.store.get({ artifactId: seeded.manifest.sha256 })).code, "incomplete");
  first.db.close();

  const retry = open(file);
  const repaired = await put(retry.store, { summary: "resume", pad: 9_000 });
  assert.equal(repaired.ok, true, JSON.stringify(repaired));
  assert.equal(repaired.manifest.sha256, seeded.manifest.sha256);
  assert.equal((await retry.store.get({ artifactId: seeded.manifest.sha256 })).text, payload("resume", 9_000));
  assert.equal((await retry.verifier.verify({ task: TASK })).verified, true);
  retry.db.close();
});

test("a corrupted existing chunk is repaired only under the immutable object guard", async t => {
  const file = fixture(t);
  const first = open(file);
  const seeded = await put(first.store, { summary: "repair" });
  const key = seeded.manifest.key;
  first.db.prepare("UPDATE habitat_ax_artifact_chunks SET content_b64 = ? WHERE object_key = ? AND seq = 0")
    .run(Buffer.from("tampered").toString("base64"), key);
  assert.equal((await first.store.get({ artifactId: seeded.manifest.sha256 })).code, "corrupt");
  const refused = await first.verifier.verify({ task: TASK });
  assert.equal(refused.verified, false);
  assert.equal(refused.state, "rejected");

  const retry = open(file);
  const repaired = await put(retry.store, { summary: "repair" });
  assert.equal(repaired.ok, true, JSON.stringify(repaired));
  const read = await retry.store.get({ artifactId: seeded.manifest.sha256 });
  assert.equal(read.ok, true);
  assert.equal(read.text, payload("repair"));
  assert.equal((await retry.verifier.verify({ task: TASK })).verified, true);
  retry.db.close();
});

test("chunk count, sequence and length corruption fail closed and never verify", async t => {
  const file = fixture(t);
  const ctx = open(file);
  const seeded = await put(ctx.store, { summary: "integrity", pad: 9_000 });
  const key = seeded.manifest.key;

  ctx.db.prepare("DELETE FROM habitat_ax_artifact_chunks WHERE object_key = ? AND seq = 2").run(key);
  assert.equal((await ctx.store.get({ artifactId: seeded.manifest.sha256 })).code, "incomplete");
  assert.equal((await ctx.verifier.verify({ task: TASK })).state, "rejected");

  const retry = open(file);
  assert.equal((await put(retry.store, { summary: "integrity", pad: 9_000 })).ok, true);
  retry.db.prepare("UPDATE habitat_ax_artifact_chunks SET bytes = 1 WHERE object_key = ? AND seq = 0").run(key);
  assert.equal((await retry.store.get({ artifactId: seeded.manifest.sha256 })).code, "corrupt");
  assert.equal((await retry.verifier.verify({ task: TASK })).state, "rejected");
  retry.db.close();
  ctx.db.close();
});

test("a digest mismatch on the object row is a conflict, not a rewrite", async t => {
  const file = fixture(t);
  const ctx = open(file);
  const seeded = await put(ctx.store, { summary: "digest" });
  ctx.db.prepare("UPDATE habitat_ax_artifact_objects SET sha256 = ? WHERE object_key = ?")
    .run("f".repeat(64), seeded.manifest.key);
  const attempted = await put(ctx.store, { summary: "digest" });
  assert.equal(attempted.ok, false);
  assert.equal(attempted.code, "conflict");
  const stored = await ctx.store.manifest({ taskId: TASK.id });
  assert.equal(stored.manifest.sha256, seeded.manifest.sha256, "the manifest still names the original immutable digest");
  assert.equal((await ctx.verifier.verify({ task: TASK })).verified, false);
  ctx.db.close();
});

test("D1 failure during manifest creation leaves no binding and a retry succeeds", async t => {
  const file = fixture(t);
  const faulty = open(file, { failOn: sql => sql.includes("INSERT INTO habitat_ax_artifact_manifests") });
  const failed = await put(faulty.store, { summary: "retry-manifest" });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "storage_unavailable");
  assert.equal((await faulty.store.manifest({ taskId: TASK.id })).ok, false);
  faulty.db.close();

  const retry = open(file);
  const recovered = await put(retry.store, { summary: "retry-manifest" });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal((await retry.verifier.verify({ task: TASK })).verified, true);
  retry.db.close();
});

test("D1 failure during chunk persistence leaves no binding and a retry repairs it", async t => {
  const file = fixture(t);
  const faulty = open(file, { failOn: sql => sql.includes("INSERT INTO habitat_ax_artifact_chunks") });
  const failed = await put(faulty.store, { summary: "retry-chunks" });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "storage_unavailable");
  assert.equal((await faulty.store.manifest({ taskId: TASK.id })).ok, false);
  faulty.db.close();

  const retry = open(file);
  const recovered = await put(retry.store, { summary: "retry-chunks" });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal((await retry.store.get({ artifactId: recovered.manifest.sha256 })).ok, true);
  assert.equal((await retry.verifier.verify({ task: TASK })).verified, true);
  retry.db.close();
});

test("the manifest binding SQL is conditional and cannot update an existing task row", async t => {
  const source = readFileSync(path.join(ROOT, "d1-artifact-store.mjs"), "utf8");
  const bind = source.match(/async function bindManifest[\s\S]*?\n  }\n/)?.[0] || "";
  assert.match(bind, /INSERT INTO " \+ ARTIFACT_MANIFEST_TABLE/);
  assert.match(bind, /ON CONFLICT\(task_id\) DO NOTHING RETURNING task_id/);
  assert.doesNotMatch(bind, /DO UPDATE/);
  assert.match(source, /ON CONFLICT\(object_key\) DO NOTHING/);
  assert.match(source, /ON CONFLICT\(object_key, seq\) DO UPDATE[\s\S]*?WHERE EXISTS/);
  assert.doesNotMatch(source, /habitat_ax_artifact_manifests[^;]*DO UPDATE/);

  const file = fixture(t);
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  const now = new Date().toISOString();
  db.prepare("INSERT INTO habitat_ax_artifact_manifests (task_id, sha256, object_key, name, objective_sha256, content_type, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(TASK.id, "a".repeat(64), "sha256/aa/" + "a".repeat(64), "provider-result.json", "b".repeat(64), "application/json", 10, now);
  db.prepare("INSERT INTO habitat_ax_artifact_manifests (task_id, sha256, object_key, name, objective_sha256, content_type, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(task_id) DO NOTHING")
    .run(TASK.id, "c".repeat(64), "sha256/cc/" + "c".repeat(64), "other.json", "d".repeat(64), "application/json", 11, now);
  const row = db.prepare("SELECT sha256, object_key, name FROM habitat_ax_artifact_manifests WHERE task_id = ?").get(TASK.id);
  assert.equal(row.sha256, "a".repeat(64));
  assert.equal(row.object_key, "sha256/aa/" + "a".repeat(64));
  assert.equal(row.name, "provider-result.json");
  db.close();
});

test("a reordered chunk sequence is detected as incomplete and never verifies", async t => {
  const file = fixture(t);
  const ctx = open(file);
  const seeded = await put(ctx.store, { summary: "sequence", pad: 9_000 });
  ctx.db.prepare("UPDATE habitat_ax_artifact_chunks SET seq = 99 WHERE object_key = ? AND seq = 0").run(seeded.manifest.key);
  const read = await ctx.store.get({ artifactId: seeded.manifest.sha256 });
  assert.equal(read.ok, false);
  assert.equal(read.code, "incomplete");
  assert.equal((await ctx.verifier.verify({ task: TASK })).state, "rejected");
  ctx.db.close();
});
