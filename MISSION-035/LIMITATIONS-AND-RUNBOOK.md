# MISSION 035 — Limitations and runbook

Date: 2026-12-29 UTC

## GitHub concurrency behavior (not FIFO)

GitHub Actions permits one running run and one pending run per concurrency group. A new pending run for the same group can replace an older pending run. The shared group is **mutual exclusion**, not a durable FIFO queue. Do not describe it as an ordered queue.

## Ordered operations and pending-run replacement

- **Migrations** (`staging-migrate*`, `staging-d1-*`, `d1-staging-verify`): owner-dispatched one-shot operations. They are designed to be run one at a time with owner preflight checks. The owner must confirm zero running and zero pending runs in the group immediately before dispatch and must wait for completion before dispatching the next step. Do not dispatch a sequence of migrations into a pending queue. If a durable queued migration order is required, the operation remains **NOT_READY** until an explicit safe queue/serialization mechanism is added; this mission does not claim GitHub concurrency provides one.
- **Acceptance and proof workflows** (`staging-autonomy-proof-acceptance`, `staging-acceptance`, `staging-one-task-acceptance`, `staging-first-mission`, `artifact_001/002/003` staging content copies): owner-dispatched, bounded, fail-closed, and idempotent/duplicate-detecting where applicable. The owner must dispatch only when the group has zero running and zero pending runs. Main acceptance workflow is **NOT_READY / NOT DISPATCHED**.
- **Scheduler ticks and health checks** (`staging-scheduler-recurring`, `staging-scheduler-tick`, `staging-scheduler-health`, `habitat-staging-nexus-worker`, `habitat-task-worker`, `habitat-agent-worker`): periodic state-based work. A newer scheduled run can replace an older pending scheduled run while a long operation holds the group. This does not lose a durable queued item because no workflow uses GitHub concurrency as a work queue; missed periodic checks run on the next schedule. Scheduler acknowledgement remains an owner-dispatched operation and must follow the same idle-group rule.
- **Read-only verification and health** (`staging-d1-read-ops`, `staging-d1-readiness-check`, `staging-d1-backup-check`, preflight workflows, `habitat-staging-keepalive`): non-mutating checks. They are serialized for visibility consistency and do not depend on FIFO ordering.
- **Reusable workflows**: `artifact_001.yml` is a reusable workflow on `main` (production content, non-staging); on staging/PR357 it is staging content D1 and manual-only. Automated tests reject local and self-repo external reusable calls that let a non-staging caller invoke a staging D1 workflow, reject reusable staging D1 workflows without the shared gate, and fail on unclassified external reusable workflow references.

No automated workflow relies on GitHub pending replacement for ordering. **All ordered one-shot operations (migrations, scheduler acknowledgement, recovery, acceptance) are NOT_READY for queued, batched, or unattended dispatch.** Only a single direct owner dispatch with zero running and zero pending runs, waiting for completion before the next step, is permitted, and this procedural serialization requires explicit owner acceptance. Any durable queued ordering requirement remains NOT_READY until a safe queue/serialization mechanism exists.

## Known exclusions and boundaries

- `artifact_001/002/003.yml`: branch-dependent. On `main` they target production `habitat-1-szzd.onrender.com/content/jobs` and are excluded/unchanged. On `staging/integration`/PR357 they use `HABITAT_CONTENT_BASE_URL` with a production-refusal guard and `HABITAT_CONTENT_API_TOKEN`, create/advance content jobs stored in staging D1, and are now in the shared group. Branch profiles are detected from workflow presence; tests verify both variants.
- `ax-comment-bridge.yml` (main) is an active owner-driven `issue_comment`/manual bridge that forwards AX commands through `HABITAT_BASE_URL` + `HABITAT_AX_COMMAND_TOKEN`; it can write staging tasks/D1 indirectly and is now in the shared group. Its GitHub issue/PR reply behavior and permissions are unchanged.
- `nexus-free-d1-scheduler.yml` (staging/PR357 only) posts to staging `vars.HABITAT_BASE_URL` `/ax/command/scheduler/tick` and runs `scripts/nexus-tick.mjs` with `HABITAT_D1_DATABASE_ID`, `HABITAT_D1_API_TOKEN`, and `NEXUS_RUNTIME_ENABLED=true`. Its `NEXUS_SCHEDULER_ENABLED` gate is unset by default; it is now in the shared group because enabled execution can write staging scheduler/D1 state. The secret database target remains owner-gated and unverified; do not enable it without separate owner approval.
- `nexus-d1-live.yml` is manual disposable-database-only and now explicitly refuses both `HABITAT_D1_DATABASE_ID` production guard and staging UUID `0fdf1ac9-65a3-4e83-8042-f3fa52282068`; it remains outside the staging group.
- `staging-migrate-0044.yml` has no D1 token or network request; it is included in the shared group for migration-family coordination.
- `habitat-staging-keepalive.yml` only calls staging `/health`, which performs D1-backed health checks; it is included as an indirect D1 read.
- No production-only workflow, research/content job, CI/test workflow, or build workflow was modified beyond the staging-only branch-dependent artifact copies, the disposable D1 isolation guard, and the read-only CI parity workflow.
- Concurrency protects workflows in this repository that declare the group; it cannot stop an out-of-band manual D1 write, Cloudflare dashboard change, or external integration.
- The parity workflow falls back to `origin/staging/integration` if the temporary `mission-031/autonomy-proof` branch is deleted after merge.
- Pending workflow replacement is a GitHub platform behavior. The owner must check active and queued runs before any ordered manual operation.

## Owner dispatch pre-check

Before any ordered staging D1 operation after merges:

1. Confirm zero running and zero pending runs for the staging D1 workflows listed in `WORKFLOW-INVENTORY.md`.
2. Confirm deployed staging commit and `/health.commit` equal the intended M357 commit.
3. Confirm live staging D1 UUID in Render matches `0fdf1ac9-65a3-4e83-8042-f3fa52282068` and differs from production guard `3a906029-bc64-4e2a-b648-163e34a2d502`.
4. For acceptance, obtain separate owner approval for the dispatch; this mission does not dispatch it.
