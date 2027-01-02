# Exception-based supervision and notification routing

The owner should not have to watch Habitat. Supervision works by exception: the system stays quiet
while work is normal, and raises its voice only for things that genuinely need a decision or a repair.

`ax-exceptions.mjs` decides **what** is wrong (pure projection of facts). `ax-notification-routing.mjs`
decides **how loudly** the owner is told, deduplicates repeats and produces a prepared Android payload
and an audit record. **Nothing in this release sends anything**: the only delivery channel that exists
is the in-cockpit feed.

## 1. Taxonomy

| Situation | Detector kind | Attention | Channel | What the owner sees |
|---|---|---|---|---|
| Normal activity | — | silent | status | nothing; the cockpit shows work in progress |
| Work completed | `task_failed` absent, `recovery_event` for recovery | digest | status | inbox entry, no interruption |
| Waiting for approval | `approval_requested` | **now** | critical | "Approval needed" with the action |
| Blocked / queue full | `queue_saturated` | soon | action | queued work is waiting |
| Recoverable failure | `recovery_event` | digest | status | "recovered after interruption" |
| Repeated failure | escalation of any soon item | **now** (once) | critical | one escalation after 3 repeats |
| Emergency stop | `emergency_stop` | **now** | critical | execution is stopped |
| Persistence / security problem | `integration_failure` (also `worker_crashed`) | soon | action | a store or dependency is failing |
| Scheduler failure | `scheduler_stale` | soon | action | the scheduler has not run |
| Service unavailable | `integration_failure` | soon | action | a surface answers 503 |
| Terminal task failure | `task_failed` | soon | action | inspect the failed task |
| Retries exhausted | `retry_exhausted` | soon | action | work will not be retried automatically |
| Worker crash | `worker_crashed` | soon | action | a lease is being recovered |

`silent` is not reachable from a detection on purpose. A newly added or misspelled kind fails safe to
`soon` with `reason: "unknown_kind_fails_safe"`, so a bug in a detector cannot hide an incident.

A `critical` severity is a floor of `soon`: it can raise a digest item but can never demote an
emergency stop or an approval request.

## 2. Deduplication and escalation (exact numbers)

- **Quiet window:** 5 minutes per routing key (`kind + "|" + detector dedupeKey`).
- Inside the window the occurrence is counted and **suppressed**, not re-sent.
- **Escalation threshold:** 3 occurrences inside the window → one escalation to `now`. The escalation
  happens once per window.
- After the window expires, the incident is considered over: the count restarts and the next
  occurrence notifies again.
- State is bounded: keys older than 60 minutes are pruned, and at most 200 keys are tracked.

Result for a persistent failure: **one alert + one escalation**, no storm. The escalation is a
separate, auditable row (`exception.notified` with `outcome: "now"`), and every suppressed repeat is
audited too (`exception.suppressed`), so silence is explainable after the fact.

## 3. Today's delivery path (in-cockpit)

1. `detectExceptions({ status, queue, controls, tickRuns, approvals })` produces the items.
2. `recordExceptions({ notifications, detections })` writes them to the durable notification store
   (`ax-notifications.mjs`), idempotent on the dedupe key.
3. The owner cockpit reads `GET /ax/command/control/exceptions` and the notification inbox.
4. `routeBatch` is the pure policy the cockpit (or a future delivery worker) calls to decide what
   deserves attention now. It performs no I/O; the caller persists `state`.

A notification failure is **not** allowed to hide an exception: the cockpit renders the live
projection from `detectExceptions` even when the notification store is unavailable, and
`recordExceptions` reports `failed` instead of claiming it was kept.

## 4. Prepared Android channels (nothing is sent)

`androidNotification(detection)` returns a payload shaped for Android notification channels:

| Attention | `channelId` | Priority | Collapse |
|---|---|---|---|
| now | `habitat_critical` | `max` | `collapseKey = kind` |
| soon | `habitat_action` | `high` | `collapseKey = kind` |
| digest | `habitat_status` | `default` | `collapseKey = kind` |
| silent | `habitat_status` | `low` | `collapseKey = kind` |

Bounds: title ≤ 65 chars, body ≤ 240, tag ≤ 64. A repeat replaces the earlier notification (same
`tag`/`collapseKey`) rather than stacking.

Redaction before anything leaves Habitat: API keys (`sk-…`, `ghp_…`), bearer tokens, private-key
markers, email addresses, UUIDs, long hex identifiers and URL query strings are replaced. A short task
reference (`cmd_ab12cd`) is preserved because it is the only identifier the owner needs to act.

Android channels are **prepared, not installed**. Home-screen widgets, the command-center shortcut and
AX voice are designed separately in `docs/ANDROID_INTEGRATION.md`; Habitat's voice interface is its own
and does not replace or control native ChatGPT voice.

## 5. Audit trail

Every routed item yields `auditEntry`:

```js
{ event: "exception.notified" | "exception.suppressed",
  actor: "system", subject, detail, outcome: attention,
  dedupeKey, kind, severity, channel, repeat }
```

The `dedupeKey` includes the repeat count and whether it was suppressed, so two different incidents —
or a notification and its suppression — can never collapse into one row. These entries are written to
the same append-only control audit as owner decisions (`habitat_ax_control_events`), which is where the
cockpit's "Owner decisions and execution events" list reads from.

## 6. Owner approval required before external delivery

Nothing in this release contacts a phone, sends email or SMS, or calls a push provider. Enabling any
external channel requires, explicitly:

1. The owner's written approval naming the channel (e.g. "Habitat Android push").
2. A provider/integration that exists today without spending money (or a separate spend approval).
3. The credential stored as a deployment secret — never in the repository, chat, logs or a payload.
4. A delivery worker with bounded retries that records failures instead of dropping them, and a
   documented rollback that disables the channel without affecting execution.
5. A test that proves a suppressed repeat stays suppressed **and** that a critical item is delivered.

Until then: `describePolicy().externalDelivery === "not_implemented"`.
