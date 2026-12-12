# Mission 072 — Gate 1 evidence

Authorization: owner approved `approve-mission-072-gate-1` on 2026-12-10.
Scope: align one repository variable with the verified deployed staging commit. No D1 write, no
mission, no tick, no deploy, no merge, no production access.

## 1. Deployed staging SHA reconfirmed

| Item | Value |
| --- | --- |
| Request | `GET https://habitat-staging-e3ie.onrender.com/system/status` |
| Time | 2026-12-10T00:14:35Z (response `generatedAt` 00:14:41.405Z) |
| HTTP | 200 |
| `commit` | `1e5fb4ccd719146ddeb741f9edae71b18ea85e68` |
| `components.environment` | `name=staging`, `marked=true`, `databaseGuardActive=true`, `productionDatabaseRefused=false` |

The commit equals the head of `staging/integration` and the merge commit of PR #275.

## 2. Variable before the change

| Field | Value |
| --- | --- |
| Name | `HABITAT_EXPECTED_STAGING_COMMIT` |
| Value | `892d109f240b0e1fa944af2c05967351667d1267` |
| Created | 2026-12-07T22:55:41Z |
| Last updated | 2026-12-09T00:49:13Z |

This was the P1 blocker: the owner-gated trial workflow compares the deployed commit with this value
and refuses before any tick.

## 3. Change

| Item | Value |
| --- | --- |
| Method | `PATCH /repos/kushxwookiex420/Habitat/actions/variables/HABITAT_EXPECTED_STAGING_COMMIT` |
| Time | 2026-12-10T00:14:48Z |
| New value | `1e5fb4ccd719146ddeb741f9edae71b18ea85e68` |

## 4. Readback

| Field | Value |
| --- | --- |
| Value | `1e5fb4ccd719146ddeb741f9edae71b18ea85e68` |
| `updated_at` | 2026-12-10T00:14:49Z |

The value matches the deployed commit exactly. No secret was read, printed or changed.

## 5. Preflight checks

| Check | Result |
| --- | --- |
| `validateStagingIdentity(status, expected, { requireExpectedCommit: true })` | `ok:true`, commit `1e5fb4cc…`, environment `staging` |
| Workflow jq condition (commit, environment name, marked, guard, production refused) | `true` |
| `HABITAT_BASE_URL` | `https://habitat-staging-e3ie.onrender.com` |
| `HABITAT_STAGING_D1_DATABASE_ID` | `0fdf1ac9-65a3-4e83-8042-f3fa52282068` (differs from production `3a906029…`) |
| `CLOUDFLARE_ACCOUNT_ID` | present |
| Secret `HABITAT_AX_COMMAND_TOKEN` | present (name only) |
| Secret `HABITAT_D1_API_TOKEN` | present (name only) |
| Pre-tick D1 row `habitat_ax_scheduler` `id=primary` | `revision=30`, `updated_at=2026-12-09T01:12:31.574Z` |
| Trial runner tests `tests/staging-first-mission.test.mjs` | 19 pass, 0 fail |
| Workflow trigger | `workflow_dispatch` only, `if: github.actor == github.repository_owner`, `confirm` must be exactly `tick` or `status` |

## 6. No side effects

| Check | Result |
| --- | --- |
| Tick runs in staging D1 | 17, latest started 2026-12-09T01:12:20.071Z — unchanged |
| Scheduler revision | 30 — unchanged |
| Missions submitted | none |
| D1 writes | none; every statement was a `SELECT` |
| Deployments, merges | none |
| Production requests | none |

Gate 1 is complete. Gate 2 has not started and needs its own approval.
