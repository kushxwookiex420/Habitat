-- 0044: Mission 197 approval recovery, payload-bound outbox, and single-row revocation.
--
-- Additive over 0043. It adds a canonical intake outbox with a canonical payload digest, a
-- mission-scoped approval identity table, and replaces the mission/ledger triggers that allowed
-- duplicate approval ids, cross-product revocation events, stale outbox payloads, and a revoked
-- mission update with a still-consumed nonce. Existing mission/event/nonce/ledger rows are not
-- rewritten; legacy outbox rows are retained and copied as `legacy-unbound`.
--
-- Rollback to 0043 is destructive to 0044-only tables. BEFORE ANY ROLLBACK, stop runtime writes and
-- export both 0044 recovery tables to durable owner-controlled backup storage:
--   SELECT * FROM habitat_ax_mission_approval_ids ORDER BY mission_id, approval_id;
--   SELECT * FROM habitat_ax_mission_intake_outbox ORDER BY operation_id;
-- Do not silently drop these rows. Approval ids can be backfilled from mission records, but the
-- canonical payload_digest and emitted state of intake outbox rows cannot be reconstructed from the
-- legacy 0043 outbox. Keep the export until 0044 is reapplied and the rows are restored. See
-- scripts/mission-198-d1-assurance.mjs for the repeatable local export/rollback/restore procedure.
--
-- Rollback to 0043 (drop every 0044-created or 0044-replaced trigger, then the 0044 index/tables):
--   DROP TRIGGER IF EXISTS habitat_ax_missions_insert_guard;
--   DROP TRIGGER IF EXISTS habitat_ax_missions_metadata_guard;
--   DROP TRIGGER IF EXISTS habitat_ax_missions_metadata_audit;
--   DROP TRIGGER IF EXISTS habitat_ax_missions_transition_guard;
--   DROP TRIGGER IF EXISTS habitat_ax_missions_transition_audit;
--   DROP TRIGGER IF EXISTS habitat_ax_missions_delete_guard;
--   DROP TRIGGER IF EXISTS habitat_ax_mission_transitions_insert_guard;
--   DROP TRIGGER IF EXISTS habitat_ax_mission_transitions_update_guard;
--   DROP TRIGGER IF EXISTS habitat_ax_mission_transitions_delete_guard;
--   DROP TRIGGER IF EXISTS habitat_ax_missions_approval_ids_insert;
--   DROP TRIGGER IF EXISTS habitat_ax_missions_approval_ids_update;
--   DROP TRIGGER IF EXISTS habitat_ax_mission_approval_ids_insert_guard;
--   DROP TRIGGER IF EXISTS habitat_ax_mission_intake_outbox_insert_guard;
--   DROP TRIGGER IF EXISTS habitat_ax_mission_intake_outbox_update_guard;
--   DROP TRIGGER IF EXISTS habitat_ax_mission_intake_outbox_delete_guard;
--   DROP TRIGGER IF EXISTS habitat_ax_mission_outbox_mirror_insert;
--   DROP TRIGGER IF EXISTS habitat_ax_mission_outbox_mirror_update;
--   DROP TRIGGER IF EXISTS habitat_ax_mission_outbox_mirror_delete;
--   DROP INDEX IF EXISTS habitat_ax_mission_intake_outbox_mission;
--   DROP TABLE IF EXISTS habitat_ax_mission_intake_outbox;
--   DROP TABLE IF EXISTS habitat_ax_mission_approval_ids;
--   -- then re-apply migrations/0043_ax_approval_lifecycle_integrity.sql
-- Rollback preserves missions, events, nonces, consumed transition rows and legacy outbox rows.
-- The legacy outbox mirror keeps copies of 0044 outbox writes, but without the canonical payload_digest
-- or emitted-state provenance; restore from the export to recover those fields.

CREATE TABLE IF NOT EXISTS habitat_ax_mission_outbox (
  operation_id TEXT PRIMARY KEY NOT NULL,
  mission_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('mission.planned')),
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'emitted')),
  created_at TEXT NOT NULL,
  emitted_at TEXT,
  UNIQUE (mission_id, event_type)
);

CREATE INDEX IF NOT EXISTS habitat_ax_mission_outbox_mission
  ON habitat_ax_mission_outbox (mission_id, state);

-- Canonical outbox: payload digest, immutable payload, and one mission.planned row per mission.
CREATE TABLE IF NOT EXISTS habitat_ax_mission_intake_outbox (
  operation_id TEXT PRIMARY KEY NOT NULL,
  mission_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('mission.planned')),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
  payload_digest TEXT NOT NULL CHECK (
    payload_digest = 'legacy-unbound'
    OR (length(payload_digest) = 64 AND payload_digest NOT GLOB '*[^0-9a-f]*')
  ),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'emitted')),
  created_at TEXT NOT NULL,
  emitted_at TEXT,
  UNIQUE (mission_id, event_type)
);

CREATE INDEX IF NOT EXISTS habitat_ax_mission_intake_outbox_mission
  ON habitat_ax_mission_intake_outbox (mission_id, state);

-- Mission-scoped approval identity. A mission cannot contain two approvals with one id.
CREATE TABLE IF NOT EXISTS habitat_ax_mission_approval_ids (
  mission_id TEXT NOT NULL REFERENCES habitat_ax_missions(id) ON DELETE RESTRICT,
  approval_id TEXT NOT NULL CHECK (typeof(approval_id) = 'text' AND length(trim(approval_id)) > 0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (mission_id, approval_id)
);

DROP TRIGGER IF EXISTS habitat_ax_mission_intake_outbox_insert_guard;
DROP TRIGGER IF EXISTS habitat_ax_mission_intake_outbox_update_guard;
DROP TRIGGER IF EXISTS habitat_ax_mission_intake_outbox_delete_guard;
DROP TRIGGER IF EXISTS habitat_ax_mission_outbox_mirror_insert;
DROP TRIGGER IF EXISTS habitat_ax_mission_outbox_mirror_update;
DROP TRIGGER IF EXISTS habitat_ax_mission_outbox_mirror_delete;
DROP TRIGGER IF EXISTS habitat_ax_mission_approval_ids_insert_guard;
DROP TRIGGER IF EXISTS habitat_ax_missions_approval_ids_insert;
DROP TRIGGER IF EXISTS habitat_ax_missions_approval_ids_update;

-- Backfill runs after the install guards are dropped so re-applying 0044 on an upgraded database
-- is idempotent even when legacy rows exist (legacy outbox rows carry the explicit legacy-unbound
-- digest and are never accepted from application writes once the guards below are restored).
INSERT OR IGNORE INTO habitat_ax_mission_approval_ids (mission_id, approval_id, created_at)
SELECT m.id, json_extract(a.value, '$.id'), m.created_at
FROM habitat_ax_missions m, json_each(m.record_json, '$.approvals') a
WHERE json_valid(m.record_json)
  AND typeof(json_extract(a.value, '$.id')) = 'text'
  AND length(trim(json_extract(a.value, '$.id'))) > 0
  AND NOT EXISTS (
    SELECT 1 FROM habitat_ax_mission_approval_ids x
    WHERE x.mission_id = m.id AND x.approval_id = json_extract(a.value, '$.id')
  );

INSERT OR IGNORE INTO habitat_ax_mission_intake_outbox
  (operation_id, mission_id, event_type, payload_json, payload_digest, state, created_at, emitted_at)
SELECT o.operation_id, o.mission_id, o.event_type, o.payload_json, 'legacy-unbound', o.state, o.created_at, o.emitted_at
FROM habitat_ax_mission_outbox o
WHERE NOT EXISTS (
  SELECT 1 FROM habitat_ax_mission_intake_outbox x WHERE x.operation_id = o.operation_id
);

CREATE TRIGGER IF NOT EXISTS habitat_ax_mission_intake_outbox_insert_guard
BEFORE INSERT ON habitat_ax_mission_intake_outbox
BEGIN
  SELECT CASE
    WHEN NEW.state <> 'pending'
      THEN RAISE(ABORT, 'mission_outbox_must_be_pending')
    WHEN NEW.payload_digest = 'legacy-unbound'
      OR length(NEW.payload_digest) <> 64
      OR NEW.payload_digest GLOB '*[^0-9a-f]*'
      THEN RAISE(ABORT, 'mission_outbox_payload_digest_invalid')
    WHEN json_valid(NEW.payload_json) = 0 OR json_type(NEW.payload_json) <> 'object'
      THEN RAISE(ABORT, 'mission_outbox_payload_invalid')
    WHEN EXISTS (SELECT 1 FROM habitat_ax_mission_intake_outbox WHERE operation_id = NEW.operation_id)
      THEN RAISE(ABORT, 'mission_outbox_operation_conflict')
  END;
END;

CREATE TRIGGER IF NOT EXISTS habitat_ax_mission_intake_outbox_update_guard
BEFORE UPDATE ON habitat_ax_mission_intake_outbox
WHEN OLD.operation_id IS NOT NEW.operation_id
  OR OLD.mission_id IS NOT NEW.mission_id
  OR OLD.event_type IS NOT NEW.event_type
  OR OLD.payload_json IS NOT NEW.payload_json
  OR OLD.payload_digest IS NOT NEW.payload_digest
  OR OLD.created_at IS NOT NEW.created_at
  OR OLD.state <> 'pending'
  OR NEW.state <> 'emitted'
  OR NEW.emitted_at IS NULL
  OR OLD.emitted_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'mission_outbox_immutable');
END;

CREATE TRIGGER IF NOT EXISTS habitat_ax_mission_intake_outbox_delete_guard
BEFORE DELETE ON habitat_ax_mission_intake_outbox
WHEN OLD.state <> 'pending'
BEGIN
  SELECT RAISE(ABORT, 'mission_outbox_emitted_immutable');
END;

CREATE TRIGGER IF NOT EXISTS habitat_ax_mission_outbox_mirror_insert
AFTER INSERT ON habitat_ax_mission_intake_outbox
BEGIN
  INSERT OR IGNORE INTO habitat_ax_mission_outbox
    (operation_id, mission_id, event_type, payload_json, state, created_at, emitted_at)
  VALUES (NEW.operation_id, NEW.mission_id, NEW.event_type, NEW.payload_json, NEW.state, NEW.created_at, NEW.emitted_at);
END;

CREATE TRIGGER IF NOT EXISTS habitat_ax_mission_outbox_mirror_update
AFTER UPDATE OF state, emitted_at ON habitat_ax_mission_intake_outbox
BEGIN
  UPDATE habitat_ax_mission_outbox
    SET state = NEW.state, emitted_at = NEW.emitted_at
    WHERE operation_id = NEW.operation_id;
END;

CREATE TRIGGER IF NOT EXISTS habitat_ax_mission_outbox_mirror_delete
AFTER DELETE ON habitat_ax_mission_intake_outbox
WHEN OLD.state = 'pending'
BEGIN
  DELETE FROM habitat_ax_mission_outbox WHERE operation_id = OLD.operation_id AND state = 'pending';
END;

CREATE TRIGGER IF NOT EXISTS habitat_ax_mission_approval_ids_insert_guard
BEFORE INSERT ON habitat_ax_mission_approval_ids
BEGIN
  SELECT CASE
    WHEN typeof(NEW.approval_id) <> 'text' OR length(trim(NEW.approval_id)) = 0
      THEN RAISE(ABORT, 'mission_approval_id_invalid')
    WHEN EXISTS (
      SELECT 1 FROM habitat_ax_mission_approval_ids
      WHERE mission_id = NEW.mission_id AND approval_id = NEW.approval_id
    )
      THEN RAISE(ABORT, 'mission_approval_id_duplicate')
  END;
END;

DROP TRIGGER IF EXISTS habitat_ax_missions_insert_guard;
DROP TRIGGER IF EXISTS habitat_ax_missions_metadata_guard;
DROP TRIGGER IF EXISTS habitat_ax_missions_metadata_audit;
DROP TRIGGER IF EXISTS habitat_ax_missions_transition_guard;
DROP TRIGGER IF EXISTS habitat_ax_missions_transition_audit;
DROP TRIGGER IF EXISTS habitat_ax_missions_delete_guard;
DROP TRIGGER IF EXISTS habitat_ax_mission_transitions_insert_guard;
DROP TRIGGER IF EXISTS habitat_ax_mission_transitions_update_guard;
DROP TRIGGER IF EXISTS habitat_ax_mission_transitions_delete_guard;

CREATE TRIGGER IF NOT EXISTS habitat_ax_missions_insert_guard
BEFORE INSERT ON habitat_ax_missions
BEGIN
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM habitat_ax_missions WHERE id = NEW.id)
      THEN RAISE(ABORT, 'mission_identity_conflict')
    WHEN NEW.status NOT IN ('planned','running','blocked','verification_failed','approval_required','completed','rejected','failed')
      THEN RAISE(ABORT, 'mission_status_invalid')
    WHEN NEW.status IN ('completed','rejected')
      THEN RAISE(ABORT, 'mission_initial_status_not_allowed')
    WHEN typeof(NEW.version) <> 'integer' OR NEW.version < 1 OR NEW.version > 9007199254740991
      THEN RAISE(ABORT, 'mission_version_invalid')
    WHEN json_valid(NEW.record_json) = 0
      OR json_extract(NEW.record_json, '$.status') IS NOT NEW.status
      OR json_extract(NEW.record_json, '$.version') IS NOT NEW.version
      THEN RAISE(ABORT, 'mission_record_mismatch')
    WHEN EXISTS (
      SELECT 1 FROM json_each(NEW.record_json, '$.approvals') a
      WHERE typeof(json_extract(a.value, '$.id')) <> 'text'
        OR length(trim(COALESCE(json_extract(a.value, '$.id'), ''))) = 0
    )
      THEN RAISE(ABORT, 'mission_approval_id_invalid')
    WHEN (SELECT COUNT(*) FROM json_each(NEW.record_json, '$.approvals')) <>
         (SELECT COUNT(DISTINCT json_extract(value, '$.id')) FROM json_each(NEW.record_json, '$.approvals'))
      THEN RAISE(ABORT, 'mission_approval_id_duplicate')
    WHEN EXISTS (
      SELECT 1 FROM habitat_ax_mission_intake_outbox o
      WHERE o.mission_id = NEW.id AND o.event_type = 'mission.planned' AND o.state = 'pending'
        AND (
          json_valid(o.payload_json) = 0 OR json_type(o.payload_json) <> 'object'
          OR (json_type(NEW.record_json, '$.tasks') = 'array'
              AND json_extract(o.payload_json, '$.tasks') IS NOT json_array_length(NEW.record_json, '$.tasks'))
          OR (json_type(NEW.record_json, '$.milestones') = 'array'
              AND json_extract(o.payload_json, '$.milestones') IS NOT json_array_length(NEW.record_json, '$.milestones'))
          OR (json_type(NEW.record_json, '$.approvals') = 'array'
              AND json_extract(o.payload_json, '$.approvals') IS NOT json_array_length(NEW.record_json, '$.approvals'))
        )
    )
      THEN RAISE(ABORT, 'mission_planned_event_payload_mismatch')
    WHEN EXISTS (
      SELECT 1 FROM json_each(NEW.record_json, '$.approvals') a
      WHERE COALESCE(json_extract(a.value, '$.status'), 'pending') <> 'pending'
        OR (json_type(a.value, '$.decision') IS NOT NULL AND json_type(a.value, '$.decision') <> 'null')
        OR json_type(a.value, '$.signed') IS NOT NULL
        OR json_type(a.value, '$.revokedAt') IS NOT NULL
    )
      THEN RAISE(ABORT, 'mission_initial_approval_not_pending')
  END;
  INSERT INTO habitat_ax_mission_events (mission_id, at, type, payload_json)
  SELECT NEW.id, NEW.updated_at, o.event_type, o.payload_json
  FROM habitat_ax_mission_intake_outbox o
  WHERE o.mission_id = NEW.id AND o.event_type = 'mission.planned' AND o.state = 'pending';
  SELECT CASE
    WHEN EXISTS (
      SELECT 1 FROM habitat_ax_mission_intake_outbox o
      WHERE o.mission_id = NEW.id AND o.event_type = 'mission.planned' AND o.state = 'pending'
    ) AND changes() = 0
      THEN RAISE(ABORT, 'mission_planned_event_not_durable')
  END;
  UPDATE habitat_ax_mission_intake_outbox
    SET state = 'emitted', emitted_at = NEW.updated_at
    WHERE mission_id = NEW.id AND event_type = 'mission.planned' AND state = 'pending';
END;

CREATE TRIGGER IF NOT EXISTS habitat_ax_missions_metadata_guard
BEFORE UPDATE ON habitat_ax_missions
WHEN OLD.status = NEW.status
BEGIN
  SELECT CASE
    WHEN NEW.id IS NOT OLD.id
      THEN RAISE(ABORT, 'mission_identity_immutable')
    WHEN NEW.status NOT IN ('planned','running','blocked','verification_failed','approval_required','completed','rejected','failed')
      THEN RAISE(ABORT, 'mission_status_invalid')
    WHEN typeof(NEW.version) <> 'integer' OR NEW.version < 1 OR NEW.version > 9007199254740991 OR NEW.version <> OLD.version + 1
      THEN RAISE(ABORT, 'mission_version_invalid')
    WHEN json_valid(NEW.record_json) = 0
      OR json_extract(NEW.record_json, '$.status') IS NOT NEW.status
      OR json_extract(NEW.record_json, '$.version') IS NOT NEW.version
      THEN RAISE(ABORT, 'mission_record_mismatch')
    WHEN EXISTS (
      SELECT 1 FROM json_each(OLD.record_json, '$.approvals') a
      WHERE typeof(json_extract(a.value, '$.id')) <> 'text'
        OR length(trim(COALESCE(json_extract(a.value, '$.id'), ''))) = 0
    ) OR EXISTS (
      SELECT 1 FROM json_each(NEW.record_json, '$.approvals') a
      WHERE typeof(json_extract(a.value, '$.id')) <> 'text'
        OR length(trim(COALESCE(json_extract(a.value, '$.id'), ''))) = 0
    )
      THEN RAISE(ABORT, 'mission_approval_id_invalid')
    WHEN (SELECT COUNT(*) FROM json_each(OLD.record_json, '$.approvals')) <>
         (SELECT COUNT(DISTINCT json_extract(value, '$.id')) FROM json_each(OLD.record_json, '$.approvals'))
      OR (SELECT COUNT(*) FROM json_each(NEW.record_json, '$.approvals')) <>
         (SELECT COUNT(DISTINCT json_extract(value, '$.id')) FROM json_each(NEW.record_json, '$.approvals'))
      THEN RAISE(ABORT, 'mission_approval_id_duplicate')
    WHEN EXISTS (
      SELECT 1 FROM json_each(NEW.record_json, '$.approvals') n
      WHERE NOT EXISTS (
        SELECT 1 FROM json_each(OLD.record_json, '$.approvals') o
        WHERE json_extract(o.value, '$.id') IS json_extract(n.value, '$.id')
      )
    ) OR EXISTS (
      SELECT 1 FROM json_each(OLD.record_json, '$.approvals') o
      WHERE NOT EXISTS (
        SELECT 1 FROM json_each(NEW.record_json, '$.approvals') n
        WHERE json_extract(n.value, '$.id') IS json_extract(o.value, '$.id')
      )
    )
      THEN RAISE(ABORT, 'mission_approval_metadata_immutable')
    WHEN EXISTS (
      SELECT 1 FROM json_each(NEW.record_json, '$.approvals') n
      JOIN json_each(OLD.record_json, '$.approvals') o
        ON json_extract(o.value, '$.id') IS json_extract(n.value, '$.id')
      WHERE COALESCE(json_extract(n.value, '$.status'), 'pending') = 'approved'
        AND COALESCE(json_extract(o.value, '$.status'), 'pending') <> 'approved'
        AND (
          COALESCE(json_extract(o.value, '$.status'), 'pending') <> 'pending'
          OR COALESCE(json_extract(n.value, '$.decision'), '') <> 'approved'
        )
    )
      THEN RAISE(ABORT, 'mission_approval_transition_denied')
    WHEN EXISTS (
      SELECT 1 FROM json_each(NEW.record_json, '$.approvals') n
      JOIN json_each(OLD.record_json, '$.approvals') o
        ON json_extract(o.value, '$.id') IS json_extract(n.value, '$.id')
      WHERE COALESCE(json_extract(n.value, '$.status'), 'pending') = 'approved'
        AND COALESCE(json_extract(o.value, '$.status'), 'pending') <> 'approved'
        AND NOT EXISTS (
          SELECT 1 FROM habitat_ax_approval_nonces x
          WHERE x.mission_id = NEW.id
            AND x.approval_id = json_extract(n.value, '$.id')
            AND x.nonce = json_extract(n.value, '$.signed.nonce')
            AND x.status = 'consumed'
            AND x.decision = 'approve'
        )
    )
      THEN RAISE(ABORT, 'mission_approval_event_authorization_required')
    WHEN EXISTS (
      SELECT 1 FROM json_each(NEW.record_json, '$.approvals') n
      JOIN json_each(OLD.record_json, '$.approvals') o
        ON json_extract(o.value, '$.id') IS json_extract(n.value, '$.id')
      WHERE COALESCE(json_extract(n.value, '$.status'), 'pending') = 'revoked'
        AND COALESCE(json_extract(o.value, '$.status'), 'pending') <> 'revoked'
        AND (
          COALESCE(json_extract(o.value, '$.status'), 'pending') NOT IN ('pending', 'approved')
          OR COALESCE(json_extract(n.value, '$.decision'), '') <> 'revoked'
          OR length(trim(COALESCE(json_extract(n.value, '$.revokedAt'), ''))) = 0
          OR length(trim(COALESCE(json_extract(n.value, '$.revokedBy'), ''))) = 0
          OR COALESCE(json_extract(n.value, '$.signed'), '') IS NOT COALESCE(json_extract(o.value, '$.signed'), '')
        )
    )
      THEN RAISE(ABORT, 'mission_approval_transition_denied')
    WHEN (
      SELECT COUNT(*)
      FROM json_each(NEW.record_json, '$.approvals') n
      JOIN json_each(OLD.record_json, '$.approvals') o
        ON json_extract(o.value, '$.id') IS json_extract(n.value, '$.id')
      WHERE json_extract(n.value, '$.status') = 'revoked'
        AND COALESCE(json_extract(o.value, '$.status'), 'pending') <> 'revoked'
    ) > 1
      THEN RAISE(ABORT, 'mission_approval_revocation_ambiguous')
    WHEN json_extract(NEW.record_json, '$.approvals') IS NOT json_extract(OLD.record_json, '$.approvals')
      AND EXISTS (
      SELECT 1 FROM json_each(NEW.record_json, '$.approvals') n
      JOIN json_each(OLD.record_json, '$.approvals') o
        ON json_extract(o.value, '$.id') IS json_extract(n.value, '$.id')
      WHERE json(n.value) IS NOT json(o.value)
        AND NOT (
          COALESCE(json_extract(o.value, '$.status'), 'pending') = 'pending'
          AND COALESCE(json_extract(n.value, '$.status'), 'pending') = 'approved'
          AND COALESCE(json_extract(n.value, '$.decision'), '') = 'approved'
          AND json_extract(n.value, '$.expiresAt') IS json_extract(o.value, '$.expiresAt')
          AND EXISTS (
            SELECT 1 FROM habitat_ax_approval_nonces x
            WHERE x.mission_id = NEW.id
              AND x.approval_id = json_extract(n.value, '$.id')
              AND x.nonce = json_extract(n.value, '$.signed.nonce')
              AND x.status = 'consumed'
              AND x.decision = 'approve'
          )
        )
        AND NOT (
          COALESCE(json_extract(o.value, '$.status'), 'pending') IN ('pending', 'approved')
          AND COALESCE(json_extract(n.value, '$.status'), 'pending') = 'revoked'
          AND COALESCE(json_extract(n.value, '$.decision'), '') = 'revoked'
          AND length(trim(COALESCE(json_extract(n.value, '$.revokedAt'), ''))) > 0
          AND length(trim(COALESCE(json_extract(n.value, '$.revokedBy'), ''))) > 0
          AND COALESCE(json_extract(n.value, '$.signed'), '') IS COALESCE(json_extract(o.value, '$.signed'), '')
        )
    )
      THEN RAISE(ABORT, 'mission_approval_metadata_immutable')
  END;
END;

CREATE TRIGGER IF NOT EXISTS habitat_ax_missions_metadata_audit
AFTER UPDATE OF status, record_json ON habitat_ax_missions
WHEN OLD.status = NEW.status
BEGIN
  INSERT INTO habitat_ax_mission_events (mission_id, at, type, payload_json)
  SELECT NEW.id, NEW.updated_at, 'mission.approved',
         json_object('by', COALESCE(json_extract(a.value, '$.decidedBy'), 'owner'),
                     'approvalId', x.approval_id, 'nonce', x.nonce)
  FROM habitat_ax_approval_nonces x
  JOIN json_each(NEW.record_json, '$.approvals') a
    ON json_extract(a.value, '$.id') = x.approval_id
   AND json_extract(a.value, '$.signed.nonce') = x.nonce
  WHERE x.mission_id = NEW.id
    AND x.status = 'consumed'
    AND x.decision = 'approve'
    AND json_extract(a.value, '$.status') = 'approved'
    AND json_extract(a.value, '$.decision') = 'approved'
    AND NOT EXISTS (
      SELECT 1 FROM json_each(OLD.record_json, '$.approvals') o
      WHERE json_extract(o.value, '$.id') = x.approval_id
        AND json_extract(o.value, '$.status') = 'approved'
    )
    AND NOT EXISTS (
      SELECT 1 FROM habitat_ax_mission_events e
      WHERE e.mission_id = NEW.id
        AND e.type = 'mission.approved'
        AND json_extract(e.payload_json, '$.nonce') = x.nonce
    )
  GROUP BY x.nonce;
  SELECT CASE
    WHEN EXISTS (
      SELECT 1 FROM json_each(NEW.record_json, '$.approvals') n
      LEFT JOIN json_each(OLD.record_json, '$.approvals') o
        ON json_extract(o.value, '$.id') = json_extract(n.value, '$.id')
      WHERE json_extract(n.value, '$.status') = 'approved'
        AND (o.value IS NULL OR json_extract(o.value, '$.status') IS NOT 'approved')
    ) AND changes() = 0
      THEN RAISE(ABORT, 'mission_approval_event_not_durable')
  END;
  INSERT INTO habitat_ax_mission_events (mission_id, at, type, payload_json)
  SELECT NEW.id, NEW.updated_at, 'mission.approval_revoked',
         json_object('approvalId', json_extract(n.value, '$.id'),
                     'taskId', json_extract(n.value, '$.taskId'),
                     'by', json_extract(n.value, '$.revokedBy'),
                     'reason', json_extract(n.value, '$.revokeReason'))
  FROM json_each(NEW.record_json, '$.approvals') n
  JOIN json_each(OLD.record_json, '$.approvals') o
    ON json_extract(o.value, '$.id') = json_extract(n.value, '$.id')
  WHERE json_extract(n.value, '$.status') = 'revoked'
    AND COALESCE(json_extract(o.value, '$.status'), 'pending') <> 'revoked'
    AND NOT EXISTS (
      SELECT 1 FROM habitat_ax_mission_events e
      WHERE e.mission_id = NEW.id
        AND e.type = 'mission.approval_revoked'
        AND json_extract(e.payload_json, '$.approvalId') = json_extract(n.value, '$.id')
    )
  GROUP BY json_extract(n.value, '$.id');
  SELECT CASE
    WHEN EXISTS (
      SELECT 1 FROM json_each(NEW.record_json, '$.approvals') n
      JOIN json_each(OLD.record_json, '$.approvals') o
        ON json_extract(o.value, '$.id') = json_extract(n.value, '$.id')
      WHERE json_extract(n.value, '$.status') = 'revoked'
        AND COALESCE(json_extract(o.value, '$.status'), 'pending') <> 'revoked'
    ) AND changes() = 0
      THEN RAISE(ABORT, 'mission_approval_event_not_durable')
  END;
  UPDATE habitat_ax_approval_nonces
    SET status = 'revoked',
        revoked_at = COALESCE((
          SELECT json_extract(n2.value, '$.revokedAt')
          FROM json_each(NEW.record_json, '$.approvals') n2
          WHERE json_extract(n2.value, '$.id') = habitat_ax_approval_nonces.approval_id
        ), NEW.updated_at),
        revoke_reason = (
          SELECT json_extract(n2.value, '$.revokeReason')
          FROM json_each(NEW.record_json, '$.approvals') n2
          WHERE json_extract(n2.value, '$.id') = habitat_ax_approval_nonces.approval_id
        )
    WHERE mission_id = NEW.id
      AND status = 'consumed'
      AND approval_id IN (
        SELECT json_extract(n.value, '$.id')
        FROM json_each(NEW.record_json, '$.approvals') n
        JOIN json_each(OLD.record_json, '$.approvals') o
          ON json_extract(o.value, '$.id') = json_extract(n.value, '$.id')
        WHERE json_extract(n.value, '$.status') = 'revoked'
          AND COALESCE(json_extract(o.value, '$.status'), 'pending') <> 'revoked'
      );
END;

CREATE TRIGGER IF NOT EXISTS habitat_ax_missions_transition_guard
BEFORE UPDATE ON habitat_ax_missions
WHEN OLD.status <> NEW.status
BEGIN
  SELECT CASE
    WHEN NEW.id IS NOT OLD.id
      THEN RAISE(ABORT, 'mission_identity_immutable')
    WHEN OLD.status NOT IN ('planned','running','blocked','verification_failed','approval_required','completed','rejected','failed')
      THEN RAISE(ABORT, 'mission_status_invalid')
    WHEN NEW.status NOT IN ('planned','running','blocked','verification_failed','approval_required','completed','rejected','failed')
      THEN RAISE(ABORT, 'mission_status_invalid')
    WHEN typeof(NEW.version) <> 'integer' OR NEW.version < 1 OR NEW.version > 9007199254740991 OR NEW.version <> OLD.version + 1
      THEN RAISE(ABORT, 'mission_version_invalid')
    WHEN json_valid(NEW.record_json) = 0
      OR json_extract(NEW.record_json, '$.status') IS NOT NEW.status
      OR json_extract(NEW.record_json, '$.version') IS NOT NEW.version
      THEN RAISE(ABORT, 'mission_record_mismatch')
    WHEN EXISTS (
      SELECT 1 FROM json_each(OLD.record_json, '$.approvals') a
      WHERE typeof(json_extract(a.value, '$.id')) <> 'text'
        OR length(trim(COALESCE(json_extract(a.value, '$.id'), ''))) = 0
    ) OR EXISTS (
      SELECT 1 FROM json_each(NEW.record_json, '$.approvals') a
      WHERE typeof(json_extract(a.value, '$.id')) <> 'text'
        OR length(trim(COALESCE(json_extract(a.value, '$.id'), ''))) = 0
    )
      THEN RAISE(ABORT, 'mission_approval_id_invalid')
    WHEN (SELECT COUNT(*) FROM json_each(OLD.record_json, '$.approvals')) <>
         (SELECT COUNT(DISTINCT json_extract(value, '$.id')) FROM json_each(OLD.record_json, '$.approvals'))
      OR (SELECT COUNT(*) FROM json_each(NEW.record_json, '$.approvals')) <>
         (SELECT COUNT(DISTINCT json_extract(value, '$.id')) FROM json_each(NEW.record_json, '$.approvals'))
      THEN RAISE(ABORT, 'mission_approval_id_duplicate')
    WHEN NOT EXISTS (
      SELECT 1 FROM habitat_ax_mission_transitions t
      WHERE t.mission_id = OLD.id
        AND t.expected_version = OLD.version
        AND t.next_version = NEW.version
        AND t.from_status = OLD.status
        AND t.to_status = NEW.status
        AND t.consumed_at IS NULL
    )
      THEN RAISE(ABORT, 'mission_transition_denied')
    WHEN EXISTS (
      SELECT 1 FROM habitat_ax_mission_transitions t
      WHERE t.mission_id = OLD.id
        AND t.expected_version = OLD.version
        AND t.next_version = NEW.version
        AND t.from_status = OLD.status
        AND t.to_status = NEW.status
        AND t.consumed_at IS NULL
        AND t.transition_type = 'owner_approval'
    ) AND NOT EXISTS (
      SELECT 1 FROM habitat_ax_mission_transitions t
      WHERE t.mission_id = OLD.id
        AND t.expected_version = OLD.version
        AND t.next_version = NEW.version
        AND t.from_status = OLD.status
        AND t.to_status = NEW.status
        AND t.consumed_at IS NULL
        AND t.transition_type = 'owner_approval'
        AND (
          (NEW.status = 'running' AND (t.event_type = 'mission.approved' OR t.extra_event_type = 'mission.approved'))
          OR (NEW.status = 'rejected' AND (t.event_type = 'mission.rejected' OR t.extra_event_type = 'mission.rejected'))
        )
    )
      THEN RAISE(ABORT, 'mission_approval_event_required')
    WHEN NOT EXISTS (
      SELECT 1 FROM habitat_ax_mission_transitions t
      WHERE t.mission_id = OLD.id
        AND t.expected_version = OLD.version
        AND t.next_version = NEW.version
        AND t.from_status = OLD.status
        AND t.to_status = NEW.status
        AND t.consumed_at IS NULL
        AND length(trim(COALESCE(t.reason, ''))) > 0
        AND (
          (
            t.transition_type IN ('execute','external_outcome')
            AND OLD.status IN ('planned','running')
            AND NEW.status IN ('planned','running','blocked','verification_failed','approval_required','completed','failed')
          )
          OR (
            t.transition_type = 'repair'
            AND OLD.status IN ('failed','verification_failed')
            AND NEW.status = 'running'
          )
          OR (
            t.transition_type = 'owner_approval'
            AND OLD.status IN ('approval_required','running')
            AND NEW.status IN ('running','rejected')
            AND json_valid(t.authority_json)
            AND json_extract(t.authority_json, '$.kind') = 'owner_attestation'
            AND json_extract(t.authority_json, '$.verified') = 1
            AND length(trim(COALESCE(json_extract(t.authority_json, '$.actor'), ''))) > 0
            AND trim(COALESCE(json_extract(t.authority_json, '$.actor'), '')) = trim(t.actor)
          )
        )
    )
      THEN RAISE(ABORT, 'mission_transition_denied')
    WHEN NEW.status = 'completed' AND NOT EXISTS (
      SELECT 1 FROM habitat_ax_mission_transitions t
      WHERE t.mission_id = OLD.id
        AND t.expected_version = OLD.version
        AND t.to_status = 'completed'
        AND t.consumed_at IS NULL
        AND (t.event_type = 'mission.completed' OR t.extra_event_type = 'mission.completed')
    )
      THEN RAISE(ABORT, 'mission_completion_event_required')
    WHEN NOT EXISTS (
      SELECT 1 FROM habitat_ax_mission_transitions t
      WHERE t.mission_id = OLD.id
        AND t.expected_version = OLD.version
        AND t.next_version = NEW.version
        AND t.from_status = OLD.status
        AND t.to_status = NEW.status
        AND t.consumed_at IS NULL
        AND t.transition_type = 'owner_approval'
    ) AND json_extract(NEW.record_json, '$.approvals') IS NOT json_extract(OLD.record_json, '$.approvals') AND (
      EXISTS (
        SELECT 1 FROM json_each(NEW.record_json, '$.approvals') n
        WHERE NOT EXISTS (
          SELECT 1 FROM json_each(OLD.record_json, '$.approvals') o
          WHERE json_extract(o.value, '$.id') IS json_extract(n.value, '$.id')
        )
      )
      OR EXISTS (
        SELECT 1 FROM json_each(OLD.record_json, '$.approvals') o
        WHERE NOT EXISTS (
          SELECT 1 FROM json_each(NEW.record_json, '$.approvals') n
          WHERE json_extract(n.value, '$.id') IS json_extract(o.value, '$.id')
        )
      )
      OR EXISTS (
        SELECT 1 FROM json_each(NEW.record_json, '$.approvals') n
        JOIN json_each(OLD.record_json, '$.approvals') o
          ON json_extract(o.value, '$.id') IS json_extract(n.value, '$.id')
        WHERE json(n.value) IS NOT json(o.value)
      )
    )
      THEN RAISE(ABORT, 'mission_approval_metadata_immutable')
    WHEN EXISTS (
      SELECT 1 FROM habitat_ax_mission_transitions t
      WHERE t.mission_id = OLD.id
        AND t.expected_version = OLD.version
        AND t.next_version = NEW.version
        AND t.from_status = OLD.status
        AND t.to_status = NEW.status
        AND t.consumed_at IS NULL
        AND t.transition_type = 'owner_approval'
    ) AND (
      (
        EXISTS (
          SELECT 1 FROM json_each(NEW.record_json, '$.approvals') n
          WHERE NOT EXISTS (
            SELECT 1 FROM json_each(OLD.record_json, '$.approvals') o
            WHERE json_extract(o.value, '$.id') IS json_extract(n.value, '$.id')
          )
        )
        OR EXISTS (
          SELECT 1 FROM json_each(OLD.record_json, '$.approvals') o
          WHERE NOT EXISTS (
            SELECT 1 FROM json_each(NEW.record_json, '$.approvals') n
            WHERE json_extract(n.value, '$.id') IS json_extract(o.value, '$.id')
          )
        )
        OR (
          SELECT COUNT(*) FROM json_each(NEW.record_json, '$.approvals') n
          JOIN json_each(OLD.record_json, '$.approvals') o
            ON json_extract(o.value, '$.id') IS json_extract(n.value, '$.id')
          WHERE json(n.value) IS NOT json(o.value)
        ) <> 1
      )
      OR NOT EXISTS (
        SELECT 1 FROM habitat_ax_mission_transitions t
        JOIN json_each(NEW.record_json, '$.approvals') n
          ON json_extract(n.value, '$.id') = json_extract(t.event_payload_json, '$.approvalId')
        JOIN json_each(OLD.record_json, '$.approvals') o
          ON json_extract(o.value, '$.id') = json_extract(n.value, '$.id')
        JOIN habitat_ax_approval_nonces x
          ON x.nonce = json_extract(t.event_payload_json, '$.nonce')
         AND x.mission_id = OLD.id
         AND x.approval_id = json_extract(n.value, '$.id')
         AND x.status = 'consumed'
        WHERE t.mission_id = OLD.id
          AND t.expected_version = OLD.version
          AND t.next_version = NEW.version
          AND t.from_status = OLD.status
          AND t.to_status = NEW.status
          AND t.consumed_at IS NULL
          AND t.transition_type = 'owner_approval'
          AND json_valid(t.event_payload_json)
          AND length(trim(COALESCE(json_extract(t.event_payload_json, '$.nonce'), ''))) > 0
          AND length(trim(COALESCE(json_extract(t.event_payload_json, '$.approvalId'), ''))) > 0
          AND json_extract(n.value, '$.signed.nonce') = x.nonce
          AND x.decision = CASE WHEN NEW.status = 'running' THEN 'approve' ELSE 'reject' END
          AND json_extract(n.value, '$.status') = CASE WHEN NEW.status = 'running' THEN 'approved' ELSE 'rejected' END
          AND json_extract(n.value, '$.decision') = CASE WHEN NEW.status = 'running' THEN 'approved' ELSE 'rejected' END
          AND COALESCE(json_extract(o.value, '$.status'), 'pending') = 'pending'
          AND json_extract(n.value, '$.expiresAt') IS json_extract(o.value, '$.expiresAt')
      )
    )
      THEN RAISE(ABORT, 'mission_approval_transition_denied')
  END;
END;

CREATE TRIGGER IF NOT EXISTS habitat_ax_missions_transition_audit
AFTER UPDATE OF status ON habitat_ax_missions
WHEN OLD.status <> NEW.status
BEGIN
  UPDATE habitat_ax_mission_transitions
    SET consumed_at = NEW.updated_at, consumed_version = NEW.version
    WHERE mission_id = OLD.id AND expected_version = OLD.version AND consumed_at IS NULL;
  INSERT INTO habitat_ax_mission_events (mission_id, at, type, payload_json)
    SELECT NEW.id, NEW.updated_at, t.event_type, COALESCE(t.event_payload_json, '{}')
    FROM habitat_ax_mission_transitions t
    WHERE t.mission_id = OLD.id
      AND t.expected_version = OLD.version
      AND t.consumed_version = NEW.version
      AND t.event_type IS NOT NULL;
  SELECT CASE
    WHEN EXISTS (
      SELECT 1 FROM habitat_ax_mission_transitions t
      WHERE t.mission_id = OLD.id AND t.expected_version = OLD.version
        AND t.consumed_version = NEW.version AND t.event_type IS NOT NULL
    ) AND changes() = 0
      THEN RAISE(ABORT, 'mission_transition_event_not_durable')
  END;
  INSERT INTO habitat_ax_mission_events (mission_id, at, type, payload_json)
    SELECT NEW.id, NEW.updated_at, t.extra_event_type, COALESCE(t.extra_event_payload_json, '{}')
    FROM habitat_ax_mission_transitions t
    WHERE t.mission_id = OLD.id
      AND t.expected_version = OLD.version
      AND t.consumed_version = NEW.version
      AND t.extra_event_type IS NOT NULL;
  SELECT CASE
    WHEN EXISTS (
      SELECT 1 FROM habitat_ax_mission_transitions t
      WHERE t.mission_id = OLD.id AND t.expected_version = OLD.version
        AND t.consumed_version = NEW.version AND t.extra_event_type IS NOT NULL
    ) AND changes() = 0
      THEN RAISE(ABORT, 'mission_transition_event_not_durable')
  END;
END;

CREATE TRIGGER IF NOT EXISTS habitat_ax_missions_delete_guard
BEFORE DELETE ON habitat_ax_missions
BEGIN
  SELECT RAISE(ABORT, 'mission_delete_forbidden');
END;

CREATE TRIGGER IF NOT EXISTS habitat_ax_mission_transitions_insert_guard
BEFORE INSERT ON habitat_ax_mission_transitions
BEGIN
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM habitat_ax_missions m
      WHERE m.id = NEW.mission_id
        AND m.status = NEW.from_status
        AND m.version = NEW.expected_version
    )
      THEN RAISE(ABORT, 'mission_transition_mission_mismatch')
    WHEN NEW.consumed_at IS NOT NULL OR NEW.consumed_version IS NOT NULL
      THEN RAISE(ABORT, 'mission_transition_must_be_pending')
    WHEN NEW.transition_type = 'owner_approval' AND (
      json_valid(NEW.authority_json) = 0
      OR json_extract(NEW.authority_json, '$.kind') <> 'owner_attestation'
      OR json_extract(NEW.authority_json, '$.verified') <> 1
      OR length(trim(COALESCE(json_extract(NEW.authority_json, '$.actor'), ''))) = 0
      OR trim(COALESCE(json_extract(NEW.authority_json, '$.actor'), '')) <> trim(NEW.actor)
    )
      THEN RAISE(ABORT, 'mission_transition_denied')
    WHEN NEW.transition_type = 'owner_approval' AND (
      NEW.to_status NOT IN ('running', 'rejected')
      OR length(trim(COALESCE(json_extract(NEW.event_payload_json, '$.nonce'), ''))) = 0
      OR length(trim(COALESCE(json_extract(NEW.event_payload_json, '$.approvalId'), ''))) = 0
      OR NOT EXISTS (
        SELECT 1 FROM habitat_ax_approval_nonces x
        WHERE x.mission_id = NEW.mission_id
          AND x.nonce = json_extract(NEW.event_payload_json, '$.nonce')
          AND x.approval_id = json_extract(NEW.event_payload_json, '$.approvalId')
          AND x.status = 'consumed'
          AND x.decision = CASE WHEN NEW.to_status = 'running' THEN 'approve' ELSE 'reject' END
      )
      OR NOT (
        (NEW.to_status = 'running' AND (NEW.event_type = 'mission.approved' OR NEW.extra_event_type = 'mission.approved'))
        OR (NEW.to_status = 'rejected' AND (NEW.event_type = 'mission.rejected' OR NEW.extra_event_type = 'mission.rejected'))
      )
    )
      THEN RAISE(ABORT, 'mission_approval_event_authorization_required')
  END;
END;

CREATE TRIGGER IF NOT EXISTS habitat_ax_mission_transitions_update_guard
BEFORE UPDATE ON habitat_ax_mission_transitions
WHEN OLD.consumed_at IS NOT NULL
  OR NEW.transition_id IS NOT OLD.transition_id
  OR NEW.mission_id IS NOT OLD.mission_id
  OR NEW.from_status IS NOT OLD.from_status
  OR NEW.to_status IS NOT OLD.to_status
  OR NEW.expected_version IS NOT OLD.expected_version
  OR NEW.next_version IS NOT OLD.next_version
  OR NEW.transition_type IS NOT OLD.transition_type
  OR NEW.actor IS NOT OLD.actor
  OR NEW.authority_json IS NOT OLD.authority_json
  OR NEW.reason IS NOT OLD.reason
  OR NEW.evidence_json IS NOT OLD.evidence_json
  OR NEW.event_type IS NOT OLD.event_type
  OR NEW.event_payload_json IS NOT OLD.event_payload_json
  OR NEW.extra_event_type IS NOT OLD.extra_event_type
  OR NEW.extra_event_payload_json IS NOT OLD.extra_event_payload_json
  OR NEW.created_at IS NOT OLD.created_at
  OR (NEW.consumed_at IS NOT NULL AND NEW.consumed_version IS NOT OLD.next_version)
  OR (NEW.consumed_at IS NULL AND NEW.consumed_version IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'mission_transition_immutable');
END;

CREATE TRIGGER IF NOT EXISTS habitat_ax_mission_transitions_delete_guard
BEFORE DELETE ON habitat_ax_mission_transitions
WHEN OLD.consumed_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'mission_transition_audit_immutable');
END;

CREATE TRIGGER IF NOT EXISTS habitat_ax_missions_approval_ids_insert
AFTER INSERT ON habitat_ax_missions
BEGIN
  INSERT INTO habitat_ax_mission_approval_ids (mission_id, approval_id, created_at)
  SELECT NEW.id, json_extract(a.value, '$.id'), NEW.created_at
  FROM json_each(NEW.record_json, '$.approvals') a;
END;

CREATE TRIGGER IF NOT EXISTS habitat_ax_missions_approval_ids_update
AFTER UPDATE OF record_json ON habitat_ax_missions
BEGIN
  DELETE FROM habitat_ax_mission_approval_ids WHERE mission_id = NEW.id;
  INSERT INTO habitat_ax_mission_approval_ids (mission_id, approval_id, created_at)
  SELECT NEW.id, json_extract(a.value, '$.id'), NEW.created_at
  FROM json_each(NEW.record_json, '$.approvals') a;
END;
