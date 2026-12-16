-- 0042: Mission 191 authoritative mission-transition boundary.
--
-- This migration is additive. It does not rewrite existing mission rows. It adds one durable
-- transition-authorization ledger and database guards on habitat_ax_missions so direct SQL and
-- repository callers share the same canonical status, explicit-transition, version-progression and
-- completion-event rules.
--
-- Canonical statuses (same set as MISSION_STATUSES):
--   planned, running, blocked, verification_failed, approval_required, completed, rejected, failed
--
-- Database limitations, stated explicitly:
--   * SQLite/D1 triggers cannot authenticate a caller or verify an owner signature. The trigger
--     requires a matching transition ledger row with verified owner-attestation fields for owner
--     approval, but a principal that can write arbitrary SQL to both tables can forge that row.
--     Application authorization (signed owner attestation) remains the authenticating control.
--   * The trigger enforces the complete transition graph, exact status/version compare-and-swap,
--     canonical statuses, record_json/column agreement, one-time ledger consumption and atomic
--     mission.completed event insertion for transitions to completed.
--
-- Rollback (safe, additive-only):
--   DROP TRIGGER IF EXISTS habitat_ax_missions_transition_audit;
--   DROP TRIGGER IF EXISTS habitat_ax_missions_metadata_guard;
--   DROP TRIGGER IF EXISTS habitat_ax_missions_transition_guard;
--   DROP TRIGGER IF EXISTS habitat_ax_missions_insert_guard;
--   DROP TRIGGER IF EXISTS habitat_ax_mission_transitions_delete_guard;
--   DROP TRIGGER IF EXISTS habitat_ax_mission_transitions_update_guard;
--   DROP INDEX IF EXISTS habitat_ax_mission_transitions_status;
--   DROP TABLE IF EXISTS habitat_ax_mission_transitions;
-- Existing mission rows, mission events and approval nonces are unaffected. A rollback removes
-- database enforcement and audit authorization history; it does not change a mission status.

CREATE TABLE IF NOT EXISTS habitat_ax_mission_transitions (
  transition_id TEXT PRIMARY KEY NOT NULL,
  mission_id TEXT NOT NULL,
  from_status TEXT NOT NULL CHECK (from_status IN ('planned','running','blocked','verification_failed','approval_required','completed','rejected','failed')),
  to_status TEXT NOT NULL CHECK (to_status IN ('planned','running','blocked','verification_failed','approval_required','completed','rejected','failed')),
  expected_version INTEGER NOT NULL CHECK (typeof(expected_version) = 'integer' AND expected_version >= 1),
  next_version INTEGER NOT NULL CHECK (typeof(next_version) = 'integer' AND next_version = expected_version + 1),
  transition_type TEXT NOT NULL CHECK (transition_type IN ('execute','external_outcome','owner_approval','repair')),
  actor TEXT NOT NULL CHECK (length(trim(actor)) > 0),
  authority_json TEXT NOT NULL DEFAULT '{}',
  reason TEXT,
  evidence_json TEXT NOT NULL DEFAULT '{}',
  event_type TEXT,
  event_payload_json TEXT,
  extra_event_type TEXT,
  extra_event_payload_json TEXT,
  created_at TEXT NOT NULL,
  consumed_at TEXT,
  consumed_version INTEGER,
  UNIQUE (mission_id, expected_version)
);

CREATE INDEX IF NOT EXISTS habitat_ax_mission_transitions_status
  ON habitat_ax_mission_transitions (mission_id, consumed_at, expected_version);

-- Inserts must already carry canonical status, integer version and matching record_json.
CREATE TRIGGER IF NOT EXISTS habitat_ax_missions_insert_guard
BEFORE INSERT ON habitat_ax_missions
BEGIN
  SELECT CASE
    WHEN NEW.status NOT IN ('planned','running','blocked','verification_failed','approval_required','completed','rejected','failed')
      THEN RAISE(ABORT, 'mission_status_invalid')
    WHEN typeof(NEW.version) <> 'integer' OR NEW.version < 1
      THEN RAISE(ABORT, 'mission_version_invalid')
    WHEN json_valid(NEW.record_json) = 0
      OR json_extract(NEW.record_json, '$.status') IS NOT NEW.status
      OR json_extract(NEW.record_json, '$.version') IS NOT NEW.version
      THEN RAISE(ABORT, 'mission_record_mismatch')
  END;
END;

-- Metadata updates cannot change status. They still advance the version by exactly one and keep
-- record_json in agreement with the columns.
CREATE TRIGGER IF NOT EXISTS habitat_ax_missions_metadata_guard
BEFORE UPDATE ON habitat_ax_missions
WHEN OLD.status = NEW.status
BEGIN
  SELECT CASE
    WHEN NEW.status NOT IN ('planned','running','blocked','verification_failed','approval_required','completed','rejected','failed')
      THEN RAISE(ABORT, 'mission_status_invalid')
    WHEN typeof(NEW.version) <> 'integer' OR NEW.version <> OLD.version + 1
      THEN RAISE(ABORT, 'mission_version_invalid')
    WHEN json_valid(NEW.record_json) = 0
      OR json_extract(NEW.record_json, '$.status') IS NOT NEW.status
      OR json_extract(NEW.record_json, '$.version') IS NOT NEW.version
      THEN RAISE(ABORT, 'mission_record_mismatch')
  END;
END;

-- A status change is accepted only when one matching, unconsumed transition ledger row exists for
-- the exact mission/version/from/to pair and the policy allows that transition type.
CREATE TRIGGER IF NOT EXISTS habitat_ax_missions_transition_guard
BEFORE UPDATE ON habitat_ax_missions
WHEN OLD.status <> NEW.status
BEGIN
  SELECT CASE
    WHEN OLD.status NOT IN ('planned','running','blocked','verification_failed','approval_required','completed','rejected','failed')
      THEN RAISE(ABORT, 'mission_status_invalid')
    WHEN NEW.status NOT IN ('planned','running','blocked','verification_failed','approval_required','completed','rejected','failed')
      THEN RAISE(ABORT, 'mission_status_invalid')
    WHEN typeof(NEW.version) <> 'integer' OR NEW.version <> OLD.version + 1
      THEN RAISE(ABORT, 'mission_version_invalid')
    WHEN json_valid(NEW.record_json) = 0
      OR json_extract(NEW.record_json, '$.status') IS NOT NEW.status
      OR json_extract(NEW.record_json, '$.version') IS NOT NEW.version
      THEN RAISE(ABORT, 'mission_record_mismatch')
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
  END;
END;

-- Consume the ledger row and append its mission events in the same SQLite statement transaction as
-- the mission UPDATE. An event-insert failure rolls the whole update back, leaving the mission and
-- ledger pending so a retry is deterministic and emits exactly one completion event.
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
  INSERT INTO habitat_ax_mission_events (mission_id, at, type, payload_json)
    SELECT NEW.id, NEW.updated_at, t.extra_event_type, COALESCE(t.extra_event_payload_json, '{}')
    FROM habitat_ax_mission_transitions t
    WHERE t.mission_id = OLD.id
      AND t.expected_version = OLD.version
      AND t.consumed_version = NEW.version
      AND t.extra_event_type IS NOT NULL;
END;

-- Consumed authorization rows are immutable. Pending rows can be cleaned up by the repository when
-- an expected-version race loses; consumed rows cannot be edited or deleted.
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
  OR NEW.evidence_json IS NOT OLD.evidence_json
  OR NEW.event_type IS NOT OLD.event_type
  OR NEW.event_payload_json IS NOT OLD.event_payload_json
  OR NEW.extra_event_type IS NOT OLD.extra_event_type
  OR NEW.extra_event_payload_json IS NOT OLD.extra_event_payload_json
BEGIN
  SELECT RAISE(ABORT, 'mission_transition_immutable');
END;

CREATE TRIGGER IF NOT EXISTS habitat_ax_mission_transitions_delete_guard
BEFORE DELETE ON habitat_ax_mission_transitions
WHEN OLD.consumed_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'mission_transition_audit_immutable');
END;
