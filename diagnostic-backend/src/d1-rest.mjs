// AX-M286 — minimal Cloudflare D1 REST client for the dedicated diagnostic DB.
// Only talks to the configured diagnostic database id. Never logs the token,
// request body, or raw provider error text. Supports single queries and
// transactional batches (D1 `{batch:[...]}` is executed as one transaction).

export class D1ClientError extends Error {
  constructor(code) {
    super(code);
    this.name = 'D1ClientError';
    this.code = code;
  }
}

const API_BASE = 'https://api.cloudflare.com/client/v4';

export function createD1RestClient({
  accountId,
  databaseId,
  apiToken,
  fetchImpl = globalThis.fetch,
  timeoutMs = 10000
}) {
  if (!accountId || !databaseId || !apiToken || typeof fetchImpl !== 'function') {
    throw new D1ClientError('d1_client_config_invalid');
  }
  const endpoint =
    API_BASE +
    '/accounts/' +
    encodeURIComponent(accountId) +
    '/d1/database/' +
    encodeURIComponent(databaseId) +
    '/query';

  async function execute(body, expectedResults) {
    let response;
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + apiToken,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch {
      throw new D1ClientError('d1_network_error');
    }
    if (!response || !response.ok) throw new D1ClientError('d1_http_error');
    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new D1ClientError('d1_invalid_response');
    }
    if (!payload || payload.success !== true || !Array.isArray(payload.result)) {
      throw new D1ClientError('d1_query_failed');
    }
    if (payload.result.length !== expectedResults) throw new D1ClientError('d1_query_failed');
    const entries = [];
    for (const entry of payload.result) {
      if (!entry || entry.success !== true || !Array.isArray(entry.results)) {
        throw new D1ClientError('d1_query_failed');
      }
      const meta = entry.meta && typeof entry.meta === 'object' ? entry.meta : {};
      const changes = Number(meta.changes ?? 0);
      entries.push({
        results: entry.results,
        meta: { changes: Number.isFinite(changes) ? changes : 0 }
      });
    }
    return entries;
  }

  function buildStatement(statement) {
    if (!statement || typeof statement.sql !== 'string' || !statement.sql.trim()) {
      throw new D1ClientError('d1_query_invalid');
    }
    const params = Array.isArray(statement.params) ? statement.params : [];
    return params.length > 0 ? { sql: statement.sql, params } : { sql: statement.sql };
  }

  return {
    async query(sql, params = []) {
      if (typeof sql !== 'string' || !sql.trim()) throw new D1ClientError('d1_query_invalid');
      const body = params.length > 0 ? { sql, params } : { sql };
      const [entry] = await execute(body, 1);
      return entry;
    },
    async batch(statements) {
      if (!Array.isArray(statements) || statements.length === 0) {
        throw new D1ClientError('d1_batch_invalid');
      }
      const batch = statements.map((statement) => buildStatement(statement));
      return execute({ batch }, batch.length);
    }
  };
}
