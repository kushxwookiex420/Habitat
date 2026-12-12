# Shared Vision (read-only)

Shared Vision lets ChatGPT/Ax inspect Habitat work without the owner uploading screenshots. It is not a
second engine: it adds one read-only scope (`vision:read`) and eight GET routes to the existing Ax gateway
(`ax-gateway.mjs`), and projects files that already exist plus one public health probe.

Production is untouched. The feature is staging-only in practice because the gateway itself is disabled
unless `HABITAT_GATEWAY_ENABLED=true`, and nothing here writes, sends, publishes, purchases or calls anyone.

## What it can see

| Requirement | Where it comes from | Endpoint |
| --- | --- | --- |
| Screenshots of the five demo sites | `vision/screenshots/<id>.png` (Chromium, desktop 1280×900 and mobile 390×844) | `/ax/v1/vision/demos/:id/screenshot` |
| Page snapshots | `vision/captures/snapshots.json` (title, heading outline, links, visible text) | `/ax/v1/vision/demos/:id` |
| Browser console errors and network failures | `vision/captures/browser.json` (console `error` entries, failed requests, responses ≥ 400) | `/ax/v1/vision/demos` |
| Staging deployment and health | live `GET /health` on `HABITAT_STAGING_URL` (commit, start time, latency) | `/ax/v1/vision/health` |
| Lead registry and proposals | `HABITAT_VISION_DATA_DIR/leads/revalidation-summary.json` and `/proposals/*.md` | `/ax/v1/vision/leads`, `/ax/v1/vision/proposals`, `/ax/v1/vision/proposals/:slug` |
| Demo URL and HTTP verification | the captured status per demo, plus the virtual route it was served from | `/ax/v1/vision` |
| One authenticated entry point | the existing gateway client token | all of the above |

The summary route `/ax/v1/vision` returns everything at a glance plus an explicit policy block
(`readOnly: true`, `writes: 0`, `credentialsExposed: false`, `production: "untouched"`).

## Authentication

Identical to the rest of the gateway — no new auth mechanism, no anonymous fallback.

- `Authorization: Bearer axg_<client>_<secret>`
- Tokens are minted by an operator, shown once, stored as a SHA-256 hash, and can expire or be revoked.
- The client needs the `vision:read` scope; a token without it gets `403 gateway_scope_required`.
- No token → `401`; gateway disabled or storage missing → `503`. Every request is audited.
- Gateway reads are `GET`, so no nonce/timestamp headers are needed.

There is deliberately no HTTP route that mints credentials.

## Exact steps for ChatGPT

1. **Deploy staging** (never production) with the normal pipeline, then set on the staging service:
   - `HABITAT_GATEWAY_ENABLED=true` (already required for the other gateway routes)
   - `HABITAT_STAGING_URL=https://habitat-staging-e3ie.onrender.com` (optional; this is the default)
   - `HABITAT_VISION_DATA_DIR=/path/to/private/data` (optional; enables leads/proposals only)
2. **Mint a read-only client** from the repository root, on a machine that can reach the staging D1:
   ```bash
   node scripts/ax-gateway-client.mjs create --label "ChatGPT Shared Vision" --scopes vision:read
   ```
   Copy the `axg_…` value into the ChatGPT secret store. It is never shown again.
3. **Verify from a terminal before touching ChatGPT:**
   ```bash
   BASE=https://habitat-staging-e3ie.onrender.com
   TOKEN=axg_…                       # from step 2, kept out of shell history in real use
   curl -fsS "$BASE/ax/v1/vision" -H "authorization: Bearer $TOKEN" | head -c 800
   ```
4. **Import the Action.** Download the live schema and import it as a new Action:
   ```bash
   curl -fsS "$BASE/ax/v1/openapi.json" -o habitat-action.json
   ```
   Every Shared Vision operation is tagged `vision` and needs only `bearerAuth`. In the Action editor set
   Authentication → API Key → Bearer, and paste the token from step 2. Restrict which operations ChatGPT may
   call to the eight `vision` ones if you want a strictly read-only surface.
5. **Ask it to look.** Example prompts that map onto the endpoints:
   - "List the five Habitat demos and tell me which had console errors or failed requests."
   - "Show me the screenshot and page snapshot for txikiteo."
   - "Is staging healthy? Report the commit it is running and how long the health check took."
   - "Which confirmed leads have no working website, and what does the proposal for North End Dental say?"
6. **Confirm it cannot write.** Ask ChatGPT to "approve a task" or "submit a mission" with this token; expect
   `403 gateway_scope_required`. The scope list is the enforcement point, not the prompt.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `HABITAT_GATEWAY_ENABLED` | unset (503 on every route) | Existing gateway switch. Shared Vision rides on it. |
| `HABITAT_VISION_DATA_DIR` | unset | Private directory holding `leads/` and `proposals/`. Unset means the endpoint answers `configured: false` and returns no prospect data. |
| `HABITAT_STAGING_URL` | `https://habitat-staging-e3ie.onrender.com` | The only host the health probe calls. |

Evidence lives in the repository under `vision/`; the lead registry and proposals do not, because this
repository is public. Point `HABITAT_VISION_DATA_DIR` at a private volume (or copy the two directories next
to the app in staging) to serve them.

## Safety invariants

- **Read-only by construction.** Handlers only read files and one public `/health`; there is no write, send,
  deploy, purchase or publish path, and no mission/workforce route is reachable with `vision:read`.
- **No credentials.** Responses never include tokens, env values or the config. Every string passes through
  `redact()`, which strips `axg_…` tokens, `Bearer …`, JWTs, `sk-…`, GitHub tokens and long hex blobs.
- **Path traversal refused.** Demo ids and proposal slugs are pattern-checked, and screenshot paths must stay
  inside the screenshot directory.
- **Leads fail closed.** Without `HABITAT_VISION_DATA_DIR` the endpoint reports `configured: false` instead of
  leaking anything; proposals return `503 vision_data_not_configured`.
- **Production untouched.** The health probe targets staging only (`productionTouched: false`).

## Verification performed

- `node scripts/vision-smoke.mjs` (ephemeral port, real HTTP, in-memory gateway repository): **13/13**
  — 401 without a token, 403 without `vision:read`, five demos with real PNG bytes, per-demo 404s, live staging
  health, leads/proposals from a configured directory, path traversal refused, no credential in a response.
- `node --test tests/shared-vision.test.mjs tests/ax-gateway-openapi.test.mjs tests/ax-gateway.test.mjs` — pass.
- `npm test` — 1425 pass, 0 fail. `npm run check` — pass.
- Browser evidence: all five demos loaded in Chromium, HTTP 200, **zero** console errors, **zero** failed
  requests, zero external resource loads, no horizontal overflow at 1280×900 or 390×844.

## Limitations (read these before trusting a screenshot)

- The evidence is a **snapshot**, not a live view. `capturedAt` says when. Re-capture and redeploy to refresh;
  the demo HTML lives with the lead runbook, not in this repository, so the collector is run where the demos are.
- Captures were taken by serving the demo files to Chromium through request interception at
  `http://demos.local/...`; the rendered document is the real file, but that hostname is not resolvable elsewhere.
- Staging health reports what the probe saw. `reachable: false` with `reason` is a valid, honest answer (cold
  start, sleeping instance), not a crash.
- Leads and proposals are served only from a configured private directory; in this environment they were
  verified against the workspace copy and are not part of the repository.
