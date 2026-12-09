# MISSION-074 baseline

Read on 2026-12-09. Every value below was read from the remote or from the service itself in this
session. No deployment, migration, tick or production write was performed.

## Ref heads

| Ref | SHA |
|---|---|
| `origin/main` | `b26e133d439c5b1e7d5d34586507c698a0ef5438` |
| `origin/staging/integration` | `19d9aba1e98a55a63166eb1c08cae2d5ab27b25a` |

## Merge state

| PR | State | Merge commit | Content |
|---|---|---|---|
| #230 | MERGED | `861d15c1` | Fail closed when the control plane is absent or unknown; cockpit recovery fields |
| #231 | MERGED | `c49c51f4` | Small-business website generator and two samples |
| #232 | MERGED | `19d9aba1` | Owner-operated staging restart window (docs) |
| #223 | OPEN, `DIRTY` | — | Mission 071 draft, 69 files, needs migration 0033 and a semantic port |
| #229 | MERGED | `6d5d969a` | Three-task recovery checkpoint |

`staging/integration` is three linear commits on top of `6d5d969a`: `861d15c1`, `c49c51f4`, `19d9aba1`.

## Deployed versus merged

| Fact | Value |
|---|---|
| Staging `/health` commit | `892d109f240b0e1fa944af2c05967351667d1267` |
| Staging branch head | `19d9aba1` |
| Gap | **The three merged PRs are not deployed.** No deploy was requested. |
| Production `/health` commit | `0d5eb6e4ab2eb62ee044f2b7708af8a1c250b788` (read-only GET; untouched) |

## Migrations

- Files in the integrated tree end at `migrations/0032_ax_artifacts.sql`.
- `0033_ax_tick_run_authorization.sql` exists only in PR #223 and is not in staging.
- Applied-migration state was **not** re-read: that needs the D1 credential, which this session does
  not hold. The last verified applied set (Mission 067) was through `0028` plus tick-run rows in use.
  Treat "0032 applied" as unproven until the staging D1 verify job runs.

## Scheduler and owner control (staging)

`/system/status` at proof time:

```
commit 892d109f, environment staging, databaseGuardActive true
scheduler: state=stale, schedule=null, lastRunAt=2026-12-09T01:12:31.574Z, lastStatus=ok,
           tickCount=15, failures=0
recovery: state=stale, lastSuccessfulRunAt=2026-12-09T01:12:53.264Z,
          lastRun.outcome=ok, lastRun.runId=tick_7e397b70-2314-4b4b-b53a-d7c7e0415da8
```

`schedule=null` is the proof that recurring scheduling is still off. `stale` is expected with no
schedule: any tick is older than the freshness window.

## Full suite on the integrated branch

Worktree `wt-074-verify` at `19d9aba1`, `node_modules` symlinked from the main worktree.

| Command | Result |
|---|---|
| `npm test` (`node --test tests/*.test.mjs`) | **2418 tests, 2418 pass, 0 fail, exit 0**, 76.3 s |
| `npm run check` | exit 0 |

No test was changed or skipped to reach this result.

## Deployable website generator

`node scripts/build-business-site.mjs` exit 0, builds `dist/harbor-plumbing`, `dist/juniper-rye`,
`dist/manifest.json` with sha256 per file. Browser inspection in this session (Chromium, real page):
both pages load, one `h1`, all images have alt text, no external links, no forms, no missing anchors,
no console errors, no horizontal overflow at 390 px, menu toggles and sets `aria-expanded=true`.
One defect found and fixed: phone/email links inside running text were 17 px tall (0 px would be the
floor for the tap area). They now take a 44 px hit area via
`a[href^='tel:'],a[href^='mailto:']{display:inline-flex;align-items:center;min-height:44px}`.
Remaining smallest target is the brand link at 35 px tall and about 200 px wide.

## Blockers, in order

1. The merged code is not deployed. A staging deploy needs owner action; this session cannot deploy.
2. Migration 0032/0033 applied state is unverified (no D1 credential here). #223 cannot merge before
   0033 is reviewed and applied, and its compat layer refuses ticks without it.
3. Hard-restart recovery is not proven; the Render key lacks `services.read_write`. Runbook is #232.
4. The default-branch copy of `.github/workflows/staging-scheduler-tick.yml` still differs from
   staging, so a `workflow_dispatch` uses the older default-branch version.
