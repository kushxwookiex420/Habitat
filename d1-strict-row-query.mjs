import { d1DatabaseEndpoint } from "./d1-command-task-repository.mjs";

/**
 * Strict D1 row query for the scheduler tick ledger only.
 *
 * `createD1RowQuery` flattens whatever D1 returns into rows and maps a malformed envelope to `[]`,
 * which is a safe default for unrelated repositories but not for a fence: an unreadable ledger must
 * never look like an empty one. This adapter throws on any envelope that does not carry a `result`
 * array whose items each carry a `results` array. A genuine empty SELECT is still `[]`.
 *
 * Kept separate so the shared adapter's behaviour for every other repository is unchanged.
 */
export function createStrictD1RowQuery({ accountId, databaseId, apiToken, fetchImpl = fetch } = {}) {
  if (![accountId, databaseId, apiToken].every(value => String(value || "").trim())) {
    throw new Error("Strict D1 access requires Cloudflare D1 credentials.");
  }
  const endpoint = d1DatabaseEndpoint({ accountId, databaseId });
  return async function strictRowQuery(sql, params = []) {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { Authorization: "Bearer " + apiToken, "Content-Type": "application/json" },
      body: JSON.stringify({ sql, params }),
      signal: AbortSignal.timeout(15_000)
    });
    let payload = {};
    try { payload = await response.json(); } catch {}
    // HTTP and statement failures keep their existing error propagation.
    if (!response.ok || payload?.success !== true) {
      throw new Error("D1 runtime query failed with HTTP " + response.status + "; verify D1 configuration.");
    }
    if (!Array.isArray(payload.result)) {
      throw new Error("D1 query returned a malformed result envelope (expected an array).");
    }
    const rows = [];
    for (const item of payload.result) {
      if (!item || typeof item !== "object" || !Array.isArray(item.results)) {
        throw new Error("D1 query returned a result item without a rows array.");
      }
      rows.push(...item.results);
    }
    return rows;
  };
}
