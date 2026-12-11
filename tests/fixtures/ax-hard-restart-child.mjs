/**
 * Mission 075-R hard-restart probe, one process per phase.
 *
 * Each phase builds the real mission environment on a file-backed SQLite database, so phase B sees only
 * what phase A made durable — no shared memory, no shared module state. Phase A dies inside the executor
 * with process.exit(), which runs no cleanup and no finally block.
 *
 * Usage: node ax-hard-restart-child.mjs <die|recover> <dbPath> <key>
 */
import { buildMissionEnvironment } from "../../mission-harness.mjs";
import { createWorkforceV1Repository } from "../../d1-workforce-v1-repository.mjs";
import { createWorkforceV1 } from "../../ax-workforce-v1.mjs";

const [phase, dbPath, key] = process.argv.slice(2);
if (!phase || !dbPath || !key) {
  console.error("usage: ax-hard-restart-child.mjs <die|recover> <dbPath> <key>");
  process.exit(2);
}

const out = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const now = () => new Date().toISOString();
const leaseTtlMs = () => {
  const value = Number(process.env.M075R_LEASE_TTL_MS);
  return Number.isFinite(value) && value >= 1_000 ? value : 2_000;
};

const env = await buildMissionEnvironment({
  rootDir: process.cwd(),
  artifactsDir: dbPath + ".artifacts",
  dbPath,
  maxTaskAttempts: 1,
  // The lease length is a caller choice because the two probes need different windows. A test that
  // must arrive while the lease is live sets a long one; a test that waits for expiry keeps the short
  // default. Without the override a 2 s lease is a race with process start-up on a loaded machine.
  leaseTtlMs: leaseTtlMs(),
  leaseRenewIntervalMs: 500,
  leases: async ({ query }) => {
    const repository = createWorkforceV1Repository({ query, now: () => new Date().toISOString() });
    await repository.initialize();
    const real = createWorkforceV1({ repository, now: () => Date.now(), log: { log() {}, warn() {}, error() {} } });
    return {
      ...real,
      acquire: async (input) => {
        try { return await real.acquire(input); }
        catch (error) { console.error("ACQUIRE_ERROR", error.message); throw error; }
      }
    };
  },
  verifierOverride: async () => ({
    ok: true,
    evidence: ["verifier:recomputed"],
    tests: { ran: 1, passed: 1, failed: 0 }
  }),
  executorOverrides: {
    "eng.repo": async () => {
      const before = Number(env.db.prepare("SELECT COUNT(*) AS n FROM probe_calls").get().n);
      env.db.prepare("INSERT INTO probe_calls (at, phase) VALUES (?, ?)").run(now(), phase);
      if (phase === "die") {
        // Durable work is done. The process disappears before it can finalize anything.
        out({ phase, diedInExecutor: true, missionId, providerCalls: before + 1 });
        process.exit(0);
      }
      return {
        status: "completed",
        evidence: ["executor:completed-after-restart"],
        changedFiles: [],
        tests: { ran: 1, passed: 1, failed: 0 }
      };
    }
  }
});

env.db.exec("CREATE TABLE IF NOT EXISTS probe_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, phase TEXT NOT NULL)");

const missionId = phase === "die"
  ? await (async () => {
      const submitted = await env.missions.intake({
        project: "habitat",
        objective: "Mission 075-R hard restart probe " + key,
        acceptanceCriteria: ["The interrupted task is reconciled from durable state"],
        tasks: [
          { id: "t1", title: "Durable step that dies mid-run", requires: ["engineering"], criteria: [0] },
          { id: "t2", title: "Second step after the first", requires: ["engineering"], dependsOn: ["t1"], criteria: [0] }
        ]
      });
      if (submitted.ok !== true) { out({ phase, error: submitted.code }); process.exit(3); }
      process.stdout.write(JSON.stringify({ phase, missionId: submitted.missionId }) + "\n");
      return submitted.missionId;
    })()
  : null;

// A recover process learns the mission from durable state, never from argv.
const mission = phase === "recover"
  ? (await env.missionStore.list()).find(item => item.objective.includes(key))
  : null;
if (phase === "recover" && !mission) { out({ phase, error: "mission_not_found" }); process.exit(3); }
const target = phase === "recover" ? mission.id : missionId;

for (const agent of env.workforce.agents()) {
  const registered = await env.leases.registerWorker({
    id: agent.id,
    label: agent.name,
    specialty: agent.specialty,
    adapterId: agent.adapterId,
    capabilities: agent.capabilities,
    maxConcurrent: agent.availability?.maxConcurrent || 1
  });
  if (registered.ok !== true) { out({ phase, error: "worker_registration_failed", agent: agent.id }); process.exit(4); }
}

const before = phase === "recover" ? Number(env.db.prepare("SELECT COUNT(*) AS n FROM probe_calls").get().n) : 0;
const report = await env.missions.execute(target);
const record = (await env.missionStore.get(target)).record;
const executions = typeof env.leases?.executionsFor === "function" ? await env.leases.executionsFor({ missionId: target }) : [];
const events = (await env.missionStore.events(target)).map(event => ({ type: event.type, code: event.code || null }));
const after = Number(env.db.prepare("SELECT COUNT(*) AS n FROM probe_calls").get().n);

out({
  phase,
  missionId: target,
  report: { ok: report.ok, status: report.status },
  mission: {
    status: record.status,
    tasks: record.tasks.map(task => ({
      id: task.id,
      status: task.status,
      error: task.error || null,
      attempts: task.attempts ?? null,
      hasEvidence: Boolean(task.result?.evidence?.length)
    }))
  },
  executions: executions.map(execution => ({
    taskId: execution.taskId,
    state: execution.state,
    leaseId: execution.leaseId,
    outcome: execution.outcome || null
  })),
  providerCallsBefore: before,
  providerCallsAfter: after,
  events
});
env.close();
