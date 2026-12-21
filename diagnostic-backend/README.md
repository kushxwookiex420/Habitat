# Habitat Diagnostic Backend (AX-M286)

Dedicated, non-production, diagnostic-only Node service. It implements the
AX-M285 Option A contract and nothing else.

- Environment: `diagnostic-isolated` only. Missing or unsafe config refuses to start.
- Database: one dedicated Cloudflare D1 database with only `diagnostic_*` tables.
- Route surface: `/health`, `/device/pair`, `/device/heartbeat`,
  `/device/commands/next`, `/device/commands/:id/result`,
  `/diagnostic/v1/pairings`, `/diagnostic/v1/commands`, `/diagnostic/v1/revoke`.
- Command allowlist: exactly `diagnostic.ping`.
- No production/staging imports, routes, secrets, or task/mission/worker/gateway code.
- Zero runtime npm dependencies (Node.js built-ins only).

## Required environment variables

| Name | Notes |
|---|---|
| `HABITAT_ENVIRONMENT` | Must be `diagnostic-isolated`. |
| `HABITAT_DIAGNOSTIC_D1_DATABASE_ID` | New dedicated diagnostic D1 UUID. Production/staging ids are refused. |
| `HABITAT_DIAGNOSTIC_D1_API_TOKEN` | Scoped Cloudflare D1 token. Never commit or print. |
| `CLOUDFLARE_ACCOUNT_ID` | 32-hex Cloudflare account id. |
| `DIAGNOSTIC_OPERATOR_TOKEN` | >= 32 random chars. Operator routes only. Never commit or print. |
| `HABITAT_DIAGNOSTIC_PUBLIC_URL` | `https://` diagnostic host only, no path/query. |
| `PORT` | Optional. Render supplies it. |

## Run

```sh
# Apply schema to the dedicated diagnostic D1 (never production/staging).
npm --prefix diagnostic-backend run apply-schema

# Syntax check
npm --prefix diagnostic-backend run check

# Local tests (in-memory SQLite, real schema and route handlers)
npm --prefix diagnostic-backend test

# Start service after config and schema exist
node diagnostic-backend/server.mjs
```

## Non-production boundary

This service is not deployed by AX-M286. Resource creation is gated on owner
confirmation of $0 eligibility and Cloudflare token isolation; see
`AX-M286/resource-cost-evidence.md` and `AX-M286/architecture.md`.
