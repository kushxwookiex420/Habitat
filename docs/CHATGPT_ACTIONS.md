# Connecting ChatGPT to Habitat Shared Vision

This is a **ChatGPT Action** (an outbound HTTPS call the model makes when the owner asks). It is not a
way for Habitat to wake a signed-in ChatGPT conversation, and it uses no browser cookie or account
session.

## 1. Schema

- Served at `GET /ax/v1/openapi.json` on the staging origin (no token required; 503 while the gateway
  is disabled).
- A staging-addressed copy is committed as `openapi/ax-gateway.staging.json`, generated with:

  ```
  node scripts/export-openapi.mjs --base-url https://habitat-staging-e3ie.onrender.com --out openapi/ax-gateway.staging.json
  ```

The document contains no credential. Regenerate after any route change; `npm test` fails if the
committed default document drifts from the served specification.

## 2. Mint a read-only credential (owner, outside chat)

```
# On a machine that holds the staging D1 binding:
CLOUDFLARE_ACCOUNT_ID=… HABITAT_D1_DATABASE_ID=… HABITAT_D1_API_TOKEN=… \
  node scripts/ax-gateway-client.mjs create --label "ChatGPT Shared Vision" --scopes vision:read
```

The token (`axg_<client>_<secret>`) is printed **once**. Paste it directly into the ChatGPT Action's
authentication field. Do not paste it into this chat, a commit, a screenshot or a ticket. If it leaks,
revoke it with the same script's `revoke` command and mint a new one.

`vision:read` can read only: the summary, demos and demo screenshots, browser observations and stored
screenshots, leads, proposals, staging health and the OpenAPI document. It cannot submit missions,
approve anything, operate the browser, write a session or run recovery.

## 3. Action configuration

- **Authentication:** API key / Bearer, value = the token above.
- **Schema:** import `openapi/ax-gateway.staging.json` (or paste the JSON). Confirm the server URL is
  the staging origin, never the production host.
- **Privacy policy URL:** required by ChatGPT; use the owner's policy page.
- Optional `x-ax-nonce` / `x-ax-timestamp` headers are only needed for POSTs; a read-only Action never
  needs them.

## 4. What to ask it

"Show Habitat staging health." → `GET /ax/v1/vision/health`
"List captured demos and show the latest screenshot." → `/ax/v1/vision/demos`,
`/ax/v1/vision/demos/{id}/screenshot`
"Show browser sessions and observations." → `/ax/v1/vision/browser`
"Read the latest working-session context." → `GET /ax/v1/session?sessionId=…` (needs a token with
`cockpit:read`; grant it only if the owner wants ChatGPT to read session memory).

## 5. Verification (owner-run once the token exists)

```
export AX_TOKEN='…'   # never echo it
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $AX_TOKEN" \
  https://habitat-staging-e3ie.onrender.com/ax/v1/vision/health        # expect 200
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $AX_TOKEN" \
  https://habitat-staging-e3ie.onrender.com/ax/v1/vision/demos         # expect 200
curl -s -o /tmp/shot.png -w '%{content_type} %{size_download}\n' \
  -H "Authorization: Bearer $AX_TOKEN" \
  https://habitat-staging-e3ie.onrender.com/ax/v1/vision/demos/<id>/screenshot   # expect image/png
# wrong scope: a vision:read token on a cockpit:write route must be 403
curl -s -o /dev/null -w '%{http_code}\n' -X POST \
  -H "Authorization: Bearer $AX_TOKEN" -H 'content-type: application/json' \
  -H "x-ax-nonce: $(openssl rand -hex 12)" -H "x-ax-timestamp: $(date +%s000)" \
  -d '{"kind":"analysis","prompt":"x","origin":"chatgpt"}' \
  https://habitat-staging-e3ie.onrender.com/ax/v1/consult                   # expect 403
```

These were **not run in this build**: minting a token needs the staging D1 credentials, which this
environment does not have. Until the owner runs them, the honest status of the ChatGPT connection is
"schema and procedure ready", not "live verified".

## 6. Two-way communication

- ChatGPT → Ax/Nexus: `POST /ax/v1/consult` (needs `cockpit:write`; returns 202 and a consult id) and
  `POST /ax/v1/session/decisions` for durable recommendations. Both are stored, attributed and audited.
- Ax/Nexus → ChatGPT: the same consult endpoint with `origin: "ax"` or `"nexus"`, plus session
  checkpoints. The answer is retrieved by id; nothing is pushed into a native ChatGPT conversation.
- A single `vision:read` token is deliberately **not** enough for two-way use. Grant `cockpit:read`
  and `cockpit:write` only if the owner wants ChatGPT to write decisions back.
