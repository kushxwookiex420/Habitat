/**
 * Child process for the provider restart test.
 *
 * Phase `dispatch` writes a durable execution record and calls the external provider exactly once,
 * then exits without finishing the mission — the process "crashes" after dispatch.
 *
 * Phase `resume` starts from a fresh process and the same SQLite database. It must adopt the recorded
 * execution, never call `submit` again, and finish the execution through the provider's status/result
 * endpoints. The external provider's own state lives in a JSON file so it survives the restart, the
 * way a real remote provider would.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createProviderExecutionStore } from "../../d1-provider-execution-repository.mjs";
import { createAgentProviderGateway } from "../../ax-agent-provider.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const [dbPath, statePath, phase] = process.argv.slice(2);

if (!dbPath || !statePath || !["dispatch", "resume"].includes(phase)) {
  console.error("usage: provider-durability-child.mjs <db-path> <external-state-path> dispatch|resume");
  process.exit(2);
}

function createQuery(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/returning/i.test(sql) || /^\s*(select|with)/i.test(sql)) return statement.all(...params);
    statement.run(...params);
    return [];
  };
}

const db = new DatabaseSync(dbPath);
// The migration is applied on every phase: it is additive and idempotent, exactly as a deployment
// migration runner would apply it once. This keeps the fixture honest about the real schema.
db.exec(readFileSync(path.join(ROOT, "migrations", "0031_ax_provider_executions.sql"), "utf8"));
const store = createProviderExecutionStore({ query: createQuery(db) });

const external = existsSync(statePath)
  ? JSON.parse(readFileSync(statePath, "utf8"))
  : { submissions: 0, executions: {} };
const save = () => writeFileSync(statePath, JSON.stringify(external));

const provider = {
  id: "fixture.restart",
  description: "external provider whose state survives the process",
  configured: true,
  states: ["queued", "running", "succeeded", "failed", "cancelled"],
  capabilities: () => ["research"],
  async submit({ executionId }) {
    external.submissions += 1;
    external.executions[executionId] = {
      state: "running",
      summary: "external inference " + external.submissions
    };
    save();
    return { ok: true, providerExecutionId: executionId, state: "running" };
  },
  async status(executionId) {
    const row = external.executions[executionId];
    return row ? { ok: true, state: row.state } : { ok: false, code: "execution_not_found" };
  },
  async result(executionId) {
    const row = external.executions[executionId];
    return row ? { ok: true, summary: row.summary, artifacts: ["external.txt"] } : { ok: false, code: "execution_not_found" };
  },
  async cancel(executionId) {
    const row = external.executions[executionId];
    if (row) row.state = "cancelled";
    save();
    return { ok: true };
  },
  async health() {
    return { ok: true, configured: true };
  }
};

const verifierCalls = { count: 0 };
const gateway = createAgentProviderGateway({
  providers: [provider],
  verifier: {
    async verify({ task, executionId }) {
      verifierCalls.count += 1;
      return { verified: true, durable: true, taskId: task?.id, executionId, verifierId: "verifier:child" };
    }
  },
  executionStore: store,
  maxRetries: 0
});

const request = {
  provider: "fixture.restart",
  taskId: "cmd_restart_1",
  idempotencyKey: "command:cmd_restart_1:attempt:0",
  scope: ["research"],
  task: { prompt: "Run exactly one external inference" }
};

const submitted = await gateway.submit(request);
const output = { phase, submitted, submissions: external.submissions, verifierCalls: verifierCalls.count };

if (phase === "resume") {
  // The external service finished the work while Habitat was down.
  const execution = external.executions[submitted.executionId];
  if (execution && execution.state !== "succeeded") {
    execution.state = "succeeded";
    save();
  }
  output.status = await gateway.status(submitted.executionId);
  output.result = output.status.ok && output.status.state === "succeeded"
    ? await gateway.result(submitted.executionId)
    : null;
  output.verdict = output.result && output.result.ok ? await gateway.verify(submitted.executionId) : null;
  output.submissions = external.submissions;
  output.verifierCalls = verifierCalls.count;
}

db.close();
console.log(JSON.stringify(output));
