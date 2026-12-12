-- 0032: durable artifacts and verification state.
--
-- Additive only. No existing table, column, index or constraint is touched. Content is split into
-- bounded chunks so a single D1 statement stays well under its size limit while an artifact can still
-- be several hundred KiB. Objects are content-addressed (`sha256/<aa>/<digest>`), manifests bind an
-- artifact to one task/objective, and verification state records what an independent process decided.
--
-- The application never applies this migration at startup. It verifies the schema and fails closed
-- until the guarded staging migration workflow has applied it.
CREATE TABLE IF NOT EXISTS habitat_ax_artifact_objects (
  object_key TEXT PRIMARY KEY NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  content_type TEXT NOT NULL,
  chunk_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

-- One immutable binding per task. The primary key is the compare-and-set boundary: an insert with
-- ON CONFLICT DO NOTHING can create it, but no later write can replace its digest or ownership.
CREATE TABLE IF NOT EXISTS habitat_ax_artifact_manifests (
  task_id TEXT PRIMARY KEY NOT NULL,
  sha256 TEXT NOT NULL,
  object_key TEXT NOT NULL,
  name TEXT NOT NULL,
  objective_sha256 TEXT NOT NULL,
  content_type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS habitat_ax_artifact_chunks (
  object_key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  content_b64 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  PRIMARY KEY (object_key, seq)
);

CREATE TABLE IF NOT EXISTS habitat_ax_artifact_verifications (
  task_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  state TEXT NOT NULL,
  verifier_id TEXT NOT NULL,
  objective_sha256 TEXT,
  checks_json TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (task_id, artifact_id)
);

CREATE INDEX IF NOT EXISTS habitat_ax_artifact_objects_created
  ON habitat_ax_artifact_objects (created_at);

CREATE INDEX IF NOT EXISTS habitat_ax_artifact_manifests_created
  ON habitat_ax_artifact_manifests (created_at);

CREATE INDEX IF NOT EXISTS habitat_ax_artifact_verifications_state
  ON habitat_ax_artifact_verifications (state, updated_at);

-- Rollback (safe, additive-only; no existing data is affected):
--   DROP INDEX IF EXISTS habitat_ax_artifact_verifications_state;
--   DROP INDEX IF EXISTS habitat_ax_artifact_manifests_created;
--   DROP INDEX IF EXISTS habitat_ax_artifact_objects_created;
--   DROP TABLE IF EXISTS habitat_ax_artifact_verifications;
--   DROP TABLE IF EXISTS habitat_ax_artifact_manifests;
--   DROP TABLE IF EXISTS habitat_ax_artifact_chunks;
--   DROP TABLE IF EXISTS habitat_ax_artifact_objects;
-- Dropping these tables loses only stored artifacts and their verdicts. Task rows, provider execution
-- records (0031) and evidence elsewhere are unaffected; a verifier without this schema refuses rather
-- than falling back to an ephemeral filesystem.
