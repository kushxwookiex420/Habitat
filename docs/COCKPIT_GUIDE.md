# Owner cockpit guide

The cockpit is the owner's phone surface for Habitat. It is served by the same Node process as the
API at `/control`, with no build step, no CDN and no desktop dependency, so it stays usable on the
free staging instance and on the Galaxy S26 Ultra in portrait.

## What the owner sees

The page renders one composed payload from `GET /ax/command/cockpit`. Every section is copied from
the module that owns it, so the cockpit can never disagree with the API:

| Section | Source | Notes |
|---|---|---|
| AX Core | system status collector | backend, brain, environment |
| Nexus | `components.workers.execution` | configured / started / canExecute |
| Scheduler | `ax-bounded-scheduler.mjs` | enabled, state, interval, missed ticks, failures |
| Workers | worker registry | registered, running, stale, last run |
| Queue | command queue health | eligible, blocked, stale |
| Tasks | command task ledger | running, completed, failed, queued, total |
| Recovery | tick-run ledger | last run, outcome, counters, freshness |
| Approvals | approval owner | pending requests with expiry |
| Recent events | control audit log | owner decisions and execution events |
| Exceptions | `ax-exceptions.mjs` | concise, deduplicated, actionable |
| Operating status | payload `operations` | sees below |

A section that a subsystem did not report is shown as **unknown**, never as healthy. Zero is shown as
zero. The page has no sample data.

## Operating status (Mission 030)

The existing cockpit (`GET /ax/command/cockpit` and the Control tab) carries an `operations` section
that separates facts an owner must not confuse:

| Surface | Source | Distinction |
|---|---|---|
| Live staging health | live process `status`, scheduler and recovery inputs | environment, backend, scheduler and recovery state. Never copied from local tests |
| Local test health | optional JSON at `HABITAT_LOCAL_TEST_HEALTH_PATH` | `unknown` when no file is configured; the live cockpit never runs tests itself |
| Agent execution | durable provider gateway status | execution gate, readiness, provider count, active executions, reasons |
| Verifier health | provider gateway verifier status | ready/mode/verifier id; persistence verification is not task correctness |
| Queue and scheduler | scheduler status and queue health | enabled/state/stale/missed ticks/eligible/blocked |
| Recovery state | tick-run ledger projection | last observed run and success time; failed or stale is not healthy |
| Pending owner approvals | cockpit approvals plus DropPilot report | separate counts, then total |
| DropPilot orders and profit | optional income report at `HABITAT_INCOME_REPORT_PATH` | verified actuals stay separate from unverified bookkeeping spread; missing orders read `not verified`, never `$0` profit |
| DropPilot research opportunities | same income report | bounded candidate list explicitly labelled bookkeeping spread, not demand or profit |
| Failed or blocked work | detected exceptions, task failures and high/owner-approval income issues | bounded labels only |
| Last successful autonomous task | latest completed/verified task row | id, status, time; verification stays `unknown` unless recorded |

Neither path is required. When a file is absent the surface reads `unknown`; when a configured file
is unreadable it reads `unavailable`. The paths are configured in the Render service environment,
not in this repository. No credential is copied into the payload; only selected bounded fields from
the income report are summarized.

## Controls and their authorization

| Control | Route | Authorization | Durable effect |
|---|---|---|---|
| Pause | `POST /ax/command/control/pause` | Ax credential | New claims refused; running work finishes or fails normally |
| Resume | `POST /ax/command/control/resume` | Ax credential | Claims resume; only valid from `paused` |
| Emergency stop | `POST /ax/command/control/stop` | Ax credential **and** owner device | All claims and recovery requeues refused; a `working` row keeps its lease so nothing is corrupted |
| Reset | `POST /ax/command/control/reset` | Ax credential **and** owner device | `stopped` → `running`, audited with the reason |
| Limits | `POST /ax/command/control/limits` | Ax credential **and** owner device | Bounded limits written; state fields in the body are ignored |
| Cancel a task | `POST /ax/command/control/cancel/:id` | Ax credential **and** owner device | `engine.cancel`, audited, refused while a worker owns the task |
| Scheduler settings | `POST /ax/command/control/scheduler` | Ax credential **and** owner device | Enable/interval/limits written; still needs an operator to run a tick |
| Audit tail | `GET /ax/command/control/events` | Ax credential | Read-only, bounded to 200 |
| Exceptions | `GET /ax/command/control/exceptions` | Ax credential | Read-only |
| Cockpit | `GET /ax/command/cockpit` | Ax credential | Read-only, `cache-control: no-store` |

The Ax command token can pause and resume, but it can never satisfy an owner action. Stop, reset,
limits, cancel and scheduler changes require the owner's paired device headers
(`x-owner-device-id`, `x-owner-device-token`) and are verified server-side on every call. A leaked
command token therefore cannot stop, restart or reconfigure the system.

## No optimistic success

Every mutation returns the state read back from durable storage **after** the write. The UI renders
that response and nothing else. If a subsystem is not mounted, the route answers `503` with a machine
code (`control_unavailable`, `scheduler_unavailable`, `cockpit_unavailable`, `audit_unavailable`,
`task_store_unavailable`, `exceptions_unavailable`) instead of a success. If authentication is not
configured, the routes mount deny-all rather than open.

## Deliberately read-only

The cockpit cannot admit tasks, run a tick, approve an owner decision, deploy, migrate, change Render
settings, edit environment variables or contact production. Approvals are decided through the
existing approval routes, not the control routes, so the approval ledger remains the single source of
truth. Execution itself is still off unless the owner separately enables it.

## Mobile usage

- Portrait-first: single column, 46–52 px tap targets, bottom navigation, safe-area padding.
- The token is entered once per tab and kept in `sessionStorage`; it is never in the URL, a cookie or
  the HTML.
- Pull-to-refresh is not required: the app re-fetches the cockpit payload on tab focus and on demand.
- Destructive controls are visually separated and require the owner's paired device; the server's
  refusal or confirmation is what the page reports.
- The 3D brain canvas is decorative context only; every operational value is text.

## Full environment views (Mission 056)

The Control tab now shows the whole environment from real endpoints, each read separately:

| View | Source | Notes |
|---|---|---|
| AX / Nexus / worker | `GET /ax/command/cockpit` (`core`, `workers`) | `unknown` when the collector did not report it |
| Task counts, queue, blocked | `GET /ax/command/cockpit` (`tasks`, `queue`) | blocked is `needs_approval` |
| Adapters | `GET /ax/command/tools` | registered count only, never a claim they can execute |
| Recovery | `GET /ax/command/recovery` | unsettled runs and worker heartbeat |
| Scheduler | `GET /ax/command/cockpit` (`scheduler`) | enabled, stale, missed ticks, next expected run |
| Task inspector | `GET /ax/command/tasks/:id` | status, attempts, lease, fence, result, evidence, blockers; cancellable only when unfenced and non-terminal |
| Pending approvals | `GET /ax/command/tasks?status=needs_approval`, `GET /ax/command/network/approvals?status=pending` | approve/reject via the existing owner-authenticated task/network approval routes |
| Missions | `GET /ax/command/objectives` | `unavailable` when the objectives store does not answer |
| Workloads | `GET /ax/command/control/workloads` | projected from `ax-workloads.mjs`; `executionReady` is null unless declared, economics are labelled estimates |
| Exceptions | `GET /ax/command/control/exceptions` | deduplicated, in-cockpit only |
| Audit | `GET /ax/command/control/events` | append-only owner decisions and execution events |

A failed sub-read renders `unavailable`; it never clears the section or implies health. The footer of
this card group shows the payload's `generatedAt` so stale data is visible as stale.

Cancel from the inspector goes through `POST /ax/command/control/cancel/:id` (owner device). A fenced
task owned by a live worker answers `409 task_owned_by_worker`, which the page renders as a refusal.

## What the owner should do with it

1. Read AX Core and Nexus first: if either is unknown or degraded, nothing else is trustworthy.
2. Read Operating status next: live staging health is separate from local test results, and DropPilot
   actual orders are separate from bookkeeping-spread research candidates.
3. Check the scheduler and recovery rows for staleness before expecting queued work to move.
4. Clear pending approvals oldest-first; an expired approval is not an approval.
5. Use pause for planned stops and emergency stop only when execution must not continue.
6. After an emergency stop, inspect the recovery row and the audit tail before resetting.

## Home: AX presence and readiness (Mission 057)

Home is the first tab and the owner's default landing screen. It reads four real endpoints:

| Element | Source | Truthfulness rule |
|---|---|---|
| AX face | `GET /ax/command/control/avatar` | The avatar state machine maps the authenticated report to `idle`/`thinking`/`degraded`/`offline`. No heartbeat or an unreadable control plane renders grey **offline** with the factual reason; it never animates as if connected |
| Readiness | `GET /ax/command/readiness` | One row per check (`ok`/`degraded`/`unavailable`/`unknown`) plus the blocker list. A 503 renders "Readiness unavailable" |
| Execution | `GET /ax/command/cockpit` | Control state, queue/running, failed, blocked, approvals, scheduler; missing values read `unknown` |
| Needs attention | `GET /ax/command/control/exceptions` | The three most important deduplicated exceptions, or a statement that the feed is unavailable |

The face is a projection of those facts. It is not a claim of emotion or intelligence, and the page
says so above the canvas. The canvas is capped at DPR 2, pauses its decorative motion under
`prefers-reduced-motion`, and pulls no external asset or CDN.

## Test: owner acceptance mode (Mission 057)

Test runs safe scenarios against the real backend from the phone:

1. `GET /ax/command/acceptance` lists the mounted scenarios, their risk label and recent runs.
2. Each **Run** button calls `POST /ax/command/acceptance/run` with the **owner device** credential,
   then renders the returned per-check results and the observed server state, and re-reads the list.
3. **Reset sandbox** calls `POST /ax/command/acceptance/reset`. It cancels only cancellable
   sandbox-tagged work, never a task a worker currently owns, and never deletes audit history. The
   server's `removed` counts are what the page reports.

Scenarios create tasks tagged as sandbox fixtures. They do not publish, contact anyone, spend money,
change external accounts or touch production. A scenario that cannot be mounted answers 503 and the
tab says so; nothing is simulated to look green.
