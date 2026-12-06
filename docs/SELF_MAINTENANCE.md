# Habitat self-maintenance and controlled self-improvement

Habitat should be able to notice a problem, propose a bounded fix, and prepare a release candidate
without the owner coordinating every technical step. It must never be able to approve or deploy its
own change.

## The loop

```
verified signal ──► finding ──► proposal ──► plan ──► branch ──► tests ──► rc_ready
   (runtime)      (ax-improvement)  (this pipeline)                  │
                                                                     ▼
                                                          OWNER DECISION
                                                    (review, merge, deploy — manual)
```

| Stage | Module | Automated today? |
|---|---|---|
| Detect and deduplicate findings from real signals | `ax-improvement.mjs` | yes, inside the scheduler tick |
| Turn a finding into a deduplicated proposal with evidence | `ax-improvement-pipeline.mjs` | yes (pure function) |
| Plan an isolated branch, test set, scope and rollback note | `ax-improvement-pipeline.mjs` | yes (pure function) |
| Create the branch and write code | Nexus engineering worker | **no** — no autonomous code writer is authorized or wired |
| Run tests and record a digest | CI / local test run | no automatic transition yet; evidence is supplied by the caller |
| Prepare the release candidate | `advanceProposal` | requires human flag + green CI |
| Merge to `staging/integration` | owner / standing merge authorization | **manual decision** |
| Deploy, migrate, enable runtime | owner | **manual decision** |

The module is the contract and the guard rails. Proposal persistence and an HTTP surface are *not*
wired yet; a caller (route or worker) must supply storage and pass real evidence in.

## Guard rails (enforced in code, not documentation)

1. **Evidence first.** A finding with no evidence cannot become a proposal. A plan with no scope,
   no tests, or a forbidden path is refused before any branch exists.
2. **Forbidden scope.** Plans may not touch `migrations/`, `.env`/secrets, `package.json` /
   `package-lock.json`, `render.yaml`, `.github/workflows/`, `.freebuff/`, absolute paths or `..`.
3. **Staging only.** A plan's base must be `staging/integration`. Production is not expressible.
4. **No merge states.** `IMPROVEMENT_STATES` has no `merged`, `deployed`, `released` or `published`.
   `advanceProposal` refuses those events with `outside_pipeline`; `summarizePipeline` reports
   `canMerge: false` always.
5. **No skipping.** `proposed → planned → branched → tested → rc_ready`; rejection is terminal.
6. **Evidence at every step.** `planned` needs a valid plan, `branched` needs the plan's branch and a
   40-character commit, `tested` needs a test digest and passing checks, `rc_ready` needs an explicit
   `humanApproved: true` plus a successful CI run id and conclusion for that commit.
7. **No I/O, no model calls.** The pipeline is pure; tests replace `fetch` with a thrower.

## What an owner sees, and decides

An `rc_ready` proposal carries the branch name, the scope, the test set, the test digest, the CI run
id, the commit and the rollback note. The owner's decision is to review and merge, or reject. The
pipeline cannot create the branch, run the tests, merge, deploy or spend money.

## Next integration step (not done here)

To make the loop operational end to end, a caller must:

1. persist proposals (a durable store keyed by `dedupeKey`),
2. expose read-only proposal endpoints to the cockpit,
3. let the engineering workforce claim a `planned` proposal and report `branched`/`tested` evidence,
4. require the owner-device authorization for the `rc_ready` human flag.

Those are separate, owner-approved changes. Until then, this module guarantees that the *shape* of
self-improvement cannot bypass tests, review, branch protection or deployment approval.
