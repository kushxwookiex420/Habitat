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

export async function createMission020Stack({ ciVerifier = null, advanceFailure = null, wrapRuntime = null, commit = "a".repeat(40) } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));
  const query = queryFrom(db);
  const now = () => NOW;

  const missionStore = createMissionRepository({ query, now });
  await missionStore.initialize();
  db.exec(readFileSync(new URL("../../migrations/0042_ax_mission_transition_security.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../../migrations/0043_ax_approval_lifecycle_integrity.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../../migrations/0044_ax_approval_recovery_event_integrity.sql", import.meta.url), "utf8"));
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
  await query("CREATE TABLE IF NOT EXISTS habitat_ax_acceptance_claims (claim_key TEXT NOT NULL PRIMARY KEY, mission_id TEXT NOT NULL, client_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, claim_token TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL)");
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
  // A test can inject a bounded advancement failure: the delivery path must report it and a retry
  // must repair the mission. The real runtime object is frozen, so wrap it without changing it.
  const runtime = advanceFailure ? {
    ...missionRuntime,
    async recordDeliveryOutcome(args) {
      if (Number(advanceFailure.remaining) > 0) {
        advanceFailure.remaining -= 1;
        return { ok: false, code: advanceFailure.code || "mission_state_persist_failed" };
      }
      return missionRuntime.recordDeliveryOutcome(args);
    }
  } : missionRuntime;
  // A test can observe the runtime the gateway actually holds. The gateway receives this object frozen
  // with the rest of the stack, so a counter here sees exactly the calls the route makes.
  const exposed = wrapRuntime ? wrapRuntime(runtime) : runtime;

  const app = express();
  app.use(express.json({ limit: "64kb", verify: (req, _res, buffer) => { req.rawBody = buffer.toString("utf8"); } }));
  // The acceptance script proves the staging marker and the exact deployed commit before it reads
  // or verifies work. This route mirrors that contract for the real gateway stack.
  app.get("/system/status", (req, res) => {
    res.json({
      ok: true,
      commit,
      components: {
        environment: { name: "staging", marked: true, databaseGuardActive: true, productionDatabaseRefused: false }
      }
    });
  });
  registerAxGateway(app, {
    enabled: true,
    repository: gatewayRepo,
    missionRuntime: exposed,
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

  const server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  server.unref();
  const base = "http://127.0.0.1:" + server.address().port;

  return {
    db,
    query,
    base,
    missionRuntime: exposed,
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
