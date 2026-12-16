-- 0039: execution bridge authorization, atomic lifecycle, lease fencing and execution-attempt hardening.
--
-- Additive only over 0038. Existing task rows keep their identity. This migration adds:
--   * immutable task mission identity and blocked-state recovery guards;
--   * per-task lease tokens with a monotonic fencing version;
--   * a durable execution-attempt ledger with a stable idempotency key per task;
--   * triggers that persist lifecycle metadata, attempt state and append-only events in the
--     same SQL statement as every authoritative task transition.
--
-- Rollback (safe, additive-only; run before the 0038 rollback):
--   DROP TRIGGER IF EXISTS habitat_ax_task_bridge_renewed;
--   DROP TRIGGER IF EXISTS habitat_ax_task_bridge_progress;
--   DROP TRIGGER IF EXISTS habitat_ax_task_bridge_running_uncertain;
--   DROP TRIGGER IF EXISTS habitat_ax_task_bridge_blocked_reported;
--   DROP TRIGGER IF EXISTS habitat_ax_task_bridge_completed;
--   DROP TRIGGER IF EXISTS habitat_ax_task_bridge_running_timeout;
--   DROP TRIGGER IF EXISTS habitat_ax_task_bridge_delivery_timeout_requeue;
--   DROP TRIGGER IF EXISTS habitat_ax_task_bridge_delivery_timeout_terminal;
--   DROP TRIGGER IF EXISTS habitat_ax_task_bridge_ack_timeout_requeue;
--   DROP TRIGGER IF EXISTS habitat_ax_task_bridge_ack_timeout_terminal;
--   DROP TRIGGER IF EXISTS habitat_ax_task_bridge_manual_recovery;
--   DROP TRIGGER IF EXISTS habitat_ax_task_bridge_promoted;
--   DROP TRIGGER IF EXISTS habitat_ax_task_bridge_blocked_for_unavailable_adapter;
--   DROP TRIGGER IF EXISTS habitat_ax_task_bridge_blocked_by_policy;
--   DROP TRIGGER IF EXISTS habitat_ax_task_bridge_delivered;
--   DROP TRIGGER IF EXISTS habitat_ax_task_bridge_acknowledged;
--   DROP TRIGGER IF EXISTS habitat_ax_task_bridge_started;
--   DROP TRIGGER IF EXISTS habitat_ax_task_bridge_insert;
--   DROP TRIGGER IF EXISTS habitat_ax_task_deliveries_blocked_recovery_guard;
--   DROP TRIGGER IF EXISTS habitat_ax_task_deliveries_mission_immutable;
--   DROP INDEX IF EXISTS habitat_ax_task_execution_attempts_delivery;
--   DROP TABLE IF EXISTS habitat_ax_task_execution_attempts;
--   DROP TABLE IF EXISTS habitat_ax_task_leases;
-- Dropping loses lease fencing tokens and execution-attempt evidence; task and 0038 rows are unaffected.

CREATE TABLE IF NOT EXISTS habitat_ax_task_leases (
  delivery_id TEXT PRIMARY KEY,
  lease_token TEXT NOT NULL,
  fencing_version INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS habitat_ax_task_execution_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  delivery_id TEXT NOT NULL,
  attempt_no INTEGER NOT NULL,
  lease_owner TEXT,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('in_flight', 'succeeded', 'failed', 'uncertain')),
  evidence TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (delivery_id, attempt_no)
);

CREATE INDEX IF NOT EXISTS habitat_ax_task_execution_attempts_delivery
  ON habitat_ax_task_execution_attempts (delivery_id, id);

-- Backfill rows for tasks that existed before this migration. INSERT OR IGNORE keeps every re-apply
-- idempotent and never rotates an existing token or rewrites an existing attempt.
INSERT OR IGNORE INTO habitat_ax_task_lifecycle (delivery_id, updated_at)
  SELECT delivery_id, updated_at FROM habitat_ax_task_deliveries;
INSERT OR IGNORE INTO habitat_ax_task_leases (delivery_id, lease_token, fencing_version, updated_at)
  SELECT delivery_id, 'lease_' || lower(hex(randomblob(16))), 0, updated_at FROM habitat_ax_task_deliveries;

-- Mission identity is immutable once bound. A task may be bound only while still prepared; a task
-- that already has a mission can never be reassigned, cleared or pointed at a different mission.
CREATE TRIGGER IF NOT EXISTS habitat_ax_task_deliveries_mission_immutable
BEFORE UPDATE OF mission_id ON habitat_ax_task_deliveries
WHEN (OLD.mission_id IS NOT NULL AND (NEW.mission_id IS NULL OR NEW.mission_id <> OLD.mission_id))
  OR (OLD.mission_id IS NULL AND NEW.mission_id IS NOT NULL AND OLD.state <> 'prepared')
BEGIN
  SELECT RAISE(ABORT, 'task_mission_identity_immutable');
END;

-- A blocked task cannot return to execution from an ordinary worker write. Only an explicit
-- queued transition with no lease owner (owner-authorized recovery or approval promotion) is allowed.
CREATE TRIGGER IF NOT EXISTS habitat_ax_task_deliveries_blocked_recovery_guard
BEFORE UPDATE OF state ON habitat_ax_task_deliveries
WHEN OLD.state = 'blocked' AND NEW.state <> 'blocked'
  AND NOT (NEW.state = 'queued' AND NEW.lease_owner IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'blocker_requires_owner_recovery');
END;

-- Every task row has a lease-fencing row from the statement that creates it. The lifecycle row is
-- created by the first lifecycle transition so a refused delivery leaves no lifecycle metadata.
CREATE TRIGGER IF NOT EXISTS habitat_ax_task_bridge_insert
AFTER INSERT ON habitat_ax_task_deliveries
BEGIN
  INSERT OR IGNORE INTO habitat_ax_task_leases (delivery_id, lease_token, fencing_version, updated_at)
    VALUES (NEW.delivery_id, 'lease_' || lower(hex(randomblob(16))), 0, NEW.created_at);
END;

-- queued -> delivered: receipt, attempt count, lifecycle timestamps, lease token rotation and the
-- detailed receipt event all commit in the same statement as the state change.
CREATE TRIGGER IF NOT EXISTS habitat_ax_task_bridge_delivered
AFTER UPDATE OF state ON habitat_ax_task_deliveries
WHEN OLD.state = 'queued' AND NEW.state = 'delivered'
BEGIN
  INSERT OR IGNORE INTO habitat_ax_task_lifecycle (delivery_id, updated_at)
    VALUES (NEW.delivery_id, NEW.updated_at);
  UPDATE habitat_ax_task_lifecycle
    SET delivery_receipt = 'rcpt_' || lower(hex(randomblob(16))),
        delivery_attempts = delivery_attempts + 1,
        delivered_at = NEW.updated_at,
        acknowledged_at = NULL,
        started_at = NULL,
        finished_at = NULL,
        timeout_reason = NULL,
        next_attempt_at = NULL,
        updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id;
  INSERT INTO habitat_ax_task_leases (delivery_id, lease_token, fencing_version, updated_at)
    VALUES (NEW.delivery_id, 'lease_' || lower(hex(randomblob(16))), 1, NEW.updated_at)
    ON CONFLICT(delivery_id) DO UPDATE SET
      lease_token = excluded.lease_token,
      fencing_version = habitat_ax_task_leases.fencing_version + 1,
      updated_at = excluded.updated_at;
  INSERT INTO habitat_ax_task_lifecycle_events
    (delivery_id, event_type, from_state, to_state, actor, detail, created_at)
    VALUES
    (NEW.delivery_id, 'delivery.receipt_recorded', 'queued', 'delivered', COALESCE(NEW.lease_owner, 'system'),
     json_object(
       'deliveryAttempt', (SELECT delivery_attempts FROM habitat_ax_task_lifecycle WHERE delivery_id = NEW.delivery_id),
       'leaseExpiresAt', NEW.lease_expires_at,
       'missionId', NEW.mission_id
     ),
     NEW.updated_at);
END;

-- delivered -> acknowledged: receipt acknowledgment metadata, fencing bump and detailed event.
CREATE TRIGGER IF NOT EXISTS habitat_ax_task_bridge_acknowledged
AFTER UPDATE OF state ON habitat_ax_task_deliveries
WHEN OLD.state = 'delivered' AND NEW.state = 'acknowledged'
BEGIN
  UPDATE habitat_ax_task_lifecycle
    SET acknowledged_at = NEW.updated_at,
        next_attempt_at = NULL,
        timeout_reason = NULL,
        updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id;
  UPDATE habitat_ax_task_leases
    SET fencing_version = fencing_version + 1, updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id;
  INSERT INTO habitat_ax_task_lifecycle_events
    (delivery_id, event_type, from_state, to_state, actor, detail, created_at)
    VALUES
    (NEW.delivery_id, 'receipt.acknowledged', 'delivered', 'acknowledged', COALESCE(NEW.lease_owner, 'system'),
     json_object('receiptVerified', 1, 'leaseExpiresAt', NEW.lease_expires_at, 'missionId', NEW.mission_id),
     NEW.updated_at);
END;

-- acknowledged -> running: started metadata, a new durable execution attempt with a stable
-- idempotency key, fencing bump and the execution.started event are one atomic transition.
CREATE TRIGGER IF NOT EXISTS habitat_ax_task_bridge_started
AFTER UPDATE OF state ON habitat_ax_task_deliveries
WHEN OLD.state = 'acknowledged' AND NEW.state = 'running'
BEGIN
  UPDATE habitat_ax_task_lifecycle
    SET started_at = NEW.updated_at,
        next_attempt_at = NULL,
        finished_at = NULL,
        updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id;
  UPDATE habitat_ax_task_leases
    SET fencing_version = fencing_version + 1, updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id;
  INSERT INTO habitat_ax_task_execution_attempts
    (delivery_id, attempt_no, lease_owner, idempotency_key, status, started_at, updated_at)
    VALUES
    (NEW.delivery_id,
     COALESCE((SELECT MAX(attempt_no) FROM habitat_ax_task_execution_attempts WHERE delivery_id = NEW.delivery_id), 0) + 1,
     NEW.lease_owner,
     'ax-task-' || NEW.delivery_id,
     'in_flight',
     NEW.updated_at,
     NEW.updated_at);
  INSERT INTO habitat_ax_task_lifecycle_events
    (delivery_id, event_type, from_state, to_state, actor, detail, created_at)
    VALUES
    (NEW.delivery_id, 'execution.started', 'acknowledged', 'running', COALESCE(NEW.lease_owner, 'system'),
     json_object(
       'attempts', NEW.attempts,
       'attemptNo', (SELECT MAX(attempt_no) FROM habitat_ax_task_execution_attempts WHERE delivery_id = NEW.delivery_id),
       'idempotencyKey', 'ax-task-' || NEW.delivery_id,
       'missionId', NEW.mission_id
     ),
     NEW.updated_at);
END;

-- running -> running progress: note and lifecycle timestamp commit with the progress event.
CREATE TRIGGER IF NOT EXISTS habitat_ax_task_bridge_progress
AFTER UPDATE OF state, last_error, updated_at ON habitat_ax_task_deliveries
WHEN OLD.state = 'running' AND NEW.state = 'running'
  AND OLD.lease_expires_at IS NEW.lease_expires_at
  AND (OLD.updated_at <> NEW.updated_at OR OLD.last_error IS NOT NEW.last_error)
BEGIN
  UPDATE habitat_ax_task_lifecycle
    SET updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id;
  INSERT INTO habitat_ax_task_lifecycle_events
    (delivery_id, event_type, from_state, to_state, actor, detail, created_at)
    VALUES
    (NEW.delivery_id, 'progress.reported', 'running', 'running', COALESCE(NEW.lease_owner, 'system'),
     json_object('note', NEW.last_error, 'missionId', NEW.mission_id),
     NEW.updated_at);
END;

-- Lease renewal: a live running lease held by the same owner extends the expiry, bumps the
-- fencing version and appends evidence in one statement. Mission and lease guards live in the UPDATE.
CREATE TRIGGER IF NOT EXISTS habitat_ax_task_bridge_renewed
AFTER UPDATE OF lease_expires_at ON habitat_ax_task_deliveries
WHEN OLD.state = 'running' AND NEW.state = 'running'
  AND NEW.lease_expires_at IS NOT OLD.lease_expires_at
  AND OLD.last_error IS NEW.last_error
BEGIN
  UPDATE habitat_ax_task_leases
    SET fencing_version = fencing_version + 1, updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id;
  UPDATE habitat_ax_task_lifecycle
    SET updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id;
  INSERT INTO habitat_ax_task_lifecycle_events
    (delivery_id, event_type, from_state, to_state, actor, detail, created_at)
    VALUES
    (NEW.delivery_id, 'lease.renewed', 'running', 'running', COALESCE(NEW.lease_owner, 'system'),
     json_object(
       'leaseExpiresAt', NEW.lease_expires_at,
       'fencingVersion', (SELECT fencing_version FROM habitat_ax_task_leases WHERE delivery_id = NEW.delivery_id),
       'missionId', NEW.mission_id
     ),
     NEW.updated_at);
END;

-- running -> blocked because execution outcome is uncertain: preserve the attempt as uncertain,
-- emit an explicit uncertain event and create one open escalation that requires owner recovery.
CREATE TRIGGER IF NOT EXISTS habitat_ax_task_bridge_running_uncertain
AFTER UPDATE OF state ON habitat_ax_task_deliveries
WHEN OLD.state = 'running' AND NEW.state = 'blocked' AND NEW.last_error = 'execution_outcome_uncertain'
BEGIN
  UPDATE habitat_ax_task_lifecycle
    SET updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id;
  UPDATE habitat_ax_task_execution_attempts
    SET status = 'uncertain',
        finished_at = COALESCE(finished_at, NEW.updated_at),
        updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id AND status = 'in_flight';
  INSERT INTO habitat_ax_task_execution_attempts
    (delivery_id, attempt_no, lease_owner, idempotency_key, status, evidence, started_at, finished_at, updated_at)
    SELECT NEW.delivery_id,
           COALESCE((SELECT MAX(attempt_no) FROM habitat_ax_task_execution_attempts WHERE delivery_id = NEW.delivery_id), 0) + 1,
           NEW.lease_owner, 'ax-task-' || NEW.delivery_id, 'uncertain', NULL, NEW.updated_at, NEW.updated_at, NEW.updated_at
    WHERE NOT EXISTS (
      SELECT 1 FROM habitat_ax_task_execution_attempts
      WHERE delivery_id = NEW.delivery_id AND status = 'uncertain'
    );
  INSERT INTO habitat_ax_task_lifecycle_events
    (delivery_id, event_type, from_state, to_state, actor, detail, created_at)
    VALUES
    (NEW.delivery_id, 'execution.uncertain', 'running', 'blocked', COALESCE(NEW.lease_owner, 'system'),
     json_object('reason', 'execution_outcome_uncertain', 'missionId', NEW.mission_id),
     NEW.updated_at);
  INSERT OR IGNORE INTO habitat_ax_task_escalations
    (escalation_id, delivery_id, mission_id, reason, status, attempts, detail, created_at)
    VALUES
    ('esc_' || lower(hex(randomblob(12))), NEW.delivery_id, NEW.mission_id,
     'execution_outcome_uncertain', 'open', COALESCE(NEW.attempts, 1),
     json_object('reason', 'execution_outcome_uncertain'), NEW.updated_at);
END;

-- running -> blocked reported by a worker: preserve the attempt as uncertain because a side effect
-- may already have occurred, emit the blocker event and make the blocker visible to the owner.
CREATE TRIGGER IF NOT EXISTS habitat_ax_task_bridge_blocked_reported
AFTER UPDATE OF state ON habitat_ax_task_deliveries
WHEN OLD.state = 'running' AND NEW.state = 'blocked'
  AND COALESCE(NEW.last_error, '') <> 'execution_outcome_uncertain'
BEGIN
  UPDATE habitat_ax_task_lifecycle
    SET updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id;
  UPDATE habitat_ax_task_execution_attempts
    SET status = 'uncertain',
        finished_at = COALESCE(finished_at, NEW.updated_at),
        updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id AND status = 'in_flight';
  INSERT INTO habitat_ax_task_lifecycle_events
    (delivery_id, event_type, from_state, to_state, actor, detail, created_at)
    VALUES
    (NEW.delivery_id, 'blocker.reported', 'running', 'blocked', COALESCE(NEW.lease_owner, 'system'),
     json_object('note', NEW.last_error, 'missionId', NEW.mission_id),
     NEW.updated_at);
  INSERT OR IGNORE INTO habitat_ax_task_escalations
    (escalation_id, delivery_id, mission_id, reason, status, attempts, detail, created_at)
    VALUES
    ('esc_' || lower(hex(randomblob(12))), NEW.delivery_id, NEW.mission_id,
     'blocker_reported', 'open', COALESCE(NEW.attempts, 1),
     json_object('note', NEW.last_error), NEW.updated_at);
END;

-- running -> completed/failed: lifecycle finish, attempt outcome/evidence and completion event are
-- committed with the terminal task state. No partial completion is visible after a failed write.
CREATE TRIGGER IF NOT EXISTS habitat_ax_task_bridge_completed
AFTER UPDATE OF state ON habitat_ax_task_deliveries
WHEN OLD.state = 'running' AND NEW.state IN ('completed', 'failed')
BEGIN
  UPDATE habitat_ax_task_lifecycle
    SET finished_at = NEW.updated_at,
        timeout_reason = NULL,
        next_attempt_at = NULL,
        updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id;
  UPDATE habitat_ax_task_execution_attempts
    SET status = CASE WHEN NEW.state = 'completed' THEN 'succeeded' ELSE 'failed' END,
        evidence = NEW.last_error,
        finished_at = NEW.updated_at,
        updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id AND status = 'in_flight';
  INSERT INTO habitat_ax_task_lifecycle_events
    (delivery_id, event_type, from_state, to_state, actor, detail, created_at)
    VALUES
    (NEW.delivery_id, 'completion.recorded', 'running', NEW.state, COALESCE(NEW.lease_owner, 'system'),
     json_object('outcome', NEW.state, 'evidence', NEW.last_error, 'missionId', NEW.mission_id),
     NEW.updated_at);
END;

-- running -> timed_out by the sweeper (inactive/missing mission or legacy retry limit): close the
-- attempt as uncertain, persist timeout metadata, append the terminal event and insert the escalation.
CREATE TRIGGER IF NOT EXISTS habitat_ax_task_bridge_running_timeout
AFTER UPDATE OF state ON habitat_ax_task_deliveries
WHEN OLD.state = 'running' AND NEW.state = 'timed_out'
BEGIN
  UPDATE habitat_ax_task_lifecycle
    SET finished_at = NEW.updated_at,
        timeout_reason = CASE NEW.last_error
          WHEN 'delivery_ack_timeout_exhausted' THEN 'delivery_ack_timeout'
          WHEN 'acknowledgement_retry_exhausted' THEN 'acknowledgement_retry_exhausted'
          WHEN 'retry_limit_reached' THEN 'retry_limit_reached'
          WHEN 'mission_not_active' THEN 'mission_not_active'
          ELSE COALESCE(NEW.last_error, 'runtime_timeout')
        END,
        next_attempt_at = NULL,
        updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id;
  UPDATE habitat_ax_task_execution_attempts
    SET status = 'uncertain',
        evidence = COALESCE(evidence, NEW.last_error),
        finished_at = COALESCE(finished_at, NEW.updated_at),
        updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id AND status = 'in_flight';
  INSERT INTO habitat_ax_task_lifecycle_events
    (delivery_id, event_type, from_state, to_state, actor, detail, created_at)
    VALUES
    (NEW.delivery_id, 'timeout.terminal', 'running', 'timed_out', 'system',
     json_object('reason', CASE NEW.last_error
       WHEN 'delivery_ack_timeout_exhausted' THEN 'delivery_ack_timeout'
       WHEN 'acknowledgement_retry_exhausted' THEN 'acknowledgement_retry_exhausted'
       WHEN 'retry_limit_reached' THEN 'retry_limit_reached'
       WHEN 'mission_not_active' THEN 'mission_not_active'
       ELSE COALESCE(NEW.last_error, 'runtime_timeout')
     END, 'missionId', NEW.mission_id),
     NEW.updated_at);
  INSERT OR IGNORE INTO habitat_ax_task_escalations
    (escalation_id, delivery_id, mission_id, reason, status, attempts, detail, created_at)
    VALUES
    ('esc_' || lower(hex(randomblob(12))), NEW.delivery_id, NEW.mission_id,
     CASE NEW.last_error
       WHEN 'delivery_ack_timeout_exhausted' THEN 'delivery_ack_timeout'
       WHEN 'acknowledgement_retry_exhausted' THEN 'acknowledgement_retry_exhausted'
       WHEN 'retry_limit_reached' THEN 'retry_limit_reached'
       WHEN 'mission_not_active' THEN 'mission_not_active'
       ELSE COALESCE(NEW.last_error, 'runtime_timeout')
     END,
     'open',
     COALESCE((SELECT delivery_attempts FROM habitat_ax_task_lifecycle WHERE delivery_id = NEW.delivery_id), COALESCE(NEW.attempts, 0)),
     json_object('reason', COALESCE(NEW.last_error, 'runtime_timeout'), 'missionId', NEW.mission_id),
     NEW.updated_at);
END;

-- delivered -> queued (ack timeout retry): clear the old receipt, persist deterministic backoff,
-- rotate the lease token so a stale worker cannot reuse the old receipt/token, and append the event.
CREATE TRIGGER IF NOT EXISTS habitat_ax_task_bridge_delivery_timeout_requeue
AFTER UPDATE OF state ON habitat_ax_task_deliveries
WHEN OLD.state = 'delivered' AND NEW.state = 'queued'
BEGIN
  UPDATE habitat_ax_task_lifecycle
    SET delivery_receipt = NULL,
        delivery_attempts = delivery_attempts,
        delivered_at = NULL,
        acknowledged_at = NULL,
        started_at = NULL,
        finished_at = NULL,
        timeout_reason = NULL,
        next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ', NEW.updated_at, '+' ||
          CASE COALESCE(delivery_attempts, 1) WHEN 1 THEN 30 WHEN 2 THEN 60 WHEN 3 THEN 120 ELSE 300 END || ' seconds'),
        updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id;
  INSERT INTO habitat_ax_task_leases (delivery_id, lease_token, fencing_version, updated_at)
    VALUES (NEW.delivery_id, 'lease_' || lower(hex(randomblob(16))), 1, NEW.updated_at)
    ON CONFLICT(delivery_id) DO UPDATE SET
      lease_token = excluded.lease_token,
      fencing_version = habitat_ax_task_leases.fencing_version + 1,
      updated_at = excluded.updated_at;
  INSERT INTO habitat_ax_task_lifecycle_events
    (delivery_id, event_type, from_state, to_state, actor, detail, created_at)
    VALUES
    (NEW.delivery_id, 'delivery.ack_timeout', 'delivered', 'queued', 'system',
     json_object(
       'attempts', COALESCE((SELECT delivery_attempts FROM habitat_ax_task_lifecycle WHERE delivery_id = NEW.delivery_id), 1),
       'nextAttemptAt', (SELECT next_attempt_at FROM habitat_ax_task_lifecycle WHERE delivery_id = NEW.delivery_id)
     ),
     NEW.updated_at);
END;

-- delivered -> timed_out: close the terminal timeout and escalation atomically.
CREATE TRIGGER IF NOT EXISTS habitat_ax_task_bridge_delivery_timeout_terminal
AFTER UPDATE OF state ON habitat_ax_task_deliveries
WHEN OLD.state = 'delivered' AND NEW.state = 'timed_out'
BEGIN
  UPDATE habitat_ax_task_lifecycle
    SET finished_at = NEW.updated_at,
        timeout_reason = CASE NEW.last_error
          WHEN 'delivery_ack_timeout_exhausted' THEN 'delivery_ack_timeout'
          ELSE COALESCE(NEW.last_error, 'runtime_timeout')
        END,
        next_attempt_at = NULL,
        updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id;
  UPDATE habitat_ax_task_execution_attempts
    SET status = 'uncertain', evidence = COALESCE(evidence, NEW.last_error),
        finished_at = COALESCE(finished_at, NEW.updated_at), updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id AND status = 'in_flight';
  INSERT INTO habitat_ax_task_lifecycle_events
    (delivery_id, event_type, from_state, to_state, actor, detail, created_at)
    VALUES
    (NEW.delivery_id, 'timeout.terminal', 'delivered', 'timed_out', 'system',
     json_object('reason', CASE NEW.last_error
       WHEN 'delivery_ack_timeout_exhausted' THEN 'delivery_ack_timeout'
       ELSE COALESCE(NEW.last_error, 'runtime_timeout')
     END, 'missionId', NEW.mission_id),
     NEW.updated_at);
  INSERT OR IGNORE INTO habitat_ax_task_escalations
    (escalation_id, delivery_id, mission_id, reason, status, attempts, detail, created_at)
    VALUES
    ('esc_' || lower(hex(randomblob(12))), NEW.delivery_id, NEW.mission_id,
     CASE NEW.last_error
       WHEN 'delivery_ack_timeout_exhausted' THEN 'delivery_ack_timeout'
       ELSE COALESCE(NEW.last_error, 'runtime_timeout')
     END,
     'open',
     COALESCE((SELECT delivery_attempts FROM habitat_ax_task_lifecycle WHERE delivery_id = NEW.delivery_id), 1),
     json_object('reason', COALESCE(NEW.last_error, 'runtime_timeout'), 'missionId', NEW.mission_id),
     NEW.updated_at);
END;

-- acknowledged -> queued (start timeout retry): clear receipt, persist backoff, rotate token, append event.
CREATE TRIGGER IF NOT EXISTS habitat_ax_task_bridge_ack_timeout_requeue
AFTER UPDATE OF state ON habitat_ax_task_deliveries
WHEN OLD.state = 'acknowledged' AND NEW.state = 'queued'
BEGIN
  UPDATE habitat_ax_task_lifecycle
    SET delivery_receipt = NULL,
        acknowledged_at = NULL,
        started_at = NULL,
        finished_at = NULL,
        timeout_reason = NULL,
        next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ', NEW.updated_at, '+' ||
          CASE COALESCE(delivery_attempts, 1) WHEN 1 THEN 30 WHEN 2 THEN 60 WHEN 3 THEN 120 ELSE 300 END || ' seconds'),
        updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id;
  INSERT INTO habitat_ax_task_leases (delivery_id, lease_token, fencing_version, updated_at)
    VALUES (NEW.delivery_id, 'lease_' || lower(hex(randomblob(16))), 1, NEW.updated_at)
    ON CONFLICT(delivery_id) DO UPDATE SET
      lease_token = excluded.lease_token,
      fencing_version = habitat_ax_task_leases.fencing_version + 1,
      updated_at = excluded.updated_at;
  INSERT INTO habitat_ax_task_lifecycle_events
    (delivery_id, event_type, from_state, to_state, actor, detail, created_at)
    VALUES
    (NEW.delivery_id, 'execution.start_timeout', 'acknowledged', 'queued', 'system',
     json_object(
       'attempts', COALESCE((SELECT delivery_attempts FROM habitat_ax_task_lifecycle WHERE delivery_id = NEW.delivery_id), 1),
       'nextAttemptAt', (SELECT next_attempt_at FROM habitat_ax_task_lifecycle WHERE delivery_id = NEW.delivery_id)
     ),
     NEW.updated_at);
END;

-- acknowledged -> timed_out: close the start timeout and escalation atomically.
CREATE TRIGGER IF NOT EXISTS habitat_ax_task_bridge_ack_timeout_terminal
AFTER UPDATE OF state ON habitat_ax_task_deliveries
WHEN OLD.state = 'acknowledged' AND NEW.state = 'timed_out'
BEGIN
  UPDATE habitat_ax_task_lifecycle
    SET finished_at = NEW.updated_at,
        timeout_reason = COALESCE(NEW.last_error, 'runtime_timeout'),
        next_attempt_at = NULL,
        updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id;
  INSERT INTO habitat_ax_task_lifecycle_events
    (delivery_id, event_type, from_state, to_state, actor, detail, created_at)
    VALUES
    (NEW.delivery_id, 'timeout.terminal', 'acknowledged', 'timed_out', 'system',
     json_object('reason', COALESCE(NEW.last_error, 'runtime_timeout'), 'missionId', NEW.mission_id),
     NEW.updated_at);
  INSERT OR IGNORE INTO habitat_ax_task_escalations
    (escalation_id, delivery_id, mission_id, reason, status, attempts, detail, created_at)
    VALUES
    ('esc_' || lower(hex(randomblob(12))), NEW.delivery_id, NEW.mission_id,
     COALESCE(NEW.last_error, 'runtime_timeout'), 'open',
     COALESCE((SELECT delivery_attempts FROM habitat_ax_task_lifecycle WHERE delivery_id = NEW.delivery_id), 1),
     json_object('reason', COALESCE(NEW.last_error, 'runtime_timeout'), 'missionId', NEW.mission_id),
     NEW.updated_at);
END;

-- prepared/queued -> blocked by policy or approval gate.
CREATE TRIGGER IF NOT EXISTS habitat_ax_task_bridge_blocked_by_policy
AFTER UPDATE OF state ON habitat_ax_task_deliveries
WHEN OLD.state IN ('prepared', 'queued') AND NEW.state = 'blocked'
BEGIN
  INSERT OR IGNORE INTO habitat_ax_task_lifecycle (delivery_id, updated_at)
    VALUES (NEW.delivery_id, NEW.updated_at);
  UPDATE habitat_ax_task_lifecycle
    SET updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id;
  INSERT INTO habitat_ax_task_lifecycle_events
    (delivery_id, event_type, from_state, to_state, actor, detail, created_at)
    VALUES
    (NEW.delivery_id, 'blocker.reported', OLD.state, 'blocked', 'system',
     json_object('note', NEW.last_error, 'missionId', NEW.mission_id), NEW.updated_at);
END;

-- delivered -> blocked when no supported bridge adapter exists for the accepted task kind.
CREATE TRIGGER IF NOT EXISTS habitat_ax_task_bridge_blocked_for_unavailable_adapter
AFTER UPDATE OF state ON habitat_ax_task_deliveries
WHEN OLD.state = 'delivered' AND NEW.state = 'blocked'
BEGIN
  UPDATE habitat_ax_task_lifecycle
    SET updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id;
  INSERT INTO habitat_ax_task_leases (delivery_id, lease_token, fencing_version, updated_at)
    VALUES (NEW.delivery_id, 'lease_' || lower(hex(randomblob(16))), 1, NEW.updated_at)
    ON CONFLICT(delivery_id) DO UPDATE SET
      lease_token = excluded.lease_token,
      fencing_version = habitat_ax_task_leases.fencing_version + 1,
      updated_at = excluded.updated_at;
  INSERT INTO habitat_ax_task_lifecycle_events
    (delivery_id, event_type, from_state, to_state, actor, detail, created_at)
    VALUES
    (NEW.delivery_id, 'blocker.reported', 'delivered', 'blocked', 'system',
     json_object(
       'reason', 'execution_adapter_unavailable',
       'note', NEW.last_error,
       'missionId', NEW.mission_id
     ),
     NEW.updated_at);
  INSERT OR IGNORE INTO habitat_ax_task_escalations
    (escalation_id, delivery_id, mission_id, reason, status, attempts, detail, created_at)
    VALUES
    ('esc_' || lower(hex(randomblob(12))), NEW.delivery_id, NEW.mission_id,
     'execution_adapter_unavailable', 'open', 1,
     json_object('reason', 'execution_adapter_unavailable', 'note', NEW.last_error),
     NEW.updated_at);
END;

-- blocked/timed_out -> queued by owner-authorized manual recovery. The actor and reason travel in
-- the update's manualRecovery marker, so the recovery audit event is committed atomically.
CREATE TRIGGER IF NOT EXISTS habitat_ax_task_bridge_manual_recovery
AFTER UPDATE OF state ON habitat_ax_task_deliveries
WHEN OLD.state IN ('blocked', 'timed_out') AND NEW.state = 'queued'
  AND (CASE WHEN json_valid(NEW.last_error) THEN json_extract(NEW.last_error, '$.manualRecovery') ELSE 0 END) = 1
BEGIN
  INSERT OR IGNORE INTO habitat_ax_task_lifecycle (delivery_id, updated_at)
    VALUES (NEW.delivery_id, NEW.updated_at);
  UPDATE habitat_ax_task_lifecycle
    SET manual_recoveries = manual_recoveries + 1,
        delivery_attempts = 0,
        delivery_receipt = NULL,
        delivered_at = NULL,
        acknowledged_at = NULL,
        started_at = NULL,
        finished_at = NULL,
        timeout_reason = NULL,
        next_attempt_at = NULL,
        updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id;
  INSERT INTO habitat_ax_task_leases (delivery_id, lease_token, fencing_version, updated_at)
    VALUES (NEW.delivery_id, 'lease_' || lower(hex(randomblob(16))), 1, NEW.updated_at)
    ON CONFLICT(delivery_id) DO UPDATE SET
      lease_token = excluded.lease_token,
      fencing_version = habitat_ax_task_leases.fencing_version + 1,
      updated_at = excluded.updated_at;
  INSERT INTO habitat_ax_task_lifecycle_events
    (delivery_id, event_type, from_state, to_state, actor, detail, created_at)
    VALUES
    (NEW.delivery_id, 'manual.recovery', OLD.state, 'queued',
     COALESCE(json_extract(NEW.last_error, '$.actor'), 'owner'),
     json_object(
       'reason', json_extract(NEW.last_error, '$.reason'),
       'manualRecoveries', (SELECT manual_recoveries FROM habitat_ax_task_lifecycle WHERE delivery_id = NEW.delivery_id),
       'missionId', NEW.mission_id
     ),
     NEW.updated_at);
  UPDATE habitat_ax_task_escalations
    SET status = 'resolved',
        resolved_at = NEW.updated_at,
        resolved_by = COALESCE(json_extract(NEW.last_error, '$.actor'), 'owner'),
        resolution = 'manual_recovery'
    WHERE delivery_id = NEW.delivery_id AND status = 'open';
END;

-- blocked -> queued by mission approval/promotion (not manual recovery): record the clear atomically.
CREATE TRIGGER IF NOT EXISTS habitat_ax_task_bridge_promoted
AFTER UPDATE OF state ON habitat_ax_task_deliveries
WHEN OLD.state = 'blocked' AND NEW.state = 'queued'
  AND NOT ((CASE WHEN json_valid(NEW.last_error) THEN json_extract(NEW.last_error, '$.manualRecovery') ELSE 0 END) = 1)
BEGIN
  INSERT OR IGNORE INTO habitat_ax_task_lifecycle (delivery_id, updated_at)
    VALUES (NEW.delivery_id, NEW.updated_at);
  UPDATE habitat_ax_task_lifecycle
    SET next_attempt_at = NULL,
        timeout_reason = NULL,
        updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id;
  INSERT INTO habitat_ax_task_lifecycle_events
    (delivery_id, event_type, from_state, to_state, actor, detail, created_at)
    VALUES
    (NEW.delivery_id, 'blocker.cleared', 'blocked', 'queued', 'system',
     json_object('missionId', NEW.mission_id), NEW.updated_at);
END;
