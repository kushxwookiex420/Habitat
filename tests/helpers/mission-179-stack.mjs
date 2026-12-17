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
import { forceDeleteMission, forceMissionRecord, forceMissionStatus } from "./mission-transition-fixture.mjs";

const NOW = Date.parse("2026-12-11T12:00:00.000Z");
const quiet = { log() {}, warn() {}, error() {} };
const SECRET = "mission-179-bridge-owner-secret-012345678901";

// Real migration schemas, applied in production order. 0011/0024/0025/0034/0036..0041 are the exact
// files; retired helpers are not hand-written copies of the tables. 0041 is included so the
// Mission 176-184 stack runs with the replacement task-recovery schema and narrowed guard.
const MIGRATIONS = [
  "0011_ax_missions.sql",
  "0017_ax_approval_nonces.sql",
  "0024_chatgpt_submissions.sql",
  "0025_ax_task_deliveries.sql",
  "0034_ax_acceptance_claims.sql",
  "0036_ax_lease_clock.sql",
  "0037_ax_ack_reconciliations.sql",
  "0038_ax_execution_bridge.sql",
  "0039_ax_execution_bridge_hardening.sql",
  "0040_ax_execution_bridge_escalation.sql",
  "0041_ax_task_recoveries.sql",
  "0042_ax_mission_transition_security.sql",
  "0043_ax_approval_lifecycle_integrity.sql",
  "0044_ax_approval_recovery_event_integrity.sql"
];

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
}

export async function createMission179Stack({ commit = "a".repeat(40) } = {}) {
  const db = new DatabaseSync(":memory:");
  for (const name of MIGRATIONS) {
    db.exec(readFileSync(new URL("../../migrations/" + name, import.meta.url), "utf8"));
  }
  const query = queryFrom(db);
  let currentMs = NOW;
  const now = () => currentMs;
  const iso = () => new Date(currentMs).toISOString();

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
  const ownerVerifier = createOwnerAttestation({ secret: SECRET, now: () => currentMs });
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
    now: iso,
    log: quiet
  });
  await missionRuntime.initialize();

  const app = express();
  app.use(express.json({ limit: "64kb" }));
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
    missionRuntime,
    ownerVerifier,
    ciVerifier: async () => ({ ok: false, code: "ci_verifier_unused_in_bridge_tests" }),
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
    missionRuntime,
    gatewayRepo,
    ownerVerifier,
    migrations: MIGRATIONS,
    forceDeleteMission(id) { forceDeleteMission(db, id); },
    forceMissionStatus(id, status, options = {}) { forceMissionStatus(db, id, status, options); },
    forceMissionRecord(id, record) { forceMissionRecord(db, id, record); },
    now,
    iso,
    setNow(ms) { currentMs = Number(ms); },
    advance(ms) { currentMs += Number(ms); },
    async issue(scopes) {
      return issueClientToken({ repository: gatewayRepo, label: "Mission 179", scopes, now: iso });
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
      db.close();
    }
  };
}
