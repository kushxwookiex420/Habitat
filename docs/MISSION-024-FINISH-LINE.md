# Mission 024 — finish-line reconciliation

Date: 2026-12-09. Nothing is merged, deployed or written to D1 by this mission.

## 1. Source of truth

Base: `staging/integration` at `8f696c5a` ("feat: add a recovery-only pass that cannot execute work").

| PR | Branch | Base | Head | State |
| --- | --- | --- | --- | --- |
| #272 | `mission/023-fail-closed` | `staging/integration` | `cf589dec` | CLEAN / MERGEABLE, CI 2/2 green |
| #273 | `security/mission-023-completion-provenance` | `mission/023-fail-closed` | `dbbc1805` | MERGEABLE, CI 2/2 green |
| #271 | `security/mission-023-artifact-provenance` | `mission/022-finish-line` | `30482584` | superseded by #273 |
| #270 | `mission/022-finish-line` | `staging/integration` | `eb720047` | subsumed by #272 |
| #269 | `mission/021-finish-line` | `staging/integration` | `cb944574` | subsumed by #272 |

Verified with `git merge-base --is-ancestor`: `eb720047` and `cb944574` are ancestors of `cf589dec`.

Dependency order: **#272, then #273**. #273 cannot merge before #272; its base is #272's branch.

`git merge --ff-only origin/mission/023-fail-closed` then
`git merge origin/security/mission-023-completion-provenance` onto `staging/integration` fast-forwards
to `dbbc1805`. There are no conflicts, because #273 already contains #272 as an ancestor.

### PR #271 is superseded, not lost

`git diff 30482584 dbbc1805` shows #273 contains #271's provenance work and adds the execution-identity
binding: durable verifier readiness, realpath containment, manifest-to-byte binding, provider record to
task and execution binding, and the worker block. The only removals between the two trees on
`ax-task-verifier.mjs` are two obsolete lexical roots and one duplicated check line.

Recommendation: close #271 as superseded after #273 merges. Do not merge both; they edit the same
functions and the second would conflict.

### Other open PRs that touch this area

None of these are ancestors of the candidate. They are older, parallel branches:

| PR | Branch | Area | Note |
| --- | --- | --- | --- |
| #266 (draft) | `mission/020-openhands-restart-adoption` | provider restart | older than #272; not in the candidate |
| #264 (draft) | `mission/020-default-branch-worker-trigger` | `main` workflow trigger | separate activation decision; needs `main` |
| #262 (draft) | `mission/020-worker-transport-verified` | provider worker | superseded by the 022/023 line; close after merge |
| #259 | `security/command-token-capability-scope` | command token scope | CI unstable; independent of this candidate |
| #253 | `auth/auth-001-closure` | authentication | mergeable state unknown; independent |
| #241, #239, #223, #250, #252, #254 | various | scheduler and legacy auth | not in the candidate |

## 2. Defects found and fixed in this mission

### P0: generic completion could skip the provider ledger for one directive form

The worker's parser accepts `agent.run` **with or without** the `/habitat-task` prefix. The
`/ax/v1/tasks/:id/complete` guard only matched the prefixed form. A task whose directive was
`agent.run {…}` would be dispatched to a provider by the worker, but a caller with `tasks:write` could
complete it directly without any execution-ledger proof.

Fix: one shared predicate, `isProviderAgentDirective` in `ax-agent-task-worker.mjs`, used by the
gateway route. It normalizes whitespace and the optional prefix, so both forms are guarded.
Regression tests: `tests/mission-024-completion-provenance.test.mjs` (6 tests), including an HTTP test
that the hook is called and returns 409 for the unprefixed form, and that `ci.status` does not need the
hook.

### Documentation defect

`docs/AUTHORITATIVE-PATHS.md` still said the `ax-recovery.mjs` allowlist included `start_scheduler`.
That action was removed. Corrected, and the provider-verifier block is now stated there.

## 3. Test matrix at this head

Every count below is from a local run on this branch, not from an earlier commit.

| Suite | Command | Result |
| --- | --- | --- |
| Focused security and completion gate | `node --test` on 13 files | 157 pass, 0 fail, 0 skipped |
| New mission 024 tests | `node --test` on 2 files | 18 pass, 0 fail, 0 skipped |
| Full suite | `npm test` | 2725 pass, 0 fail, 0 skipped |
| Syntax gate | `npm run check` | exit 0 |

Focused files: `mission-023-completion-gate`, `mission-022-provider-closure`, `ax-task-verifier`,
`ax-agent-provider`, `ax-gateway`, `agent-task-worker`, `ax-recovery`, `staging-guard`,
`agent-worker-staging-guard`, `provider-execution-durability`, `provider-mission-acceptance`,
`ax-provider-command-adapter`, `ax-provider-runtime`.

CI runs the new tests: `tests/mission-024-completion-provenance.test.mjs` is in the "Mission,
scheduler and provider tests" step, `tests/mission-024-d1-acceptance.test.mjs` is in the "Security
contract tests" step, and `scripts/mission-024-d1-acceptance.mjs` is in the syntax step of
`.github/workflows/ax-pr-checks.yml`.

### CI evidence

| Head | Workflow | Run |
| --- | --- | --- |
| `cf589dec` | AX PR checks | https://github.com/kushxwookiex420/Habitat/actions/runs/48419510405 |
| `cf589dec` | Habitat Build Test | https://github.com/kushxwookiex420/Habitat/actions/runs/48419510363 |
| `dbbc1805` | AX PR checks | https://github.com/kushxwookiex420/Habitat/actions/runs/48424640970 |
| `dbbc1805` | Habitat Build Test | https://github.com/kushxwookiex420/Habitat/actions/runs/48424640984 |

## 4. Real D1 proof

Read-only only. `node scripts/d1-staging-verify.mjs --mode verify` issues `SELECT` on `sqlite_master`
against the staging database and prints no token.

| Field | Value |
| --- | --- |
| Account suffix | `d607` |
| Database | `0fdf1ac9-65a3-4e83-8042-f3fa52282068` |
| Production id differs | yes |
| Tables | 87 |
| Schema objects | 194 |
| P1 tables | 8/8 |
| `habitat_ax_scheduler` | present |
| `habitat_ax_tick_runs` | present |
| `habitat_ax_task_deliveries` | present |
| `habitat_ax_run_checkpoints` | present |
| `habitat_ax_provider_executions` | present |
| `habitat_ax_artifact_manifests` | present |

What this proves: the staging database exists, is not production, and has the tables the acceptance
gates need.

What this does not prove: no stage has run against the real D1 API. No task row, execution row,
checkpoint or artifact has been written and read back on staging D1. Zero writes were made.

## 5. 20-stage matrix

`D1` means executed against the real D1 API. `Schema` means only the table was confirmed to exist.

| # | Stage | Impl | Unit | Integ | D1 | Schema | Restart | Live |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Scheduler trigger | Yes | Yes | Yes | No | Yes | Yes | No |
| 2 | Scheduler admission | Yes | Yes | Yes | No | Yes | Yes | No |
| 3 | Mission selection | Yes | Yes | Yes | No | Yes | Yes | No |
| 4 | Task creation | Yes | Yes | Yes | No | Yes | Yes | No |
| 5 | Authenticated delivery | Yes | Yes | Yes | No | Yes | Yes | No |
| 6 | Acknowledgment | Yes | Yes | Yes | No | Yes | Yes | No |
| 7 | Explicit start | Yes | Yes | Yes | No | Yes | Yes | No |
| 8 | Lease ownership | Yes | Yes | Yes | No | Yes | Yes | No |
| 9 | Worker execution | Yes | Yes | Yes | No | Yes | Yes | No |
| 10 | Progress | Yes | Yes | Yes | No | Yes | Yes | No |
| 11 | Checkpoint | Yes | Yes | Yes | No | Yes | No | No |
| 12 | Artifact | Yes | Yes | Yes | No | Yes | Yes | No |
| 13 | Independent verification | Yes | Yes | Yes | No | Yes | Yes | No |
| 14 | Durable completion | Yes | Yes | Yes | No | Yes | Yes | No |
| 15 | Supervisor observation | Yes | Yes | Yes | No | Yes | Yes | No |
| 16 | Failure detection | Yes | Yes | Yes | No | Yes | Yes | No |
| 17 | Recovery decision | Yes | Yes | Yes | No | Yes | Yes | No |
| 18 | Owner approval | Yes | Yes | Yes | No | Yes | Yes | No |
| 19 | Notification delivery | Yes | Yes | Yes | No | Yes | Yes | No |
| 20 | Restart and resume | Yes | Yes | Yes | No | Yes | Yes | No |

Reading: 20/20 implemented, 20/20 unit tested, 20/20 integration tested, **0/20 executed on real D1**,
20/20 with the required schema present in staging D1, 19/20 restart tested, **0/20 live verified**.

## 6. Remaining blockers

| Priority | Blocker | Owner action |
| --- | --- | --- |
| P0 | Nothing is live verified: gates A–F have not run | approve the merge, then gate A |
| P0 | The stack is not merged; #271 is still open as a duplicate | approve merge order #272, #273; close #271 |
| P1 | Staging deploy fails closed until `HABITAT_ENVIRONMENT=staging` is set | set the variable before the deploy |
| P1 | No stage has run against real D1 | run gates B–F one at a time |
| P1 | `/ax/v1/recover` now needs `missions:write`; existing recovery clients need a reissued scope | reissue client scopes |
| P2 | Task path writes no checkpoint; only the Nexus tick does | decide whether task checkpoints are required |
| P2 | No external notification transport | decide whether one is needed for gate B |
| P2 | Provider execution is blocked until the durable artifact verifier is wired | separate mission, see gate G |

## 7. Readiness verdict

**CONDITIONALLY READY for Gate A.**

Conditions:

1. Merge #272, then #273, with owner approval.
2. Set `HABITAT_ENVIRONMENT=staging` before the deploy.
3. Deploy the merged `staging/integration` head, then confirm `/health` echoes that commit.
4. Close #271 as superseded.

Gate A itself is read-only and has no missing prerequisite. Gates B–F are ready to run in order. Gate G
is blocked by design.

## 8. Next owner approval

**One approval: merge PR #272 into `staging/integration`.** That approval does not include merge of
#273, a deploy, a D1 write, or any gate. Each of those is a separate decision, in this order: #273,
`HABITAT_ENVIRONMENT=staging`, deploy, gate A.
