/**
 * Phone presence comes from one place: the paired-device registry in D1.
 *
 * A legacy in-memory heartbeat map used to feed this view, but its POST route was shadowed by the
 * durable device bridge mount (registered earlier), so nothing ever wrote to it. Keeping it made the
 * device count untrustworthy: it could only ever add a second, unpersisted source of truth. This
 * projection is pure so the durable-only contract can be tested without a server or a database.
 */

export const DEVICE_BRIDGE_HEARTBEAT_TTL_MS = 45 * 60 * 1000;

/**
 * The bridge sends a heartbeat at most once a minute while it polls, so three silent minutes means the
 * phone is not connected right now. The 45-minute window is only "recently known", and reporting that
 * as online hid the exact background-death this project is investigating: a phone silent for 23
 * minutes was reported as online.
 */
export const DEVICE_BRIDGE_ONLINE_TTL_MS = 3 * 60 * 1000;

function describeAge(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 90) return seconds + "s";
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return minutes + "m";
  return Math.round(minutes / 60) + "h";
}

function parseDetails(deviceJson) {
  if (!deviceJson) return {};
  try {
    const parsed = JSON.parse(deviceJson);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function projectDevicePresence(pairedDevices = [], { now = Date.now(), ttlMs = DEVICE_BRIDGE_HEARTBEAT_TTL_MS, onlineTtlMs = DEVICE_BRIDGE_ONLINE_TTL_MS } = {}) {
  const devices = (Array.isArray(pairedDevices) ? pairedDevices : [])
    // A revoked device and a device that has never authenticated are not presence. A row whose
    // timestamp cannot be parsed cannot be aged, so it is excluded rather than counted as fresh.
    .filter((row) => row && !row.revoked_at && row.last_seen_at && Number.isFinite(Date.parse(row.last_seen_at)))
    .map((row) => {
      const details = parseDetails(row.device_json);
      const deviceModel = [details.manufacturer, details.model].filter(Boolean).join(" ") ||
        "Paired Habitat Android device";
      return {
        deviceId: row.device_id,
        packageName: "com.habitat.axbridge",
        deviceModel,
        appVersion: details.appVersion || "device-bridge",
        androidSdk: details.androidSdk || null,
        androidRelease: details.androidRelease || null,
        batteryPercent: Number.isInteger(details.batteryPercent) ? details.batteryPercent : null,
        charging: typeof details.charging === "boolean" ? details.charging : null,
        interactive: typeof details.interactive === "boolean" ? details.interactive : null,
        lastSeenAt: row.last_seen_at,
        // Age is measured once, here, so every reader classifies a device the same way.
        ageMs: now - Date.parse(row.last_seen_at),
        presence: now - Date.parse(row.last_seen_at) <= onlineTtlMs
          ? "online"
          : now - Date.parse(row.last_seen_at) <= ttlMs ? "stale" : "offline",
        source: "secure-device-bridge",
        heartbeatTtlMs: ttlMs,
        onlineTtlMs
      };
    })
    .sort((left, right) => Date.parse(right.lastSeenAt) - Date.parse(left.lastSeenAt));

  // Only an online device is presence. A stale one is still listed, with its age, so an operator can
  // see how long the phone has been gone instead of reading "online" for three quarters of an hour.
  const active = devices.filter((device) => device.presence === "online");
  const stale = devices.filter((device) => device.presence === "stale");

  return {
    status: active.length > 0 ? "PASS" : "UNVERIFIED",
    detail: active.length > 0
      ? "A Habitat Android device checked in recently (" + active[0].source + ")."
      : stale.length > 0
        ? "The paired phone is not connected; its last check-in was " + describeAge(stale[0].ageMs) + " ago."
        : "No Habitat Android device has checked in within its heartbeat window.",
    devices,
    active,
    stale
  };
}
