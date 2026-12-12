# Ax cockpit — acceptance report

Statuses are cumulative and literal:

**LOCAL ONLY** → **PUSHED** → **MERGED** → **DEPLOYED** → **LIVE VERIFIED** → **OPERATIONAL**

- LOCAL ONLY: files exist in the working tree, nothing else.
- PUSHED: commit exists on `origin`.
- MERGED: commit is on `staging/integration`.
- DEPLOYED: the staging host reports that commit on `/health`.
- LIVE VERIFIED: the named behaviour was exercised against the deployed staging origin.
- OPERATIONAL: verified, enabled and used. Nothing in this build reaches this state.

| Capability | Reused | New code | Tests | Hosted state | Live tested | Owner action | Cost |
|---|---|---|---|---|---|---|---|
| Browser consolidation (Phase A) | gateway, approvals, Shared Vision | branch `staging/ax-browser` (commit `2a85c9f`) | 12 browser + 4 migration/UI contracts | MERGED (not deployed) | only local live check | enable on a ≥1 GB host | $0 now |
| Shared Vision (Phase B) | 8 live routes, summary, screenshots | staging OpenAPI artifact, `docs/CHATGPT_ACTIONS.md` | schema-equality test | DEPLOYED since `a3a49e4` | not with a token (no D1 credential here) | mint `vision:read`, import Action | $0 |
| AI consultation (Phase C) | gateway auth/scopes/audit, D1 pattern | `ax-consult.mjs`, 3 routes | 6 service tests + gateway path | MERGED (not deployed) | 503 unconfigured only, in tests | approve API spend, set key | $0 until enabled |
| Durable session (Phase D) | D1, gateway | `ax-work-session.mjs`, `0021`, 5 routes | 4 tests | MERGED (not deployed) | not yet | apply migration 0021, deploy | $0 |
| Supervision (Phase E) | Shared Vision health, system status, notifications seam | `ax-supervisor.mjs`, incident table, 4 routes | 4 tests | MERGED (not deployed) | not yet | apply migration 0021, deploy | $0 |
| Phone bridge (Phase F) | existing pairing/heartbeat/screenshot bridge | none | existing suite | unchanged | existing only | screen-share/accessibility would be new Android work | $0 |
| Notifications (Phase F) | notification store + Control Center | severity mapping + notifier seam | supervisor event tests | not wired to push/SMS | no | create free FCM project if push wanted | $0 |
| Control Center (Phase G) | existing page/token/nonce | **Cockpit** tab (13th), Browser tab | tab + endpoint contracts | MERGED (not deployed) | not visually checked | deploy | $0 |
| Browser deployment (Phase H) | — | hosting requirements documented | — | blocked | no | ≥1 GB host + Dockerfile Chromium | paid, not authorized |

## Deployment blocker (exact)

`staging/integration` now points at `cc23b11`, but the host still serves `a3a49e4`. The Render service has
`autoDeploy: no` and this environment's Render key is refused with
`requires at least the following scopes: deploys.run`. Nothing was forced. The owner must press
**Manual Deploy** (or grant a deploy-scoped key) to move staging to `cc23b11`; until then every row above
stays MERGED, not DEPLOYED.

## Migrations

- `0020_ax_browser.sql` — browser sessions, actions, captures (+5 indexes).
- `0021_ax_cockpit.sql` — consults, work sessions, checkpoints, decisions, facts, supervisor incidents,
  control flags (+7 indexes).
- Both are additive, `IF NOT EXISTS`, ordered after `0019`, and covered by the migration, integrity and
  rollback harnesses. Neither has been applied to a real D1 database by this build.

## What is deliberately absent

- No timer starts supervision, no provider call happens without configuration, no push/SMS is sent.
- No screen sharing, accessibility control or silent capture on the phone.
- No production change of any kind.
- No claim that ChatGPT runs continuously or that a native ChatGPT conversation can be woken.
