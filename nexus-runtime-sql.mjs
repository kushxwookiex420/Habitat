/**
 * The atomic task statements the NEXUS worker issues against `habitat_command_tasks`.
 *
 * They live in their own module because `nexus-runtime.mjs` is close to the 64 KiB read bound the
 * repository-inspection adapter enforces on its own files: keeping the worker orchestrator and its
 * SQL separate leaves room for both to grow without weakening that bound.
 */

export const NEXUS_CLAIM_SQL =
  // A task is claimable only when it is queued (or approved working with no fence) AND it names an
  // adapter. Legacy or adapter-less rows stay queued for manual handling instead of being silently
  // claimed and failed by the worker. An unknown non-empty adapter is still claimed so the worker
  // can fail it with an explicit "no adapter registered" error.
  "UPDATE habitat_command_tasks SET status = 'working', " +
  "record_json = json_set(record_json, '$.status', 'working', '$.claimedBy', ?, '$.leaseUntil', ?, '$.fence', ?, '$.updatedAt', ?), " +
  "updated_at = ? WHERE id = (SELECT id FROM habitat_command_tasks WHERE (status = 'queued' " +
  "OR (status = 'working' AND json_extract(record_json, '$.fence') IS NULL)) " +
  "AND json_extract(record_json, '$.adapter') IS NOT NULL " +
  "AND json_extract(record_json, '$.adapter') <> '' " +
  // Priority first, then FIFO. A retry backoff is a durable not-before timestamp; legacy rows have
  // no such field and stay claimable. A task without a priority sorts as 0.
  "AND (json_extract(record_json, '$.notBefore') IS NULL OR json_extract(record_json, '$.notBefore') <= ?) " +
  "ORDER BY COALESCE(json_extract(record_json, '$.priority'), 0) DESC, updated_at ASC LIMIT 1) " +
  "AND (status = 'queued' OR (status = 'working' AND json_extract(record_json, '$.fence') IS NULL)) " +
  "AND json_extract(record_json, '$.adapter') IS NOT NULL " +
  "AND json_extract(record_json, '$.adapter') <> '' " +
  "RETURNING record_json";

export const NEXUS_RENEW_SQL =
  // Extends a live lease, but only for the worker that still owns the fence.
  "UPDATE habitat_command_tasks SET record_json = json_set(record_json, '$.leaseUntil', ?, '$.updatedAt', ?), " +
  "updated_at = ? WHERE id = ? AND status = 'working' " +
  "AND json_extract(record_json, '$.fence') IS ? RETURNING id";

export const NEXUS_REQUEUE_SQL =
  // Atomic recovery: only one recoverer can move a given fence back to queued.
  "UPDATE habitat_command_tasks SET status = 'queued', " +
  "record_json = json_set(record_json, '$.status', 'queued', '$.attempts', ?, '$.notBefore', ?, '$.leaseUntil', NULL, " +
  "'$.claimedBy', NULL, '$.fence', NULL, '$.updatedAt', ?), " +
  "updated_at = ? WHERE id = ? AND status = 'working' " +
  "AND json_extract(record_json, '$.fence') IS ? RETURNING id";

export const NEXUS_SEIZE_SQL =
  // Atomic takeover before failing exhausted work, so two recoverers cannot fail it twice.
  "UPDATE habitat_command_tasks SET record_json = json_set(record_json, '$.claimedBy', ?, '$.fence', ?, '$.updatedAt', ?), " +
  "updated_at = ? WHERE id = ? AND status = 'working' " +
  "AND json_extract(record_json, '$.fence') IS ? RETURNING id";

export const NEXUS_EXPIRED_SQL =
  // Two cases are expired: a lease that has run out, and a 'working' row that never got a lease
  // (for example a task moved to working by another path). Without the second case such a row
  // would stay 'working' forever. ISO-8601 strings compare correctly as text in SQLite/D1.
  "SELECT id, record_json FROM habitat_command_tasks WHERE status = 'working' " +
  "AND (json_extract(record_json, '$.leaseUntil') < ? " +
  "OR (json_extract(record_json, '$.leaseUntil') IS NULL AND updated_at < ?)) LIMIT 10";
