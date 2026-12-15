/**
 * Authoritative lease time for delivery acknowledgement and recovery.
 *
 * Lease decisions use the storage clock (`strftime(... 'now')` evaluated by the database), never
 * the caller's `at` field and never a process-local wall clock. A persisted high-water row makes a
 * backward storage-clock movement detectable: an observation earlier than the stored high-water is
 * reported as `clock_rollback` and every caller fails closed. A forward jump only advances the
 * high-water (leases can expire sooner, never later), which is the safe direction.
 *
 * When the additive high-water table is absent (partial or legacy local schema), the raw storage
 * clock is still used and reported as `storage_no_high_water`. Callers must not treat that as a
 * weaker grant: rollback detection from a batch guard timestamp still applies where available.
 *
 * A caller may pass a deterministic clock (`now`) for tests. That replaces the lease clock for that
 * call only; the returned observation is clearly marked `injected`.
 */

/** Parse a lease instant from ISO text or milliseconds. Returns null when it is not a real instant. */
export function parseLeaseTime(value) {
  let ms;
  if (typeof value === "number") {
    ms = value;
  } else if (typeof value === "string") {
    ms = Date.parse(value);
  } else {
    return null;
  }
  if (!Number.isFinite(ms)) return null;
  try {
    const iso = new Date(ms).toISOString();
    return { ms, iso };
  } catch {
    return null;
  }
}

/**
 * Read the storage clock and advance the persisted high-water mark atomically. The UPSERT is a
 * single statement, so concurrent readers cannot move the high-water backward.
 *
 * @param {(sql: string, params?: unknown[]) => Promise<object[]>} run
 */
export async function readLeaseClock(run) {
  if (typeof run !== "function") return { ok: false, code: "clock_unavailable" };
  let rows;
  try {
    rows = await run("SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS now", []);
  } catch {
    return { ok: false, code: "clock_unavailable" };
  }
  const raw = parseLeaseTime(rows?.[0]?.now);
  if (!raw) return { ok: false, code: "clock_invalid" };
  let highRows;
  try {
    highRows = await run(
      "INSERT INTO habitat_ax_lease_clock (id, high_water, updated_at) VALUES (1, ?, ?) " +
        "ON CONFLICT(id) DO UPDATE SET high_water = CASE " +
        "WHEN excluded.high_water > habitat_ax_lease_clock.high_water " +
        "THEN excluded.high_water ELSE habitat_ax_lease_clock.high_water END, " +
        "updated_at = CASE WHEN excluded.high_water > habitat_ax_lease_clock.updated_at " +
        "THEN excluded.high_water ELSE habitat_ax_lease_clock.updated_at END " +
        "RETURNING high_water",
      [raw.iso, raw.iso]
    );
  } catch (error) {
    if (/no such table/i.test(String(error?.message || ""))) {
      return { ok: true, ms: raw.ms, iso: raw.iso, highWater: raw.iso, source: "storage_no_high_water" };
    }
    return { ok: false, code: "clock_unavailable" };
  }
  const high = parseLeaseTime(highRows?.[0]?.high_water);
  if (!high) return { ok: false, code: "clock_invalid" };
  if (raw.ms < high.ms) {
    return { ok: false, code: "clock_rollback", ms: raw.ms, iso: raw.iso, highWater: high.iso };
  }
  return { ok: true, ms: raw.ms, iso: raw.iso, highWater: high.iso, source: "storage" };
}

/**
 * Resolve the lease clock for one call. `now` is an injectable deterministic clock for tests;
 * when it is absent the storage clock is authoritative.
 */
export async function resolveLeaseClock({ run, now = null } = {}) {
  if (now !== null && now !== undefined) {
    let value;
    try {
      value = typeof now === "function" ? now() : now;
    } catch {
      return { ok: false, code: "clock_unavailable" };
    }
    const parsed = parseLeaseTime(value);
    if (!parsed) return { ok: false, code: "clock_invalid" };
    return { ok: true, ms: parsed.ms, iso: parsed.iso, highWater: parsed.iso, source: "injected" };
  }
  return readLeaseClock(run);
}
