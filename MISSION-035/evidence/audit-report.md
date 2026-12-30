# MISSION 035 — Independent audit report

Date: 2026-12-29 UTC

Independent auditor passes were run with `freebuff_auditor` (read-only). All material findings were fixed before handoff.

## Pass 1 — initial audit

Scores: SPEC 4 / DESIGN 5 / CORRECTNESS 5 / QUALITY 5.

Findings and fixes:
- Staging content API gap: `artifact_001/002/003` on staging/PR #357 use the content API and persist content jobs in staging D1. Fixed with branch-aware policy profiles and staging content API detection; staging copies now share the gate; main production copies stay excluded/unchanged.
- Parity test skipped remote comparison when refs were unavailable and ordered-queue runbook was too weak. Fixed with explicit parity CLI/CI wiring and NOT_READY/runbook wording.

## Pass 2 — second audit

Scores: SPEC 5 / DESIGN 6 / CORRECTNESS 4 / QUALITY 6.

Findings and fixes:
- `ax-comment-bridge.yml` on `main` forwards AX commands through `HABITAT_BASE_URL` + `HABITAT_AX_COMMAND_TOKEN` and can write staging tasks/D1 indirectly. Fixed by classifying it staging D1, adding AX command API detection, and moving its group to the shared gate on main.
- Report omitted `externalReusableCalls`; inventory showed shared participation for branches where a workflow was absent. Fixed report shape and inventory participation; regenerated inventory.
- Branch-profile coupling noted as residual design critique (accepted limitation; branch profiles are tested).

## Pass 3 — third audit

Scores: SPEC 5 / DESIGN 6 / CORRECTNESS 5 / QUALITY 6.

Findings and fixes:
- `nexus-free-d1-scheduler.yml` (staging/PR #357 only) posts to staging `vars.HABITAT_BASE_URL` `/ax/command/scheduler/tick` with `AX_SCHEDULER_TOKEN` and runs `scripts/nexus-tick.mjs` with D1 secrets and `NEXUS_RUNTIME_ENABLED=true`. Its `NEXUS_SCHEDULER_ENABLED` gate is unset by default, but enabled execution can write staging scheduler/D1 state. Fixed by classifying it staging D1 on staging/PR #357, adding scheduler API detection, and moving its group to the shared gate. The secret DB target remains owner-gated/unverified and must not be enabled without separate approval.
- Inventory/notes updated to 58 unique staging D1 paths (main 29, staging base 40, PR #357 41), 27 never staging D1; PR #357 changed workflows 40 + acceptance already shared.

## Pass 4 — final audit after PRs/continuity

Scores: SPEC 7 / DESIGN 6 / CORRECTNESS 7 / QUALITY 6.

Confirmed fixed: `nexus-free-d1-scheduler.yml` is staging D1 and in the shared group; detector flags scheduler API signals; counts 29 main / 40 staging base / 41 PR #357 and 58 unique; no remaining unclassified staging D1 workflow found; production `artifact_001/002/003` unchanged on main; `nexus-d1-live.yml` adds only the pinned staging UUID guard; concurrency tests 10/10 both; parity CLI `errors: []`; live GitHub PR states, heads, bodies, and checks reviewed green.

Follow-up findings from pass 4 and fixes:
1. Missing `MISSION-035/evidence/audit-report.md` and `MISSION-035/evidence/SHA256SUMS.txt`; stale PENDING statuses/claims. Fixed: this report written, SHA-256 index generated, M35-7/M35-8 updated, evidence clutter pruned.
2. Ordered one-shot safety was procedural only. Fixed at the owner/runbook surface: migrations, acknowledgement, recovery, and acceptance are now explicitly **NOT_READY for queued, batched, or unattended dispatch**; only direct owner dispatch with zero running/pending runs and wait-for-completion is permitted, and this procedural serialization requires explicit owner acceptance. Acceptance remains **NOT_READY / NOT DISPATCHED**; durable queued ordering remains NOT_READY.
3. Parity workflow hardcoded the temporary PR branch and would fail after branch deletion. Fixed: prefers `mission-031/autonomy-proof` while present and falls back to `origin/staging/integration`; wiring test added (10/10 tests pass) and local temporary-repo simulation confirmed the fallback (`parity-fallback-test.log`).

## Final verification on exact final heads

- Main PR #359 final head `1ef27cfc2e0198a4ebd8c4b7065e29d7d3c99c08`: `npm run check` exit 0; `npm test` 343/343; concurrency tests 10/10; YAML 54/54 clean; parity `errors: []`; GitHub checks 6/6 success.
- PR #357 final head `e5b187d71810803cbe9e6b21133263bd99a7e0f1`: `npm run check` exit 0; `npm run migrations:check` 111/111; `npm test` 3350/3350; concurrency tests 10/10; YAML 67/67 clean; parity `errors: []`; GitHub checks 4/4 success.
- Acceptance SHA-256 unchanged on both: `bf632ea6ed929c9f7202959566e9e46ce8d86f3a4945656c725fc688bafe9610`.
- No merge, deploy, acceptance dispatch, D1 write, migration apply, scheduler acknowledgement, recovery, provider/Nexus activation, production/Shopify/marketing change, or spend.

## Remaining accepted limitations

- GitHub concurrency is mutual exclusion (one running + one pending); newer pending runs can replace older pending runs. It is not FIFO. Ordered one-shot direct dispatch requires owner serialization; queued/batched/unattended dispatch and durable ordering are NOT_READY.
- Branch identity is inferred from workflow presence; renaming/removing marker workflows requires updating policy/profile detection. Tests validate current branch copies.
- Validator uses custom line-based YAML/concurrency/safety parsing rather than a full YAML AST; a compact policy registry plus tests cover current workflows.
- Inventory/metadata generation tooling lives in the workspace mission folder and duplicates some policy metadata; repository policy and CI tests are the enforcement source of truth.
- `nexus-free-d1-scheduler.yml` secret DB target is unverified and owner-gated off; do not enable without separate approval.
- Concurrency only covers repository workflows that declare the group; out-of-band manual D1 writes or dashboard changes are not blocked.
- Acceptance remains NOT_READY / NOT DISPATCHED pending separate owner approval, merge, deploy, live identity verification, idle-group confirmation, and owner acceptance of procedural serialization.

## Mission 036 close-out note (2026-12-30 UTC)

No new audit was run for Mission 036. Independent audit passes 1–4 above remain the audit record. Mission 036 committed these records and the indexed evidence files to both PR branches, corrected the Mission 035 continuity UUID statement, and regenerated `MISSION-035/evidence/SHA256SUMS.txt` from the final repository files. Implementation, tests, and the acceptance workflow were not changed. Reconciliation snapshot: `MISSION-035/evidence/mission-036-reconciliation.json`; local checks: `MISSION-035/evidence/mission-036-local-checks.log`.
