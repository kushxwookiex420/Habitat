-- 0040: Mission 183 NF-02 repeat escalation remediation for the execution bridge.
--
-- Additive over 0039. No table or index is created or rebuilt. The four triggers that create
-- escalations for adapter-unavailable parks and terminal timeouts are dropped and recreated so
-- their escalation key is unique per escalation cycle instead of colliding after manual recovery.
--
-- Key rules (the authoritative uniqueness remains UNIQUE(delivery_id, reason, attempts) from 0038):
--   adapter unavailable: current task attempts + (manual recoveries * 1000) + 1
--   terminal timeouts:   delivery attempt in this cycle + (manual recoveries * 1000)
-- Manual recovery increments lifecycle.manual_recoveries atomically while delivery_attempts is
-- reset for the new delivery cycle. Without manual recoveries the first-cycle numeric keys are
-- unchanged from 0039. Blocker and uncertain escalations use task attempts, which manual recovery
-- no longer resets to zero, so those cycles also produce distinct historical rows.
--
-- Rollback: drop these four triggers and recreate their 0039 definitions. No data is dropped and
-- existing escalation rows remain auditable.

DROP TRIGGER IF EXISTS habitat_ax_task_bridge_blocked_for_unavailable_adapter;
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
       'manualRecoveries', COALESCE((SELECT manual_recoveries FROM habitat_ax_task_lifecycle WHERE delivery_id = NEW.delivery_id), 0),
       'missionId', NEW.mission_id
     ),
     NEW.updated_at);
  INSERT OR IGNORE INTO habitat_ax_task_escalations
    (escalation_id, delivery_id, mission_id, reason, status, attempts, detail, created_at)
    VALUES
    ('esc_' || lower(hex(randomblob(12))), NEW.delivery_id, NEW.mission_id,
     'execution_adapter_unavailable', 'open',
     COALESCE(NEW.attempts, 0) + COALESCE((SELECT manual_recoveries FROM habitat_ax_task_lifecycle WHERE delivery_id = NEW.delivery_id), 0) * 1000 + 1,
     json_object('reason', 'execution_adapter_unavailable', 'note', NEW.last_error,
       'manualRecoveries', COALESCE((SELECT manual_recoveries FROM habitat_ax_task_lifecycle WHERE delivery_id = NEW.delivery_id), 0)),
     NEW.updated_at);
END;

DROP TRIGGER IF EXISTS habitat_ax_task_bridge_running_timeout;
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
     END, 'missionId', NEW.mission_id,
       'manualRecoveries', COALESCE((SELECT manual_recoveries FROM habitat_ax_task_lifecycle WHERE delivery_id = NEW.delivery_id), 0)),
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
     COALESCE((SELECT delivery_attempts FROM habitat_ax_task_lifecycle WHERE delivery_id = NEW.delivery_id), COALESCE(NEW.attempts, 0))
       + COALESCE((SELECT manual_recoveries FROM habitat_ax_task_lifecycle WHERE delivery_id = NEW.delivery_id), 0) * 1000,
     json_object('reason', COALESCE(NEW.last_error, 'runtime_timeout'), 'missionId', NEW.mission_id,
       'manualRecoveries', COALESCE((SELECT manual_recoveries FROM habitat_ax_task_lifecycle WHERE delivery_id = NEW.delivery_id), 0)),
     NEW.updated_at);
END;

DROP TRIGGER IF EXISTS habitat_ax_task_bridge_delivery_timeout_terminal;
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
     END, 'missionId', NEW.mission_id,
       'manualRecoveries', COALESCE((SELECT manual_recoveries FROM habitat_ax_task_lifecycle WHERE delivery_id = NEW.delivery_id), 0)),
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
     COALESCE((SELECT delivery_attempts FROM habitat_ax_task_lifecycle WHERE delivery_id = NEW.delivery_id), 1)
       + COALESCE((SELECT manual_recoveries FROM habitat_ax_task_lifecycle WHERE delivery_id = NEW.delivery_id), 0) * 1000,
     json_object('reason', COALESCE(NEW.last_error, 'runtime_timeout'), 'missionId', NEW.mission_id,
       'manualRecoveries', COALESCE((SELECT manual_recoveries FROM habitat_ax_task_lifecycle WHERE delivery_id = NEW.delivery_id), 0)),
     NEW.updated_at);
END;

DROP TRIGGER IF EXISTS habitat_ax_task_bridge_ack_timeout_terminal;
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
     json_object('reason', COALESCE(NEW.last_error, 'runtime_timeout'), 'missionId', NEW.mission_id,
       'manualRecoveries', COALESCE((SELECT manual_recoveries FROM habitat_ax_task_lifecycle WHERE delivery_id = NEW.delivery_id), 0)),
     NEW.updated_at);
  INSERT OR IGNORE INTO habitat_ax_task_escalations
    (escalation_id, delivery_id, mission_id, reason, status, attempts, detail, created_at)
    VALUES
    ('esc_' || lower(hex(randomblob(12))), NEW.delivery_id, NEW.mission_id,
     COALESCE(NEW.last_error, 'runtime_timeout'), 'open',
     COALESCE((SELECT delivery_attempts FROM habitat_ax_task_lifecycle WHERE delivery_id = NEW.delivery_id), 1)
       + COALESCE((SELECT manual_recoveries FROM habitat_ax_task_lifecycle WHERE delivery_id = NEW.delivery_id), 0) * 1000,
     json_object('reason', COALESCE(NEW.last_error, 'runtime_timeout'), 'missionId', NEW.mission_id,
       'manualRecoveries', COALESCE((SELECT manual_recoveries FROM habitat_ax_task_lifecycle WHERE delivery_id = NEW.delivery_id), 0)),
     NEW.updated_at);
END;
