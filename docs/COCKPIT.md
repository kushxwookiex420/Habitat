# Ax cockpit: one operating architecture

Habitat is the operating center. Ax is the coordinator. Nexus is the executor. ChatGPT is an external
reasoning layer reached through the gateway — never by waking the owner's signed-in conversation, never
with browser cookies.

Everything below is additive to the existing gateway, Shared Vision, approval and device bridge code.
No second command engine, mission engine or gateway exists.

| Layer | Module | Existing code reused |
|---|---|---|
| AI consultation (provider-neutral) | `ax-consult.mjs` | gateway auth, scopes, audit, D1 query pattern |
| Durable working session | `ax-work-session.mjs` | D1 query pattern, gateway routes |
| Storage | `ax-cockpit-repository.mjs` | same injectable `query` pattern as the browser/gateway repositories |
| Supervision | `ax-supervisor.mjs` | Shared Vision health, system status, browser status, existing notifications seam |
| Browser | `ax-browser.mjs` + `ax-playwright-adapter.mjs` | gateway, approvals, Shared Vision |
| Phone | existing device bridge | heartbeat, pairing, device commands |
| UI | `control-center.mjs` → **Cockpit** and **Browser** tabs | existing panel, token and nonce handling |

## Endpoints (all behind the existing gateway)

`cockpit:read` — `GET /ax/v1/cockpit`, `/ax/v1/consults`, `/ax/v1/consults/:id`,
`/ax/v1/session?sessionId=`, `/ax/v1/session/history`, `/ax/v1/supervisor`,
`/ax/v1/supervisor/incidents`.

`cockpit:write` — `POST /ax/v1/consult`, `/ax/v1/session`, `/ax/v1/session/checkpoints`,
`/ax/v1/session/decisions`, `/ax/v1/session/facts`.

`cockpit:operate` — `POST /ax/v1/supervisor/scan`, `/ax/v1/supervisor/stop`.

Every POST still needs `x-ax-nonce` and `x-ax-timestamp`; every call is audited and rate-limited by the
existing gateway. Nothing here approves, purchases, publishes or sends.

## Two credentials, two surfaces

The cockpit page holds two credentials and never sends one to the other's surface.

| Surface | Credential | What it reads |
|---|---|---|
| `/ax/command/*` | Ax command token (`HABITAT_AX_COMMAND_TOKEN`) | readiness, avatar, acceptance, execution control, and the composed cockpit at `GET /ax/command/cockpit` |
| `/ax/v1/*` | Ax gateway client token `axg_<client>_<secret>`, with a scope per route | consultations, supervision, durable sessions and Ax Browser |

The gateway resolves its tokens against `habitat_ax_gateway_clients`; it has never accepted the command
token, so presenting one there can only produce `gateway_token_invalid` (401). The Cockpit tab therefore
reads its overview through `/ax/command/cockpit` and asks for a gateway token, in a separate session
slot, only for the gateway cards. Mint read-scoped tokens with `scripts/ax-gateway-client.mjs`.

## Consultation guarantees

- **Asynchronous.** `POST /ax/v1/consult` returns 202 with an id; the provider is called in the
  background; `GET /ax/v1/consults/:id` returns `queued | running | completed | failed | unconfigured`.
- **Fail closed.** With no provider, the submission is refused with 503, recorded as `unconfigured`,
  and **nothing is charged**. `HABITAT_AI_PROVIDER=openai` plus `OPENAI_API_KEY` and
  `HABITAT_AI_MODEL` is required to change that. Default output cap 1,200 tokens, per-call timeout,
  bounded retries (default 2), stored text capped at 20,000 characters.
- **Loop guard.** Origins are `ax | nexus | chatgpt | supervisor | owner`; `depth` must stay below
  `maxDepth` (2). A consultation at the limit is refused with 409, so AI-to-AI recursion stops.
- **Emergency stop.** While the stop flag is set, `POST /consult` returns 423 and scans refuse. The stop
  does **not** kill the process or existing Chromium sessions; it stops new automated work.
- **No impersonation.** The OpenAI adapter is a plain API call with the owner's key. There is no path
  that borrows a ChatGPT web session, cookie or account token.

## Durable session guarantees

- `habitat_ax_session_checkpoints`, `..._decisions`, `..._facts` are **append-only**. A correction is a
  new row; `supersedes` links it to the earlier decision. Nothing silently overwrites an earlier
  decision or fact.
- Verified facts require a `source`; otherwise the statement is stored as an explicit assumption.
- Every row carries the actor (`owner`, `ax`, `nexus`, `chatgpt`, `supervisor`, `system`, optionally
  `:label`).
- `GET /ax/v1/session` returns the latest context: summary, priorities, active tasks, blockers,
  pending approvals, verified facts, assumptions, decisions, recent communications and last sync.
- `POST /session/checkpoints` with `kind: "automatic"` is rate-limited by `autoCheckpoint` (15 minutes
  by default); a manual checkpoint always lands. A completed consultation that carries a `sessionId`
  writes one automatic checkpoint through the server hook.
- **This does not inject messages into a native ChatGPT conversation.** It gives a returning ChatGPT
  Action or API assistant durable context to read.

## Supervision guarantees

- One scan = `collectSignals()` → `evaluateSignals()` → dedupe by stable fingerprint → escalate →
  auto-resolve what recovered. Repeated problems increment `occurrences` instead of filing a second
  incident or sending a second notification.
- Incidents live in `habitat_ax_supervisor_incidents` (the older `habitat_ax_incidents` table belongs to
  recovery and is not reused or altered).
- Signals are only those this process can actually observe: staging health through Shared Vision, the
  browser status, and whatever the system status report exposes. Phone heartbeat, API failure counts
  and business-pipeline state are wired as optional fields; when a collector is absent the finding is
  not invented. That is why `collectSupervisorSignals` currently reports phone as `everSeen: false`.
- No timer and no paid call is created by a scan. An operator or Ax triggers it, or an existing
  scheduler tick can call the service. **Habitat does the watching; ChatGPT does not run continuously.**
- Emergency stop is a durable control flag in `habitat_ax_control_flags`.

## Notifications

The supervisor emits structured events (`incident_opened`, `incident_escalated`,
`incident_resolved`) with `info | warning | critical` severity to an injected notifier. In this build
the notifier is intentionally **not wired to a paid channel**: the existing notification store already
serves the Control Center, and Android push requires an FCM project the owner must create (free tier,
but credentials and a Google account). SMS is not activated and no external recipient is contacted.
Mapping used: INFO = completed task/deploy/research; WARNING = staging offline, failed job, browser
session error, stale phone; CRITICAL = security incident, unauthorized access, deployment failure,
important approval.

## Phone bridge (existing, not extended here)

Already present and unchanged: pairing, heartbeat, device state/capabilities, owner-authorized device
commands and screenshots through the existing bridge. **Not built:** a screen-sharing session,
accessibility-service interaction, or any silent capture. Those require a new Android service, an
explicit foreground indicator and per-session owner consent; the S26 Ultra cannot be claimed as
remotely controllable by this code.

## Hosting: what Chromium actually needs

Measured on this VM against the real build (not estimates):

| Profile | RSS | Processes |
|---|---|---|
| Node capability process | 122–124 MB | 1 |
| Chromium, desktop 1280×900 | 546–565 MB | 9 |
| Chromium, lean mobile 390×844, images blocked, `--single-process` | 273 MB | 4 |
| **Minimum viable host, lean profile** | **≈ 512 MB total, no headroom** | — |
| **Safe minimum** | **1 GB RAM, ≥ 0.5 CPU** | — |

The staging service is Render **free**: 512 MB / 0.1 CPU, spins down after 15 minutes, no disk. A lean
session fits only by consuming nearly the whole instance, and cold starts plus 0.1 CPU make it
unreliable. Desktop needs ~550 MB for Chromium alone and cannot run there.

Therefore: **no paid host is recommended yet.** The requirement is ≥ 1 GB RAM, ≥ 0.5 CPU and room for a
~900 MB image (`npx playwright install --with-deps chromium`). Candidate plans must be re-verified at
purchase time for RAM/CPU/price; a plan below 1 GB must be rejected regardless of price. Nothing has
been purchased.

## Enabling later (owner actions)

1. Merge this branch (browser flag still off) — no behavior change.
2. Apply migration `0020` and `0021` to the **staging** D1 database with the existing guarded script.
3. Move `playwright` from devDependencies to dependencies and add the Chromium install to the
   staging Dockerfile.
4. Set `HABITAT_AX_BROWSER_ENABLED=true` and deploy on a host with ≥ 1 GB RAM.
5. Mint scoped tokens (`browser:read`, `browser:operate`, `cockpit:read`, …) with
   `scripts/ax-gateway-client.mjs`; never paste a token into chat or a repository file.
6. For AI consultation, set `HABITAT_AI_PROVIDER=openai`, `OPENAI_API_KEY`, `HABITAT_AI_MODEL` only
   after approving API spend. Until then every consultation is refused at $0.

## Status vocabulary

LOCAL ONLY → PUSHED → MERGED → DEPLOYED → LIVE VERIFIED → OPERATIONAL. This document only claims what
`docs/COCKPIT_STATUS.md` records, and that file distinguishes each step per capability.
