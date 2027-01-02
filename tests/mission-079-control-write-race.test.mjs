import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  CONTROL_SCHEMA,
  createD1ControlRepository,
  createQueryControlRepository
} from "../ax-control-repository.mjs";
import { createExecutionControls, defaultControlRow } from "../ax-execution-controls.mjs";

/**
 * Mission 079 — the atomic control write.
 *
 * Two writers that read the same version must not both succeed. The repository now decides ownership
 * from the `UPDATE ... WHERE version = ? RETURNING version` receipt: exactly one row wins, zero rows is
 * `control_conflict`. These tests interleave two real writers over one SQLite database with explicit
 * gates, so the loser holds a stale version at the moment it writes. No timers, no sleeps.
 */

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

function sqliteQuery(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
}

function record(overrides = {}) {
  return {
    ...defaultControlRow("2026-12-09T00:00:00.000Z"),
    ...overrides
  };
}

/**
 * Two control planes over one database. Both read the row before either writes, and writer A always
 * commits first, so B is guaranteed to hold a stale version.
 */
async function racingPlanes({ startState = "running" } = {}) {
  const db = new DatabaseSync(":memory:");
  for (const sql of CONTROL_SCHEMA) db.exec(sql);
  const query = sqliteQuery(db);
  const baseA = createQueryControlRepository({ query });
  const baseB = createQueryControlRepository({ query });

  const seed = createExecutionControls({
    repository: baseA,
    now: () => "2026-12-09T00:00:00.000Z"
  });
  assert.equal((await seed.initialize()).ok, true);
  await baseA.saveSingleton(record({ state: "paused", version: 1 }));
  assert.equal((await seed.resume({ by: "owner" })).ok, true);
  if (startState === "paused") assert.equal((await seed.pause({ by: "owner", reason: "seed" })).ok, true);

  const aLoaded = deferred();
  const bLoaded = deferred();
  const aSaved = deferred();
  let loadedA = false;
  let loadedB = false;
  let savedA = false;

  const interleave = (base, label) => ({
    ...base,
    async loadSingleton(...args) {
      const row = await base.loadSingleton(...args);
      if (label === "a" && !loadedA) {
        loadedA = true;
        aLoaded.resolve();
        await bLoaded.promise;
      } else if (label === "b" && !loadedB) {
        loadedB = true;
        bLoaded.resolve();
        await aSaved.promise;
      }
      return row;
    },
    async saveSingleton(next, options) {
      const result = await base.saveSingleton(next, options);
      if (label === "a" && !savedA) {
        savedA = true;
        aSaved.resolve();
      }
      return result;
    }
  });

  let ms = Date.parse("2026-12-09T00:00:01.000Z");
  const now = () => new Date(ms += 1000).toISOString();
  return {
    db,
    query,
    controlsA: createExecutionControls({ repository: interleave(baseA, "a"), now }),
    controlsB: createExecutionControls({ repository: interleave(baseB, "b"), now }),
    durable: async () => baseA.loadSingleton(),
    events: async () => (await baseA.listEvents({ limit: 20 })).map(event => event.event)
  };
}

test("pause and stop race: exactly one transition wins and the loser gets control_conflict", async () => {
  const plane = await racingPlanes();
  const [paused, stopped] = await Promise.all([
    plane.controlsA.pause({ by: "owner", reason: "race-pause" }),
    plane.controlsB.emergencyStop({ by: "owner", reason: "race-stop" })
  ]);

  assert.equal(paused.ok, true, JSON.stringify(paused));
  assert.equal(paused.state, "paused");
  assert.equal(stopped.ok, false, JSON.stringify(stopped));
  assert.equal(stopped.code, "control_conflict", "the stale writer is told it lost");
  assert.equal(stopped.version ?? null, null, "the loser never learns a winner's version and calls it its own");

  const durable = await plane.durable();
  assert.equal(durable.state, "paused", "durable state matches the winner");
  assert.equal(durable.version, 3, "exactly one version step was committed");
  assert.equal(durable.stopReason ?? null, null, "the losing stop wrote nothing");

  const events = await plane.events();
  assert.deepEqual(events.filter(name => name === "execution.paused").length, 1, "the winner audited its pause");
  assert.equal(events.includes("execution.stopped"), false, "the loser created no success audit event");
  plane.db.close();
});

test("pause and resume race: the winner's transition is durable and the loser is refused", async () => {
  const plane = await racingPlanes({ startState: "paused" });
  const before = await plane.durable();
  assert.equal(before.state, "paused");
  const eventsBefore = await plane.events();
  const pausedBefore = eventsBefore.filter(name => name === "execution.paused").length;
  const resumedBefore = eventsBefore.filter(name => name === "execution.resumed").length;

  const [resumed, paused] = await Promise.all([
    plane.controlsA.resume({ by: "owner" }),
    plane.controlsB.pause({ by: "owner", reason: "race-pause" })
  ]);

  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.state, "running");
  assert.equal(paused.ok, false, JSON.stringify(paused));
  assert.equal(paused.code, "control_conflict");

  const durable = await plane.durable();
  assert.equal(durable.state, "running", "durable state matches the winner");
  assert.equal(durable.version, before.version + 1);
  assert.equal(durable.pausedAt ?? null, null, "no losing pause marker was written");

  const events = await plane.events();
  assert.equal(events.filter(name => name === "execution.resumed").length, resumedBefore + 1, "the winner audited one resume");
  assert.equal(events.filter(name => name === "execution.paused").length, pausedBefore, "the losing pause created no audit event");
  plane.db.close();
});

test("two raw conditional writes: one receipt, one conflict, one stored row", async () => {
  const db = new DatabaseSync(":memory:");
  for (const sql of CONTROL_SCHEMA) db.exec(sql);
  const repository = createQueryControlRepository({ query: sqliteQuery(db) });
  await repository.saveSingleton(record({ state: "running", version: 1 }));

  const first = await repository.saveSingleton(record({ state: "paused", version: 2 }), { expectVersion: 1 });
  const second = await repository.saveSingleton(record({ state: "stopped", version: 3 }), { expectVersion: 1 });
  assert.deepEqual(first, { ok: true, version: 2 });
  assert.equal(second.ok, false);
  assert.equal(second.code, "control_conflict");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_execution_control").get().n, 1);
  assert.equal((await repository.loadSingleton()).state, "paused");
  db.close();
});

test("the RETURNING receipt is read the same way for SQLite rows, positional rows and D1 HTTP rows", async () => {
  // SQLite row objects.
  const rowDb = new DatabaseSync(":memory:");
  for (const sql of CONTROL_SCHEMA) rowDb.exec(sql);
  const rows = createQueryControlRepository({ query: sqliteQuery(rowDb) });
  await rows.saveSingleton(record({ version: 1 }));
  assert.deepEqual(await rows.saveSingleton(record({ version: 2 }), { expectVersion: 1 }), { ok: true, version: 2 });
  assert.equal((await rows.saveSingleton(record({ version: 3 }), { expectVersion: 1 })).code, "control_conflict");
  rowDb.close();

  // Positional rows from a driver that answers with arrays.
  const positional = createQueryControlRepository({
    query: async (sql) => /RETURNING version/.test(sql) ? [[5]] : [[]]
  });
  assert.deepEqual(await positional.saveSingleton(record({ version: 5 }), { expectVersion: 4 }), { ok: true, version: 5 });

  // D1 HTTP: `result[].results` rows, and an empty array for the loser.
  const statements = [];
  const d1Fetch = (rowsForUpdate) => async (_url, init) => {
    const { sql } = JSON.parse(init.body);
    statements.push(sql);
    return {
      ok: true,
      status: 200,
      json: async () => ({ success: true, result: [{ results: rowsForUpdate }] })
    };
  };
  const winner = createD1ControlRepository({
    accountId: "a".repeat(32),
    databaseId: "0fdf1ac9-65a3-4e83-8042-f3fa52282068",
    apiToken: "t".repeat(20),
    fetchImpl: d1Fetch([{ version: 4 }])
  });
  assert.deepEqual(await winner.saveSingleton(record({ version: 4 }), { expectVersion: 3 }), { ok: true, version: 4 });
  assert.match(statements.at(-1), /WHERE id = \? AND version = \? RETURNING version$/);
  assert.equal(statements.some(sql => /^SELECT version/.test(sql)), false, "no later SELECT infers ownership");

  const loser = createD1ControlRepository({
    accountId: "a".repeat(32),
    databaseId: "0fdf1ac9-65a3-4e83-8042-f3fa52282068",
    apiToken: "t".repeat(20),
    fetchImpl: d1Fetch([])
  });
  const refused = await loser.saveSingleton(record({ version: 4 }), { expectVersion: 3 });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "control_conflict");
});
