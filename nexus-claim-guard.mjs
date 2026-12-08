/**
 * Post-claim control guard for the NEXUS worker.
 *
 * The claim and the execution gate that authorised it are two separate durable writes, so an owner
 * pause or emergency stop can land in between them. Without a re-check the worker would execute one
 * task after the owner paused. Nothing has run at that point, so the claim is returned to the queue
 * untouched: no attempt is consumed, no result is written, no cancellation is recorded.
 *
 * The update is fenced on the worker's own claim, so a takeover that happened first wins instead of
 * being overwritten, and a lost row counts as stale rather than disappearing silently.
 */

export const NEXUS_UNCLAIM_SQL =
  "UPDATE habitat_command_tasks SET status = 'queued', " +
  "record_json = json_set(record_json, '$.status', 'queued', '$.leaseUntil', NULL, " +
  "'$.claimedBy', NULL, '$.fence', NULL, '$.updatedAt', ?), " +
  "updated_at = ? WHERE id = ? AND status = 'working' " +
  "AND json_extract(record_json, '$.fence') IS ? RETURNING id";

export function createClaimGuard({ controls, query, now, counters, log = console }) {
  async function returnUnclaimed(task, state) {
    let rows = null;
    try {
      rows = await query(NEXUS_UNCLAIM_SQL, [now(), now(), task.id, task.fence]);
    } catch (error) {
      log.error?.("NEXUS_WORKER_UNCLAIM_FAILED", String(error?.message || error).slice(0, 160));
      return false;
    }
    if ((rows?.[0]?.results || []).length !== 1) {
      counters.stale += 1;
      return false;
    }
    counters.claimed = Math.max(0, counters.claimed - 1);
    log.warn?.("NEXUS_WORKER: control changed to " + state + " before execution; task returned to the queue unexecuted");
    return true;
  }

  return {
    /** `null` means the claim may run; otherwise this is the tick's finished verdict. */
    async after(task) {
      const recheck = await controls.snapshot().catch(() => null);
      const unreadable = !recheck || recheck.ok === false;
      const state = unreadable ? "control_unavailable" : recheck.state;
      if (!unreadable && state !== "paused" && state !== "stopped") return null;
      await returnUnclaimed(task, state);
      return unreadable
        ? { ok: false, skipped: true, reason: "control_unavailable", error: "Execution controls became unreadable after the claim; the task was returned unexecuted.", stage: "control" }
        : { ok: true, skipped: true, reason: "control_" + state, error: null, stage: "gated" };
    }
  };
}
