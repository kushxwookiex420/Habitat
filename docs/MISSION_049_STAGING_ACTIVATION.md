# Mission 049 — staging activation guards

Mission 049 makes staging activation an explicit owner decision and removes the last way an ordinary
push could migrate a database. Nothing in this document has been executed: it is the instruction set
the owner would follow, plus the checks that prove the guards behave.

## What changed

`.github/workflows/staging-migrate.yml` used to trigger on a push to `staging/integration` that
touched the workflow file itself and carried `[staging-migrate]` in the commit message. That path
applied every migration from `0010` through the latest — including `0032_ax_artifacts.sql` — without a
second decision. It now has **no push, schedule, request-file or pull_request trigger at all**:

- `workflow_dispatch` only, with a required `confirm` input;
- the job runs only for `refs/heads/staging/integration`;
- the dispatching actor must equal the repository owner;
- the phrase must be exactly `apply-staging-migrations`;
- the migration scope is fixed to `0034_ax_acceptance_claims.sql`; no other file can be selected;
- the staging target must exist and must differ from `HABITAT_D1_DATABASE_ID` (production).

`.github/workflows/staging-scheduler-health.yml` now runs only when
`vars.HABITAT_STAGING_SCHEDULER_ENABLED == 'true'` and pins its checkout to `staging/integration`, so
it cannot open false alarms while recurring execution is owner-disabled and never tries to run a file
that is absent from the default branch.

## Migration 0032 (durable artifact storage)

`staging-d1-0032-artifacts.yml` is already manual-only and is unchanged:

| Property | Where it is enforced |
| --- | --- |
| manual dispatch only | `on: workflow_dispatch` |
| exact confirmation | `confirm` input + `scripts/staging-d1-0032-gate.mjs` |
| owner only | gate compares `ACTOR` with `OWNER` |
| staging branch only | job `if: github.ref == 'refs/heads/staging/integration'` |
| non-production identity | target must be a D1 UUID, `productionIdDiffers == true` |
| production refusal | gate reason `staging_target_equals_production`; the probe re-checks |
| no DDL at startup | `server.mjs` contains no DDL and imports no migration |
| no automatic migration | no push/schedule trigger can apply SQL |
| no credential exposure | gate prints reason codes only; the token is read from secrets |

The workflow applies exactly `0032_ax_artifacts.sql`, verifies four tables and three indexes, then
writes one object, one chunk, one manifest and one verification row, reads them back and deletes them.

## Owner steps (not executed)

1. Set repository variables: `CLOUDFLARE_ACCOUNT_ID`, `HABITAT_STAGING_D1_DATABASE_ID`,
   `HABITAT_D1_DATABASE_ID` (production, used only for refusal), and repository secret
   `HABITAT_D1_API_TOKEN`.
2. Confirm `HABITAT_STAGING_D1_DATABASE_ID != HABITAT_D1_DATABASE_ID`.
3. Dispatch **Staging D1 migration 0032 only (owner dispatch)** from `staging/integration` with
   `confirm = apply-0032-staging`.
4. Read the redacted artifact `habitat-staging-migration-0032` before doing anything else.
5. Only after that, if recurring execution is wanted, set
   `HABITAT_STAGING_SCHEDULER_ENABLED=true`. Until then every scheduled run exits without a request.
6. A manual tick needs `confirm = tick` and only ever targets
   `https://habitat-staging-e3ie.onrender.com`.

## Residual risk (reported, not changed)

Five older one-shot workflows still accept a **path-filtered request file** on push
(`staging-d1-0020-0021`, `staging-d1-0023-0027` (0028), `staging-d1-0029-supervisor`,
`staging-d1-0030`, `staging-d1-0031-provider-executions`), and `d1-staging-verify.yml` verifies
read-only on push. Their migrations are already applied, each is branch-pinned and each requires an
exact request file or commit marker. They were left as the owner arranged them; converting them to
`workflow_dispatch` is an owner decision because `workflow_dispatch` is only offered for workflows on
the default branch.

## Acceptance

```
node scripts/mission-049-staging-activation-acceptance.mjs
```

22 checks: workflow triggers, exact confirmation, branch pinning, non-production identity, gate
behaviour for owner/phrase/target/credential, credential non-disclosure, no scheduled SQL, no
unscoped push SQL, no startup DDL, no automatic migration, and the staging scheduler and health gates.
All checks are static or offline; the report records `dispatched: false`, `migrated: false`,
`deployed: false`, `recurringEnabled: false`, `networkCalls: false`, `liveD1: false`.
