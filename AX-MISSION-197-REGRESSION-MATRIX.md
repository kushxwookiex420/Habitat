# AX / HABITAT — MISSION 197 REGRESSION MATRIX

Baseline: `2b0711298dbff28b5a0ee79bd26093bed5fdd2b2`  
Implementation: `6170630b6be3c33c3d84b42d7a1ba293f3bab228`  
Report pack: `d07c38a122dc2190a13e7fb74f97c0117bdf15e4`  
CI remediation (gateway interruption fixture aligned to real route payload): `692c22a0458caffae060ab3af5bca0094477be1d`  
Report/CI update: `e7a23a606a7570c760992b6d2ae579e4f9061843`  
Exact-head CI (`e7a23a60`): AX PR checks run `49954377302` success; Habitat Build Test run `49954377215` success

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
| Worktree, no dependencies installed | `node --test tests/*.test.mjs` | 3,175 | 3,130 | 45 | 0 | 1 |
| Worktree, CI-equivalent dependencies | `npm install --ignore-scripts --no-audit --no-fund --no-package-lock && node --test tests/*.test.mjs` | 3,571 | 3,571 | 0 | 0 | 0 |
| Clean archive, CI-equivalent dependencies | `git archive HEAD \| tar -x -C /tmp/m197-clean-final && cd /tmp/m197-clean-final && npm install --ignore-scripts --no-audit --no-fund --no-package-lock && node --test tests/*.test.mjs` | 3,571 | 3,571 | 0 | 0 | 0 |

The no-dependency run's 45 failures are environmental: missing `express` or `ffmpeg-static` (`ERR_MODULE_NOT_FOUND`). With CI-equivalent dependencies installed without creating a lockfile, every test passes, including Mission 191 security regression (`tests/mission-191-authoritative-transition.test.mjs`) and Mission 189 atomic advancement tests. The earlier `tests/ax-gateway.test.mjs` interruption fixture failure (reported by CI run `49952100755`) was fixed in `692c22a0` by aligning the fixture payload with the real gateway route's external delivery task; no assertion was weakened.

## Mission 196 reproductions

Baseline probes and outputs are preserved in `AX-M197-audit/` outside the implementation. `AX-M197-audit/probe-new.mjs` now fails closed at duplicate approval creation (expected remediation behavior) and the dedicated Mission 197 tests cover every finding.
