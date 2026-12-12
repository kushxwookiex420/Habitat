# Habitat operations runbook (Missions 052–055)

Everything described here exists in the release candidate. **Nothing has been activated**: persistent
`NEXUS_RUNTIME_ENABLED` stays off, the bounded scheduler ships disabled, no recurring workflow or
Render worker was created, and no migration was applied to a live database.

## 1. What runs today

| Component | Default | Where it is enforced |
|---|---|---|
| Execution control plane | present, `running` | `ax-execution-controls.mjs`, read by `nexus-runtime.mjs` before every claim and adapter run |
| Persistent executor | **disabled** | `NEXUS_RUNTIME_ENABLED` (server and `scripts/nexus-tick.mjs`) |
| Bounded scheduler | **disabled**, no timer | `ax-bounded-scheduler.mjs`; `tick()` is the only entry point |
| Recurring GitHub workflow / Render worker | **none created** | n/a |
| Notification delivery | in-cockpit only | `ax-exceptions.mjs` → `ax-notifications.mjs`; no SMS/email |
| External business actions | **blocked** | risk gate parks them at `needs_approval` |

## 2. Owner controls (phone cockpit)

Open `/control` → **Control**. The page is public and empty; data requires the Ax command token in
`sessionStorage` (existing device-pairing architecture). Consequential actions additionally require
the paired owner device.

| Action | Route | Authorization | Effect |
|---|---|---|---|
| Read cockpit | `GET /ax/command/cockpit` | Ax token | composed payload, no mutation |
| Pause | `POST /ax/command/control/pause` | Ax token | blocks new claims; running work completes |
| Resume | `POST /ax/command/control/resume` | Ax token | `paused` → `running` |
| Emergency stop | `POST /ax/command/control/stop` | Ax token + owner device | blocks claims **and** recovery requeue |
| Reset | `POST /ax/command/control/reset` | Ax token + owner device | `stopped` → `running`; recoverable work stays recoverable |
| Limits | `POST /ax/command/control/limits` | Ax token + owner device | bounded, validated, audited |
| Scheduler | `POST /ax/command/control/scheduler` | Ax token + owner device | enable/disable/interval; never installs a timer |
| Cancel task | `POST /ax/command/control/cancel/:id` | Ax token + owner device | engine transition; fenced tasks refused 409 |
| Audit tail | `GET /ax/command/control/events` | Ax token | append-only owner decisions |
| Exceptions | `GET /ax/command/control/exceptions` | Ax token | current exception projection |

Every mutation returns the **post-write** durable state, and the UI re-reads the cockpit after it. A
failed or unavailable control plane answers 503; it never reports success.

## 3. Pause vs. emergency stop

- **Pause** stops *new claims* only. A `working` task keeps its lease and finishes or fails normally,
  so no work is corrupted. Lease recovery continues, so a crashed worker's task is requeued and waits.
- **Stop** freezes claims *and* recovery. A `working` row keeps its lease and remains recoverable.
- **Reset** returns to `running`. The next tick recovers expired leases (first recovery resumes
  immediately; repeated interruptions back off) and claims queued work.

## 4. Verify before any activation

Prerequisites (staging only):

1. `HABITAT_D1_DATABASE_ID` is the staging database; `HABITAT_PRODUCTION_D1_DATABASE_ID`, if set, must
   differ. A match is an invariant failure and the tick stops before claiming.
2. `habitat_command_tasks`, `habitat_ax_run_checkpoints`, `habitat_ax_tick_runs` exist.
3. `habitat_ax_execution_control`, `habitat_ax_control_events` and `habitat_ax_scheduler_state` are
   created by idempotent `CREATE TABLE IF NOT EXISTS` on first use — no migration is run.
4. Ax token and paired owner device work on `/control`.
5. A read-only task (`runtime.health`) completes through the tick, and a pause then resume is observed
   in `/ax/command/control/events`.

Commands (documented, **not executed** by this release):

```bash
# one-shot staging tick (still requires the persistent switch, which stays off)
NEXUS_RUNTIME_ENABLED=true npm run nexus:tick   # only after explicit owner approval
```

## 5. Emergency shutdown

1. Cockpit → Control → **Emergency stop** (durable; survives restarts).
2. If the cockpit is unreachable, call `POST /ax/command/control/stop` with the Ax token **and** the
   paired device's `x-owner-device-id` / `x-owner-device-token` headers.
3. If the service itself must stop executing, unset `NEXUS_RUNTIME_ENABLED` and redeploy the existing
   service configuration (the switch is read at start and on every tick).
4. Do **not** delete task rows, checkpoints or the tick ledger: they are the recovery evidence.

## 6. Rollback

- Code: revert the release-candidate commit (or merge PR #117's revert) and redeploy the previous
  commit. No schema rollback is required: the new tables are additive and unused by the prior code.
- Control state: `reset` before reverting if execution was paused/stopped, or the new table rows are
  simply ignored by older code.
- Scheduler: disable it (`POST /ax/command/control/scheduler {"enabled": false}`) before any rollback.
- Evidence: Mission 050/051 task, checkpoint and tick-run rows are never modified by these controls.

## 7. Notifications

`detectExceptions` reports task failures, retry exhaustion, stale scheduler, worker crash, recovery
events, approval requests, emergency stop, queue saturation and integration failure. Items are
deduplicated by a stable key and stay in-cockpit (`GET /ax/command/control/exceptions`). External
delivery (email/SMS/push) is **not implemented** and needs an owner-approved integration plus a
secret; nothing in this release sends a message.

## 8. Still requires external configuration

| Item | Blocker |
|---|---|
| ChatGPT → Habitat | outbound connector credentials and a reachable tunnel; `DIRECTIONS.chatgpt_to_ax` says `requires_external_configuration` |
| Habitat → ChatGPT | implemented through the existing command/message routes; needs the owner's connector on the other side |
| Real SMS/email/push | provider account, approval, and a secret; not wired |
| Business adapters (publish, outreach, listings) | no executor adapter exists; those workloads plan only and are approval-gated |
| Staging activation | owner approval for `NEXUS_RUNTIME_ENABLED`, scheduler enablement and the first live tick |
| Phone install | nothing is installed on the phone; `/control` is a web page |

## 9. Known limits of this release

- All controls are proven against in-memory and SQLite-backed D1-shaped fixtures. They are **not**
  proven against live staging D1 in this mission (no credentials, no authorized mutation).
- The bounded scheduler has no production caller by design: activation is a separate owner decision.
- `ax-workloads.mjs` produces plans and economics estimates only; `executionReady` is `false` because
  no consequential adapter exists.
