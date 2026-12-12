# Mission 073 — owner-operated staging restart window

**Status: prepared, not run.** This session's Render API key has no `services.read_write` scope, so it
cannot restart `habitat-staging-e3ie` (`srv-dc2gddek1f9s73fu1gi0`). `RESTART_SERVICE` is refused with
`insufficient_token_scope`. No hard-restart recovery is claimed until an owner does the restart below
and the evidence is read back.

This window proves the one case Mission 067 did not: a **process** that dies mid-task, not a deadline
that fires. Everything else (durable checkpoint, recovery, identity, no duplicate, verified completion,
idempotent replay) was already proven live on 2026-12-09 at staging `892d109f` for mission
`msn_41ffe47af2d5ee78c0facd1c`.

## Preconditions

1. Staging `/health` `commit` equals the intended SHA; `/system/status` reports `environment.name=staging`,
   `marked: true`, `databaseGuardActive: true`, and a staging D1 id that differs from production.
2. No other owner action is in flight (no deploy, no migration, no tick).
3. The owner has the Render dashboard open on the service page, and this page open for the commands.
4. The scheduler is not wedged: the last tick did not exceed its 60 s bound, or the next dispatch passes
   `acknowledge_overrun=true`.

## Step 1 — start a multi-task mission and one tick (no replay key reuse)

```bash
gh workflow run 441606503 --repo kushxwookiex420/Habitat --ref staging/integration \
  -f confirm=tick -f first_mission=submit-recovery \
  -f idempotency_key=staging-restart-073 -f acknowledge_overrun=true
```

The recovery mission has three chained read-only tasks, so one tick cannot finish it. Watch the run:

```bash
gh run list --repo kushxwookiex420/Habitat --workflow 441606503 --limit 1 --json databaseId,status
gh run view <run-id> --repo kushxwookiex420/Habitat --json jobs --jq '.jobs[].steps[]|{name,status,conclusion}'
```

## Step 2 — restart the service while a task is running

Poll until the `One scheduler tick` step is `in_progress`, then have the owner press
**Restart service** in the Render dashboard for `habitat-staging-e3ie`. The step stays `in_progress`
for about 50 seconds, so the restart lands mid-task if it is pressed within that window.

```bash
for i in $(seq 1 40); do
  s=$(gh run view <run-id> --repo kushxwookiex420/Habitat --json jobs \
      --jq '[.jobs[].steps[]|select(.name=="One scheduler tick")|.status]|first')
  echo "$s"; [ "$s" = "in_progress" ] && break; sleep 4
done
```

Expected: the tick step fails (the connection dies). That failure is the evidence, not a defect. The
workflow's checkpoint step (`if: always()`) still records the durable state.

## Step 3 — read the durable state after the restart

```bash
gh workflow run 441606503 --repo kushxwookiex420/Habitat --ref staging/integration \
  -f confirm=status -f mission_id=<missionId>
```

Record from the artifact `mission-067/checkpoint.json`: mission `status` must still be `running`, with at
least one task `completed`, at least one `running`/`pending`, the same `assignmentId` values as before
the restart, and no `mission.completed`.

## Step 4 — recover

```bash
gh workflow run 441606503 --repo kushxwookiex420/Habitat --ref staging/integration \
  -f confirm=tick -f mission_id=<missionId> -f acknowledge_overrun=true
```

Expected: a `mission.resumed` event, the remaining task claimed under the same assignment, one
`task.assigned` and one `task.verified` per task, one `mission.completed`, outcome
`VERIFIED_INDEPENDENT_RESULT`.

## Step 5 — replay

```bash
gh workflow run 441606503 --repo kushxwookiex420/Habitat --ref staging/integration \
  -f confirm=tick -f first_mission=submit-recovery -f idempotency_key=staging-restart-073 \
  -f mission_id=<missionId>
```

Expected: `replay: true`, the same mission id, the same event count, no new assignment.

## Pass / fail

Pass requires all of: state survived the restart; identities preserved; one verification per task; one
completion; replay changed nothing. If any task got a new assignment, or any task was executed twice,
the window fails and must be reported as a failure with the event list.

## Rollback

Restarting or redeploying staging is always safe here: the mission state is in D1, not in the process.
If the mission is left unrecoverable, leave it `running` and report it; do not delete events or
assignments.
