#!/usr/bin/env node
/**
 * Owner-approved provisioning and revocation of a least-privilege gateway client.
 *
 * The gateway has no HTTP provisioning route: clients live in `habitat_ax_gateway_clients` and are
 * created through `issueClientToken`, which stores only a SHA-256 hash. This tool is the thin,
 * guarded operator surface around that, and it is deliberately narrow:
 *
 *   - the target database is hard-pinned to the staging id; any other id, including production, is
 *     refused before a repository is even constructed, so no statement can be sent;
 *   - the default `provision` command is restricted to the six approved read scopes;
 *   - `provision-task-worker` is a separate command that can issue exactly `tasks:write`, never a
 *     broader scope set, and requires its own explicit owner confirmation;
 *   - `provision-mission` is a separate command that can issue exactly `missions:read` and
 *     `missions:write`, never a worker or admin scope, and has its own owner confirmation;
 *   - both provisioning commands require an explicit confirmation string that matches the owner approval;
 *   - the plaintext token is written to STDOUT and nowhere else, so it can be piped straight into
 *     `gh secret set` and never lands in a file, a log or shell history. Progress and the client id
 *     go to STDERR;
 *   - revocation needs only the client id, never the plaintext token.
 *
 * Nothing in this file prints the Cloudflare API token: it is read from the environment, used to
 * construct the D1 query function, and never included in output or error text.
 *
 * Usage:
 *   node scripts/ax-gateway-client.mjs provision --confirm owner-approved-staging-read-client \
 *     | gh secret set AX_GATEWAY_READ_TOKEN
 *   node scripts/ax-gateway-client.mjs revoke --client gw-xxxxxxxxxxxx \
 *     --confirm owner-approved-staging-revoke
 *
 * Environment (staging only): CLOUDFLARE_ACCOUNT_ID, STAGING_D1_DATABASE_ID or the pinned default,
 * HABITAT_D1_API_TOKEN.
 */

import { randomBytes, createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { GATEWAY_SCOPES, issueClientToken } from "../ax-gateway.mjs";
import { createD1GatewayRepository } from "../d1-gateway-repository.mjs";
import { PRODUCTION_D1_DATABASE_ID } from "../staging-guard.mjs";
import { HEARTBEAT_LABEL, HEARTBEAT_PROVISION_CONFIRM, HEARTBEAT_SCOPES, validateHeartbeatScopes } from "../ax-writer-inventory.mjs";

export { HEARTBEAT_LABEL, HEARTBEAT_PROVISION_CONFIRM, HEARTBEAT_SCOPES, validateHeartbeatScopes };

/** The only database this tool may ever write to. Hard-pinned, not env-overridable. */
export const STAGING_D1_DATABASE_ID = "0fdf1ac9-65a3-4e83-8042-f3fa52282068";

/** The exact scopes the owner approved: read-only control-center access, no write scopes. */
export const READ_SCOPES = Object.freeze([
  "status:read",
  "cockpit:read",
  "pipeline:read",
  "vision:read",
  "browser:read",
  "workforce:read"
]);

export const PROVISION_CONFIRM = "owner-approved-staging-read-client";
export const REVOKE_CONFIRM = "owner-approved-staging-revoke";

/** A separate, narrowly scoped credential for the deterministic staging task worker. */
export const TASK_WORKER_SCOPES = Object.freeze(["tasks:write"]);
export const TASK_WORKER_PROVISION_CONFIRM = "owner-approved-staging-task-worker";

/** The exact mission scopes: read the accepted mission back, and submit it. No worker scope. */
export const MISSION_SCOPES = Object.freeze(["missions:read", "missions:write"]);
export const MISSION_PROVISION_CONFIRM = "owner-approved-staging-mission-client";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCOUNT = /^[0-9a-f]{32}$/i;
const CLIENT_ID = /^gw-[0-9a-f]{12}$/;

/**
 * Every operator-facing string passes through here. A D1 failure can echo a request URL or a header,
 * so the Cloudflare token is stripped by value and any Bearer credential by pattern before printing.
 */
export function redactForOperator(value, env = process.env) {
  const text = String(value ?? "");
  const token = String(env?.HABITAT_D1_API_TOKEN || "").trim();
  const withoutToken = token ? text.split(token).join("[redacted]") : text;
  return withoutToken
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(/\baxg_[A-Za-z0-9_-]{8,}/g, "axg_[redacted]")
    .slice(0, 240);
}

function normalise(value) {
  return String(value ?? "").trim().toLowerCase();
}

/**
 * Decide whether a write is allowed, before any repository exists.
 *
 * `databaseId` defaults to the pinned staging id. An explicit different id is still refused: this is
 * a pin, not a default, so a copied environment variable cannot redirect the write.
 */
export function resolveTarget({ env = {}, databaseId } = {}) {
  const requested = normalise(databaseId || env.STAGING_D1_DATABASE_ID || STAGING_D1_DATABASE_ID);
  if (!UUID.test(requested)) return { ok: false, code: "malformed_database_id" };
  if (requested === PRODUCTION_D1_DATABASE_ID) {
    return { ok: false, code: "production_database_refused" };
  }
  if (requested !== STAGING_D1_DATABASE_ID) {
    return { ok: false, code: "not_the_staging_database", expected: STAGING_D1_DATABASE_ID };
  }
  const accountId = String(env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  const apiToken = String(env.HABITAT_D1_API_TOKEN || "").trim();
  if (!ACCOUNT.test(accountId)) return { ok: false, code: "malformed_account_id" };
  if (!apiToken) return { ok: false, code: "missing_d1_token" };
  return { ok: true, accountId, apiToken, databaseId: STAGING_D1_DATABASE_ID };
}

/** Only scopes from the approved read set, and only ones the gateway registry actually knows. */
export function validateReadScopes(scopes = READ_SCOPES) {
  const wanted = (Array.isArray(scopes) ? scopes : []).map(scope => String(scope).trim());
  if (wanted.length === 0) return { ok: false, code: "scopes_required" };
  const unknown = wanted.filter(scope => !GATEWAY_SCOPES.includes(scope));
  if (unknown.length) return { ok: false, code: "scope_unknown", unknown };
  const notRead = wanted.filter(scope => !READ_SCOPES.includes(scope));
  if (notRead.length) return { ok: false, code: "scope_not_permitted", refused: notRead };
  return { ok: true, scopes: Array.from(new Set(wanted)) };
}

/**
 * Create one client. Returns the plaintext token exactly once; it is never persisted and never
 * written by this function.
 */
export async function provisionReadClient({
  repository,
  scopes = READ_SCOPES,
  label = "read-only-control-center",
  confirm = "",
  env = {},
  databaseId
} = {}) {
  const target = resolveTarget({ env, databaseId });
  if (!target.ok) return { ok: false, code: target.code, expected: target.expected };
  if (String(confirm || "").trim() !== PROVISION_CONFIRM) return { ok: false, code: "owner_approval_required" };
  const scopeCheck = validateReadScopes(scopes);
  if (!scopeCheck.ok) return { ok: false, code: scopeCheck.code, ...(scopeCheck.unknown ? { unknown: scopeCheck.unknown } : {}), ...(scopeCheck.refused ? { refused: scopeCheck.refused } : {}) };
  if (!repository || typeof repository.createClient !== "function") return { ok: false, code: "gateway_repository_required" };

  const issued = await issueClientToken({ repository, label: String(label).slice(0, 80), scopes: scopeCheck.scopes });
  if (!issued.ok) return { ok: false, code: issued.code };
  await repository.appendAudit?.({
    clientId: issued.clientId,
    method: "ADMIN",
    path: "client:provision",
    status: 201,
    outcome: "created",
    detail: { scopes: scopeCheck.scopes, label: String(label).slice(0, 80), database: "staging" }
  });
  return { ok: true, clientId: issued.clientId, scopes: scopeCheck.scopes, token: issued.token, tokenShownOnce: true };
}

/**
 * Issue a dedicated worker credential. This is intentionally separate from the read-only
 * provisioner: it grants exactly tasks:write and cannot be widened with caller-supplied scopes.
 * The same staging database pin and explicit owner confirmation apply.
 */
export function validateTaskWorkerScopes(scopes = TASK_WORKER_SCOPES) {
  const wanted = (Array.isArray(scopes) ? scopes : []).map(scope => String(scope).trim());
  if (wanted.length !== 1 || wanted[0] !== "tasks:write") {
    return { ok: false, code: "task_worker_scope_must_be_exactly_tasks_write" };
  }
  if (!GATEWAY_SCOPES.includes("tasks:write")) return { ok: false, code: "scope_unknown" };
  return { ok: true, scopes: TASK_WORKER_SCOPES };
}

export async function provisionTaskWorkerClient({
  repository,
  scopes = TASK_WORKER_SCOPES,
  label = "staging-task-worker",
  confirm = "",
  env = {},
  databaseId
} = {}) {
  const target = resolveTarget({ env, databaseId });
  if (!target.ok) return { ok: false, code: target.code, expected: target.expected };
  if (String(confirm || "").trim() !== TASK_WORKER_PROVISION_CONFIRM) return { ok: false, code: "owner_approval_required" };
  const scopeCheck = validateTaskWorkerScopes(scopes);
  if (!scopeCheck.ok) return { ok: false, code: scopeCheck.code };
  if (!repository || typeof repository.createClient !== "function") return { ok: false, code: "gateway_repository_required" };

  const safeLabel = String(label || "staging-task-worker").slice(0, 80);
  const issued = await issueClientToken({ repository, label: safeLabel, scopes: scopeCheck.scopes });
  if (!issued.ok) return { ok: false, code: issued.code };
  await repository.appendAudit?.({
    clientId: issued.clientId,
    method: "ADMIN",
    path: "client:provision-task-worker",
    status: 201,
    outcome: "created",
    detail: { scopes: scopeCheck.scopes, label: safeLabel, database: "staging" }
  });
  return { ok: true, clientId: issued.clientId, scopes: scopeCheck.scopes, token: issued.token, tokenShownOnce: true };
}

/**
 * The mission client is exactly the two mission scopes. A caller cannot widen it to tasks:write,
 * workforce:admin or any other scope, and a partial set is refused rather than repaired.
 */
export function validateMissionScopes(scopes = MISSION_SCOPES) {
  const wanted = (Array.isArray(scopes) ? scopes : []).map(scope => String(scope).trim());
  const exact = wanted.length === MISSION_SCOPES.length && MISSION_SCOPES.every(scope => wanted.includes(scope));
  if (!exact) return { ok: false, code: "mission_scope_must_be_exactly_missions_read_and_write" };
  if (!MISSION_SCOPES.every(scope => GATEWAY_SCOPES.includes(scope))) return { ok: false, code: "scope_unknown" };
  return { ok: true, scopes: MISSION_SCOPES };
}

/**
 * Issue the staging acceptance credential. Separate from the worker and read clients: it grants
 * only the two mission scopes, pins the staging database, and requires the mission confirmation.
 */
export async function provisionMissionClient({
  repository,
  scopes = MISSION_SCOPES,
  label = "staging-mission-client",
  confirm = "",
  env = {},
  databaseId
} = {}) {
  const target = resolveTarget({ env, databaseId });
  if (!target.ok) return { ok: false, code: target.code, expected: target.expected };
  if (String(confirm || "").trim() !== MISSION_PROVISION_CONFIRM) return { ok: false, code: "owner_approval_required" };
  const scopeCheck = validateMissionScopes(scopes);
  if (!scopeCheck.ok) return { ok: false, code: scopeCheck.code };
  if (!repository || typeof repository.createClient !== "function") return { ok: false, code: "gateway_repository_required" };

  const safeLabel = String(label || "staging-mission-client").slice(0, 80);
  const issued = await issueClientToken({ repository, label: safeLabel, scopes: scopeCheck.scopes });
  if (!issued.ok) return { ok: false, code: issued.code };
  await repository.appendAudit?.({
    clientId: issued.clientId,
    method: "ADMIN",
    path: "client:provision-mission",
    status: 201,
    outcome: "created",
    detail: { scopes: scopeCheck.scopes, label: safeLabel, database: "staging" }
  });
  return { ok: true, clientId: issued.clientId, scopes: scopeCheck.scopes, token: issued.token, tokenShownOnce: true };
}

function normaliseClientScopes(client) {
  const raw = client?.scopes;
  if (Array.isArray(raw)) return raw.map(scope => String(scope).trim()).filter(Boolean);
  if (typeof raw === "string") return raw.trim().split(/\s+/).filter(Boolean);
  return null;
}

function clientDate(client, camel, snake) {
  const value = client?.[camel] ?? client?.[snake] ?? null;
  return value === undefined ? null : value;
}

/** Strict inventory readback: a partial or malformed list is never treated as complete. */
function heartbeatClientInventoryComplete(clients) {
  if (!Array.isArray(clients)) return false;
  const seen = new Set();
  for (const client of clients) {
    if (!client || typeof client !== "object" || Array.isArray(client)) return false;
    const id = typeof client.id === "string" ? client.id.trim() : "";
    if (!CLIENT_ID.test(id) || seen.has(id)) return false;
    seen.add(id);
    const label = typeof client.label === "string" ? client.label.trim() : "";
    if (!label || label.length > 80) return false;
    const scopes = normaliseClientScopes(client);
    if (!scopes || scopes.length === 0 || scopes.some(scope => !GATEWAY_SCOPES.includes(scope))) return false;
    const createdAt = clientDate(client, "createdAt", "created_at");
    if (typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt))) return false;
    for (const [camel, snake] of [["revokedAt", "revoked_at"], ["expiresAt", "expires_at"], ["lastUsedAt", "last_used_at"]]) {
      const value = clientDate(client, camel, snake);
      if (value !== null && (typeof value !== "string" || !Number.isFinite(Date.parse(value)))) return false;
    }
    if (typeof client.tokenHash !== "string" || !/^[0-9a-f]{64}$/.test(client.tokenHash)) return false;
  }
  return true;
}

function activeHeartbeatRows(clients, nowMs) {
  return (Array.isArray(clients) ? clients : []).filter(client => {
    if (!client || typeof client !== "object") return false;
    const revokedAt = clientDate(client, "revokedAt", "revoked_at");
    const expiresAt = clientDate(client, "expiresAt", "expires_at");
    if (revokedAt) return false;
    if (expiresAt && Date.parse(expiresAt) <= nowMs) return false;
    const scopes = normaliseClientScopes(client) || [];
    const exact = scopes.length === HEARTBEAT_SCOPES.length && HEARTBEAT_SCOPES.every(scope => scopes.includes(scope));
    return client.label === HEARTBEAT_LABEL || exact;
  });
}

/**
 * Issue the single least-privilege heartbeat writer. Fixed label and exact scopes; refuses a
 * duplicate active heartbeat client; writes the admin audit row `client:provision-heartbeat`.
 * Provisioning fails closed when inventory is unavailable or incomplete, and independently verifies
 * the created row's identity, token hash, exact scopes, and active state by a second inventory read.
 * The plaintext token is returned once and never stored or logged.
 */
export async function provisionHeartbeatClient({
  repository,
  scopes = HEARTBEAT_SCOPES,
  confirm = "",
  env = {},
  databaseId,
  now = () => Date.now()
} = {}) {
  const target = resolveTarget({ env, databaseId });
  if (!target.ok) return { ok: false, code: target.code, ...(target.expected ? { expected: target.expected } : {}) };
  if (String(confirm || "").trim() !== HEARTBEAT_PROVISION_CONFIRM) return { ok: false, code: "owner_approval_required" };
  const scopeCheck = validateHeartbeatScopes(scopes);
  if (!scopeCheck.ok) return { ok: false, code: scopeCheck.code, ...(scopeCheck.unknown ? { unknown: scopeCheck.unknown } : {}) };
  if (!repository || typeof repository.createClient !== "function") return { ok: false, code: "gateway_repository_required" };

  const nowMs = Number(now());
  if (!Number.isFinite(nowMs)) return { ok: false, code: "provisioning_time_invalid" };
  if (typeof repository.listClients !== "function") return { ok: false, code: "heartbeat_client_inventory_unavailable" };
  let existing;
  try {
    existing = await repository.listClients();
  } catch {
    return { ok: false, code: "heartbeat_client_inventory_unreadable" };
  }
  if (!Array.isArray(existing)) return { ok: false, code: "heartbeat_client_inventory_unreadable" };
  if (activeHeartbeatRows(existing, nowMs).length > 0) return { ok: false, code: "heartbeat_client_already_active" };
  if (!heartbeatClientInventoryComplete(existing)) return { ok: false, code: "heartbeat_client_inventory_incomplete" };

  const issued = await issueClientToken({ repository, label: HEARTBEAT_LABEL, scopes: scopeCheck.scopes });
  if (!issued.ok) return { ok: false, code: issued.code };

  async function failPostVerification(code) {
    if (typeof repository.revokeClient === "function") {
      try {
        await repository.revokeClient(issued.clientId, { reason: "post-provisioning verification failed" });
      } catch { /* the caller still gets a refusal, never a token */ }
    }
    return { ok: false, code };
  }

  let after;
  try {
    after = await repository.listClients();
  } catch {
    return failPostVerification("heartbeat_post_verify_inventory_unreadable");
  }
  if (!Array.isArray(after)) return failPostVerification("heartbeat_post_verify_inventory_unreadable");
  if (!heartbeatClientInventoryComplete(after)) return failPostVerification("heartbeat_post_verify_inventory_incomplete");
  const createdRows = after.filter(client => client.id === issued.clientId);
  if (createdRows.length !== 1) return failPostVerification("heartbeat_post_verify_identity_mismatch");
  const created = createdRows[0];
  if (created.label !== HEARTBEAT_LABEL || created.tokenHash !== hashForVerification(issued.token)) {
    return failPostVerification("heartbeat_post_verify_identity_mismatch");
  }
  const createdScopes = normaliseClientScopes(created) || [];
  if (createdScopes.length !== HEARTBEAT_SCOPES.length || !HEARTBEAT_SCOPES.every(scope => createdScopes.includes(scope))) {
    return failPostVerification("heartbeat_post_verify_scope_mismatch");
  }
  const createdRevoked = clientDate(created, "revokedAt", "revoked_at");
  const createdExpires = clientDate(created, "expiresAt", "expires_at");
  if (createdRevoked || (createdExpires && Date.parse(createdExpires) <= nowMs)) {
    return failPostVerification("heartbeat_post_verify_not_active");
  }
  const activeHeartbeats = activeHeartbeatRows(after, nowMs);
  if (activeHeartbeats.length !== 1 || activeHeartbeats[0].id !== issued.clientId) {
    return failPostVerification("heartbeat_post_verify_duplicate_or_mismatch");
  }

  await repository.appendAudit?.({
    clientId: issued.clientId,
    method: "ADMIN",
    path: "client:provision-heartbeat",
    status: 201,
    outcome: "created",
    detail: { scopes: scopeCheck.scopes, label: HEARTBEAT_LABEL, database: "staging" }
  });
  return { ok: true, clientId: issued.clientId, label: HEARTBEAT_LABEL, scopes: scopeCheck.scopes, token: issued.token, tokenShownOnce: true, verified: true };
}

/** Revoke by client id. The plaintext token is not needed and is not accepted. */
export async function revokeClientById({ repository, clientId, confirm = "", env = {}, databaseId, reason = "owner requested" } = {}) {
  const target = resolveTarget({ env, databaseId });
  if (!target.ok) return { ok: false, code: target.code, expected: target.expected };
  if (String(confirm || "").trim() !== REVOKE_CONFIRM) return { ok: false, code: "owner_approval_required" };
  const id = String(clientId || "").trim();
  if (!CLIENT_ID.test(id)) return { ok: false, code: "malformed_client_id" };
  if (!repository || typeof repository.revokeClient !== "function") return { ok: false, code: "gateway_repository_required" };
  const revoked = await repository.revokeClient(id, { reason: String(reason).slice(0, 120) });
  if (!revoked?.ok) return { ok: false, code: revoked?.code || "revoke_failed" };
  return { ok: true, clientId: id, revoked: true };
}

/**
 * Mirrors the gateway's own parse and hash: the stored hash is SHA-256 over the SECRET segment, not
 * over the whole token. Kept identical to ax-gateway.mjs so a test cannot pass on a different rule.
 */
export const GATEWAY_TOKEN_PATTERN = /^axg_([a-z0-9][a-z0-9-]{2,31})_([A-Za-z0-9_-]{32,120})$/;

export function hashForVerification(token) {
  const raw = String(token || "");
  const match = GATEWAY_TOKEN_PATTERN.exec(raw);
  return createHash("sha256").update(match ? match[2] : raw).digest("hex");
}

/** Shape check used by the tests: exactly the pattern the gateway resolves. */
export function looksLikeGatewayToken(value) {
  return GATEWAY_TOKEN_PATTERN.test(String(value || ""));
}

function repositoryFromEnv(target) {
  return createD1GatewayRepository({
    accountId: target.accountId,
    databaseId: target.databaseId,
    apiToken: target.apiToken
  });
}

function parseArgs(argv) {
  const args = { command: argv[0] || "", confirm: "", client: "", label: "" };
  for (let index = 1; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1] && !argv[index + 1].startsWith("--") ? argv[index + 1] : "";
    if (flag === "--confirm") { args.confirm = value; index += 1; }
    else if (flag === "--client") { args.client = value; index += 1; }
    else if (flag === "--label") { args.label = value; index += 1; }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const env = process.env;

  if (args.command === "provision") {
    // stdout is the token. In CI the whole log stream is captured and published, so the command
    // refuses there rather than turning a secret into an artifact.
    if (String(env.CI || "").trim()) {
      process.stderr.write(JSON.stringify({ ok: false, code: "refusing_to_print_token_in_ci" }) + "\n");
      process.exitCode = 1;
      return;
    }
    const target = resolveTarget({ env });
    if (!target.ok) {
      process.stderr.write(JSON.stringify({ ok: false, code: target.code }) + "\n");
      process.exitCode = 1;
      return;
    }
    const repository = repositoryFromEnv(target);
    const result = await provisionReadClient({
      repository,
      confirm: args.confirm,
      label: args.label || "read-only-control-center",
      env
    });
    if (!result.ok) {
      process.stderr.write(JSON.stringify({ ok: false, code: result.code }) + "\n");
      process.exitCode = 1;
      return;
    }
    // STDERR: metadata an operator may keep. STDOUT: the token, once, for a pipe into a secret store.
    process.stderr.write(JSON.stringify({
      ok: true,
      clientId: result.clientId,
      scopes: result.scopes,
      database: STAGING_D1_DATABASE_ID,
      instruction: "stdout is the token; pipe it into `gh secret set AX_GATEWAY_READ_TOKEN`. It is not stored anywhere else.",
      randomBytesUsed: "node:crypto randomBytes"
    }) + "\n");
    process.stdout.write(result.token + "\n");
    return;
  }

  if (args.command === "provision-task-worker") {
    // CI logs are retained; never print a newly minted credential into a workflow log.
    if (String(env.CI || "").trim()) {
      process.stderr.write(JSON.stringify({ ok: false, code: "refusing_to_print_token_in_ci" }) + "\n");
      process.exitCode = 1;
      return;
    }
    const target = resolveTarget({ env });
    if (!target.ok) {
      process.stderr.write(JSON.stringify({ ok: false, code: target.code }) + "\n");
      process.exitCode = 1;
      return;
    }
    const repository = repositoryFromEnv(target);
    const result = await provisionTaskWorkerClient({
      repository,
      confirm: args.confirm,
      label: args.label || "staging-task-worker",
      env
    });
    if (!result.ok) {
      process.stderr.write(JSON.stringify({ ok: false, code: result.code }) + "\n");
      process.exitCode = 1;
      return;
    }
    process.stderr.write(JSON.stringify({
      ok: true,
      clientId: result.clientId,
      scopes: result.scopes,
      database: STAGING_D1_DATABASE_ID,
      instruction: "stdout is the one-time token; store it as GitHub Actions secret HABITAT_STAGING_TASKS_TOKEN. Never paste it into chat or a commit."
    }) + "\n");
    process.stdout.write(result.token + "\n");
    return;
  }

  if (args.command === "provision-mission") {
    // CI logs are retained; never print a newly minted credential into a workflow log.
    if (String(env.CI || "").trim()) {
      process.stderr.write(JSON.stringify({ ok: false, code: "refusing_to_print_token_in_ci" }) + "\n");
      process.exitCode = 1;
      return;
    }
    const target = resolveTarget({ env });
    if (!target.ok) {
      process.stderr.write(JSON.stringify({ ok: false, code: target.code }) + "\n");
      process.exitCode = 1;
      return;
    }
    const repository = repositoryFromEnv(target);
    const result = await provisionMissionClient({
      repository,
      confirm: args.confirm,
      label: args.label || "staging-mission-client",
      env
    });
    if (!result.ok) {
      process.stderr.write(JSON.stringify({ ok: false, code: result.code }) + "\n");
      process.exitCode = 1;
      return;
    }
    process.stderr.write(JSON.stringify({
      ok: true,
      clientId: result.clientId,
      scopes: result.scopes,
      database: STAGING_D1_DATABASE_ID,
      instruction: "stdout is the one-time token; store it as GitHub Actions secret HABITAT_STAGING_MISSIONS_TOKEN. Never paste it into chat or a commit."
    }) + "\n");
    process.stdout.write(result.token + "\n");
    return;
  }

  if (args.command === "provision-heartbeat") {
    // CI logs are retained; never print a newly minted credential into a workflow log.
    if (String(env.CI || "").trim()) {
      process.stderr.write(JSON.stringify({ ok: false, code: "refusing_to_print_token_in_ci" }) + "\n");
      process.exitCode = 1;
      return;
    }
    const target = resolveTarget({ env });
    if (!target.ok) {
      process.stderr.write(JSON.stringify({ ok: false, code: target.code }) + "\n");
      process.exitCode = 1;
      return;
    }
    const repository = repositoryFromEnv(target);
    const result = await provisionHeartbeatClient({ repository, confirm: args.confirm, env });
    if (!result.ok) {
      process.stderr.write(JSON.stringify({ ok: false, code: result.code }) + "\n");
      process.exitCode = 1;
      return;
    }
    process.stderr.write(JSON.stringify({
      ok: true,
      clientId: result.clientId,
      label: result.label,
      scopes: result.scopes,
      database: "staging",
      instruction: "stdout is the one-time heartbeat writer token; pipe it into a secret store. Never paste it into chat or a commit."
    }) + "\n");
    process.stdout.write(result.token + "\n");
    return;
  }

  if (args.command === "revoke") {
    const target = resolveTarget({ env });
    if (!target.ok) {
      process.stderr.write(JSON.stringify({ ok: false, code: target.code }) + "\n");
      process.exitCode = 1;
      return;
    }
    const repository = repositoryFromEnv(target);
    const result = await revokeClientById({ repository, clientId: args.client, confirm: args.confirm, env });
    process.stderr.write(JSON.stringify(result) + "\n");
    if (!result.ok) process.exitCode = 1;
    return;
  }

  process.stderr.write(JSON.stringify({
    ok: false,
    code: "unknown_command",
    usage: [
      "node scripts/ax-gateway-client.mjs provision --confirm " + PROVISION_CONFIRM + " | gh secret set AX_GATEWAY_READ_TOKEN",
      "node scripts/ax-gateway-client.mjs provision-task-worker --confirm " + TASK_WORKER_PROVISION_CONFIRM,
      "node scripts/ax-gateway-client.mjs provision-mission --confirm " + MISSION_PROVISION_CONFIRM,
      "node scripts/ax-gateway-client.mjs provision-heartbeat --confirm " + HEARTBEAT_PROVISION_CONFIRM,
      "node scripts/ax-gateway-client.mjs revoke --client gw-xxxxxxxxxxxx --confirm " + REVOKE_CONFIRM
    ]
  }) + "\n");
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    // Error text only: the Cloudflare token must never reach a log line.
    process.stderr.write(JSON.stringify({ ok: false, code: "unexpected_error", message: redactForOperator(error?.message || error) }) + "\n");
    process.exitCode = 1;
  });
}

// randomBytes is imported for the shape test and to document the CSPRNG source; issueClientToken
// itself calls node:crypto randomBytes for both the client id and the secret.
export const CSPRNG_SOURCE = typeof randomBytes === "function" ? "node:crypto:randomBytes" : "unavailable";
