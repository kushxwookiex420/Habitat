import { createHash } from "node:crypto";
import { createD1Query } from "./nexus-runtime.mjs";

/**
 * Durable scheduler finding evidence.
 *
 * The scheduler record keeps only a summary ("5 finding(s), 2 high"). This store keeps one bounded
 * row per finding so the individual findings stay inspectable after the tick finishes.
 *
 * What is kept: finding type (kind), severity, a sanitized title, the finding timestamp, and the
 * scheduler tick id that produced it. Nothing else is read from a finding. Raw error messages,
 * arbitrary message bodies, evidence arrays, subjects, recommendations and payloads never enter
 * this store.
 *
 * Safety properties:
 *   - Titles and kinds follow an allowlist policy: only known scheduler/recovery/improvement
 *     titles/kinds and a numeric dead-letter template are stored; all other free text becomes a
 *     fixed safe title/kind. Tick ids must match the scheduler-generated `tick_` base36 shape.
 *   - The table is created only by `migrations/0039_ax_scheduler_findings.sql`. Runtime code probes
 *     for it and never runs DDL; an un-migrated database reports `schema_missing` and the scheduler
 *     tick runs exactly as before.
 *   - Writes are idempotent: an id is derived from (tick id, sequence) and the table has a unique
 *     constraint on (tick id, sequence). Repeating the same write cannot create duplicates.
 *   - A finding is reported as persisted only after a follow-up read returns the exact stored row.
 *     A failed or partial write reports zero verified rows.
 *   - Retention is bounded twice: at most `maxPerTick` findings per tick (also enforced by table
 *     CHECK constraints) and pruning removes rows older than `retentionDays` and keeps only the
 *     newest `maxTicks` ticks.
 */

export const SCHEDULER_FINDINGS_TABLE = "habitat_ax_scheduler_findings";

export const SCHEDULER_FINDING_LIMITS = Object.freeze({
  maxPerTick: 40,
  kindMax: 64,
  titleMax: 160,
  tickIdMax: 80,
  maxTicks: 100,
  retentionDays: 30
});

export const SCHEDULER_FINDINGS_PROBE_SQL =
  "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'habitat_ax_scheduler_findings' LIMIT 1";

const SEVERITY_ALIASES = Object.freeze({
  critical: "critical",
  high: "high",
  warning: "warning",
  medium: "warning",
  low: "warning",
  info: "warning"
});

const ISO_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,32}))?Z$/;
const TICK_ID_PATTERN = /^tick_[a-z0-9]{1,32}$/;
const ROW_COLUMNS = "id, tick_id, seq, kind, severity, title, recorded_at";
const INSERT_CHUNK_ROWS = 10; // 7 parameters per row stays well below D1's bound-parameter limit.

const TRUSTED_TITLES = Object.freeze([
  // Scheduler findings (ax-scheduler.mjs).
  "Objective has not advanced",
  "Approval request expired",
  "Approval expired without a decision",
  "Approval expires soon",
  "Approval expiry monitor did not run",
  "Approval expiry monitor reported a problem",
  "Some approvals could not be marked expired",
  "Recovery scan did not complete",
  "Released stale budget reservation(s)",
  "Mission advancement did not run",
  "Autonomous execution did not run",
  "Autonomous pass failed",
  "Workforce execution did not complete",
  "One or more workforce assignments were not created",
  "The improvement pass did not complete",
  "Improvement finding",
  // Recovery findings (ax-recovery.mjs).
  "Scheduler presence probe failed",
  "NEXUS executor is not mounted",
  "NEXUS executor is mounted but not started",
  "Task queue could not be read",
  "Tasks have waited too long in the queue",
  "Queued work with no live worker",
  "Tasks could not be listed",
  "Task appears stuck in working",
  "Mission failed without settling",
  "Mission is past its deadline and still open",
  "No phone is paired",
  "Paired phone has not checked in",
  "Device bridge is not ready",
  "Notifications are pending too long",
  // Improvement findings (ax-improvement.mjs).
  "No executor is mounted, so queued work cannot run",
  "A registered worker is unavailable",
  "A durable store is not ready, so state may not survive a restart",
  "Paired devices have not checked in recently",
  "Required configuration is missing",
  "Approvals expired without a decision",
  "Queued tasks are older than the claim window",
  "A verification check failed"
]);
const TRUSTED_TITLE_SET = new Set(TRUSTED_TITLES);

// Fixed fallback titles by finding kind. Used whenever an input title is not on the trusted list.
const SAFE_KIND_TITLES = Object.freeze({
  "objective.stuck": "Objective has not advanced",
  "approval.expired": "Approval expired",
  "approval.expiring": "Approval expires soon",
  "approval.monitor_failed": "Approval expiry monitor reported a problem",
  "approval.sweep_incomplete": "Some approvals could not be marked expired",
  "improvement.failed": "The improvement pass did not complete",
  "improvement.finding": "Improvement finding",
  "recovery.unavailable": "Recovery scan did not complete",
  "accounting.reservation_released": "Released stale budget reservation(s)",
  "mission.unavailable": "Mission advancement did not run",
  "autonomy.unavailable": "Autonomous execution did not run",
  "autonomy.failed": "Autonomous pass failed",
  "autonomy.dead_letter": "Messages were dead-lettered",
  "workforce.execution_failed": "Workforce execution did not complete",
  "workforce.intake_failed": "One or more workforce assignments were not created",
  "scheduler.unavailable": "Scheduler presence probe failed",
  "scheduler.not_mounted": "NEXUS executor is not mounted",
  "scheduler.stopped": "NEXUS executor is mounted but not started",
  "queue.unavailable": "Task queue could not be read",
  "queue.age_exceeded": "Tasks have waited too long in the queue",
  "workers.none_live": "Queued work with no live worker",
  "tasks.unreadable": "Tasks could not be listed",
  "task.stuck": "Task appears stuck in working",
  "run.failed_unsettled": "Mission failed without settling",
  "run.overdue": "Mission is past its deadline and still open",
  "device.none_paired": "No phone is paired",
  "device.offline": "Paired phone has not checked in",
  "device.bridge_unavailable": "Device bridge is not ready",
  "notifications.pending_stale": "Notifications are pending too long",
  "execution_blocked": "No executor is mounted, so queued work cannot run",
  "capability_unavailable": "A registered worker is unavailable",
  "durability_gap": "A durable store is not ready, so state may not survive a restart",
  "device_silent": "Paired devices have not checked in recently",
  "configuration_missing": "Required configuration is missing",
  "approval_expired": "Approvals expired without a decision",
  "task_stale": "Queued tasks are older than the claim window",
  "check_failed": "A verification check failed"
});
const TRUSTED_KINDS = new Set([...Object.keys(SAFE_KIND_TITLES), "unknown.finding"]);

function compactText(value) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
}

function boundedText(value, max) {
  return compactText(value).slice(0, max);
}

/**
 * Validate a UTC ISO timestamp and canonicalize it to millisecond precision. Invalid calendar
 * dates, out-of-range components and overlong fractional seconds are rejected; accepted values
 * always serialize as `YYYY-MM-DDTHH:mm:ss.sssZ`, so extra digits can never be stored or echoed.
 */
export function sanitizeFindingTimestamp(value) {
  const clean = boundedText(value, 64);
  const match = ISO_PATTERN.exec(clean);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const millis = Number(((match[7] || "") + "000").slice(0, 3));
  const ms = Date.UTC(year, month - 1, day, hour, minute, second, millis);
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day ||
      date.getUTCHours() !== hour || date.getUTCMinutes() !== minute || date.getUTCSeconds() !== second) return null;
  return date.toISOString();
}

/**
 * Sanitize a finding title with an allowlist policy: only known scheduler, recovery and
 * improvement titles and the bounded dead-letter count template can be stored. Any other free
 * text is replaced by a fixed title for its finding kind (or "Scheduler finding"). Free text
 * never reaches the evidence store, so credentials, tokens, payloads, customer data and raw
 * errors cannot leak regardless of their format.
 */
export function sanitizeFindingTitle(value, max = SCHEDULER_FINDING_LIMITS.titleMax, kind = null) {
  const limit = Math.max(1, Math.min(SCHEDULER_FINDING_LIMITS.titleMax, Number(max) || SCHEDULER_FINDING_LIMITS.titleMax));
  const normalized = boundedText(value, 4000);
  let output = null;
  if (normalized) {
    if (TRUSTED_TITLE_SET.has(normalized)) output = normalized;
    else {
      const dead = /^(\d{1,4}) message\(s\) dead-lettered$/.exec(normalized);
      if (dead) output = dead[1] + " message(s) dead-lettered";
    }
  }
  if (!output) {
    const fallbackKind = sanitizeFindingKind(kind);
    output = SAFE_KIND_TITLES[fallbackKind] || "Scheduler finding";
  }
  return output.slice(0, limit).trimEnd() || "Scheduler finding";
}

export function sanitizeFindingKind(value) {
  const kind = boundedText(value, SCHEDULER_FINDING_LIMITS.kindMax).toLowerCase();
  return TRUSTED_KINDS.has(kind) ? kind : "unknown.finding";
}

export function sanitizeFindingSeverity(value) {
  return SEVERITY_ALIASES[boundedText(value, 20).toLowerCase()] || "warning";
}

export function sanitizeTickId(value) {
  const tickId = boundedText(value, SCHEDULER_FINDING_LIMITS.tickIdMax);
  return TICK_ID_PATTERN.test(tickId) ? tickId : null;
}

export function findingEvidenceId(tickId, seq) {
  return "sf_" + createHash("sha256").update(String(tickId) + ":" + String(seq), "utf8").digest("hex").slice(0, 32);
}

/**
 * Normalize one tick's findings. Only kind, severity and title are read from each input finding.
 * Sequence order is preserved; findings beyond the per-tick bound are counted as omitted.
 */
export function sanitizeSchedulerFindings({ tickId, findings = [], recordedAt = null, now = () => new Date().toISOString() } = {}) {
  const safeTickId = sanitizeTickId(tickId);
  if (!safeTickId) return { ok: false, code: "invalid_tick_id", findings: [], omitted: 0 };
  const explicitStamp = recordedAt === null || recordedAt === undefined || recordedAt === "" ? null : sanitizeFindingTimestamp(recordedAt);
  if (recordedAt !== null && recordedAt !== undefined && recordedAt !== "" && !explicitStamp) {
    return { ok: false, code: "invalid_recorded_at", tickId: safeTickId, recordedAt: null, findings: [], omitted: 0 };
  }
  const stamp = explicitStamp || sanitizeFindingTimestamp(now()) || new Date().toISOString();
  const input = Array.isArray(findings) ? findings : [];
  const bounded = input.slice(0, SCHEDULER_FINDING_LIMITS.maxPerTick);
  const sanitized = bounded.map((finding, seq) => {
    const item = finding && typeof finding === "object" ? finding : {};
    return Object.freeze({
      id: findingEvidenceId(safeTickId, seq),
      tickId: safeTickId,
      seq,
      kind: sanitizeFindingKind(item.kind),
      severity: sanitizeFindingSeverity(item.severity),
      title: sanitizeFindingTitle(item.title, SCHEDULER_FINDING_LIMITS.titleMax, item.kind),
      recordedAt: stamp
    });
  });
  return {
    ok: true,
    tickId: safeTickId,
    recordedAt: stamp,
    findings: sanitized,
    omitted: Math.max(0, input.length - bounded.length)
  };
}

function rowsOf(result) {
  if (!Array.isArray(result)) return [];
  if (result.some(item => item && typeof item === "object" && Array.isArray(item.results))) {
    return result.flatMap(item => Array.isArray(item?.results) ? item.results : []);
  }
  return result;
}

function normalizeRow(row) {
  return {
    id: String(row.id),
    tickId: String(row.tick_id),
    seq: Number(row.seq),
    kind: String(row.kind),
    severity: String(row.severity),
    title: String(row.title),
    recordedAt: String(row.recorded_at)
  };
}

function matchesExpected(actual, expected) {
  return actual.id === expected.id &&
    actual.tickId === expected.tickId &&
    actual.seq === expected.seq &&
    actual.kind === expected.kind &&
    actual.severity === expected.severity &&
    actual.title === expected.title &&
    actual.recordedAt === expected.recordedAt;
}

/**
 * Repository over an injected row-returning `query(sql, params)`. Both the D1 wrapper and the local
 * SQLite test adapter use this shape, so the write/read-back contract is tested against real SQL.
 */
export function createQuerySchedulerFindingRepository({ query, now = () => new Date().toISOString(), limits = {} } = {}) {
  if (typeof query !== "function") throw new Error("Scheduler finding evidence needs a query function.");
  const maxPerTick = Math.max(1, Math.min(SCHEDULER_FINDING_LIMITS.maxPerTick, Number(limits.maxPerTick) || SCHEDULER_FINDING_LIMITS.maxPerTick));
  const maxTicks = Math.max(1, Math.min(SCHEDULER_FINDING_LIMITS.maxTicks, Number(limits.maxTicks) || SCHEDULER_FINDING_LIMITS.maxTicks));
  const retentionDays = Math.max(1, Math.min(SCHEDULER_FINDING_LIMITS.retentionDays, Number(limits.retentionDays) || SCHEDULER_FINDING_LIMITS.retentionDays));
  let schemaReady = false;

  /** Read-only schema probe. Runtime code never creates the table. */
  async function initialize() {
    if (schemaReady) return { ok: true };
    try {
      const rows = rowsOf(await query(SCHEDULER_FINDINGS_PROBE_SQL));
      if (!rows.length) return { ok: false, code: "schema_missing" };
      schemaReady = true;
      return { ok: true };
    } catch {
      return { ok: false, code: "finding_store_unavailable" };
    }
  }

  async function readTick(tickId, limit) {
    const rows = rowsOf(await query(
      "SELECT " + ROW_COLUMNS + " FROM " + SCHEDULER_FINDINGS_TABLE + " WHERE tick_id = ? ORDER BY seq ASC LIMIT ?",
      [tickId, limit]
    ));
    return rows.map(normalizeRow);
  }

  /**
   * Write one tick's sanitized findings, then read them back and compare every stored field.
   * `persistedCount` only counts rows that matched the read-back. Duplicate retries of the same
   * (tick id, sequence) rows hit the unique constraint and leave the stored rows unchanged.
   */
  async function recordTick({ tickId, findings = [], recordedAt = null } = {}) {
    const sanitized = sanitizeSchedulerFindings({ tickId, findings, recordedAt, now });
    const safeTickId = sanitized.tickId || null;
    const attempted = Array.isArray(sanitized.findings) ? sanitized.findings.length : 0;
    const base = {
      tickId: safeTickId,
      recordedAt: sanitized.recordedAt || null,
      attempted,
      persistedCount: 0,
      verifiedCount: 0,
      allPersisted: false,
      findings: []
    };
    if (!sanitized.ok) return { ok: false, code: sanitized.code || "invalid_finding_evidence", ...base };
    const init = await initialize();
    if (!init.ok) return { ok: false, code: init.code, ...base };
    if (attempted === 0) return { ok: true, code: null, ...base, allPersisted: true };

    const expected = sanitized.findings;
    try {
      for (let offset = 0; offset < expected.length; offset += INSERT_CHUNK_ROWS) {
        const chunk = expected.slice(offset, offset + INSERT_CHUNK_ROWS);
        const placeholders = chunk.map(() => "(?, ?, ?, ?, ?, ?, ?)").join(", ");
        const params = [];
        for (const row of chunk) params.push(row.id, row.tickId, row.seq, row.kind, row.severity, row.title, row.recordedAt);
        await query(
          "INSERT INTO " + SCHEDULER_FINDINGS_TABLE +
          " (id, tick_id, seq, kind, severity, title, recorded_at) VALUES " + placeholders +
          " ON CONFLICT DO NOTHING",
          params
        );
      }
    } catch {
      return { ok: false, code: "finding_write_failed", ...base };
    }

    let stored;
    try {
      stored = await readTick(safeTickId, maxPerTick);
    } catch {
      return { ok: false, code: "finding_readback_failed", ...base };
    }
    const verified = expected.filter(item => {
      const actual = stored.find(row => row.seq === item.seq);
      return actual ? matchesExpected(actual, item) : false;
    });
    const exactSet = stored.length === expected.length && verified.length === expected.length;
    return {
      ok: exactSet,
      code: exactSet ? null : "finding_readback_mismatch",
      ...base,
      persistedCount: verified.length,
      verifiedCount: verified.length,
      allPersisted: exactSet,
      findings: verified.map(row => ({ ...row }))
    };
  }

  /** Delete findings older than the retention window and findings of ticks beyond the newest cap. */
  async function prune({ at = null, retentionDays: days = retentionDays, maxTicks: ticksCap = maxTicks } = {}) {
    const init = await initialize();
    if (!init.ok) return { ok: false, code: init.code };
    const atProvided = at !== null && at !== undefined && at !== "";
    const stamp = atProvided ? sanitizeFindingTimestamp(at) : (sanitizeFindingTimestamp(now()) || new Date().toISOString());
    if (!stamp) return { ok: false, code: "invalid_retention_timestamp" };
    const windowDays = Math.max(1, Math.min(SCHEDULER_FINDING_LIMITS.retentionDays, Number(days) || retentionDays));
    const cap = Math.max(1, Math.min(SCHEDULER_FINDING_LIMITS.maxTicks, Number(ticksCap) || maxTicks));
    try {
      const cutoff = new Date(Date.parse(stamp) - windowDays * 86_400_000).toISOString();
      await query("DELETE FROM " + SCHEDULER_FINDINGS_TABLE + " WHERE recorded_at < ?", [cutoff]);
      await query(
        "DELETE FROM " + SCHEDULER_FINDINGS_TABLE + " WHERE tick_id NOT IN (" +
        "SELECT tick_id FROM " + SCHEDULER_FINDINGS_TABLE +
        " GROUP BY tick_id ORDER BY MAX(recorded_at) DESC, tick_id DESC LIMIT ?)",
        [cap]
      );
      return { ok: true, code: null, cutoff, maxTicks: cap, retentionDays: windowDays };
    } catch {
      return { ok: false, code: "finding_retention_failed" };
    }
  }

  async function listForTick(tickId, { limit = maxPerTick } = {}) {
    const init = await initialize();
    if (!init.ok) return { ok: false, code: init.code, findings: [] };
    const safe = sanitizeTickId(tickId);
    if (!safe) return { ok: false, code: "invalid_tick_id", findings: [] };
    try {
      const rows = await readTick(safe, Math.max(1, Math.min(maxPerTick, Number(limit) || maxPerTick)));
      return { ok: true, findings: rows };
    } catch {
      return { ok: false, code: "finding_read_failed", findings: [] };
    }
  }

  return Object.freeze({
    adapter: "query",
    durable: false,
    table: SCHEDULER_FINDINGS_TABLE,
    limits: Object.freeze({ maxPerTick, maxTicks, retentionDays }),
    initialize,
    recordTick,
    prune,
    listForTick
  });
}

export function createD1SchedulerFindingRepository({ accountId, databaseId, apiToken, fetchImpl = fetch, now = () => new Date().toISOString(), limits = {} } = {}) {
  const rawQuery = createD1Query({ accountId, databaseId, apiToken, fetchImpl });
  const query = async (sql, params = []) => rowsOf(await rawQuery(sql, params));
  const base = createQuerySchedulerFindingRepository({ query, now, limits });
  return Object.freeze({
    adapter: "cloudflare-d1",
    durable: true,
    table: SCHEDULER_FINDINGS_TABLE,
    limits: base.limits,
    initialize: base.initialize,
    recordTick: base.recordTick,
    prune: base.prune,
    listForTick: base.listForTick
  });
}
