# Staging deployment and operational readiness

Everything here targets **habitat-staging-e3ie only**. Production
(`habitat-1-szzd`, `srv-daq1c6t9fdbs73ehd41g`) is never named in any command below except as a value to
compare against.

## 0. Facts verified right now (2026-12-05)

| Item | Value | How verified |
|---|---|---|
| Staging service | `habitat-staging-e3ie`, `srv-dc2gddek1f9s73fu1gi0` | Render API |
| Branch | `staging/integration` | Render API |
| Auto-deploy | **off** (`autoDeploy: "no"`) | Render API |
| Plan | free, 512 MB, 0.1 CPU, oregon, Docker | Render API |
| Deploy trigger | refused: key lacks `deploys.run` | Render API |
| Origin branch tip | `c284fa4` (contains `cc23b11`) | `git ls-remote` |
| Staging serving | `a3a49e4`, started 2026-12-05T00:16:45Z | `/health` |
| `/ax/v1/cockpit` on staging | **404** (route not deployed) | curl |
| `/ax/v1/status` on staging | **401** (gateway auth working) | curl |
| Production commit | `0d5eb6e4`, `/ax/v1/vision` 404 | `/health`, curl |

Deploy the **tip `c284fa4`**, not `cc23b11`: the tip only adds the status document, and deploying the
branch tip is what Render's "Deploy latest commit" selects. `cc23b11` is contained in it.

## 1. Deploy — phone steps (only the owner can do this)

1. Open https://dashboard.render.com/web/srv-dc2gddek1f9s73fu1gi0
2. Confirm the title says **habitat-staging-e3ie** and the branch says **staging/integration**.
   If it says `habitat-1-szzd`, stop — that is production.
3. Top right → **Manual Deploy** → **Deploy latest commit**.
4. Open **Logs**. A line `AX_COCKPIT_SCHEMA_MISSING {"migration":"0021_ax_cockpit", ...}` is expected
   until step 2 is done; the service still starts and serves with the cockpit disabled.
5. Wait for status **Live**, then open `https://habitat-staging-e3ie.onrender.com/health` and confirm
   `commit` starts with **c284fa4**. A 200 with the old commit means the deploy did not take.

Expected deploy time: 2–4 minutes (Docker build + npm install). The free instance sleeps after ~15
minutes idle; the first request afterwards takes 30–60 s.

## 2. Apply migrations 0020 + 0021 — guarded, staging D1 only

Both are additive `IF NOT EXISTS` SQL. They are safe to apply **before** the deploy, and applying them
first removes the window where the new routes answer 503.

### Option A — laptop, one guarded command (preferred)

```bash
export CLOUDFLARE_ACCOUNT_ID=...            # 32 hex chars
export HABITAT_D1_API_TOKEN=...             # never printed by the script
export STAGING_D1_DATABASE_ID=...           # habitat-nonprod UUID
export PRODUCTION_D1_DATABASE_ID=...        # the guard value; must differ
node scripts/staging-migrate.mjs
```

The script refuses before any request unless both UUIDs are valid and different, takes a D1 Time Travel
bookmark first, refuses to write without one, applies every migration from `0010` to the latest
(including `0020` and `0021`), then verifies every expected table and index. Success looks like:

```json
{ "ok": true, "applied": ["...","0020_ax_browser.sql","0021_ax_cockpit.sql"],
  "missingTables": [], "missingIndexes": [],
  "backup": { "bookmark": "…", "restore": "POST /accounts/{account_id}/d1/database/{database_id}/time_travel/restore?bookmark=<bookmark>" } }
```

Store the bookmark somewhere private until verification passes. To undo: Time Travel restore to that
bookmark (data written after it is lost; these tables hold no production data).

### Option B — phone, Cloudflare D1 console

1. Cloudflare dashboard → **Workers & Pages → D1** → select the **staging / nonprod** database
   (its name contains `nonprod` or `staging`; do not select a production name).
2. **Console** tab → paste the full contents of `migrations/0020_ax_browser.sql` → **Run**.
3. Repeat with `migrations/0021_ax_cockpit.sql`.
4. Verify:

```sql
SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'habitat_ax_%' ORDER BY name;
```

Expect, among the existing tables: `habitat_ax_browser_sessions`, `habitat_ax_browser_actions`,
`habitat_ax_browser_captures`, `habitat_ax_consults`, `habitat_ax_work_sessions`,
`habitat_ax_session_checkpoints`, `habitat_ax_session_decisions`, `habitat_ax_session_facts`,
`habitat_ax_supervisor_incidents`, `habitat_ax_control_flags`.

Do not assume either migration is applied until you see those rows. The route-level symptom is
`503 cockpit_not_configured` / `browser_storage_unavailable` from an authenticated call.

## 3. Verify — unauthenticated first

`401` here is a **pass**: it proves the route exists and the auth gate refuses anonymously.
`404` means the deploy did not take. `502/500` is a real failure.

```bash
B=https://habitat-staging-e3ie.onrender.com
for p in /health /system/status /ax/v1/status /ax/v1/vision /ax/v1/cockpit \
         /ax/v1/browser /ax/v1/session /ax/v1/supervisor; do
  printf '%-24s %s\n' "$p" "$(curl -s -o /dev/null -w '%{http_code}' "$B$p")"
done
```

Expected:

| Path | Expected | Meaning |
|---|---|---|
| `/health` | 200 + `commit: c284fa4…` | deployed |
| `/system/status` | 200 | public status report |
| `/ax/v1/status` | 401 | gateway enabled, token required |
| `/ax/v1/vision` | 401 | Shared Vision deployed |
| `/ax/v1/cockpit` | 401 | cockpit routes deployed (was 404) |
| `/ax/v1/browser` | 401 | browser routes deployed (was 404) |
| `/ax/v1/session` | 401 | session routes deployed |
| `/ax/v1/supervisor` | 401 | supervision routes deployed |

## 4. Verify — authenticated, with scopes

Mint tokens where the D1 binding lives (never in chat, never in a commit):

```bash
node scripts/ax-gateway-client.mjs create --label "owner cockpit" \
  --scopes status:read,vision:read,cockpit:read,cockpit:write,cockpit:operate,browser:read,browser:operate
```

```bash
export AX_TOKEN='…'   # type it, do not echo it
B=https://habitat-staging-e3ie.onrender.com
H=(-H "Authorization: Bearer $AX_TOKEN")
N=(-H "x-ax-nonce: $(openssl rand -hex 16)" -H "x-ax-timestamp: $(date +%s000)" -H 'content-type: application/json')
```

| Check | Command | Expected |
|---|---|---|
| cockpit summary | `curl -s "${H[@]}" $B/ax/v1/cockpit \| jq '.cockpit.ai,.cockpit.supervision'` | provider unconfigured, supervision present |
| create session | `curl -s "${H[@]}" "${N[@]}" -d '{"title":"staging smoke"}' $B/ax/v1/session` | 200 + `session.id` |
| checkpoint | `curl -s "${H[@]}" "${N[@]}" -d '{"sessionId":"<id>","actor":"owner","summary":"first"}' $B/ax/v1/session/checkpoints` | 201, `sequence: 1` |
| read context | `curl -s "${H[@]}" "$B/ax/v1/session?sessionId=<id>"` | `context.summary` = "first" |
| history append-only | `curl -s "${H[@]}" "$B/ax/v1/session/history?sessionId=<id>"` | checkpoints + decisions + facts |
| supervisor scan | `curl -s "${H[@]}" "${N[@]}" -d '{}' $B/ax/v1/supervisor/scan` | 200 + `scanned:true` |
| emergency stop | `curl -s "${H[@]}" "${N[@]}" -d '{"reason":"smoke"}' $B/ax/v1/supervisor/stop` | 200 `stopped:true` |
| stop blocks work | repeat the scan | `stopped:true,"scanned":false` |
| resume | `-d '{"stopped":false}'` | 200 `stopped:false` |
| consult unconfigured | `-d '{"kind":"analysis","prompt":"ping","origin":"owner"}' $B/ax/v1/consult` | 503 `consult_provider_unconfigured`, **no charge** |
| browser disabled | `curl "${H[@]}" $B/ax/v1/browser` | 503 while `HABITAT_AX_BROWSER_ENABLED` is unset |
| wrong scope | call `/ax/v1/supervisor/scan` with a `vision:read`-only token | 403 `gateway_scope_required` |
| nonce replay | send the **same** nonce+body twice | second is 409 `gateway_nonce_replayed` |
| audit | `curl "${H[@]}" "$B/ax/v1/audit?limit=10"` | the calls above, with outcomes |
| OpenAPI | `curl -s $B/ax/v1/openapi.json \| jq '.paths \| length'` | 62 |

Capture the actual output of this table; it is the only evidence that counts as live verified.

## 5. Does Habitat actually run in the background?

Audit result: **the durable machinery exists; nothing currently triggers it automatically on staging.**

| Piece | Where | State |
|---|---|---|
| Durable tick store + lease | `migrations/0005…`, `ax-scheduler.mjs`, `ax-scheduler-repository.mjs` | implemented; one owner per tick via lease |
| Tick endpoint | `POST /ax/command/scheduler/tick` (scheduler token or Ax credential), `GET …/status` | mounted when D1 is configured |
| Tick contents | recovery scan, stuck objectives, expired approvals, improvement, autonomy pass | bounded, read-mostly |
| Retries / history | tick report persisted; findings recorded | implemented |
| Emergency stop | `habitat_ax_control_flags` (`cockpit`) — stops new consults and supervision scans | implemented |
| In-process timers | heartbeat loop (`AX_HEARTBEAT_INTERVAL_MS`), MCP dispatch loop | only when those flags are on; die when the instance sleeps |
| NEXUS queue + worker | `0018`/`0019` leases, `ax-workforce-v1.mjs` | implemented, **disabled** |
| GitHub schedule | `nexus-free-d1-scheduler.yml`, `*/5`, gate `NEXUS_SCHEDULER_ENABLED` | present, **off**; schedules run from the default branch, and it also executes a NEXUS tick against configured D1 secrets |
| Render free | 512 MB, 0.1 CPU | sleeps after ~15 min idle |

So: **there is a persistent scheduler and a durable worker layer — but there is no 24/7 trigger, and on
the free plan the process is not alive between requests.** A supervisor scan endpoint is not a
scheduled supervisor; a tick is not automatic unless something calls it.

What *does* survive a restart: every D1 row — consults, sessions, checkpoints, decisions, facts,
incidents, control flags, scheduler ticks, leases, queue entries. What does not: an open Chromium
session, in-flight `fetch` calls, and any in-process timer.

## 6. Smallest zero-cost paths to automatic operation (owner decision)

| Option | Cost | Honest behaviour |
|---|---|---|
| GitHub Actions cron on the **default branch**, gated by a repository variable, calling the staging tick | $0 (public repo; private: watch the 2000 min/month) | wakes the sleeping service every N minutes; cold start 30–60 s; GitHub cron can be delayed; not real 24/7 |
| Render paid always-on instance | ≥ $7/month | first true always-on; needs owner approval |
| Cloudflare Worker cron calling the staging tick | $0 on the free Worker tier | needs a new Worker + a stored token; another moving part |

None is enabled here. The GitHub option requires a change on the default branch, which this build
deliberately did not make while staging itself is unverified; and the existing NEXUS workflow also runs
a NEXUS tick against its D1 secrets, so repointing it at staging is not safe without review.

## 7. What the S26 Ultra can do

- Open `https://habitat-staging-e3ie.onrender.com/control`, paste a scoped token into the session-only
  field, and use **Cockpit**, **Browser**, **Approvals**, **Device**, **Security**.
- Use the paired bridge for heartbeat and owner-authorized screenshots; screen sharing and accessibility
  control are **not** implemented.
- 401 on a panel means the token is missing or lacks that scope, not that the panel is broken.

## 8. Cost and production

$0. No plan change, no provider key, no push/SMS provider, no purchase. Production was only read
(`/health`, `/ax/v1/vision` → 404) and has no deployment path from this work.
