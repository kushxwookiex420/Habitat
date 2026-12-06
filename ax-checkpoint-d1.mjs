/**
 * Cloudflare D1 checkpoint adapter.
 *
 * Uses only the documented D1 binding surface: db.prepare(sql), statement.bind(...params),
 * statement.all(), statement.first(), statement.run(). It never imports node:sqlite.
 *
 * The local SQLite store in ax-checkpoint-store.mjs implements the same contract, so the runtime can
 * accept either. The D1 path has been exercised against a D1-shaped fake over SQLite; it has not run
 * against a live Cloudflare database.
 */

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS habitat_ax_run_checkpoints (",
  "  checkpoint_id TEXT PRIMARY KEY,",
  "  thread_id TEXT NOT NULL,",
  "  parent_id TEXT,",
  "  owner TEXT NOT NULL,",
  "  thread_state TEXT NOT NULL,",
  "  step TEXT NOT NULL,",
  "  payload TEXT,",
  "  created_at TEXT NOT NULL",
  ");",
  "CREATE INDEX IF NOT EXISTS habitat_ax_run_checkpoints_thread",
  "  ON habitat_ax_run_checkpoints (thread_id, created_at);"
].join("\n");

export class CheckpointConflict extends Error {
  constructor(message) { super(message); this.code = "checkpoint_conflict"; }
}

/** Refuses to touch anything but an explicitly non-production database identity. */
export function assertNonProductionTarget(identity, { expected } = {}) {
  const value = String(identity || "").trim();
  if (!value) throw new CheckpointConflict("database identity is required");
  if (/prod/i.test(value)) throw new CheckpointConflict("refusing a production database identity");
  if (!expected) throw new CheckpointConflict("refusing an unknown database identity");
  if (value !== String(expected).trim()) throw new CheckpointConflict("database identity does not match the approved staging target");
  return true;
}

/** True D1 adapter. `d1` must be the binding object (env.DB). */
export function createD1Checkpoints({ d1, now = () => new Date().toISOString() } = {}) {
  if (!d1 || typeof d1.prepare !== "function") throw new CheckpointConflict("a D1 binding is required");
  const all = async (sql, params = []) => {
    const result = await d1.prepare(sql).bind(...params).all();
    return Array.isArray(result && result.results) ? result.results : [];
  };
  const latest = async (threadId) => (await all(
    "SELECT checkpoint_id, thread_id, parent_id, owner, thread_state, step, payload, created_at " +
    "FROM habitat_ax_run_checkpoints WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    [String(threadId)]
  ))[0] || null;

  return {
    async initialize() {
      // D1 prepare() takes exactly one statement, so table and index are prepared and run separately.
      const statements = SCHEMA.split(";\n").map((part) => part.trim()).filter(Boolean);
      for (const statement of statements) await d1.prepare(statement).run();
      return { ok: true, statements: statements.length };
    },
    async save({ threadId, checkpointId, parentId = null, owner = "runtime", state = {}, step, payload = {} }) {
      if (!threadId || !checkpointId || !step) throw new CheckpointConflict("checkpoint needs threadId, checkpointId and step");
      const existing = await latest(threadId);
      if (existing && existing.owner !== owner) throw new CheckpointConflict("thread owned by " + existing.owner + ", not " + owner);
      if (existing && existing.checkpoint_id === checkpointId) return { ok: true, duplicate: true };
      const at = now();
      await d1.prepare(
        "INSERT INTO habitat_ax_run_checkpoints (checkpoint_id, thread_id, parent_id, owner, thread_state, step, payload, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (checkpoint_id) DO NOTHING"
      ).bind(String(checkpointId), String(threadId), parentId ? String(parentId) : null, String(owner), JSON.stringify(state), String(step), JSON.stringify(payload), at).run();
      return { ok: true, duplicate: false, checkpointId, at };
    },
    async load(threadId) {
      const row = await latest(threadId);
      if (!row) return null;
      return {
        threadId: row.thread_id, checkpointId: row.checkpoint_id, parentId: row.parent_id, owner: row.owner,
        step: row.step, state: JSON.parse(row.thread_state || "{}"), payload: JSON.parse(row.payload || "{}"), at: row.created_at
      };
    },
    async history(threadId) {
      return (await all(
        "SELECT checkpoint_id, parent_id, owner, step, created_at FROM habitat_ax_run_checkpoints WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC",
        [String(threadId)]
      )).map((row) => ({ checkpointId: row.checkpoint_id, parentId: row.parent_id, owner: row.owner, step: row.step, at: row.created_at }));
    },
    /** Explicit ownership transfer used only after a lease has legitimately been reclaimed. */
    async transfer({ threadId, fromOwner, toOwner }) {
      const current = await latest(threadId);
      if (!current) throw new CheckpointConflict("no checkpoint for thread " + threadId);
      if (current.owner !== fromOwner) throw new CheckpointConflict("thread is owned by " + current.owner);
      const at = now();
      await d1.prepare("INSERT INTO habitat_ax_run_checkpoints (checkpoint_id, thread_id, parent_id, owner, thread_state, step, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(String(threadId) + ":transfer:" + at, String(threadId), current.checkpoint_id, String(toOwner), current.thread_state, "transfer", "{}", at).run();
      return { ok: true, owner: toOwner };
    }
  };
}
