# Cockpit audit for the Android phone owner — Mission 073 Milestone F

Read-only audit of the owner cockpit on `staging/integration` `6d5d969a`. No code was changed outside
this document. Every claim below cites the file and line that produces the value or the element.

Sources read: `control-center.mjs` (the page: markup, CSS, fetch and render), `ax-cockpit.mjs` (payload
composition), `device-command-bridge.mjs` (the production composition and inputs),
`ax-control-routes.mjs` (cockpit and control routes), `system-status.mjs`,
`ax-supervisor-service.mjs`, `ax-subsystem-health.mjs`, `recovery-status.mjs`, `docs/COCKPIT_GUIDE.md`.

Two things to state up front:

- The cockpit is composed from `GET /ax/command/cockpit` (`ax-control-routes.mjs:384`) by
  `buildCockpitPayload` (`ax-cockpit.mjs:102`), and the page's Home/Cockpit tabs read that payload.
  Other tabs read their own endpoints (tasks, approvals, objectives, recovery, presence).
- "Mission" is used in three different records in this code base. The Mission-engine mission
  (`habitat_ax_missions`, `msn_…`), the Ax objective/run (`/ax/command/objectives`, `run_…`) and the
  command task (`cmd_…`). The cockpit shows the second and third. The first is not visible (gap 2).

## Matrix: what the owner can see on the phone

| # | Owner need | State | Payload field / source | Producing code |
|---|---|---|---|---|
| 1 | Overall health, with the reason when not ok | **PARTIAL** | `core.backend`, `controls.state`, `scheduler.state`, `autonomy.overall`, `autonomy.blockers[].reason`; per-subsystem detail on the Health tab | `ax-cockpit.mjs:131-146`; Home rows `control-center.mjs:1093-1117`; blockers `:1127-1134`; Health cards `:924-960` |
| 2 | Active missions and per-task progress | **PARTIAL** | `objectives` list + `objective.tasks[].status` on the objective detail; Mission-engine missions (`/ax/missions`) have no list route | Missions tab `control-center.mjs:687-731`; objective detail `:629-683`; routes `command-routes.mjs:525` (single mission only) |
| 3 | Worker that owns the current task | **PARTIAL** | `task.claimedBy` in the Tasks list and the Control task inspector; no per-mission assignment view | `control-center.mjs:513`, `:1334`; inspector lease/fence `:1335-1337` |
| 4 | Last successful independent verification (when, task, digest, evidence count) | **PARTIAL** | `autonomy.subsystems[].verification.evidenceDigest` and `.verifierId` are in the payload but never rendered; `objective.verification.checkedAt` is rendered for Ax objectives only | payload `ax-cockpit.mjs:66-68`; render `control-center.mjs:651`, `:667`; not rendered in Home |
| 5 | Pending approvals, and for which mission | **PARTIAL** | `approvals.pending[]` (`id`, `title`, `adapter`, `riskClass`, `createdAt`) and the count; task approvals list and network approvals list on their tabs; mission authorization gates not shown | payload `device-command-bridge.mjs:462-473`, `ax-cockpit.mjs:135`; count `control-center.mjs:1112`; tabs `:525-548`; network `:1255`, `:1440` |
| 6 | Failed or stalled work with the reason | **PARTIAL** | `task.error` per task, queue `stale`, `exceptions[]` with reasons; mission-task failures are not visible | `control-center.mjs:515`, `:1347`; exceptions card `:1444-1448`; Home attention `:1537-1540` |
| 7 | Recovery status: last recovery, interrupted work, leases | **PARTIAL (and one wrong value)** | Payload carries `recovery` straight from `components.recovery`, but production supplies `{ok, latestRun}` while the UI reads `recovery.state` and `recovery.lastSuccessfulRunAt`, so both render `unknown`/`never`; the Control tab uses the correct endpoint | payload passthrough `ax-cockpit.mjs:134`; production input `device-command-bridge.mjs:452`; render `control-center.mjs:1113-1114`; correct read `:1256`, `:1266`; `buildRecoveryStatus` `recovery-status.mjs:112-141` |
| 8 | Latest deliverables | **MISSING** | No `deliverables`/`artifacts` field in the payload and no route or tab; the artifacts store exists in code but migration 0032 is not applied on staging | payload `ax-cockpit.mjs:130-165`; route list `ax-control-routes.mjs:100-390` |
| 9 | Emergency pause and stop, reachable and confirming effect | **PRESENT** | Control tab: Pause, Resume, Emergency stop (owner device), Reset, Scheduler on/off; each action awaits the server, then re-reads and shows the confirmed state | buttons `control-center.mjs:1299-1303`; confirmation `:1291-1298`; routes `ax-control-routes.mjs:151` (pause), `:172` (stop), `:181` (reset), owner middleware `:117-118`, cockpit `:384` |

## Phone layout at 360 px

The page is mobile-first and no element forces horizontal scrolling:

- `viewport-fit=cover` and a single column: `control-center.mjs:120`.
- `main{padding:0 16px;max-width:760px}`, values wrap with `overflow-wrap:anywhere` in `.row .v`:
  `control-center.mjs:34`, `:39-42`.
- `.actions` wraps (`:61`); tap targets are 52 px minimum in the nav (`:72`), buttons use `.btn`.
- The bottom nav has **16 tabs** (`:133-135`) in `grid-template-columns:repeat(auto-fit,minmax(56px,1fr))`
  (`:71`). At 360 px that is about 6 per row, so the nav takes **three rows** (about 170 px). The body
  reserves 196 px (`:24`), so nothing is hidden, but the usable height for content drops by a fifth.
- Nothing in the CSS is desktop-only. The widest fixed element is the avatar canvas (`max-width:420px`,
  `:83`), which is decorative text-free.

## Top 5 gaps, by owner impact

### 1. Recovery row shows `unknown`/`never` even when recovery ran — a false negative

`device-command-bridge.mjs:452` writes `status.components.recovery = { ok: Boolean(run), latestRun }`.
`ax-cockpit.mjs:134` copies that object unchanged, and `control-center.mjs:1113-1114` reads
`recovery.state` and `recovery.lastSuccessfulRunAt`, which that shape does not have. The owner sees
"Recovery unknown · Last successful run never" on a healthy tick ledger.

Minimal change: in `device-command-bridge.mjs:452`, pass the raw input through
`buildRecoveryStatus({ ok: Boolean(run), run: run || null })`, the same function `/system/status` uses
(`system-status.mjs:365`). No UI change; the existing rows then show the real state and time.

### 2. Mission-engine missions are invisible

The Missions tab reads `/ax/command/objectives` (`control-center.mjs:698`), which is the Ax run record.
A Mission-engine mission (`msn_…`, the record that owns tasks, assignments, leases and verification)
has only a single-record route (`command-routes.mjs:525`), so the owner cannot list it, see its task
progress, or see who owns a task.

Minimal change: add `GET /ax/missions?limit=20` beside the existing route (the repository already has
`list`), add `missions` to `buildCockpitPayload` as a bounded copy (`id`, `status`, `tasks done/total`,
`currentTaskId`, `currentAssignmentId`, `currentAgentId`), and render one card on Home with one row per
mission. That also fills gap 3 for missions.

### 3. The last independent verification is not visible where it matters

The payload already carries `autonomy.subsystems[].verification.{verifierId, evidenceDigest}`
(`ax-cockpit.mjs:66-68`), but Home renders only blockers as `id · state · reason`
(`control-center.mjs:1127-1134`). The owner cannot answer "what was last verified, when, and by whom"
without the Missions detail tab, and never sees a digest on the phone.

Minimal change: in the blocker/autonomy card, when `subsystem.verification` is present, append a second
line: `verifier · digest (first 12 chars) · subsystem.verification.at` when available. Keep it text, no
new endpoint.

### 4. Latest deliverables have no surface

No `deliverables` field in the payload and no route or tab (`ax-cockpit.mjs:130-165`,
`ax-control-routes.mjs:100-390`). After Milestone E produces sites and reports, the owner cannot see
them from the phone.

Minimal change: add an optional `deliverables` input to `buildCockpitPayload` (bounded copy: `id`,
`kind`, `title`, `createdAt`, `sha256`, `url` if local) and a Home card that prints
"Deliverables: not mounted" when the input is null. Feed it from the artifacts store only when its
schema is present; until migration 0032 is applied on staging the card says not mounted, which is
truthful.

### 5. Exceptions are shown, but not in the tabs the owner lands on

`state.exceptions` is rendered in the Control tab (`control-center.mjs:1444-1448`) and in Home's
attention card (`:1537-1540`), yet the "Cockpit" overview only shows a count (`:1115`). On a phone the
Control tab is two taps away and its top is a long execution panel.

Minimal change: in the Cockpit overview, replace the count row with the first three exception lines
(`code · reason`, truncated) plus "… N more". No new fetch: the payload already carries up to 25.

## What the owner can do today, on the phone

1. Open Home: health chip, readiness, execution state, task counts, pending approval count, scheduler
   and autonomy summary. The face and chip are driven by the verified heartbeat, not decoration.
2. Cockpit tab: commit, generated time, backend, execution, scheduler, tasks, approvals, workloads,
   autonomy blockers with reasons.
3. Control tab: Pause, Resume, Emergency stop (owner device), Reset, scheduler on/off; each shows the
   server's confirmed state afterwards. Task inspector by `cmd_…` id shows worker, lease, fence,
   evidence and the error.
4. Tasks tab: every command task by status, with worker and error. Approvals tab: task and run approvals
   with approve/deny through the owner-authenticated routes.
5. Missions tab: Ax objectives with criteria, tasks, verification time, approval and checkpoints.
6. Recovery tab: durable incidents and reversible repairs; Health tab: build, database, providers.
7. Nothing on this page can deploy, migrate, publish, spend money or reach production; stop and reset
   need the paired device credential (`ax-control-routes.mjs:117-118`, `:172`).

## What I could not determine

- Whether the production composition actually passes `controls` to the cockpit in every deployment:
  `device-command-bridge.mjs:458` composes the payload only when the bridge is mounted with a control
  plane. When controls are absent, `ax-cockpit.mjs:142` renders `controls.state = null` → `unknown`,
  which is truthful but tells the owner nothing.
- Whether `autonomy.subsystems[].verification` is populated on staging today; it depends on the
  autonomy status model, which I did not execute.
- Real rendered pixels at 360 px: I read the CSS and markup only. I did not run the page in a browser,
  so the three-row nav conclusion comes from the grid rule and tab count, not from a screenshot.
