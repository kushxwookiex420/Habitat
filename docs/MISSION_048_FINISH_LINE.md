# Mission 048 — Habitat finish line and revenue readiness (2027-01-01 UTC)

Mission: `AX-NEXUS-MISSION-048`  
Scope: staging only. Production was not touched. No merge, deploy, live tick,
acknowledgement, recovery, mission submission/acceptance/execution, D1 write/migration,
provider activation/inference, notification delivery, phone pairing change, publishing,
store edit, purchase, customer contact or spend was performed.

Final verdict: **SOURCE_REPAIRS_COMPLETE_OWNER_GATES_REMAIN**  
PR #367 review verdict: **READY FOR OWNER REVIEW**  
Scheduler acknowledgement preflight: **READY FOR OWNER ACKNOWLEDGEMENT APPROVAL** (not executed)

## A. Infrastructure

### Exact refs and pull requests

| Item | State at 2027-01-01 20:45–21:00 UTC |
| --- | --- |
| `staging/integration` | `82ffdd416b981aed7ec32039e1de113415dbdb95` (unchanged) |
| Deployed staging commit | `82ffdd416b981aed7ec32039e1de113415dbdb95` |
| Render service | `habitat-staging-e3ie` (`srv-dc2gddek1f9s73fu1gi0`), free plan, Oregon, branch `staging/integration`, `autoDeploy: no` |
| Live deployment | `dep-dcrv7ess728c73e415k0`, trigger `manual`, started `2027-01-01T18:43:07Z`, finished `2027-01-01T18:44:39Z` |
| PR #367 | open **ready for review** (marked ready 2027-01-01T21:05Z, unmerged), head `a0244719c53ab6597784c5a4f6c896da440e2156`, base `82ffdd416b981aed7ec32039e1de113415dbdb95`, 5 commits, 8 files, mergeable `clean`, 0 reviews, 0 comments, checks **3/3 success** |
| PR #366 | open draft, head `b368ea585139a6ecf1c96dc4714b2beb00c0ee45`; superseded by PR #367; do not merge alone |
| PR #365 | open draft, head `8e5c1695031e9fba6fdfabbd0775e732a2fc4d76`; superseded; do not merge alone |
| Repair branch | `mission/ax-finish-line-047`, code commit `87ff7975be9913fb4e0f4794ddfc8e232eccf8f1`, records commit `a0244719c53ab6597784c5a4f6c896da440e2156` |
| Active GitHub runs | 0 `in_progress`, 0 `queued` at 2027-01-01T20:50Z |

PR #367 checks at exact head `a0244719`: `test` (check `164711032532`), `AX status, authorization and command tests`
(`164711031456`), `parity` (`164711031371`) — all completed `success` at 2027-01-01T19:42Z.

### PR #367 review (full)

Verdict: **READY FOR OWNER REVIEW**.

The repair addresses the Mission 047 finding that `deviceCommandBridge.cockpitObservation()` could report
`healthy: true` while the control snapshot failed.

- `device-command-bridge.mjs` `cockpitObservation()` now requires both `payload.ok === true` and a
  non-empty string `payload.controls.state`. A snapshot that throws or is unavailable returns
  `ok: false, observed: true, code: "cockpit_controls_unavailable"`; the observation maps to `FAILED`.
  An exception during composition returns `code: "cockpit_load_failed"` and maps to `FAILED`. Absent
  controls return `mounted: false, reason: "cockpit_not_mounted"` and map to `UNKNOWN`.
- `server.mjs` `GET /system/autonomy` calls `deviceCommandBridge.cockpitObservation()` and passes the
  result into the public model. Actual probe state now drives the public cockpit subsystem.
- `ax-autonomy-status.mjs` `cockpitObservationFromProbe()` copies only route, timestamp and version into
  evidence; no private payload or credential is copied.
- Regression tests: `tests/device-command-bridge.test.mjs` covers healthy, failed snapshot and unmounted
  controls; `tests/ax-autonomy-status.test.mjs` covers the real `server.mjs` HTTP response, asserting
  cockpit `UNKNOWN` / `cockpit_not_mounted`, `operational: false` and no bridge-token leak.
- Local verification at `a0244719`: focused tests `30/30 pass`, `node --check` on `server.mjs`,
  `device-command-bridge.mjs` and `ax-autonomy-status.mjs` passed. Full suite passed at code commit
  `87ff7975` (3,423/3,423); the later commit `a0244719` changes only the three canonical record files.
- The PR is marked ready for review (not draft) and remains unmerged. Merge and deploy require separate owner approval.

Residual observation (non-blocking, outside this PR's public-route acceptance): `cockpitProvider()` still
passes a static `cockpit: { healthy: true }` entry into its own authenticated cockpit payload's
`autonomy` summary. That payload does not feed `/system/autonomy`; the public route now uses the real
probe. A small follow-up can remove the static value when the cockpit UI is next changed.

### Live staging identity and health

Read-only `GET /health` and `GET /system/status` at 2027-01-01T20:58Z (HTTP 200):

- `commit`: `82ffdd416b981aed7ec32039e1de113415dbdb95`; `version`: `0.5.0`; `secretsExposed`: `false`.
- `environment`: `name=staging`, `marked=true`, `databaseGuardActive=true`,
  `productionDatabaseRefused=false`. Staging guard is active.
- `storage`: `state=ready`, `adapter=cloudflare-d1`, `durable=true`, `taskRepositoryReady=true`.
- `tasks`: total 1, completed 1, queued/claimed/running/failed/blocked 0.
- `missions`: total 12 (6 completed, 3 failed, 1 approval_required, 1 blocked, 1 planned). These are
  historical rows, not a current mission.
- `/health` at 20:58Z reported Nexus worker `started=true`, `state=running`, with a zero-task tick at
  `2027-01-01T20:58:11.148Z` (`claimed: 0, completed: 0, failed: 0, recovered: 0`). This is a zero-task
  worker tick and is **not** autonomy proof.

### Staging D1 identity and production isolation

Direct D1 reads from this VM are unavailable: the VM `CLOUDFLARE_ACCOUNT_ID` belongs to account
`c7bc3a…5a3d`, and the read-only request for staging database `0fdf1ac9-65a3-4e83-8042-f3fa52282068`
returned Cloudflare `7404` "database could not be found". No production or other database was queried
as a fallback.

The authoritative fresh pin evidence is GitHub Actions artifact `18381338202` from run `53090282879`
at commit `82ffdd41`, created `2027-01-01T04:46:23Z`:

- `mode: verify`, `ok: true`, `applied: []` (no migration applied).
- `accountIdSuffix: d607` (pinned account `e43f2644d05e76ecbcf537d67480d607`).
- `databaseId: 0fdf1ac9-65a3-4e83-8042-f3fa52282068`.
- `productionIdDiffers: true` (production guard `3a906029-bc64-4e2a-b648-163e34a2d502`).
- 210 objects, 94 tables, 116 indexes.
- Acknowledgement schema present: tables `habitat_ax_scheduler_overrun_ack_nonces`,
  `habitat_ax_scheduler_overrun_ack_claims`, `habitat_ax_scheduler_overrun_ack_confirmations` and
  their indexes.
- Migration 0039 absent: `habitat_ax_scheduler_findings` table and
  `habitat_ax_scheduler_findings_recorded` index are not present (as expected; not applied).

### Fresh read-only acceptance

`node scripts/live-staging-acceptance.mjs --expected-commit 82ffdd41…` at `2027-01-01T20:53:27.805Z`:
exit 0; `deploymentMatchesExpected: true`; production requests 0.

**14 VERIFIED_STAGING, 0 VERIFIED_SIMULATED, 3 DEGRADED, 2 BLOCKED, 0 NOT_IMPLEMENTED.**

- DEGRADED: `scheduler_freshness` (`scheduler_tick_is_stale`), `restart_recovery`
  (`recovery_run_is_stale`), `device_bridge` (`paired_device_is_offline`).
- BLOCKED: `owner_notifications` (`no_staging_credential_available`), `provider_adapters`
  (`no_provider_configured`).
- VERIFIED_STAGING: staging_identity, deployment_commit, durable_task_store, migration_0031,
  migration_0032_artifacts, scheduler_readable, scheduler_executor_gate, mission_queue,
  mission_execution, workforce, independent_verification, failure_retry, status_redaction,
  production_isolation.
- Report retained at `MISSION-048/evidence/live-acceptance-2027-01-01.json`.

### Live blockers at 2027-01-01T20:50–20:58Z

- Scheduler: `state=failed`, last tick `2026-12-10T00:22:52.222Z`, duration `60,658 ms` against
  `60,000 ms`, `overrunBlocked=true`, `acknowledgementRequired=true`, `activelyTicking=false`,
  missedTicks `6,582`.
- Recovery: `state=degraded`, `mountedCount=0`, `observedCount=0`, `lastSuccessfulRunAt=null`, last
  run `tick_517e1480-a877-4c6d-bd21-0f45f5c2e489` started `2026-12-10T00:21:51.564Z`, finished
  `2026-12-10T00:22:52.222Z`, outcome `interrupted`, code `duration_exceeded`, all counters 0.
- Heartbeat: `state=disconnected`, `lastBeatAt=2027-01-01T20:57:35.834Z`, `lastSeenAt=null`,
  missedBeats `40,633`, queue pending 32 / delivered 0 / acknowledged 0 / dead 0. The monitor is running;
  the integration has never been seen.
- Device: `state=paired_offline`, paired 1, `lastSeenAt=2027-01-01T18:54:15.695Z`, age 7,424 s,
  `recentlySeen=false`.
- Provider gateway: initialized, `executionEnabled=false`, schema 0031 verified, artifact schema 0032
  verified (1 object, 1 manifest, 1 verification, 1 verified), durable verifier ready, `providers=0`,
  `readyForDispatch=false`, reasons `["provider_adapters_missing"]`.
- Planning providers: `gemini` configured (`credentials_present_unverified`, model
  `gemini-2.5-flash`, `freeRoute=true`, `inferenceVerified=false`); `openrouter`, `groq`, `cerebras`
  and `cloudflare` missing credentials.
- Owner authentication: `configured_optional`, `verifierConfigured=true`, `enforce=false`,
  `activeKeyId=owner-1`, owner devices 1.
- Missing configuration names: `HABITAT_DEVICE_PAIRING_BOOTSTRAP_CODE_HASH`,
  `HABITAT_DEVICE_PAIRING_BOOTSTRAP_EXPIRES_AT`, `HOME_BRIDGE_URL`, `HOME_BRIDGE_AX_TOKEN`,
  `HOME_BRIDGE_BUFF_TOKEN`.
- `/system/autonomy` at 2027-01-01T20:50:15Z: `overall=FAILED`, `operational=false`, `verified=false`;
  blockers scheduler FAILED, provider_gateway MOUNTED (`execution_disabled_by_owner`), recovery
  DEGRADED, device_bridge DEGRADED (`paired_offline`), cockpit UNKNOWN (`not_observed` — the deployed
  commit predates PR #367).

## B. Autonomy — 13-stage lifecycle

Status words: **VERIFIED** = positive current live evidence; **PARTIAL** = capability present but the
current end-to-end step is not complete; **DEGRADED** = live component degraded; **BLOCKED** =
prerequisite or owner gate blocks; **UNKNOWN** = no evidence.

| # | Stage | Status | Current evidence and unresolved blocker |
| --- | --- | --- | --- |
| 1 | Owner authorization | PARTIAL | Live `ownerAuthentication configured_optional` with verifier configured (`owner-1`) and 1 paired owner device; enforcement optional. No signed owner action executed in Mission 048. Owner device offline. Exact-scope test mission authorization not granted. |
| 2 | Mission submission | BLOCKED | No mission submitted (owner approval required). 12 historical missions only. |
| 3 | Mission acceptance | BLOCKED | Depends on a submitted, owner-approved mission. No current acceptance evidence. |
| 4 | Eligibility and scheduling | BLOCKED | Scheduler `failed`; overrun `60,658 > 60,000 ms`; `overrunBlocked=true`; `acknowledgementRequired=true`; last tick 2026-12-10; missedTicks 6,582. |
| 5 | Durable task creation and queueing | PARTIAL | Durable D1 task store ready (`taskRepositoryReady=true`); tasks 1 completed / 0 queued. No current mission task. Nexus zero-task tick is not proof. |
| 6 | Task claim and lease | PARTIAL | Scheduler reports executor mounted and available; no current queued task and no live lease exercised. |
| 7 | Worker execution | BLOCKED | Scheduler blocked; provider gateway execution disabled, 0 adapters (`provider_adapters_missing`); no owner-approved live test mission. |
| 8 | Independent verification | PARTIAL | Durable artifact verifier `verifier:durable-artifacts` ready; schema 0031/0032 verified; 1 historical verified artifact. No current mission result to verify. |
| 9 | Durable completion | PARTIAL | Historical completed missions 6 and completed tasks 1; no current mission completion. |
| 10 | Owner-visible result | BLOCKED | Acceptance `owner_notifications` BLOCKED (`no_staging_credential_available`); notifications external delivery is `not_implemented`; heartbeat delivered 0 / pending 32; device offline. |
| 11 | Failure handling | VERIFIED | Live scheduler failure recorded durably: outcome `interrupted`, code `duration_exceeded`, 60,658 ms > 60,000 ms; recovery `lastFailure` recorded; acceptance `failure_retry` VERIFIED_STAGING. |
| 12 | Retry and recovery | DEGRADED | Recovery `degraded`, mounted 0, observed 0, `lastSuccessfulRunAt=null`, last run interrupted; acceptance `restart_recovery` DEGRADED (`recovery_run_is_stale`). |
| 13 | Phone bridge and notification delivery | DEGRADED | Device `paired_offline` (age 7,424 s); heartbeat disconnected, pending 32 / delivered 0; Home Bridge configuration missing; external notification delivery not implemented. Acceptance `device_bridge` DEGRADED and `owner_notifications` BLOCKED. |

Result: **1 VERIFIED, 5 PARTIAL, 2 DEGRADED, 5 BLOCKED.** The 13 stages are not all VERIFIED on the
live staging deployment. The finish line is not claimed.

## C. Owner approvals — one at a time, no bundling

Only **approval request 1** is requested now. Every later action needs its own separate approval after
the previous outcome is verified.

### Approval 1 (requested now): scheduler overrun acknowledgement only

Target: `POST https://habitat-staging-e3ie.onrender.com/ax/command/scheduler/overrun/acknowledge`  
Mode: acknowledgement only. It cannot start a tick, resolve the scheduler, take a lock, start a tick
ledger or execute tasks.

Preflight verified at 2027-01-01T20:50–20:58Z:

| Condition | Evidence |
| --- | --- |
| Exact staging service and deployed commit | `habitat-staging-e3ie`; live deploy `dep-dcrv7ess728c73e415k0`; commit `82ffdd41…` matches expected branch head |
| Exact overrun run and facts | `/system/status` (`20:58:00Z`): run `tick_517e1480-a877-4c6d-bd21-0f45f5c2e489`; started `2026-12-10T00:21:51.564Z`; finished `2026-12-10T00:22:52.222Z`; duration 60,658 ms; limit 60,000 ms; `overrunBlocked=true`, `acknowledgementRequired=true` |
| Staging D1 identity pins | CI artifact `18381338202` at `82ffdd41`: account suffix `d607`, database `0fdf1ac9-65a3-4e83-8042-f3fa52282068`, production differs `true`; ack tables 0036/0037/0038 present |
| No active/conflicting staging D1 runs | 0 GitHub `in_progress` and 0 `queued` runs; scheduler `activelyTicking=false`; shared concurrency group `habitat-staging-d1-operations` (mutual exclusion, not a queue) |
| Owner device and attestation | Live owner device count 1; owner verifier configured (`owner-1`, `configured_optional`); signed owner action requires `HABITAT_OWNER_DEVICE_ID`, `HABITAT_OWNER_DEVICE_TOKEN`, owner HMAC key (`HABITAT_OWNER_ATTESTATION_KEY` or `HABITAT_OWNER_ATTESTATION_KEYS`). Values are not present in this VM and must never be printed. |
| Acknowledgement cannot trigger execution | `command-routes.mjs` route verifies the signed owner attestation, audits attempt, consumes a single-use nonce and durably confirms it; it never resolves the scheduler. `POST /ax/command/scheduler/tick` rejects `acknowledgeOverrun: true` with 409 `overrun_ack_route_required`. Only a separate tick can claim the confirmation, and only within the 300 s TTL. |
| Expected response confirms no execution | HTTP 200 with `ok:true`, `acknowledged:true`, `confirmed:true`, `ran:false`, `code:"overrun_ack_acknowledged"`, `previousRunId`, `ackKey`, `keyId`, `expiresAt`, `acknowledgedAt`, `confirmedAt`. Any other response is a stop. |
| Durable verification method | Read-only D1 check of `habitat_ax_scheduler_overrun_ack_nonces`, `..._claims` and `..._confirmations` for this `previousRunId`/`ackKey` with state `confirmed`, plus `habitat_ax_control_events` rows `scheduler.duration_exceeded_acknowledgement_attempted` (outcome `attempted`) and `scheduler.duration_exceeded_acknowledgement_confirmation_prepared` (outcome `prepared`). The response carries the `ackKey` to look up. |
| Authenticated status re-read | At execution, read `GET /ax/command/scheduler/status` with the scheduler or bridge token and sign that exact document with `scripts/owner-ack-sign.mjs`. Stop if run ID, timestamps, limit or deployed commit differs. |

Exact signing and sending requirements (for the approving owner/operator only):

- Scheduler credential: `X-Scheduler-Token: <AX_SCHEDULER_TOKEN>` or `Authorization: Bearer
  <HABITAT_AX_BRIDGE_TOKEN>`. The lower-privilege Ax command token cannot authorize an owner
  acknowledgement.
- Paired owner headers: `x-owner-device-id`, `x-owner-device-token`.
- Signing: `node scripts/owner-ack-sign.mjs --status <authenticated-status.json> --device-id
  <owner-device-id>` with the owner attestation key in the environment only. The CLI prints the POST
  body (`acknowledgeOverrun: true` plus the attestation). TTL is 300 s.
- Do not use the combined `acknowledge_overrun=true` workflow mode; it signs and sends the
  acknowledgement and then sends a tick in the same dispatch.

Rollback / containment: the acknowledgement performs no execution. If it is not used by a separately
approved tick within 300 s, it expires. If any verification step fails, stop and do not tick. No delete
or D1 write is needed.

### Approval 2 (separate): merge PR #367 and deploy staging

- Merge PR #367 at exact head `a0244719c53ab6597784c5a4f6c896da440e2156` into `staging/integration` using a merge commit. Do not
  merge PR #365 or #366. Do not merge without owner approval.
- After merge, deploy `staging/integration` head on Render service `srv-dc2gddek1f9s73fu1gi0`
  manually (autoDeploy is off). Verify `/health.commit` equals the merge commit,
  `/system/status` still shows `environment.name=staging` and `databaseGuardActive=true`, and
  `/system/autonomy` reports the actual cockpit probe (not a stale UNKNOWN).
- Rollback: redeploy the previous successful deploy `dep-dcrv7ess728c73e415k0` (commit `82ffdd41…`).
- Note: our records PR is based on `82ffdd41`; if PR #367 merges first, rebase the records PR before
  merge.

### Approval 3 (separate, only after Approval 1 is applied and verified): one bounded tick

- Owner dispatch `Staging scheduler tick (manual, one shot)`, `confirm=tick`,
  `acknowledge_overrun=false`, `first_mission=""`, `mission_id=""`. This is one tick; it is not a
  recurring schedule.
- Alternatively the direct route `POST /ax/command/scheduler/tick` with body
  `{"trigger":"github-actions-manual"}`, scheduler/bridge auth and paired owner headers.
- Preconditions: ack confirmed and unexpired (300 s), no active staging D1 runs, deployed commit
  unchanged since preflight, overrun facts unchanged.
- Expected verification: fresh successful tick (fresh=true, healthy), `acknowledgementRequired=false`,
  `overrunBlocked=false`, recovery capabilities mounted and observed, fresh successful recovery
  timestamp, and no unintended task/mission execution (tasks still 1 completed and 0 queued; mission
  count unchanged unless a separately approved mission is in scope). If a mission id is supplied, it
  would execute queued work; none is supplied here.
- Rollback: pause or stop through the owner control routes if unsafe; preserve ledger rows. Never
  delete evidence.

### Approval 4 (separate): phone and owner-visible loop

- Owner reconnects the paired phone by opening the Habitat/Bridge app while online; do not reset
  pairing, revoke credentials or replace tokens. Verify device `lastSeenAt` refreshes and state leaves
  `paired_offline`.
- Heartbeat pending 32 / delivered 0: the heartbeat only attempts delivery through
  `AX_NOTIFY_WEBHOOK_URL` + `AX_NOTIFY_WEBHOOK_SECRET` (`createWebhookNotifier`). Configure an
  owner-controlled HTTPS relay only with separate approval; that is a staging environment change and
  a new external delivery channel. Notifications module still reports `externalDelivery:
  "not_implemented"`; in-cockpit feed is the only built-in owner-visible path.
- Home Bridge env names `HOME_BRIDGE_URL`, `HOME_BRIDGE_AX_TOKEN`, `HOME_BRIDGE_BUFF_TOKEN` are
  missing. Set only if the owner wants the relay console; use the least-privilege `ax`/`buff` tokens
  and never the owner pairing code.
- Acceptance: sustained device connectivity, fresh heartbeat, drained pending queue and one verified
  owner-visible delivery. None is proven today.

### Approval 5 (separate): provider readiness at $0

Finding: `GEMINI_API_KEY` is configured for the planning layer only (`ax-providers.mjs`;
`gemini-2.5-flash`, `credentials_present_unverified`, `inferenceVerified=false`, `freeRoute=true`).
It is **not** a provider-gateway execution adapter. The gateway has no Gemini adapter. Its only
built-in default adapter is the zero-cost `openrouter-free` research-completion adapter
(`ax-provider-free-model.mjs`), which requires `OPENROUTER_API_KEY` and a model on the explicit free
allowlist (`FREE_OPENROUTER_MODELS`, default `openrouter/free`). Paid models or fallbacks are refused
before any request; the adapter is research-only, one bounded request, `maxTokens` 512, prompt ≤ 4,000
characters, timeout 60 s, `maxTasks` 1, no retries, no writes and no self-verification.

Exact staging-only configuration (owner approval required; do not apply now):

- Render `habitat-staging-e3ie` environment: add `OPENROUTER_API_KEY` (owner's free key; no credits or
  paid purchase), set `AX_PROVIDER=openrouter`, `AX_OPENROUTER_MODEL=openrouter/free` (or another
  allowlisted `:free` model), `HABITAT_PROVIDER_EXECUTION_ENABLED=true`,
  `HABITAT_PROVIDER_MAX_CONCURRENT=1`. Leave `HABITAT_FREE_MODEL_PROVIDER` unset. Verify the provider's
  current free-tier terms and rate limits before relying on them; free availability is external and
  can change.
- Limits: provider gateway `maxRetries=0`, `HABITAT_MAX_ARTIFACT_BYTES` default 262,144, concurrency 1;
  adapter limits above.
- Disable/rollback: set `HABITAT_PROVIDER_EXECUTION_ENABLED=false` (first gate) or remove
  `OPENROUTER_API_KEY` / set `HABITAT_FREE_MODEL_PROVIDER=off`, then restart/redeploy. No provider
  submission occurs while the flag is not exactly `true`.
- Proof that actual provider execution happened: one separately owner-approved bounded read-only
  research task through the existing `agent.provider` command adapter path; verify
  `/system/status` `providerGateway.providers.count=1` / id `openrouter-free`, `readyForDispatch=true`,
  durable row in `habitat_ax_provider_executions` with terminal `succeeded`, independent verifier
  verdict, and no credential in logs or status. A configuration-only run is not proof of inference.

### Approval 6 (separate): single bounded read-only staging test mission

- Scope from `scripts/staging-first-mission.mjs`: objective "Analyse the repository tests tree and
  report deterministic evidence for the first staging mission"; one task `t1`, `requires:
  ["engineering"]`, acceptance criterion "The repository tests tree is analysed and its evidence is
  independently recomputed"; constraints `read-only`, `no external action`, `no deploy`, `no spend`;
  project `staging-acceptance`; fresh idempotency key (for example `staging-mission-048-readonly-1`).
- This uses the in-process `worker-engineering` read-only worker and the separate
  `worker-verifier` recompute verifier. It does not publish, purchase, message or write.
- Separate approvals: (6a) submit one mission (owner runs the driver with `--submit` and a fresh
  idempotency key); (6b) accept/queue the returned mission; (6c) execute it with one separate tick
  naming the mission id. Do not bundle submission, acceptance and execution.
- Required live evidence for all 13 stages: mission row; assignment; durable task creation, claim and
  lease; worker execution; independent recompute verification; durable completion; owner-visible
  result; recorded failure path; recovery/retry evidence; phone/owner notification delivery. Zero-task
  ticks, historical completions and source tests do not count.

### Approval 7 (separate): revenue data, listings and storefront

- Add GitHub Actions secrets `SHOPIFY_STORE_DOMAIN` and `SHOPIFY_ADMIN_ACCESS_TOKEN` (read-only
  `read_products`) so the daily read-only catalog refresh can open a review PR; current daily runs
  succeed only by skipping (warning) because the secrets are missing.
- Owner confirms live supplier cost, stock, shipping, fees and returns for one candidate before any
  listing or traffic action. No store edits, publishing, purchases or customer contact without
  separate approval.
- Listing corrections and content are listed in section D; they need owner approval before execution.

## D. Revenue readiness — zero-spend report (2027-01-01 UTC)

No publishing, purchasing, store edits, customer contact or spend was performed. Verified revenue is
**zero**; no orders, traffic or conversion dataset is connected. All cost/margin numbers below are
unverified bookkeeping data from the stale manifest, not quotes and not profit.

### Fresh evidence

- Public catalog read-only: `https://2tanuk-yx.myshopify.com/products.json` fetched
  `2027-01-01T20:53:49.743Z` through `scripts/droppilot-income-cycle.mjs --fetch-public` (GET only).
  Income cycle `cyc_d2ac13f5760d991c1069799e`, generated `2027-01-01T20:53:49.757Z`, external actions 0.
  198 live products, 1,159 variants; availability 180 all / 8 partial / 10 none; price range
  $5.40 / $25.99 median / $1,624.00; 154 matched manifest, 44 live not in manifest, 18 manifest
  delisted, 0 price changes.
- `data/droppilot-supplier-enrichment.json` contains `products: []` (intentionally empty; no verified
  supplier quotes). Verified-economics eligible products: **0**.
- `data/droppilot-active-product-video-manifest.json` `generatedAt=2026-10-21T01:38:55.078Z`,
  age 1,747.25 h at capture (stale; ranker limit 24 h).
- `DropPilot live catalog refresh` run `53197395873` on `main` at `2027-01-01T20:47:13Z` reported
  workflow success but the log says: "Catalog refresh skipped: add SHOPIFY_STORE_DOMAIN and
  SHOPIFY_ADMIN_ACCESS_TOKEN repository secrets. No files were changed." No review PR was created.
- Storefront public reads: `https://2tanuk-yx.myshopify.com/` HTTP 200 ("DropPilot Market");
  Universal Car Seat Gap Organizer page HTTP 200 with $21.99 and add-to-cart; Car Waterproof Back
  Seat Pet Cover page HTTP 200; `pages/contact` HTTP 200; `policies/refund-policy` HTTP 404;
  `products/hoto-autocare-air-duster-vacuum` HTTP 404.
- Read-only income cycle issues: 7 pending owner approvals, 4 prepared workloads not dispatched;
  top research candidate is bookkeeping-only (`UNVERIFIED_ESTIMATE_NOT_REVENUE`).

### Candidate assessment (live catalog + available evidence)

| Candidate | Live price / variants | Live availability | Manifest unit cost (UNVERIFIED) | Bookkeeping spread (NOT profit) | Content / media readiness | Verified supplier economics |
| --- | --- | --- | --- | --- | --- | --- |
| Car Waterproof Back Seat Pet Cover Protector Mat… (`car-waterproof-back-seat-pet-cover-…`) | $86.12, 1 variant | Available (1/1); manifest stock 10,055 (unverified) | $51.67 | $34.45 (40.0%); research priority 66.11 | 6 images; no rendered video; campaign draft only; vendor "Sell My Stuff", tag "Shopify Collective" | **Missing** (no quote, shipping, fees, demand, stock proof, verification) |
| Universal Car Seat Gap Organizer with Storage Pocket (`car-organizer-storage-car-seat-slit-…`) | $21.99, 4 variants (Black/Brown/Red/Beige) | All available; manifest stock 123,943 (unverified) | $12.60–$13.20 | $8.79–$9.39 (40.0%) | 10 images; prior 12 s video render verified (892,530 bytes, SHA-256 `e3891bc0…`, `VISUAL_PASS`, `not_published`) | **Missing** |
| Compact Car Vacuum Cleaner (`mini-car-vacuum-cleaner-…`) | $28.48, 1 variant | **Unavailable** (live variant `available:false`) | $17.09 | $11.39 (40.0%) | image present | **Missing; do not promote while sold out** |
| HOTO AutoCare Air Duster & Vacuum (`hoto-autocare-air-duster-vacuum`) | $79.99 in stale manifest; **absent from live catalog** | **Not live; product URL 404** | $67.99 | $12.00 (15.0%) | Existing `marketing/dropilot-first-product-campaign.md` targets this product | **Missing; campaign must not be posted** |

The income cycle selected the Car Waterproof Back Seat Pet Cover as its top research candidate by
all-variant availability in the automotive lane. It is a research candidate only: its spread comes
from Shopify unit cost in the stale manifest, not a live supplier quote. Its required evidence list is
all missing: live supplier quote (HTTPS URL, checked within 7 days, item cost, per-variant stock),
more than one unit of supplier stock, shipping, platform/payment fee rates with evidence, demand,
supplier reliability, observed add-to-cart/checkout readiness, and independent review.

### Real cost and margin evidence

- Verified supplier cost: **none** for any product.
- Verified stock/availability: public storefront shows catalog availability only; supplier stock is
  **unverified**. The 10 sold-out and 8 partial-stock live listings are catalog signals, not supplier
  proof.
- Shipping, platform fees, payment fees, refunds, chargebacks and taxes: **not supplied** for any
  product.
- Expected gross margin and net contribution: **cannot be computed** without verified costs; no
  margin or profit is claimed. The existing ranker requires `verified: true`, HTTPS evidence within
  7 days, positive supplier stock, at least $5 estimated net profit per order and 20% estimated net
  margin before `REVIEW_FOR_LISTING`. It currently returns 0 eligible products and the daily
  economics gate fails closed.
- Supplier system: `fulfillment-guard.mjs` and `ax-fulfillment-catalog.mjs` hold a static catalog of
  10 provider types; none is connected, authenticated or verified. No supplier is selected for any
  product. `fulfillment-guard` requires a paid, unfulfilled order, a verified fresh supplier quote
  (≤24 h), mapped supplier variant IDs, matching item/shipping totals and safe prior-request history
  before a `READY_FOR_APPROVAL` decision. No order has been placed or fulfilled.
- Order-to-fulfillment and support: not implemented end to end. The `policies/refund-policy` page is
  404; no customer-support workflow, return handling or supplier SLA is verified. Do not accept
  orders until these exist.

### Smallest viable zero-spend first sales experiment

Recommended experiment: **one organic short-video creative test for the Universal Car Seat Gap
Organizer** — the only candidate with an already verified offline render and a live, purchasable
storefront page with four variants. No ad spend, no purchases, no store edits, no publishing by
Habitat; the owner posts from @droppilot.ai using the native app after approval.

Prerequisites (all are separate owner actions; stop if any fails):

1. Owner confirms a live supplier for this exact product and variant set: verified supplier item cost,
   per-variant stock > 0, shipping cost and delivery time, returns handling, and rights to use the
   product media. Write the quote to `data/droppilot-supplier-enrichment.json` with `verified: true`,
   HTTPS `evidenceUrl`, recent `evidenceCheckedAt`, fee rates and evidence-backed scores through a
   review PR. The economics gate must return `REVIEW_FOR_LISTING` with ≥ $5 net profit and ≥ 20%
   margin per order.
2. Clean the listing title/keywords (current title is a long keyword string; shorten to a readable
   product name, keep specs accurate), confirm variant names, price $21.99, shipping promise, returns
   policy and contact route. Owner approval required for any store edit.
3. Re-render one 12 s 1080×1920 video offline using the existing proven pipeline and record bytes,
   duration, SHA-256, visual QA and `publishStatus: not_published`. (The 2026-11-24 render is
   evidence that the pipeline works; a fresh render is optional if the owner accepts the historic
   artifact.)
4. Owner reviews the video, caption, destination URL with UTM parameters and current economics, then
   posts organically through the native TikTok/Reels flow. No paid promotion, no fake urgency, no
   unverified claims, no customer contact.
5. Track 24 h and 72 h outcomes in `marketing/dropilot-launch-sprint-board.md`: views, 3-second hold
   or retention, profile visits, product-link clicks, add-to-cart, orders, refunds, contribution
   profit. No orders/traffic data exists today, so baseline is "not verified"; record only observed
   values.

Do not use the HOTO campaign file as written: its product URL returns 404 and the product is not in
the live catalog. Either the owner restores the product or replaces that campaign with an approved
live candidate.

### Listing corrections, tracking and operational workflow (reviewable work)

- Catalog refresh: add read-only Shopify Admin secrets (`SHOPIFY_STORE_DOMAIN`,
  `SHOPIFY_ADMIN_ACCESS_TOKEN` with `read_products`) so `DropPilot live catalog refresh` can generate a
  fresh manifest PR; otherwise the daily run only warns and skips. Manifest age limit for economics is
  24 h.
- Catalog hygiene: 10 published products have no available variant; 8 have partial availability;
  44 live products are absent from the manifest and have no recorded cost; 18 manifest entries are
  delisted. Owner can hide/restock/replace sold-out listings (store edit approval required).
  Titles contain duplicate keyword strings; product types/vendors/tags need cleanup before traffic.
- Content/traffic readiness: HOTO campaign asset points to a 404 product; the seat-gap video exists
  as prior rendered evidence; product video pipeline is proven offline; no live analytics, orders or
  traffic dataset is connected; no UTM/tracking IDs are recorded yet.
- Fulfillment workflow: choose one supplier from the static catalog (or an owner-approved supplier),
  collect a live quote, map each Shopify variant to a supplier variant ID, test the read-only
  fulfillment preflight, define refund/return and support handling, and only then allow orders.
  Purchasing or supplier activation needs separate owner approval and may require funds; not part of
  this $0 mission.
- Guardrails: no autonomous purchase, publishing or customer contact; verified revenue stays zero
  until a settlement record exists.

## E. Project records

This report and the Mission 048 entries in `AX_CONTINUITY.md`,
`MISSION-035/MASTER-REGISTER.md` and `docs/MISSION_LEDGER.md` are committed on the isolated branch
`mission/ax-finish-line-048` based on `82ffdd416b981aed7ec32039e1de113415dbdb95`, and opened as a
draft records PR for review. No merge or deploy was performed. Evidence files are under
`MISSION-048/evidence/`.

If PR #367 merges first, the records PR needs a rebase because both branches edit the three canonical
record files from the same base.
