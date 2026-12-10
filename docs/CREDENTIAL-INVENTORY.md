# Credential inventory and staging verification (Gate 1)

This document lists the credentials the staging service actually uses, which component reads each one,
and how the verification proves it. It is derived from the source tree, not from a wish list. The
machine-readable version lives in `scripts/staging-credential-inventory.mjs`
(`CREDENTIAL_INVENTORY`), so the document and the check cannot drift apart.

Rules:

- A credential value is never printed, logged, uploaded or used as a file name.
- Every check in the verification is a read. There is no write, no tick, no claim, no deploy.
- An unreadable check is a failure, not a pass.
- The staging host, the staging database id and the production database id are constants in the
  script. The environment cannot point the check somewhere else.

## Authoritative consumer map

| variable | kind | required in staging | read by | purpose |
| --- | --- | --- | --- | --- |
| `HABITAT_STAGING_TASKS_TOKEN` | secret | yes | `scripts/ax-gateway-client.mjs`, `.github/workflows/habitat-task-worker.yml`, `.github/workflows/habitat-agent-worker.yml` | Read the task queue through the Ax gateway (`tasks:write` scope). This verifier only reads `/ax/v1/tasks`. |
| `HABITAT_AX_COMMAND_TOKEN` | secret | yes | `command-auth.mjs`, `command-routes.mjs` (`requireAx`), `.github/workflows/staging-scheduler-tick.yml` | Authenticate the Ax command surface. Used for `/ax/command/tasks` and `/ax/command/scheduler/status`. |
| `AX_SCHEDULER_TOKEN` | secret | conditional | `command-routes.mjs` (`requireScheduler`), `.github/workflows/staging-scheduler-tick.yml`, `.github/workflows/staging-scheduler-recurring.yml` | Authenticate `POST /ax/command/scheduler/tick`. If it is absent the command token is used instead. |
| `HABITAT_D1_API_TOKEN` | secret | yes | `d1-artifact-store.mjs`, `system-status.mjs`, `scripts/staging-readonly-audit.mjs` | Read and write the staging D1 database through the Cloudflare HTTP API. This verifier sends one `SELECT`. |
| `CLOUDFLARE_ACCOUNT_ID` | variable | yes | same as above | Address the Cloudflare account. A public identifier. |
| `HABITAT_STAGING_D1_DATABASE_ID` | variable | yes | `scripts/staging-readonly-audit.mjs`, `scripts/staging-tick-evidence.mjs`, staging D1 workflows | Name the staging database. Compared with `0fdf1ac9-65a3-4e83-8042-f3fa52282068`; any other value is refused. |
| `HABITAT_D1_DATABASE_ID` | variable | conditional | `device-command-bridge.mjs`, `mission-runtime.mjs`, `system-status.mjs` | The database the running service uses. It must never be the production database id. |
| `HABITAT_EXPECTED_STAGING_COMMIT` | variable | yes | `scripts/staging-tick-evidence.mjs`, `scripts/staging-first-mission.mjs` | Pin the deployed commit so evidence belongs to one build. |
| `HABITAT_BASE_URL` | variable | yes | `scripts/staging-authenticated-probe.mjs`, `scripts/habitat-worker.mjs`, `scripts/verify-deployment.mjs` | Name the staging service. Must equal `https://habitat-staging-e3ie.onrender.com`. |
| `HABITAT_AUTONOMOUS_SCHEDULER_TOKEN` | secret | no | `command-auth.mjs` | Older scheduler credential. The current tick path does not need it; it is listed so a reader is not surprised by it. |

## What the verification proves

| check | proof |
| --- | --- |
| `staging_host_exact` | `HABITAT_BASE_URL` equals the exact staging URL, not a prefix or a neighbour host. |
| `staging_database_identity` | `HABITAT_STAGING_D1_DATABASE_ID` equals the staging id. |
| `staging_database_is_not_production` | that id differs from the production id. |
| `runtime_database_not_production` | `HABITAT_D1_DATABASE_ID`, when set, is not the production id. |
| `cloudflare_account_present` | the account id has the expected shape. |
| `expected_staging_commit_present` | the expected commit is a full 40-character SHA. |
| `staging_identity` | `/system/status` reports `name=staging`, `marked=true`, `databaseGuardActive=true`. |
| `staging_commit_matches_expected` | the live commit equals `HABITAT_EXPECTED_STAGING_COMMIT`. |
| `anonymous_request_rejected` | `/ax/v1/tasks` without a credential answers 401. |
| `invalid_token_rejected` | `/ax/v1/tasks` with an unknown token answers 401. |
| `tasks_token_read` | `/ax/v1/tasks` with the task credential answers 200 and `ok:true`. |
| `command_token_read` | `/ax/command/tasks` with the command credential answers 200. |
| `scheduler_status_read` | `/ax/command/scheduler/status` with the command credential answers 200. |
| `scheduler_token_read` | The scheduler credential is sent in `x-scheduler-token` to the same read-only status route and must answer 200. |
| `d1_select_read` | One `SELECT COUNT(*)` against the staging database returns `success:true`. |

## Known gaps this verification exposes

1. `AX_SCHEDULER_TOKEN` now authenticates `GET /ax/command/scheduler/status` as well as
   `POST /ax/command/scheduler/tick` (`requireScheduler`). Until this source is deployed, the
   running staging build refuses the token on the status route and the check fails with
   `scheduler_token_refused`. That is a deployment gap, not a credential gap: do not run a tick to
   prove it.
2. The GitHub repository variable `HABITAT_D1_DATABASE_ID` holds the production database id
   (`3a906029-bc64-4e2a-b648-163e34a2d502`). Any workflow that passes this variable to a staging job
   is aimed at production. The verifier refuses it (`production_database_target`). Changing the
   variable is an environment change and needs owner approval.
3. `.github/workflows/staging-tasks-read-verify.yml` exists on `main` only. It is not on
   `staging/integration`, so the integration branch has no task-credential verification of its own.
   This workflow is the replacement and it lives on the integration branch.

## How to run it

Local, without secrets (no network):

```bash
node scripts/staging-credential-inventory.mjs --dry-run --out .scratch/credential-inventory
```

With the six staging values present in the environment (never commit them):

```bash
node scripts/staging-credential-inventory.mjs --out .scratch/credential-inventory
```

The command prints one `check=<id> result=PASS|FAIL` line per check and writes
`.scratch/credential-inventory.json` and `.scratch/credential-inventory.md`. Exit code 0 means every
required check passed.

In Actions: **Staging credential inventory verification** -> **Run workflow**. The run uploads the
redacted report as an artifact and writes the summary to the job summary. A merged workflow without a
successful run is not verification; record the run URL next to this document when it exists.
