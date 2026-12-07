/**
 * Fail-closed policy for the optional external agent-provider execution plane.
 *
 * This is deliberately separate from the provider gateway's in-memory kill switch:
 * a process restart must not turn execution on. The caller must pass a verified
 * migration/schema result before this policy can authorize any provider submission.
 */
import { databaseAllowed, stagingEnvironment } from "./staging-guard.mjs";

export const PROVIDER_EXECUTION_FLAG = "HABITAT_PROVIDER_EXECUTION_ENABLED";

export function resolveProviderExecutionPolicy({
  env = process.env,
  executionSchemaReady = false
} = {}) {
  const requested = String(env?.[PROVIDER_EXECUTION_FLAG] || "").trim().toLowerCase() === "true";
  const staging = stagingEnvironment(env);
  const database = databaseAllowed({
    env,
    databaseId: env?.HABITAT_D1_DATABASE_ID
  });
  const d1Configured = [
    "CLOUDFLARE_ACCOUNT_ID",
    "HABITAT_D1_DATABASE_ID",
    "HABITAT_D1_API_TOKEN"
  ].every(key => String(env?.[key] || "").trim().length > 0);

  const blockers = [];
  if (!requested) blockers.push("execution_flag_off");
  if (!staging) blockers.push("not_staging_environment");
  if (!database.ok) blockers.push(database.reason);
  if (!d1Configured) blockers.push("d1_binding_incomplete");
  if (executionSchemaReady !== true) blockers.push("execution_schema_unavailable");

  return Object.freeze({
    enabled: blockers.length === 0,
    requested,
    environment: staging ? "staging" : "not_staging",
    databaseAllowed: database.ok,
    d1Configured,
    executionSchemaReady: executionSchemaReady === true,
    blockers: Object.freeze(blockers)
  });
}
