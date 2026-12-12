import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildMissionEnvironment } from "../mission-harness.mjs";
import { createMissionService } from "../mission-runtime.mjs";
import { runningControls } from "./helpers/running-controls.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ARTIFACT_MIGRATION = path.join(ROOT, "migrations", "0032_ax_artifacts.sql");
const quiet = { log() {}, warn() {}, error() {} };

test("mission content outputs use D1 artifacts and a fresh verifier can prove them after service restart", async () => {
  const env = await buildMissionEnvironment({ rootDir: ROOT, artifactsDir: ".scratch/mission-046-artifacts", log: quiet });
  const artifactDir = path.join(ROOT, ".scratch", "mission-046-artifacts");
  try {
    env.db.exec(readFileSync(ARTIFACT_MIGRATION, "utf8"));
    const service = await createMissionService({
    controls: runningControls(),
      workforce: env.workforce,
      query: env.query,
      rootDir: ROOT,
      artifactsDir: artifactDir,
      env: { HABITAT_MISSION_ARTIFACTS_DIR: artifactDir },
      log: quiet
    });
    const storage = service.artifactStorage();
    assert.equal(storage.ready, true);
    assert.equal(storage.durable, true);
    assert.equal(storage.backend, "cloudflare-d1");
    assert.equal(storage.schema.ok, true);
    assert.equal(storage.appliedByRuntime, false);

    const submitted = await service.submit({
      objective: "Create a durable mission artifact and verify it independently",
      acceptanceCriteria: ["The content artifact is stored and independently verified in D1"],
      tasks: [{
        id: "brief_task",
        title: "Generate a durable mission brief",
        requires: ["content"],
        dependsOn: [],
        criteria: [0]
      }]
    });
    assert.equal(submitted.ok, true, JSON.stringify(submitted));

    const completed = await service.run(submitted.missionId, { maxRounds: 2 });
    assert.equal(completed.status, "completed", JSON.stringify(completed));
    assert.equal(completed.completedOnlyFromVerified, true);

    const artifactTaskId = "m_" + createHash("sha256").update(submitted.missionId + "|brief_task").digest("hex").slice(0, 40);
    const manifest = await service.artifactStore.manifest({ taskId: artifactTaskId });
    assert.equal(manifest.ok, true);
    assert.equal(manifest.manifest.taskId, artifactTaskId);
    assert.equal(manifest.manifest.durable, true);
    assert.equal(manifest.manifest.contentType, "text/markdown");
    const second = await service.submit({
      objective: "Create a second mission artifact with the same local task id",
      acceptanceCriteria: ["The second mission artifact has its own immutable D1 binding"],
      tasks: [{
        id: "brief_task",
        title: "Generate another durable mission brief",
        requires: ["content"],
        dependsOn: [],
        criteria: [0]
      }]
    });
    assert.equal(second.ok, true, JSON.stringify(second));
    const secondCompleted = await service.run(second.missionId, { maxRounds: 2 });
    assert.equal(secondCompleted.status, "completed", JSON.stringify(secondCompleted));

    const counts = await service.artifactStore.backend.raw.counts();
    assert.equal(counts.objects, 2);
    assert.equal(counts.manifests, 2);
    assert.equal(counts.verified, 2);

    // A new mission service and verifier read the same SQLite-backed D1 rows; no process-local
    // artifact or verifier state is reused.
    const restarted = await createMissionService({
    controls: runningControls(),
      workforce: env.workforce,
      query: env.query,
      rootDir: ROOT,
      artifactsDir: artifactDir,
      env: { HABITAT_MISSION_ARTIFACTS_DIR: artifactDir },
      log: quiet
    });
    assert.equal(restarted.artifactStorage().durable, true);
    const verdict = await restarted.artifactVerifier.verify({
      task: {
        id: artifactTaskId,
        objective: "Create a durable mission artifact and verify it independently"
      }
    });
    assert.equal(verdict.verified, true, verdict.reason);
    assert.equal(verdict.persisted, true);
  } finally {
    await env.close();
  }
});

test("missing migration 0032 leaves mission service available but reports local artifacts as non-durable", async () => {
  const env = await buildMissionEnvironment({ rootDir: ROOT, artifactsDir: ".scratch/mission-046-fallback", log: quiet });
  const artifactDir = path.join(ROOT, ".scratch", "mission-046-fallback");
  try {
    const service = await createMissionService({
    controls: runningControls(),
      workforce: env.workforce,
      query: env.query,
      rootDir: ROOT,
      artifactsDir: artifactDir,
      env: { HABITAT_MISSION_ARTIFACTS_DIR: artifactDir },
      log: quiet
    });
    const storage = service.artifactStorage();
    assert.equal(storage.ready, false);
    assert.equal(storage.durable, false);
    assert.equal(storage.backend, "local-filesystem-fallback");
    assert.equal(storage.schema.ok, false);
    assert.ok(storage.schema.missing.includes("habitat_ax_artifact_objects"));
    assert.equal(storage.appliedByRuntime, false);
    assert.equal(service.status().artifactStorage.durable, false);
    const artifactTables = env.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'habitat_ax_artifact_%'").all();
    assert.equal(artifactTables.length, 0, "runtime schema inspection never creates artifact tables");
  } finally {
    await env.close();
  }
});

test("known production D1 identity refuses the durable mission artifact backend", async () => {
  const env = await buildMissionEnvironment({ rootDir: ROOT, artifactsDir: ".scratch/mission-046-production-guard", log: quiet });
  const artifactDir = path.join(ROOT, ".scratch", "mission-046-production-guard");
  try {
    env.db.exec(readFileSync(ARTIFACT_MIGRATION, "utf8"));
    const service = await createMissionService({
    controls: runningControls(),
      workforce: env.workforce,
      query: env.query,
      rootDir: ROOT,
      artifactsDir: artifactDir,
      env: {
        HABITAT_MISSION_ARTIFACTS_DIR: artifactDir,
        HABITAT_D1_DATABASE_ID: "production-db",
        HABITAT_PRODUCTION_D1_DATABASE_ID: "production-db"
      },
      log: quiet
    });
    const storage = service.artifactStorage();
    assert.equal(storage.ready, false);
    assert.equal(storage.durable, false);
    assert.match(storage.schema.error, /production_database_target_refused/);
    assert.equal(storage.appliedByRuntime, false);
  } finally {
    await env.close();
  }
});
