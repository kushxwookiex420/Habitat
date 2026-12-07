import { createHash } from "node:crypto";

/**
 * Ax operational notifications.
 *
 * A notification is a durable *event record*, not a promise that a phone buzzed. The only delivery
 * channel implemented here is `inbox`: the event is written to D1 and surfaces through
 * `GET /ax/command/notifications`. There is no push provider, no SMS and no email integration, so
 * nothing may report those as working.
 *
 * Properties that matter:
 *   - Recording is idempotent. The id is derived from the dedupe key, so a retried finalize or a
 *     repeated reconciliation cannot create a second event for the same fact.
 *   - External delivery is retry-safe and bounded. Attempts are counted in the row, a delivery that
 *     fails stays `pending` until `maxAttempts`, then becomes `failed` with the last error. There is
 *     no unbounded retry loop and no in-memory queue to lose.
 *   - Errors are truncated and redacted; a notification body never carries a credential.
 */

export const NOTIFICATION_CHANNELS = Object.freeze(["inbox", "external"]);

export const NOTIFICATION_STATUSES = Object.freeze(["pending", "recorded", "delivered", "failed", "acknowledged"]);

export const NOTIFICATION_TYPES = Object.freeze([
  "run.completed",
  "run.failed",
  "run.budget_exceeded",
  "run.needs_approval",
  "run.recovery",
  "task.completed",
  "task.failed",
  "task.approval_required",
  "system.recovery"
]);

export const NOTIFICATION_LIMITS = Object.freeze({
  titleMax: 120,
  bodyMax: 600,
  maxAttempts: 5,
  retryBackoffMs: 60_000,
  // A dispatcher that dies mid-delivery leaves a `delivering` row. It is reclaimed only after this
  // lease, so a live dispatcher is never raced by a second one.
  leaseMs: 120_000,
  listMax: 100
});

const TYPE_PATTERN = /^[a-z][a-z0-9]*\.[a-z][a-z0-9_]*$/;

function clean(value, max) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function redact(value) {
  return clean(value, 300)
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{12,}/g, "[redacted]");
}

export function notificationId(dedupeKey) {
  return "ntf_" + createHash("sha256").update(String(dedupeKey), "utf8").digest("hex").slice(0, 32);
}

/** Validate and normalize one event. A missing dedupe key is derived from type + reference. */
export function normalizeNotification(input = {}, { now = new Date().toISOString() } = {}) {
  const type = clean(input.type, 64);
  if (!TYPE_PATTERN.test(type)) return { ok: false, code: "invalid_notification_type" };
  const severity = ["info", "warning", "critical"].includes(input.severity) ? input.severity : "info";
  const channel = NOTIFICATION_CHANNELS.includes(input.channel) ? input.channel : "inbox";
  const runId = clean(input.runId, 120) || null;
  const taskId = clean(input.taskId, 120) || null;
  const dedupeKey =
    clean(input.dedupeKey, 200) || type + ":" + (runId || taskId || clean(input.ref, 120) || "global");
  const title = clean(input.title, NOTIFICATION_LIMITS.titleMax) || type;
  const body = redact(input.body);
  return {
    ok: true,
    notification: {
      id: notificationId(dedupeKey),
      project: clean(input.project, 64).toLowerCase() || null,
      type,
      severity,
      title,
      body,
      runId,
      taskId,
      channel,
      dedupeKey,
      status: channel === "external" ? "pending" : "recorded",
      attempts: 0,
      lastError: null,
      createdAt: now,
      updatedAt: now,
      deliveredAt: channel === "inbox" ? now : null,
      acknowledgedAt: null
    }
  };
}

/**
 * The service. `repository` is durable storage; without it every method answers `not_configured`
 * rather than pretending an event was kept.
 */
export function createNotificationService({ repository = null, project = "habitat", log = console, now = () => new Date().toISOString() } = {}) {
  const projectId = clean(project, 64).toLowerCase();

  async function record(input = {}) {
    if (!repository) return { ok: false, code: "notifications_not_configured" };
    const normalized = normalizeNotification({ project: projectId, ...input }, { now: now() });
    if (!normalized.ok) return normalized;
    try {
      const outcome = await repository.create(normalized.notification);
      return { ok: true, created: Boolean(outcome?.created), notification: outcome?.notification || normalized.notification };
    } catch (error) {
      log.error?.("AX_NOTIFICATION_RECORD_FAILED", redact(error?.message || error));
      return { ok: false, code: "notification_store_unavailable" };
    }
  }

  async function list({ status = null, limit = 50 } = {}) {
    if (!repository) return { ok: false, code: "notifications_not_configured", notifications: [] };
    try {
      const notifications = await repository.list({ project: projectId, status, limit });
      return { ok: true, count: notifications.length, notifications };
    } catch (error) {
      log.error?.("AX_NOTIFICATION_LIST_FAILED", redact(error?.message || error));
      return { ok: false, code: "notification_store_unavailable", notifications: [] };
    }
  }

  async function acknowledge({ id, by }) {
    if (!repository) return { ok: false, code: "notifications_not_configured" };
    if (!id) return { ok: false, code: "invalid_notification_id" };
    try {
      const outcome = await repository.acknowledge({ id: String(id), by: redact(by) || "owner", now: now() });
      if (!outcome?.ok) return { ok: false, code: outcome?.code || "notification_not_found" };
      return { ok: true, notification: outcome.notification };
    } catch (error) {
      log.error?.("AX_NOTIFICATION_ACK_FAILED", redact(error?.message || error));
      return { ok: false, code: "notification_store_unavailable" };
    }
  }

  /**
   * Deliver pending external notifications with an injected transport.
   *
   * No transport is configured in this deployment, so the default is an honest no-op. With a
   * transport, attempts are bounded per row and a failure keeps the row pending with backoff until
   * `maxAttempts`, after which it is failed — never retried forever.
   */
  async function deliverPending({
    deliver = null,
    limit = 20,
    maxAttempts = NOTIFICATION_LIMITS.maxAttempts,
    now: at = now(),
    leaseMs = NOTIFICATION_LIMITS.leaseMs
  } = {}) {
    if (!repository) return { ok: false, code: "notifications_not_configured", delivered: 0, failed: 0, skipped: 0, uncertain: 0 };
    if (typeof deliver !== "function") {
      return { ok: true, delivered: 0, failed: 0, skipped: 0, uncertain: 0, reason: "no_external_transport_configured" };
    }

    // A claim abandoned by a dead dispatcher is recovered only after its lease expires. A live claim is
    // never touched, so two dispatchers cannot both send the same notification.
    let reclaimed = 0;
    if (typeof repository.reclaimStale === "function") {
      try {
        reclaimed = (await repository.reclaimStale({ project: projectId, now: at, leaseMs })).reclaimed || 0;
      } catch (error) {
        log.error?.("AX_NOTIFICATION_CLAIM_RECOVERY_FAILED", redact(error?.message || error));
      }
    }

    let due;
    try {
      due = typeof repository.listDue === "function"
        ? await repository.listDue({ project: projectId, now: at, limit })
        : await repository.list({ project: projectId, status: "pending", limit });
    } catch (error) {
      log.error?.("AX_NOTIFICATION_DELIVER_READ_FAILED", redact(error?.message || error));
      return { ok: false, code: "notification_store_unavailable", delivered: 0, failed: 0, skipped: 0, uncertain: 0, reclaimed };
    }

    let delivered = 0;
    let failed = 0;
    let uncertain = 0;
    let lost = 0;
    for (const candidate of due) {
      let claim;
      try {
        claim = await repository.claim({ id: candidate.id, now: at, leaseMs });
      } catch (error) {
        log.error?.("AX_NOTIFICATION_CLAIM_FAILED", redact(error?.message || error));
        lost += 1;
        continue;
      }
      // A zero-row claim update is a lost race, not a delivery.
      if (!claim?.claimed) { lost += 1; continue; }

      let receipt;
      try {
        // The transport contract is explicit: a result must carry `ok: true` or `delivered: true`.
        // Anything else — a bare value, `{ok:false}`, or no result — is not a success. The notification
        // id travels with the call so a provider that supports idempotency can dedupe a retry.
        receipt = await deliver({ ...claim.notification, idempotencyKey: claim.notification.id });
      } catch (error) {
        const message = redact(error?.message || error);
        const exhausted = claim.attempt >= maxAttempts;
        try {
          await repository.failClaim({
            id: candidate.id, attempt: claim.attempt, claimedAt: claim.claimedAt,
            error: message, exhausted, at
          });
        } catch (persistError) {
          log.error?.("AX_NOTIFICATION_FAIL_RECORD_FAILED", redact(persistError?.message || persistError));
        }
        if (exhausted) failed += 1;
        continue;
      }

      const confirmed = receipt && receipt.ok === true || receipt && receipt.delivered === true;
      if (!confirmed) {
        const exhausted = claim.attempt >= maxAttempts;
        const reason = receipt == null
          ? "transport_result_missing"
          : receipt.ok === false && receipt.code
            ? "transport_refused:" + redact(receipt.code).slice(0, 80)
            : "transport_result_ambiguous";
        try {
          await repository.failClaim({
            id: candidate.id, attempt: claim.attempt, claimedAt: claim.claimedAt,
            error: reason, exhausted, at
          });
        } catch (persistError) {
          log.error?.("AX_NOTIFICATION_FAIL_RECORD_FAILED", redact(persistError?.message || persistError));
        }
        if (exhausted) failed += 1;
        continue;
      }

      try {
        const settled = await repository.completeClaim({ id: candidate.id, attempt: claim.attempt, claimedAt: claim.claimedAt, at });
        if (!settled?.ok) {
          // The transport may have delivered, but this dispatcher no longer owns the claim. The row is
          // not reported as delivered; it will surface as an expired claim for an explicit decision.
          uncertain += 1;
          continue;
        }
        // Persisted state is the only proof of delivery.
        const stored = await repository.get(candidate.id);
        if (stored?.status === "delivered") delivered += 1;
        else uncertain += 1;
      } catch (error) {
        // Success followed by a persistence failure is an uncertain delivery. It is left claimed so a
        // blind retry does not silently send twice; recovery surfaces it after the lease expires.
        uncertain += 1;
        log.error?.("AX_NOTIFICATION_DELIVERY_PERSIST_FAILED", redact(error?.message || error));
      }
    }

    return {
      ok: true,
      delivered,
      failed,
      uncertain,
      reclaimed,
      lost,
      skipped: Math.max(0, due.length - delivered - failed - uncertain - lost)
    };
  }

  async function stats() {
    if (!repository || typeof repository.stats !== "function") {
      return { ok: false, code: "notifications_not_configured", byStatus: {}, total: 0 };
    }
    try {
      return { ok: true, ...(await repository.stats({ project: projectId })) };
    } catch (error) {
      log.error?.("AX_NOTIFICATION_STATS_FAILED", redact(error?.message || error));
      return { ok: false, code: "notification_store_unavailable", byStatus: {}, total: 0 };
    }
  }

  return Object.freeze({ record, list, acknowledge, deliverPending, stats });
}

/**
 * Map a settled Ax run to the events the control center should show. Pure, so it can be tested
 * without a store and reused by any caller.
 */
export function notificationEventsForRun(run) {
  if (!run || !run.id) return [];
  const base = { runId: run.id, project: run.project || "habitat" };
  const events = [];
  if (run.status === "completed" && run.verified) {
    events.push({
      ...base,
      type: "run.completed",
      severity: "info",
      title: "Mission completed and verified",
      body: 'Run ' + run.id + " completed: " + clean(run.objective, 200) + ". Evidence items: " + (run.evidence?.length || 0) + "."
    });
  } else if (run.status === "failed") {
    events.push({
      ...base,
      type: "run.failed",
      severity: "critical",
      title: "Mission failed",
      body: 'Run ' + run.id + " failed: " + (run.error || "no verified completion") + "."
    });
  } else if (run.status === "budget_exceeded") {
    events.push({
      ...base,
      type: "run.budget_exceeded",
      severity: "warning",
      title: "Mission stopped by its budget",
      body: 'Run ' + run.id + " spent " + Number(run.costUsd || 0) + " USD and stopped: " + (run.error || "budget exceeded") + "."
    });
  } else if (run.status === "needs_approval") {
    events.push({
      ...base,
      type: "run.needs_approval",
      severity: "warning",
      title: "Owner approval required",
      body: 'Run ' + run.id + " is waiting for the owner to approve a step."
    });
  }
  if (Number(run.recoveries || 0) > 0) {
    events.push({
      ...base,
      type: "run.recovery",
      severity: "warning",
      title: "Mission recovered",
      body: 'Run ' + run.id + " was settled by reconciliation after its driver stopped."
    });
  }
  for (const event of events) event.dedupeKey = "run:" + run.id + ":" + event.type;
  return events;
}
