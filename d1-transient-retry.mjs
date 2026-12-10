/**
 * Bounded retry for Cloudflare D1 HTTP requests at process startup.
 *
 * D1 returns HTTP 429 when the database is overloaded ("too many requests queued" or excessive
 * resources in a 10 second window) and 5xx for transient upstream failures. Every D1 repository in
 * this project treats a non-2xx answer as fatal, which is correct for credentials, wrong database or
 * schema errors — but a single transient 429 during a cold start used to abort the whole server
 * (Render deployment `dep-dcd3p1c0916s73b92qqg`, 2026-12-10).
 *
 * This wrapper retries only those transient statuses. It is deliberately small:
 *  - at most `attempts` total requests (default 3),
 *  - exponential backoff with jitter,
 *  - `Retry-After` respected when it is a small, bounded value,
 *  - a total wait cap, so startup can never hang,
 *  - any other status (400, 401, 403, 404, ...) is returned immediately and still fails closed.
 *
 * It wraps `fetch` only. It does not change SQL, repositories or their error handling, and it never
 * turns a failed read into an empty result.
 */

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

export const D1_RETRY_DEFAULTS = Object.freeze({
  attempts: 3,
  baseDelayMs: 300,
  maxDelayMs: 2_000,
  maxTotalWaitMs: 5_000,
  jitterRatio: 0.3
});

export function isRetryableD1Status(status) {
  return RETRYABLE_STATUSES.has(Number(status));
}

/**
 * Parse `Retry-After` (delta-seconds or HTTP-date) into a non-negative delay in milliseconds.
 * Returns null when the header is absent or unparseable.
 */
export function retryAfterMs(headers, now = Date.now()) {
  const raw = headers && typeof headers.get === "function" ? headers.get("retry-after") : null;
  if (raw == null) return null;
  const text = String(raw).trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, at - now);
}

/**
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {number} [options.attempts] total attempts, 1..5
 * @param {number} [options.baseDelayMs]
 * @param {number} [options.maxDelayMs]
 * @param {number} [options.maxTotalWaitMs]
 * @param {number} [options.jitterRatio]
 * @param {(ms:number)=>Promise<void>} [options.sleep]
 * @param {()=>number} [options.random]
 * @param {()=>number} [options.now]
 * @param {(event:object)=>void} [options.onRetry]
 */
/**
 * Startup-only wrapper. Call `.seal()` once startup initialisation is finished: from that moment
 * every request is passed straight to the underlying fetch with no retry, even if a long-lived
 * repository still holds this function. This is the boundary that keeps 5xx write retries out of
 * runtime command, mission, gateway, scheduler, notification and cost-ledger operations.
 */
export function createRetryingD1Fetch({
  fetchImpl = fetch,
  attempts = D1_RETRY_DEFAULTS.attempts,
  baseDelayMs = D1_RETRY_DEFAULTS.baseDelayMs,
  maxDelayMs = D1_RETRY_DEFAULTS.maxDelayMs,
  maxTotalWaitMs = D1_RETRY_DEFAULTS.maxTotalWaitMs,
  jitterRatio = D1_RETRY_DEFAULTS.jitterRatio,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  random = Math.random,
  now = Date.now,
  onRetry = null
} = {}) {
  if (typeof fetchImpl !== "function") throw new Error("createRetryingD1Fetch requires a fetch implementation.");
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 5) {
    throw new Error("D1 retry attempts must be an integer between 1 and 5.");
  }
  if (![baseDelayMs, maxDelayMs, maxTotalWaitMs].every(value => Number.isFinite(value) && value >= 0)) {
    throw new Error("D1 retry delays must be non-negative numbers.");
  }

  let sealed = false;

  async function retryingD1Fetch(input, init = {}) {
    // After startup the wrapper is inert: no retry, no delay, no extra request.
    if (sealed) return fetchImpl(input, init);
    let response = null;
    let waitedMs = 0;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      response = await fetchImpl(input, init);
      // Seal can happen while this request is in flight. Re-check after every await so a late
      // 429/5xx response is returned unchanged instead of entering the retry path.
      if (sealed) return response;
      if (!isRetryableD1Status(response.status) || attempt === attempts) return response;

      const requested = retryAfterMs(response.headers, now());
      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const jittered = backoff + Math.floor(backoff * jitterRatio * Math.max(0, Math.min(1, random())));
      // A valid server-supplied delay is used unchanged. A Retry-After larger than the total wait
      // cap, or one that would push the cumulative wait over the cap, is not shortened: the request
      // is returned immediately so startup fails closed instead of ignoring the server.
      if (requested != null && (requested > maxTotalWaitMs || waitedMs + requested > maxTotalWaitMs)) {
        return response;
      }
      const delay = requested == null ? jittered : requested;
      if (waitedMs + delay > maxTotalWaitMs) return response;

      waitedMs += delay;
      onRetry?.({ attempt, status: response.status, delayMs: delay, requestedDelayMs: requested });
      if (delay > 0) await sleep(delay);
      // Seal can happen during the backoff. Do not issue another request after it.
      if (sealed) return response;
    }
    return response;
  }

  retryingD1Fetch.seal = () => { sealed = true; };
  retryingD1Fetch.isSealed = () => sealed;
  return retryingD1Fetch;
}
