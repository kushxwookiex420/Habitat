-- 0041: dedicated, owner-authorized recovery ledger for one task delivery.
--
-- Reworked from PR #313's proposed 0036_ax_task_recoveries.sql so it fits the verified stack
-- 0001-0040 and uses the next genuinely available migration number. This file has NOT been executed
-- against any database, staging included.
--
-- It adds one table and one index; no existing table, column, index or constraint is touched.
-- It replaces the 0039 blocked-recovery guard trigger and adds one completion trigger so the
-- existing bridge chain permits only the exact ledger-authorized blocked -> completed transition
-- while preserving lifecycle history and escalation records.
--
-- Why: the legacy blocked-task claim is unconstrained. It ignores mission state and approvals,
-- creates a lease, and increments attempts. This table makes a recovery its own explicit act:
-- a durable owner approval for one exact task, mission and commit, followed by a single
-- compare-and-set that moves `blocked -> completed` without a lease, a claim, or an attempt change.
--
-- States:
--   approved  an owner approved exactly this task/mission/commit and the approval is unexpired.
--   pending   one caller has claimed execution. A second caller must not execute.
--   applied   the task compare-and-set succeeded and CI evidence is stored.
--   failed    a terminal refusal was recorded. The task is unchanged.
--
-- `approval_id` is unique. `delivery_id` is the primary key, so one delivery has at most one
-- recovery record across all callers. That uniqueness is the concurrency fence: only the caller
-- that inserts or claims the row may touch the task. The task update is still a compare-and-set.
--
-- Evidence columns store only identifiers and conclusions: run ids, workflow paths, conclusions,
-- head SHA and timestamps. No token, secret, token hash or caller-supplied proof is stored.
--
-- Rollback (safe, additive-only):
--   DROP TRIGGER IF EXISTS habitat_ax_task_bridge_recovery_completed;
--   DROP TRIGGER IF EXISTS habitat_ax_task_deliveries_blocked_recovery_guard;
--   DROP INDEX IF EXISTS habitat_ax_task_recoveries_status;
--   DROP TABLE IF EXISTS habitat_ax_task_recoveries;
--   -- then recreate the original 0039 blocked recovery guard trigger.
-- Dropping loses only recovery approvals and evidence. Task deliveries, missions, approvals,
-- leases, admissions and the gateway audit live in their own tables and are unaffected. Because
-- the table is additive, a rollback cannot leave a task in a state the old code cannot read: the
-- recovery transition writes the same `completed` state the normal completion path writes.
CREATE TABLE IF NOT EXISTS habitat_ax_task_recoveries (
  delivery_id TEXT PRIMARY KEY NOT NULL,
  approval_id TEXT NOT NULL UNIQUE,
  mission_id TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  task_kind TEXT NOT NULL,
  directive TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('approved', 'pending', 'applied', 'failed')),
  approval_statement TEXT NOT NULL,
  approved_key_id TEXT NOT NULL,
  approved_nonce TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  approval_expires_at TEXT NOT NULL,
  requested_by_client_id TEXT,
  applied_key_id TEXT,
  applied_nonce TEXT,
  ci_evidence_json TEXT,
  ci_verified_at TEXT,
  failure_code TEXT,
  created_at TEXT NOT NULL,
  applied_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS habitat_ax_task_recoveries_status
  ON habitat_ax_task_recoveries (status, updated_at);

-- Replace the 0039 guard only to permit one exact owner-approved recovery completion. Every other
-- blocked transition still requires the existing owner manual-recovery or approval path. Direct
-- workers cannot use this branch: it requires a matching pending ledger row, the exact mission,
-- kind and directive, an unexpired approval, and unchanged attempts and mission identity.
DROP TRIGGER IF EXISTS habitat_ax_task_deliveries_blocked_recovery_guard;
CREATE TRIGGER IF NOT EXISTS habitat_ax_task_deliveries_blocked_recovery_guard
BEFORE UPDATE OF state ON habitat_ax_task_deliveries
WHEN OLD.state = 'blocked' AND NEW.state <> 'blocked'
  AND NOT (NEW.state = 'queued' AND NEW.lease_owner IS NULL)
  AND NOT (
    NEW.state = 'completed'
    AND NEW.attempts = OLD.attempts
    AND NEW.mission_id IS OLD.mission_id
    AND json_valid(NEW.last_error)
    AND json_extract(NEW.last_error, '$.recovery.approvalId') IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM habitat_ax_task_recoveries r
      WHERE r.delivery_id = NEW.delivery_id
        AND r.approval_id = json_extract(NEW.last_error, '$.recovery.approvalId')
        AND r.status = 'pending'
        AND r.mission_id = NEW.mission_id
        AND r.commit_sha = json_extract(NEW.last_error, '$.recovery.commit')
        AND r.task_kind = NEW.kind
        AND r.directive = NEW.directive
        AND r.approval_expires_at > NEW.updated_at
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'blocker_requires_owner_recovery');
END;

-- A ledger-authorized recovery completion is visible in lifecycle and escalation history. The
-- escalation row is retained and marked resolved; the task row keeps its attempts history.
-- Mission 187: recovery rotates the lease token, advances the fencing generation and closes any
-- in-flight attempt as uncertain. A worker from the previous execution generation can therefore
-- never complete, replay or advance the mission after owner recovery, even if its client id still
-- matches lease_owner or it still presents the old token, idempotency key or receipt.
CREATE TRIGGER IF NOT EXISTS habitat_ax_task_bridge_recovery_completed
AFTER UPDATE OF state ON habitat_ax_task_deliveries
WHEN OLD.state = 'blocked' AND NEW.state = 'completed'
  AND json_valid(NEW.last_error)
  AND json_extract(NEW.last_error, '$.recovery.approvalId') IS NOT NULL
BEGIN
  INSERT OR IGNORE INTO habitat_ax_task_lifecycle (delivery_id, updated_at)
    VALUES (NEW.delivery_id, NEW.updated_at);
  UPDATE habitat_ax_task_lifecycle
    SET delivery_receipt = NULL,
        finished_at = NEW.updated_at,
        timeout_reason = NULL,
        next_attempt_at = NULL,
        updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id;
  UPDATE habitat_ax_task_leases
    SET lease_token = 'lease_' || lower(hex(randomblob(16))),
        fencing_version = fencing_version + 1,
        updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id;
  UPDATE habitat_ax_task_execution_attempts
    SET status = 'uncertain',
        finished_at = COALESCE(finished_at, NEW.updated_at),
        updated_at = NEW.updated_at
    WHERE delivery_id = NEW.delivery_id AND status = 'in_flight';
  INSERT INTO habitat_ax_task_lifecycle_events
    (delivery_id, event_type, from_state, to_state, actor, detail, created_at)
  VALUES
    (NEW.delivery_id, 'recovery.applied', 'blocked', 'completed',
     COALESCE(json_extract(NEW.last_error, '$.recovery.approvedBy'), 'owner'),
     json_object(
       'approvalId', json_extract(NEW.last_error, '$.recovery.approvalId'),
       'commit', json_extract(NEW.last_error, '$.recovery.commit'),
       'runIds', json_extract(NEW.last_error, '$.recovery.runIds'),
       'missionAdvanced', 0,
       'missionId', NEW.mission_id,
       'leaseFenced', 1,
       'fencingVersion', (SELECT fencing_version FROM habitat_ax_task_leases WHERE delivery_id = NEW.delivery_id)
     ),
     NEW.updated_at);
  UPDATE habitat_ax_task_escalations
    SET status = 'resolved',
        resolved_at = NEW.updated_at,
        resolved_by = COALESCE(json_extract(NEW.last_error, '$.recovery.approvedBy'), 'owner'),
        resolution = 'task_recovery'
    WHERE delivery_id = NEW.delivery_id AND status = 'open';
END;
