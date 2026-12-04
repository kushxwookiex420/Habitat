# Ax Browser (staging, Phase 0 + Phase 1)

An independent, server-side browser for Ax: its own Chromium sessions, behind the existing Ax gateway,
with observations projected through Shared Vision. **The capability is off by default and is not enabled
on staging.** A real Playwright/Chromium session has been run locally against a real site; no session has
been run on the staging host, because the staging plan cannot hold Chromium in memory (measurements below).

Missions and workforce remain disabled. Nothing was purchased. Production was not touched.

## What exists

| File | Role |
| --- | --- |
| `ax-browser.mjs` | capability module: session policy, domain/SSRF guard, action classification, approval parking, redaction, audit rows, Shared Vision projection. No auth, no scheduler, no command parsing. |
| `ax-playwright-adapter.mjs` | the only Playwright import, loaded lazily. One browser, one isolated context and one page per session. Records console errors and failed requests. |
| `d1-ax-browser-repository.mjs` | D1 storage for sessions, actions and bounded captures (1.5 MB cap, same pattern as phone screenshots). |
| `migrations/0020_ax_browser.sql` | three tables and five indexes. |
| `ax-gateway.mjs` | scopes `browser:read`, `browser:operate`, `browser:action`; ten browser routes plus `GET /ax/v1/vision/browser`. |
| `shared-vision.mjs` | `browser` provider: sessions, captures, history, and a `browser` block in the summary. |
| `control-center.mjs` | a twelfth tab, **Browser**: enabled/engine state, open sessions, last screenshot, navigation history, Stop session. |
| `tests/ax-browser.test.mjs` | 12 tests: policy, redaction, parking/approval, replay, session cap, gateway auth/scope/PNG bytes, 503 without the capability, Shared Vision projection. |
| `scripts/browser-live-check.mjs` | real Chromium run: navigation, reading, refusals, parked purchase, screenshot retrieval, Shared Vision projection, audit, close. |

## Routes

| Method | Path | Scope |
| --- | --- | --- |
| GET | `/ax/v1/browser` | `browser:read` |
| GET | `/ax/v1/browser/history` | `browser:read` |
| GET | `/ax/v1/browser/sessions/{id}` | `browser:read` |
| GET | `/ax/v1/browser/captures/{id}/screenshot` | `browser:read` |
| GET | `/ax/v1/vision/browser` | `vision:read` |
| POST | `/ax/v1/browser/sessions` | `browser:operate` |
| POST | `/ax/v1/browser/sessions/{id}/navigate` | `browser:operate` |
| POST | `/ax/v1/browser/sessions/{id}/act` | `browser:operate` |
| POST | `/ax/v1/browser/sessions/{id}/capture` | `browser:operate` |
| POST | `/ax/v1/browser/sessions/{id}/close` | `browser:operate` |
| POST | `/ax/v1/browser/actions/{id}/approve` | `browser:action` + owner attestation |

POSTs use the gateway's existing `x-ax-nonce` and `x-ax-timestamp` requirements. Every action is an audit
row; every request is audited by the gateway.

## Security properties

- **Read-only by default.** `navigate`, `scroll`, `read`, `click`, non-sensitive `type`, `snapshot` and
  `screenshot` run directly. `submit`, `send`, `purchase`, `publish`, `login`, `accept`, `delete` and typing
  into password/card/account fields are **parked**: the module records `pending_approval` with a statement
  (`browser.action v1 id=… kind=… target=…`) and executes nothing. Approval requires a signed owner
  attestation over that exact statement, single use; a replay returns `browser_approval_not_pending`.
- **Domain allowlist and SSRF guard.** Matched at navigation; non-allowlisted hosts are refused before the
  adapter is called and the refusal is audited. IP literals, `localhost`, `.local`, `.internal` and
  private/link-local/metadata ranges (`127/8`, `10/8`, `172.16/12`, `192.168/16`, `169.254/16`) are blocked,
  as are non-HTTP schemes and URLs carrying credentials.
- **No cookies or credentials anywhere.** Observations strip `cookie`, `set-cookie`, `authorization`,
  `proxy-authorization`, `x-api-key`, worker and owner-device headers, and every string passes the Shared
  Vision redaction (`axg_…`, `Bearer …`, JWT, `sk-…`, GitHub tokens, long hex). No endpoint returns a cookie
  jar.
- **Isolation.** One context per session, one page, `serviceWorkers: "block"`; the session cap is 1 by
  default so two clients cannot share state.
- **Encryption.** No profile or cookie blob is persisted by this phase, so nothing needs encrypting yet.
  When persistent profiles arrive they reuse `ax-secret-box.mjs` (AES-256-GCM, keyring, AAD bound to the
  session id) — not a new encryption mechanism.
- **Fail closed.** Flag off, no storage, or no engine ⇒ `503` (`browser_disabled`, `browser_storage_unavailable`,
  `browser_engine_unavailable`). It never degrades to something weaker.

## Configuration

| Variable | Default | Effect |
| --- | --- | --- |
| `HABITAT_AX_BROWSER_ENABLED` | unset | The only switch. Off ⇒ every browser route 503 and no Chromium is spawned. |
| `HABITAT_BROWSER_DOMAIN_ALLOWLIST` | `example.com, www.example.com, iana.org, www.iana.org` | Comma-separated hosts; a session can narrow it, never widen it. |
| `HABITAT_BROWSER_MAX_SESSIONS` | `1` | Concurrent open sessions. |

`playwright` is a **devDependency**: the production image stays lean and cannot start Chromium by accident.

## Verification actually performed (local process, real network)

`HABITAT_AX_BROWSER_ENABLED=true node scripts/browser-live-check.mjs` — **13/13**, real Chromium
(`playwright 1.65.2`, Chrome for Testing 159.0.8154.6), target `https://example.com/`:

- session opened; HTTPS navigation returned `title: Example Domain`, HTTP 200, rendered text;
- reading the page needed no approval;
- `https://intranet.invalid/admin` refused (`browser_domain_not_allowed`);
- `http://169.254.169.254/latest/meta-data` refused (`browser_target_blocked`);
- a `purchase` action was parked with an attestation statement and **nothing executed**;
- a full-page PNG was captured, stored and read back (PNG magic bytes verified);
- Shared Vision showed one session and one capture, `readOnly: true`, and no credential or cookie string;
- history contained the allowed, refused and `pending_approval` rows;
- the session closed and released Chromium.

Timings and memory on this VM (8 GB, shared CPU): launch-to-ready ≈ **1.2 s**, navigate ≈ 0.3 s,
screenshot ≈ 0.3 s, whole check ≈ **1.1 s** wall. Main process: **122 MB RSS**, ~570 ms user CPU.
Chromium children measured from `/proc`:

| Configuration | Chromium RSS | Processes |
| --- | --- | --- |
| Desktop 1280×900, full page | **546–565 MB** | 9 |
| Mobile 390×844, images blocked, `--single-process` | **273 MB** | 4 |

`npm test` 1437 pass / 0 fail (including the 12 new browser tests and the migration check for 0020);
`npm run check` pass; OpenAPI regenerated and the committed-schema equality test passes.

## Why it is not enabled on staging (Phase 1 blocked at $0)

The staging service is a Render **free** web service: **512 MB RAM, 0.1 CPU**, no persistent disk, and it
**spins down after 15 minutes** without traffic.

1. A desktop page needs ~550 MB for Chromium alone, plus ~120 MB for Node ⇒ it would be OOM-killed on
   512 MB. Even the lean mobile configuration (273 MB + 122 MB ≈ 395 MB) leaves ~100 MB of headroom on a
   host that also runs Express, the D1 client, the device bridge and the gateway.
2. 0.1 CPU makes a real page load and screenshot take seconds, and a full-page capture longer.
3. Spin-down plus no disk means **no persistent session and no background task** on the free plan — the
   honest description of a free-tier run is "a short-lived session created on demand", not a persistent one.

Enabling it on staging therefore needs, at minimum: `playwright` moved from devDependencies to
dependencies, Chromium plus its system libraries added to the Dockerfile (`npx playwright install --with-deps
chromium`, roughly +900 MB image), `HABITAT_AX_BROWSER_ENABLED=true`, and an instance with **≥1 GB RAM**
(Render Starter `1c-2g`, $25/month, or a $7 worker for background work). Those are paid-plan changes, so
they are **not** applied and need explicit approval.

The gateway flag on staging is still set by the owner (env writes are refused to this account), so even the
Dockerfile change could not be activated by this session.

## Running it locally

```bash
npm install                      # playwright is a devDependency
npx playwright install chromium   # ~126 MB
# on a machine without root, Chromium's system libraries can be extracted into a prefix and pointed at
# with LD_LIBRARY_PATH (that is how the local verification above was run)
HABITAT_AX_BROWSER_ENABLED=true node scripts/browser-live-check.mjs
```

On the staging host itself, `npx playwright install --with-deps chromium` is the correct (root) install.

## Limits

- No persistent profile and no background task in this phase; both need the paid worker described above.
- One page per session, one session by default.
- Captures are bounded to 1.5 MB and stored in D1; retention cleanup (`purgeCaptures`) is implemented but
  not scheduled yet.
- The control-center Browser tab was syntax-checked and unit-covered indirectly, but this session had no
  browser to click through it — it is **not** visually verified.
- Nothing here claims Ax "has a working browser" on staging. The demonstrated session is local, and that is
  the only claim made.
