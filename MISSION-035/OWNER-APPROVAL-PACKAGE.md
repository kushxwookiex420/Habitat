# MISSION 035 — Owner approval package

Date: 2026-12-29 UTC

## Decision requested

> **Superseded — completed by Mission 037 (2026-12-30).** Both PRs are merged: PR #359 into `main` at merge commit `4513776b5c675d9efa280363140355a1d388cc9c` (2026-12-30T01:10:07Z) and PR #357 into `staging/integration` at merge commit `c9c8a755d2dffbb186a8d5cece9094f25598cfc6` (2026-12-30T01:11:49Z). No merge approval or merge action remains. Deployment and acceptance dispatch still require separate owner approval and were not performed; live D1 identity is UNKNOWN in Mission 038.

Historical Mission 035 request: approve the review and merge sequence for the staging D1 concurrency hardening:

1. Review and merge **PR #359** (`mission-035/main-staging-d1-concurrency` -> `main`; Mission 035 handoff head `1ef27cfc2e0198a4ebd8c4b7065e29d7d3c99c08`) first.
2. Review and merge **PR #357** (`mission-031/autonomy-proof` -> `staging/integration`; Mission 035 handoff head `e5b187d71810803cbe9e6b21133263bd99a7e0f1`) second.

This approval request covers **review/merge of the two PRs only**. It does not approve deployment, acceptance dispatch, staging D1 writes, migrations, scheduler acknowledgement, recovery, or provider/Nexus activation.

Mission 036 added two documentation-only commits to each branch: an evidence-addition commit (PR #359 `7ba40808a6eca9c6981495e612334f48d196ae75`, PR #357 `6c23bca1debc1d24a173f093b2af5bc68ccb50b0`) and a follow-up snapshot-removal commit (PR #359 `95f1a95acd1aa4ab02d399a08fe6ab8c1803c137`, PR #357 `84aa09194fa34145500ae78a6a858068ee92c850`); see `MISSION-035/PR-REVIEW-AND-HANDOFF.md`. The intermediate PR #357 evidence-addition head `6c23bca1…` had 1 failing test, fixed by the snapshot-removal commit. Implementation, tests, and acceptance workflows are unchanged.

Historical status at Mission 035/036: AX did not merge, deploy, or dispatch acceptance and both PRs were open and unmerged. Mission 037 has since merged both PRs (PR #359 → `main` `4513776b…`; PR #357 → `staging/integration` `c9c8a755…`). No merge action remains.

## What is ready

- Complete inventory of 85 workflow paths across `main`, `staging/integration`, and PR #357; 58 staging D1 paths (main 29, staging base 40, PR #357 41); 27 never staging D1. Table: `MISSION-035/WORKFLOW-INVENTORY.md`; TSV with before/after concurrency settings: `MISSION-035/evidence/workflow-inventory.tsv` and `concurrency-before-after.tsv`.
- Every staging D1 workflow on main and PR #357 uses the exact workflow-level group `habitat-staging-d1-operations` with `cancel-in-progress: false`; no competing/job-level bypass. Main: 24 changed, 5 already shared. PR #357: 40 changed, acceptance already shared.
- Branch-specific handling: production `artifact_001/002/003` on main unchanged/excluded; staging/PR #357 copies use staging content API + D1 and are included. Main `ax-comment-bridge.yml` and staging/PR #357 `nexus-free-d1-scheduler.yml` are included because they can write staging state indirectly; the scheduler remains owner-gated off by default and its secret DB target is unverified.
- `nexus-d1-live.yml` still runs only against a disposable database and now explicitly refuses the pinned staging UUID.
- Canonical acceptance workflow `.github/workflows/staging-autonomy-proof-acceptance.yml` was not changed by Mission 035 or Mission 036: SHA-256 `bf632ea6ed929c9f7202959566e9e46ce8d86f3a4945656c725fc688bafe9610` on `main` (unchanged from the `main` baseline) and on PR #357 (added by earlier Mission 031/033 content, unchanged from prior head `483f0e08…`), byte-identical across both branches. Acceptance safety tests pass.
- Automated tests discover actual workflow files (not a hardcoded list) and cover exact group, `cancel-in-progress: false`, competing groups, acceptance shared group and parity, production exclusion, reusable workflow bypass, missing config, and unregistered new workflows. CI parity workflow ran and passed on both final heads.
- Local verification: main `npm run check` exit 0, 343/343 tests, YAML 54/54, parity clean; PR #357 `npm run check` exit 0, `migrations:check` 111/111, 3350/3350 tests, YAML 67/67, parity clean; concurrency tests 10/10 both.
- GitHub CI at Mission 035 handoff heads: PR #359 6/6 success (`backend-regression`, `syntax`, `test`, `parity`, `verify`, `d1-repository`); PR #357 4/4 success (`test`, `AX status, authorization and command tests`, `parity` ×2). At the actual Mission 036 final heads (`95f1a95a…` on PR #359, `84aa0919…` on PR #357), GitHub CI passed 6/6 and 4/4; the intermediate PR #357 evidence-addition head `6c23bca1…` had 1 failing test, fixed by the follow-up snapshot-removal commit. The parity fallback to `origin/staging/integration` was also tested locally for the post-merge missing-branch case.
- Independent audit findings were fixed across passes; final report and evidence hashes are in `MISSION-035/evidence/audit-report.md` and `MISSION-035/evidence/SHA256SUMS.txt`.

## Known limits and risks to accept

- GitHub concurrency gives mutual exclusion (one running, one pending); a newer pending run can replace an older pending run. It is not a durable FIFO queue. Migrations, acknowledgement, recovery, and acceptance are ordered one-shot operations and are **NOT_READY for queued, batched, or unattended dispatch**; only direct owner dispatch with zero running/pending runs and waiting for completion is permitted, and that procedural serialization needs explicit owner acceptance. Durable queued ordering remains **NOT_READY**.
- Acceptance dispatch remains **NOT_READY / NOT DISPATCHED** until after merges, separate owner approval, exact M357 deploy, `/health.commit` and live D1 UUID verification, and idle-group confirmation.
- Branch profiles use workflow-presence detection; the parity workflow compares live paired refs (`main` and `mission-031/autonomy-proof`) and falls back to `origin/staging/integration` if the temporary branch is deleted.
- `nexus-free-d1-scheduler.yml` has an unverified secret DB target and is owner-gated off; do not enable it without separate approval.
- Concurrency only covers repository workflows that declare the group; it cannot stop out-of-band manual D1 writes or dashboard changes.

## Separate approvals still required

- **A2 — Deployment** of the exact merged staging commit (M357) to Render staging and verification of `/health.commit` and staging D1 identity.
- **A3 — Acceptance dispatch** for `staging-autonomy-proof-acceptance` with exact commit/staging UUID/approval inputs only after A2 and idle-group confirmation; not requested now.
- Any migration apply, scheduler acknowledgement, recovery execution, provider activation, Nexus runtime enablement, production change, Shopify/marketing change, or spend.

## Authorization confirmation

No merge, deploy, acceptance dispatch, staging D1 write, migration, acknowledgement, recovery, provider/Nexus enablement, production change, Shopify/marketing change, or spend occurred during Mission 035. No secrets were exposed. Evidence and review details: `MISSION-035/PR-REVIEW-AND-HANDOFF.md`, `MISSION-035/VERIFICATION-LOG.md`, `MISSION-035/LIMITATIONS-AND-RUNBOOK.md`.

## Mission 038 preflight and owner approval points (2026-12-30 UTC)

- Live staging (`habitat-staging-e3ie`) currently serves commit `aa238be380e5cc624c570aaac4e127880598d226`, not merged staging `c9c8a755…` (plus the Mission 038 record commit). Deployment not performed. Render deployment status and autoDeploy state are **UNKNOWN** (no Render API credential used; prior records state autoDeploy `no`, deploy `dep-dcpiklbtqb8s73avslb0`). Live D1 identity is **UNKNOWN**: public status does not expose the database UUID, and the available Cloudflare read-only listing sees only `habitat-diagnostic-d1`, not pinned staging `0fdf1ac9-65a3-4e83-8042-f3fa52282068` or production guard `3a906029-bc64-4e2a-b648-163e34a2d502`. Workflow-level D1 verification success (run 52652413445 at `c9c8a755…`) is not proof of live application database identity.
- **A1 — Read-only identity verification (not performed):** owner supplies or authorizes read-only Render deployment status/autoDeploy and live environment D1 UUID verification, and confirms the live staging D1 UUID equals `0fdf1ac9-65a3-4e83-8042-f3fa52282068` and not production `3a906029-bc64-4e2a-b648-163e34a2d502`. If identity cannot be verified, STOP before any deployment or D1 operation.
- **A2 — Deployment (not performed, requires separate owner approval):** deploy the exact current `staging/integration` head after the Mission 038 record commit (reported in the Mission 038 final report) to Render staging with autoDeploy inactive; then verify `/health` commit, staging guard, live D1 identity, and zero running/pending staging D1 runs.
- **A3 — Autonomy proof acceptance dispatch (not performed, requires separate owner approval):** one manual `staging-autonomy-proof-acceptance` run with `confirm=run-autonomy-proof` and `expected_commit=<exact deployed SHA>`. Smallest bounded proof: one idempotent `autonomy.proof <commit>` task; worker only GETs `/system/status`; gateway independently re-reads status, stores the canonical diagnosis artifact in the existing D1 artifact store, verifies with the durable verifier, and records the verdict; the acceptance script independently reads back task/mission and artifact from D1. No provider execution; production host/UUID refused; restart/recovery re-verifies the existing immutable artifact. Rollback/containment: no automatic rollback; stop on failure, preserve immutable artifact and lifecycle artifact, no manual D1 writes/deletes without separate approval, Cloudflare Time Travel restore only with separate owner approval; do not acknowledge scheduler, enable provider/Nexus, or touch production.
- Current blockers: Render deployment stale at `aa238be3…`; live D1 identity UNKNOWN; deployment status/autoDeploy UNKNOWN; scheduler `failed` (`acknowledgementRequired=true`, missedTicks 5899); recovery `degraded` (`mountedCount=0`); heartbeat `disconnected` (30 pending); Nexus disabled; provider execution disabled/provider adapters missing; branch-protection configuration UNKNOWN (403). Acceptance remains **NOT_READY / NOT_DISPATCHED**. No deployment, acceptance dispatch, D1 write or migration, scheduler acknowledgement, recovery, provider/Nexus activation, production change, or spend in Mission 038.
