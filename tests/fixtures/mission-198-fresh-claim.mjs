import { DatabaseSync } from "node:sqlite";
import { deliverExpectedTask } from "../../ax-execution-bridge.mjs";

// Fresh child process for Mission 198: claims or replays one delivery against a durable file
// database. The process holds no shared bridge state, lease cache or in-memory task ledger.
const payload = JSON.parse(process.argv[2]);
const db = new DatabaseSync(payload.dbPath);
const query = async (sql, params = []) => {
  const text = String(sql);
  if (/^\s*select/i.test(text) || /\breturning\b/i.test(text)) return db.prepare(text).all(...params);
  const info = db.prepare(text).run(...params);
  return [{ changes: Number(info.changes || 0) }];
};
try {
  const result = await deliverExpectedTask({
    query,
    taskId: payload.taskId,
    owner: payload.owner,
    leaseMs: payload.leaseMs,
    now: payload.now
  });
  process.stdout.write(JSON.stringify(result));
} finally {
  db.close();
}
