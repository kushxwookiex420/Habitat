import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import express from "express";
import { createWorkforceRepository } from "../../d1-workforce-repository.mjs";
import { createMissionRepository } from "../../d1-mission-repository.mjs";
import { createGatewayRepository } from "../../d1-gateway-repository.mjs";
import { createDurableWorkforce } from "../../ax-durable-workforce.mjs";
import { createMissionRuntime } from "../../ax-mission-runtime.mjs";
import { createOwnerAttestation } from "../../ax-owner-attestation.mjs";
import { issueClientToken, registerAxGateway } from "../../ax-gateway.mjs";
import { runningControls } from "./running-controls.mjs";

const NOW = Date.parse("2026-12-11T12:00:00.000Z");
const quiet = { log() {}, warn() {}, error() {} };
const SECRET = "mission-020-integration-owner-secret-0123456789";

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
}

export async function createMission020Stack({ ciVerifier = null } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));
  const query = queryFrom(db);
  const now = () => NOW;

  const missionStore = createMissionRepository({ query, now });
  await missionStore.initialize();
  const workforceRepo = createWorkforceRepository({ query, now });
  const workforce = createDurableWorkforce({
    repository: workforceRepo,
    adapters: [
      { id: "coder-adapter", kind: "coding", execute: async () => ({}), health: async () => ({ status: "healthy" }) },
      { id: "verifier-adapter", kind: "verification", execute: async () => ({}) }
    ],
    now,
    log: quiet
  });
  await workforce.hydrate();
  await workforce.registerAgent({ id: "coder.one", specialty: "coding", adapterId: "coder-adapter", capabilities: ["coding", "tests"], permissions: { allowed: ["coding", "tests"], denied: [] }, availability: { maxConcurrent: 2 } });
  await workforce.registerAgent({ id: "verifier.one", specialty: "verification", adapterId: "verifier-adapter", capabilities: ["verification"], permissions: { allowed: ["verification"], denied: [] }, availability: { maxConcurrent: 2 } });

  const gatewayRepo = createGatewayRepository({ query, now });
  await gatewayRepo.initialize();
  await query("CREATE TABLE IF NOT EXISTS habitat_ax_chatgpt_submissions (client_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, payload_hash TEXT NOT NULL, mission_id TEXT, created_at TEXT NOT NULL, PRIMARY KEY (client_id, idempotency_key))");
  await query("CREATE INDEX IF NOT EXISTS habitat_ax_chatgpt_submissions_mission ON habitat_ax_chatgpt_submissions (mission_id)");
  const ownerVerifier = createOwnerAttestation({ secret: SECRET, now: () => NOW });
  const missionRuntime = createMissionRuntime({
    controls: runningControls(),
    env: { HABITAT_MISSIONS_ENABLED: "true", CLOUDFLARE_ACCOUNT_ID: "a", HABITAT_D1_DATABASE_ID: "d", HABITAT_D1_API_TOKEN: "t" },
    query,
    repository: missionStore,
    workforce,
    executors: {
      "coder-adapter": async ({ task }) => ({ result: { status: "completed", evidence: ["done " + task.id], tests: { ran: 1, passed: 1, failed: 0 } } }),
      "verifier-adapter": async () => ({ ok: true, evidence: ["independent 1/1"], tests: { ran: 1, passed: 1, failed: 0 } })
    },
    verifierAgentId: "verifier.one",
    ownerVerifier,
    now: () => new Date(NOW).toISOString(),
    log: quiet
  });
  await missionRuntime.initialize();

  const app = express();
  app.use(express.json({ limit: "64kb", verify: (req, _res, buffer) => { req.rawBody = buffer.toString("utf8"); } }));
  registerAxGateway(app, {
    enabled: true,
    repository: gatewayRepo,
    missionRuntime,
    ownerVerifier,
    ciVerifier: ciVerifier || (async ({ commit }) => ({
      ok: true,
      evidence: {
        repository: "kushxwookiex420/Habitat",
        commitSha: commit,
        runId: 987654,
        workflow: ".github/workflows/build.yml",
        workflowName: "Build",
        conclusion: "success",
        verifiedAt: new Date(NOW).toISOString()
      }
    })),
    now,
    log: quiet
  });

  // The acceptance verifier reads the legacy mission route. This test shim is read-only and backed
  // by the same SQLite mission row; every task claim and lifecycle write still goes through the
  // real gateway above.
  app.get("/ax/missions/:missionId", async (req, res) => {
    const rows = await query("SELECT id, status FROM habitat_ax_missions WHERE id = ?", [req.params.missionId]);
    if (!rows.length) return res.status(404).json({ ok: false, code: "mission_not_found" });
    return res.json({ ok: true, mission: { missionId: rows[0].id, status: rows[0].status }, events: [] });
  });

  const server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  server.unref();
  const base = "http://127.0.0.1:" + server.address().port;

  return {
    db,
    query,
    base,
    missionRuntime,
    gatewayRepo,
    ownerVerifier,
    async issue(scopes) {
      return issueClientToken({ repository: gatewayRepo, label: "Mission 020", scopes, now: () => new Date(NOW).toISOString() });
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
      db.close();
    }
  };
}
