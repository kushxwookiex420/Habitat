import { DatabaseSync } from "node:sqlite";
import { claimExpectedTask } from "../../ax-task-deliveries.mjs";

const [file, taskId, owner, startAt] = process.argv.slice(2);

function queryFrom(database) {
  return async (sql, params = []) => {
    const statement = database.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
}

const database = new DatabaseSync(file);
database.exec("PRAGMA busy_timeout = 10000");
const query = queryFrom(database);

// Both processes start close together and claim at the same wall-clock instant. The database
// serializes the single UPDATE; there is no shared JavaScript state between the workers.
await new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(startAt) - Date.now())));

try {
  const result = await claimExpectedTask({ query, taskId, owner, now: () => Number(startAt) });
  console.log(JSON.stringify({ ok: result.ok, code: result.code || null, taskId, state: result.state || null, owner }));
} catch (error) {
  console.error(JSON.stringify({ ok: false, code: "child_error", message: String(error?.message || error).slice(0, 160) }));
  database.close();
  process.exitCode = 1;
}
database.close();
