# AX / HABITAT — MISSION 197 REGRESSION MATRIX

Baseline: `2b0711298dbff28b5a0ee79bd26093bed5fdd2b2`  
Implementation: `6170630b6be3c33c3d84b42d7a1ba293f3bab228`

## Required regressions

| Area | Test file(s) | Result |
|---|---|---|
| Mission 197 dedicated findings | `tests/mission-197-approval-recovery.test.mjs` | 10/10 pass |
| Mission 195 lifecycle | `tests/mission-195-approval-lifecycle-integrity.test.mjs` | 7/7 pass |
| Mission 193 remediation | `tests/mission-193-mission-192-remediation.test.mjs` | 9/9 pass |
| Approval nonces | `tests/mission-approval-nonces.test.mjs` | pass |
| Migrations fresh/upgrade/rollback | `tests/migrations.test.mjs`, `tests/migrations-integrity.test.mjs`, `tests/migration-rollback.test.mjs` | pass |
| Staging migration admission/scope | `tests/staging-migrate.test.mjs`, `tests/staging-migrate-admission.test.mjs` | pass |
| Command routes | `tests/command-routes.test.mjs` | pass |
| Mission authorization routes | `tests/mission-authorization-routes.test.mjs` | pass |
| Mission HTTP/OpenAPI | `tests/mission-http.test.mjs`, `tests/mission-openapi.test.mjs` | pass |
| Gateway OpenAPI committed document | `tests/ax-gateway-openapi.test.mjs` | 4/4 pass |
| Owner security/approval | `tests/ax-owner-security.test.mjs`, `tests/ax-owner-approval-acceptance.test.mjs` | pass |
| Approval crypto/gate | `tests/mission-approval-crypto.test.mjs`, `tests/mission-approval-gate.test.mjs` | pass |
| Workforce runtime/durable | `tests/ax-workforce-runtime.test.mjs`, `tests/ax-workforce-durable.test.mjs` | pass |
| Mission 022 acceptance | `tests/mission-022-acceptance.test.mjs` | pass |
| Mission pipeline | `tests/mission-pipeline.test.mjs` | 8/8 pass |
| Gateway mission/task clients/provisioning | `tests/ax-gateway-mission-client.test.mjs`, `tests/ax-gateway-task-client.test.mjs`, `tests/ax-gateway-provisioning.test.mjs` | pass |

Focused combined batch: 107/107 pass (exit 0).  
Gateway/OpenAPI/owner/workforce focused batch: 109/109 pass (exit 0).

## Full suite

| Environment | Command | Tests | Pass | Fail | Skipped | Exit |
|---|---|---|---|---|---|---|
| Implementation worktree | `node --test tests/*.test.mjs` | 3,175 | 3,130 | 45 | 0 | 1 |
| Clean archive (`git archive HEAD`) | `node --test tests/*.test.mjs` | 3,175 | 3,130 | 45 | 0 | 1 |

All 45 failures are environmental: missing `express` or `ffmpeg-static` packages (`ERR_MODULE_NOT_FOUND`), including server-start tests that import `content-engine.mjs`. No mission/approval/migration logic test failed after the `mission-pipeline` startup inspection count was updated from 4 to 6 for the two additional 0044 capability SELECTs.

## Tests requiring uninstalled dependencies (not executable here)

Mission 191 security regression (`tests/mission-191-authoritative-transition.test.mjs`), Mission 189 (`tests/mission-189-atomic-mission-advancement.test.mjs`), and other express-based route/server tests fail at import with `ERR_MODULE_NOT_FOUND: Cannot find package 'express'`. They were not skipped or weakened; they require installing dependencies from a lockfile that does not exist in this repository. This limitation is reported transparently in the main report.

## Mission 196 reproductions

Baseline probes and outputs are preserved in `AX-M197-audit/` outside the implementation. `AX-M197-audit/probe-new.mjs` now fails closed at duplicate approval creation (expected remediation behavior) and the dedicated Mission 197 tests cover every finding.
