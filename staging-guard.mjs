/**
 * Staging isolation guard.
 *
 * A staging service must never read or write the production database, even when an operator copies an
 * environment block by mistake. This module is a deny-list, not an authorization system.
 *
 * It fails closed. A deployment must declare `HABITAT_ENVIRONMENT` as `staging` or `production`;
 * a missing or unknown value refuses any configured database. Without that rule, a staging deploy
 * that lost the variable would silently lose the guard.
 *
 * The id below is already public in the isolation tests and in the staging documentation. It is not a
 * credential; the D1 API token is what grants access, and that stays in the environment.
 */

export const STAGING_ENVIRONMENT_VALUE = "staging";
export const STAGING_ENVIRONMENT_ENV = "HABITAT_ENVIRONMENT";
export const KNOWN_ENVIRONMENTS = Object.freeze(["staging", "production"]);
export const PRODUCTION_D1_DATABASE_ID = "3a906029-bc64-4e2a-b648-163e34a2d502";

export function declaredEnvironment(env = process.env) {
  return String(env?.[STAGING_ENVIRONMENT_ENV] || "").trim().toLowerCase();
}

export function stagingEnvironment(env = process.env) {
  return declaredEnvironment(env) === STAGING_ENVIRONMENT_VALUE;
}

/**
 * Decide whether the configured database may be used by this process.
 *
 * - no database id: allowed here; the caller's own "binding incomplete" path handles it.
 * - missing or unknown environment: refused, because the guard cannot prove which side it is on.
 * - staging marked + production id: refused, so the process must not serve against production data.
 * - declared environment + a database that is not the other side's: allowed.
 */
export function databaseAllowed({ env = process.env, databaseId = "" } = {}) {
  const id = String(databaseId || "").trim().toLowerCase();
  if (!id) return { ok: true, reason: "no_database_configured" };
  const declared = declaredEnvironment(env);
  if (!declared) return { ok: false, reason: "environment_not_declared" };
  if (!KNOWN_ENVIRONMENTS.includes(declared)) return { ok: false, reason: "environment_unknown" };
  if (declared === STAGING_ENVIRONMENT_VALUE && id === PRODUCTION_D1_DATABASE_ID) {
    return { ok: false, reason: "staging_points_at_production_database" };
  }
  return { ok: true, reason: "allowed" };
}
