# Render staging plan

Status: **reconciled source record (Mission 068)**. Live Render settings were not changed by this
mission. This page replaces the earlier pre-creation plan that named a paid `starter` plan and the now
retired `deploy/render.staging.yaml` duplicate.

## Authoritative configuration

| Field | Value |
| --- | --- |
| Blueprint | `render.staging.yaml` at the repository root (canonical; read by `scripts/staging-deploy-preflight.mjs` and the parity tests) |
| Live staging service | `habitat-staging-e3ie` (`https://habitat-staging-e3ie.onrender.com`), recorded service id `srv-dc2gddek1f9s73fu1gi0` |
| Production service (never a staging target) | `habitat-1-szzd` |
| Branch | `staging/integration` |
| Auto-deploy | **off** (`autoDeploy: false`) — deploy on an explicit action |
| Runtime | Docker (`./Dockerfile`, context `.`) |
| Plan | **free** ($0); no paid resource is requested |
| Health check | `/health` |
| Environment marker | `HABITAT_ENVIRONMENT=staging` (enables the production-database guard) |
| Pinned staging database | `HABITAT_D1_DATABASE_ID=0fdf1ac9-65a3-4e83-8042-f3fa52282068` and `HABITAT_STAGING_D1_DATABASE_ID` with the same value |
| Pinned staging account | `CLOUDFLARE_ACCOUNT_ID=e43f2644d05e76ecbcf537d67480d607` |
| Autonomy flags | `NEXUS_RUNTIME_ENABLED=false`, `HABITAT_MISSIONS_ENABLED=false`, `HABITAT_WORKFORCE_ENABLED=false` |

## Blueprint reconciliation (Mission 068)

- Repository history shows the root `render.staging.yaml` was added after `deploy/render.staging.yaml`
  and carries the live contract: Docker runtime, free plan, `HABITAT_ENVIRONMENT=staging`, and the
  staging D1 identity.
- The stale `deploy/render.staging.yaml` used `runtime: node`, `plan: starter`,
  `HABITAT_ENV`, `CLOUDFLARE_API_TOKEN`, and provider keys that are not part of the current staging
  configuration. No code, workflow, or test read it. It was removed so it cannot be applied by
  mistake. Removing it does not change the live Render service.
- The canonical root blueprint now declares every key name the staging rotation route reads,
  including `HABITAT_PRODUCTION_D1_DATABASE_ID`, `HABITAT_EXPECTED_STAGING_COMMIT`,
  `HABITAT_AX_BRIDGE_TOKEN`, `HABITAT_OPERATOR_TOKEN`, `HABITAT_OWNER_DEVICE_ID`,
  `HABITAT_ROTATION_WORKER_URL`, and `HABITAT_ROTATION_WORKER_TOKEN`. Secret or
  deployment-specific values stay `sync: false` for the owner to enter directly in Render; no value
  or placeholder is committed.
- The production database UUID is never written in the blueprint. The production guard value is
  entered in the dashboard (`sync: false`). The guard remains enforced at runtime by
  `HABITAT_ENVIRONMENT=staging` plus the pinned staging D1 id.
- Actual live Render key presence, value formats, and secret sources remain **UNKNOWN** until the
  owner verifies them in the dashboard; no Render API credential is present in this workspace.

## Correct gate order for migration 0040 (Mission 070)

The migration workflow's live preflight requires the Render staging service to report the exact
commit selected for the migration dispatch. Therefore, the code deployment must happen **before**
the migration workflow is dispatched. The following are separate owner-approved gates; completing
one does not authorize the next:

1. **A — Read-only preflight and backup evidence.** Reconcile staging service, D1 identity,
   production guard, paired owner device, required secret/config presence, migration checksum, and
   backup/restore readiness. Stop if any value or permission is unknown or mismatched.
2. **C — Worker provisioning and deployment.** Only after separate approval, deploy the narrowly
   scoped rotation Worker with its pinned staging D1 binding and least-privilege service credential.
   Verify its exact origin and fail-closed behavior. Do not rotate credentials.
3. **D — Render configuration and staging code deployment.** Only after separate approval, verify
   every required Render environment key/value directly in the dashboard, then deploy the exact
   reviewed commit to `habitat-staging-e3ie` with auto-deploy still off. Never target production.
4. **E — Read-only live verification.** Confirm `/health`, `/system/status`, exact deployed commit,
   staging identity, production guard, secrets exposure false, and autonomy flags off. Confirm the
   migration preflight inputs without dispatching the workflow.
5. **B — Fixed-scope migration 0040 dispatch.** Only after a separate explicit migration approval,
   dispatch `.github/workflows/staging-migrate-0040.yml` against the **same exact commit** verified
   in Gate E, using its exact owner phrase and fixed 0040 scope. The workflow must independently
   pass its read-only identity/device/checksum preflight before applying anything. Do not use the
   generic migration workflow.
6. **Post-migration read-only verification.** Confirm schema and migration ledger state without
   rotating a credential. Credential rotation remains a separate Gate G and requires its own
   explicit approval.

**Never dispatch migration 0040 before the approved staging deployment and exact-commit read-only
verification.** A successful source integration, green CI, or Render deployment is not migration
approval. No step in this source plan authorizes a live operation.

## Owner checklist before any staging deploy

Use `docs/STAGING_OWNER_CHECKLIST.md` and the Mission 068 records. In summary:

1. Confirm the service is `habitat-staging-e3ie`, never `habitat-1-szzd`.
2. Enter secrets directly in Render's Environment page; never paste them into chat, a file, or a
   ticket.
3. Keep `autoDeploy` off and deploy only an approved `staging/integration` commit after every
   separate owner gate.
4. Rollback is Render → Deploys → previous successful deploy → Redeploy. No data migration is
   reversed by a code rollback; follow the migration gate's rollback rule instead.
