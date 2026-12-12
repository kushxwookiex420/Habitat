// Multi-process fixture: one process = one real scheduler participant on a shared SQLite file.
import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createSchedulerService } from "../../ax-scheduler.mjs";
import { createSqliteSchedulerRepository } from "../../ax-scheduler-repository.mjs";

/**
 * Release the race only once every participant has reached the line.
 *
 * The contention test used to synchronise on a wall-clock instant. That is a schedule, not a barrier:
 * on a loaded machine one child can be descheduled past the winner's whole tick, start after the winner
 * released the lease, and legitimately succeed — the test then reports two ticks for a repository that
 * is actually serialising correctly. A file barrier waits for the slowest child instead of guessing at
 * its timing, so what is measured is the lease, not the scheduler of the test machine.
 */
async function awaitBarrier(directory, expected) {
  if (!directory) return;
  const id = String(process.env.FIXTURE_PROCESS_ID || process.pid);
  await writeFile(path.join(directory, id + ".ready"), "ready\n");
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    let entries = [];
    try { entries = await readdir(directory); } catch { entries = []; }
    if (entries.filter(name => name.endsWith(".ready")).length >= expected) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

const [filename, action, ...args] = process.argv.slice(2);
if (!filename || !action) {
  console.error("usage: scheduler-process.mjs <db> <tick|acquire|heartbeat|complete|status> [...]");
  process.exit(2);
}

const repo = createSqliteSchedulerRepository({ filename });
const scheduler = createSchedulerService({
  ticks: repo,
  // Mission 078: the scheduler refuses to run without an affirmatively running control plane. This
  // fixture is about leases across processes, not the control boundary, so it states that plane.
  controls: {
    async snapshot() { return { ok: true, state: process.env.FIXTURE_CONTROL_STATE || "running", limits: {} }; }
  },
  recovery: {
    async scanAndRecord() {
      const delay = Number(process.env.FIXTURE_TICK_DELAY_MS || 0);
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
      return { ok: true, recorded: [], report: { summary: { total: 0 } } };
    }
  }
});

try {
  let result;
  if (action === "tick") {
    if (process.env.FIXTURE_BARRIER_DIR) {
      await awaitBarrier(process.env.FIXTURE_BARRIER_DIR, Number(process.env.FIXTURE_BARRIER_PARTIES || 4));
    } else {
      const startAt = Number(process.env.FIXTURE_START_AT || 0);
      if (startAt > Date.now()) await new Promise(resolve => setTimeout(resolve, startAt - Date.now()));
    }
    result = await scheduler.tick({ trigger: process.env.FIXTURE_TRIGGER || "fixture" });
  } else if (action === "acquire") {
    result = await repo.acquire({
      tickId: args[0] || "fixture-tick",
      owner: "fixture",
      ttlMs: Number(args[1] || 60_000),
      nowMs: Number(args[2] || Date.now())
    });
  } else if (action === "heartbeat") {
    result = await repo.heartbeat({
      tickId: args[0],
      ttlMs: Number(args[1] || 60_000),
      nowMs: Number(args[2] || Date.now())
    });
  } else if (action === "complete") {
    result = await repo.complete({ tickId: args[0], status: "ok", detail: "fixture", nowIso: new Date().toISOString() });
  } else if (action === "status") {
    result = await repo.status();
  } else {
    throw new Error("unknown action " + action);
  }
  process.stdout.write(JSON.stringify(result) + "\n");
} finally {
  repo.close();
}
