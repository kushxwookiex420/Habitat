/**
 * Durable checkpoint store.
 *
 * The SQL is written for D1 (SQLite dialect) so the same statements run against a local SQLite file
 * in tests and against the staging D1 binding after an owner-approved migration. Nothing here
 * executes a migration: the table must already exist.
 *
 * Ownership rule: a thread belongs to the owner recorded on its latest checkpoint. A write from any
 * other owner is rejected as a conflict, so a stale worker cannot advance a reclaimed task.
 */
import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS habitat_ax_run_checkpoints (
  checkpoint_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  parent_id TEXT,
  owner TEXT NOT NULL,
  thread_state TEXT NOT NULL,
  step TEXT NOT NULL,
  payload TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS habitat_ax_run_checkpoints_thread
  ON habitat_ax_run_checkpoints (thread_id, created_at);
`;

export class CheckpointConflict extends Error {
  constructor(message) { super(message); this.code = "checkpoint_conflict"; }
}

export function createSqliteCheckpoints({ path, database = null, now = () => new Date().toISOString() } = {}) {
  const db = database || new DatabaseSync(path);
  db.exec(SCHEMA);

  const all = (sql, params = []) => db.prepare(sql).all(...params);

  const latest = (threadId) => all(
    "SELECT checkpoint_id, thread_id, parent_id, owner, thread_state, step, payload, created_at " +
    "FROM habitat_ax_run_checkpoints WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    [String(threadId)]
  )[0] || null;

  return {
    /** Idempotent: the same checkpoint id returns { duplicate: true } and changes nothing. */
    async save({ threadId, checkpointId, parentId = null, owner = "runtime", state = {}, step, payload = {} }) {
      if (!threadId || !checkpointId || !step) throw new CheckpointConflict("checkpoint needs threadId, checkpointId and step");
      const existing = latest(threadId);
      if (existing && existing.owner !== owner) throw new CheckpointConflict("thread owned by " + existing.owner + ", not " + owner);
      if (existing && existing.checkpoint_id === checkpointId) return { ok: true, duplicate: true };
      const at = now();
      db.prepare(
        "INSERT INTO habitat_ax_run_checkpoints (checkpoint_id, thread_id, parent_id, owner, thread_state, step, payload, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (checkpoint_id) DO NOTHING"
      ).run(String(checkpointId), String(threadId), parentId ? String(parentId) : null, String(owner), JSON.stringify(state), String(step), JSON.stringify(payload), at);
      return { ok: true, duplicate: false, checkpointId, at };
    },
    async load(threadId) {
      const row = latest(threadId);
      if (!row) return null;
      return {
        threadId: row.thread_id,
        checkpointId: row.checkpoint_id,
        parentId: row.parent_id,
        owner: row.owner,
        step: row.step,
        state: JSON.parse(row.thread_state || "{}"),
        payload: JSON.parse(row.payload || "{}"),
        at: row.created_at
      };
    },
    async transfer({ threadId, fromOwner, toOwner }) {
      const current = await latest(threadId);
      if (!current) throw new CheckpointConflict("no checkpoint for thread " + threadId);
      if (current.owner !== fromOwner) throw new CheckpointConflict("thread is owned by " + current.owner);
      const at = now();
      db.prepare(
        "INSERT INTO habitat_ax_run_checkpoints (checkpoint_id, thread_id, parent_id, owner, thread_state, step, payload, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      ).run(String(threadId) + ":transfer:" + at, String(threadId), current.checkpoint_id, String(toOwner), current.thread_state, "transfer", "{}", at);
      return { ok: true, owner: toOwner };
    },
    async history(threadId) {
      return all(
        "SELECT checkpoint_id, parent_id, owner, step, created_at FROM habitat_ax_run_checkpoints WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC",
        [String(threadId)]
      ).map((row) => ({ checkpointId: row.checkpoint_id, parentId: row.parent_id, owner: row.owner, step: row.step, at: row.created_at }));
    },
    close() { if (!database) db.close(); }
  };
}
