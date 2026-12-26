/**
 * Durable writer fences stored in the existing `habitat_ax_control_flags` table.
 *
 * Keys are fixed: `writer.task_sweeper`, `writer.github_intake`, `writer.content_autonomous`.
 * Values are `{enabled: boolean, reason: string|null}`. An absent row is default paused. A read
 * error or malformed row is unknown and fails closed. No DDL is required.
 */
import { WRITER_FENCE_KEYS } from "./ax-writer-inventory.mjs";

export const WRITER_FENCE_KEY_VALUES = Object.freeze(Object.values(WRITER_FENCE_KEYS));

export function isWriterFenceKey(key) {
  return WRITER_FENCE_KEY_VALUES.includes(String(key || ""));
}

function validValue(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && typeof value.enabled === "boolean");
}

/**
 * @param {object} options
 * @param {object|null} options.repository cockpit repository exposing getFlag/setFlag
 * @param {Function} [options.now] ISO timestamp provider used only for diagnostics
 */
export function createWriterFenceStore({ repository = null, now = () => new Date().toISOString() } = {}) {
  async function read(key) {
    const name = String(key || "");
    if (!isWriterFenceKey(name)) return { ok: false, readable: false, code: "writer_fence_key_invalid", key: name };
    if (!repository || typeof repository.getFlag !== "function") {
      return { ok: false, readable: false, code: "writer_fence_unavailable", key: name };
    }
    let row;
    try {
      row = await repository.getFlag(name);
    } catch {
      return { ok: false, readable: false, code: "writer_fence_read_failed", key: name };
    }
    if (row === null || row === undefined) {
      return { ok: true, readable: true, exists: false, key: name, fence: null, updatedAt: null, updatedBy: null };
    }
    const value = row.value;
    if (!validValue(value)) {
      return { ok: false, readable: false, code: "writer_fence_malformed", key: name };
    }
    return {
      ok: true,
      readable: true,
      exists: true,
      key: name,
      fence: { enabled: value.enabled, reason: typeof value.reason === "string" ? value.reason : null },
      updatedAt: row.updatedAt || null,
      updatedBy: row.updatedBy || null
    };
  }

  async function readAll(keys = WRITER_FENCE_KEY_VALUES) {
    const result = {};
    for (const key of keys) result[key] = await read(key);
    return result;
  }

  async function set(key, value, { by = "owner", at = now() } = {}) {
    const name = String(key || "");
    if (!isWriterFenceKey(name)) return { ok: false, code: "writer_fence_key_invalid" };
    if (!validValue(value)) return { ok: false, code: "writer_fence_invalid" };
    if (!repository || typeof repository.setFlag !== "function" || typeof repository.getFlag !== "function") {
      return { ok: false, code: "writer_fence_unavailable" };
    }
    const cleanValue = { enabled: value.enabled, reason: value.reason === undefined || value.reason === null ? null : String(value.reason).slice(0, 300) };
    try {
      await repository.setFlag(name, cleanValue, { by: String(by || "owner").slice(0, 120), at });
    } catch {
      return { ok: false, code: "writer_fence_write_failed" };
    }
    const readback = await read(name);
    if (!readback.ok || !readback.fence || readback.fence.enabled !== cleanValue.enabled) {
      return { ok: false, code: "writer_readback_unavailable" };
    }
    return {
      ok: true,
      fence: {
        key: name,
        value: readback.fence,
        updatedAt: readback.updatedAt,
        updatedBy: readback.updatedBy
      }
    };
  }

  return Object.freeze({ read, readAll, set, keys: WRITER_FENCE_KEYS, now });
}
