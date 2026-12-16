-- 0042: Mission 191 authoritative mission-transition boundary.
--
-- This migration is additive. It does not rewrite existing mission rows. It adds one durable
-- transition-authorization ledger and database guards on habitat_ax_missions so direct SQL and
-- repository callers share the same canonical status, explicit-transition, version-progression,
-- completion-event and owner-approval-event rules.
--
-- Canonical statuses (same set as MISSION_STATUSES):
--   planned, running, blocked, verification_failed, approval_required, completed, rejected, failed
--
-- Database limitations, stated explicitly:
--   * SQLite/D1 triggers cannot authenticate a caller or verify an owner signature. The trigger
--     requires a matching transition ledger row with verified owner-attestation fields for owner
--     approval, and for same-status approval metadata requires a consumed nonce row plus the signed
--     approval in the record, but a principal that can write arbitrary SQL to all tables can forge
--     those rows. Application authorization (signed owner attestation) remains the authenticating
--     control.
--   * The trigger enforces the complete transition graph, exact status/version compare-and-swap,
--     canonical statuses, bounded safe-integer versions, record_json/column agreement, one-time
--     ledger consumption and atomic mission event insertion. A principal with arbitrary SQL write
--     access can still forge a ledger row for a status-changing transition; the trigger is not an
--     authentication boundary.
--   * REPLACE and DELETE cannot bypass the protocol: an existing mission id is refused before
--     SQLite's REPLACE delete step, delete is forbidden, and mission id is immutable.
--
-- Rollback (safe, additive-only):
--   DROP TRIGGER IF EXISTS habitat_ax_missions_metadata_audit;
--   DROP TRIGGER IF EXISTS habitat_ax_missions_delete_guard;
--   DROP TRIGGER IF EXISTS habitat_ax_mission_transitions_insert_guard;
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
  mission_id TEXT NOT NULL REFERENCES habitat_ax_missions(id) ON DELETE RESTRICT,
  from_status TEXT NOT NULL CHECK (from_status IN ('planned','running','blocked','verification_failed','approval_required','completed','rejected','failed')),
  to_status TEXT NOT NULL CHECK (to_status IN ('planned','running','blocked','verification_failed','approval_required','completed','rejected','failed')),
  expected_version INTEGER NOT NULL CHECK (typeof(expected_version) = 'integer' AND expected_version BETWEEN 1 AND 9007199254740990),
  next_version INTEGER NOT NULL CHECK (typeof(next_version) = 'integer' AND next_version = expected_version + 1 AND next_version <= 9007199254740991),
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
  consumed_version INTEGER CHECK (consumed_version IS NULL OR (typeof(consumed_version) = 'integer' AND consumed_version BETWEEN 2 AND 9007199254740991)),
  UNIQUE (mission_id, expected_version)
);

CREATE INDEX IF NOT EXISTS habitat_ax_mission_transitions_status
  ON habitat_ax_mission_transitions (mission_id, consumed_at, expected_version);

-- Existing mission identity cannot be replaced: SQLite's REPLACE performs a delete of the
-- conflicting row, so this BEFORE INSERT guard refuses the replacement before that delete can run.
-- Inserts must carry canonical status, a bounded safe-integer version and matching record_json.
CREATE TRIGGER IF NOT EXISTS habitat_ax_missions_insert_guard
BEFORE INSERT ON habitat_ax_missions
BEGIN
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM habitat_ax_missions WHERE id = NEW.id)
      THEN RAISE(ABORT, 'mission_identity_conflict')
    WHEN NEW.status NOT IN ('planned','running','blocked','verification_failed','approval_required','completed','rejected','failed')
      THEN RAISE(ABORT, 'mission_status_invalid')
    WHEN typeof(NEW.version) <> 'integer' OR NEW.version < 1 OR NEW.version > 9007199254740991
      THEN RAISE(ABORT, 'mission_version_invalid')
    WHEN json_valid(NEW.record_json) = 0
      OR json_extract(NEW.record_json, '$.status') IS NOT NEW.status
      OR json_extract(NEW.record_json, '$.version') IS NOT NEW.version
      THEN RAISE(ABORT, 'mission_record_mismatch')
  END;
END;

-- Metadata updates cannot change status or mission id. They still advance the version by exactly
-- one within the safe-integer bound and keep record_json in agreement with the columns. A newly
-- approved approval in a same-status update requires the consumed owner nonce that authorized it;
-- a missing owner approval event cannot be reported as success.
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
      SELECT 1 FROM json_each(NEW.record_json, '$.approvals') n
      WHERE json_extract(n.value, '$.status') = 'approved'
        AND NOT EXISTS (
          SELECT 1 FROM json_each(OLD.record_json, '$.approvals') o
          WHERE json_extract(o.value, '$.id') = json_extract(n.value, '$.id')
            AND json_extract(o.value, '$.status') = 'approved'
        )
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
  END;
END;

-- Same-status owner approval metadata and its mission.approved event commit in the same SQLite
-- statement transaction. If the event insert fails, the metadata update rolls back. Duplicate
-- delivery is prevented by the nonce marker in the event payload and the already-approved check.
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
    );
END;

-- A status change is accepted only when one matching, unconsumed transition ledger row exists for
-- the exact mission/version/from/to pair and the policy allows that transition type. Mission id is
-- immutable and versions stay within the same safe-integer bounds.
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

-- Mission identity and audit history cannot be deleted through direct SQL. Deletion would let a
-- caller follow it with an INSERT that bypasses the update protocol.
CREATE TRIGGER IF NOT EXISTS habitat_ax_missions_delete_guard
BEFORE DELETE ON habitat_ax_missions
BEGIN
  SELECT RAISE(ABORT, 'mission_delete_forbidden');
END;

-- Ledger rows must name an existing mission at the exact source status/version and must be inserted
-- pending. The repository consumes them only through the guarded mission UPDATE.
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
  END;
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
