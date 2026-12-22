# DropPilot Autonomous Operations

## Purpose

Build a durable, staging-first operations worker in Habitat so DropPilot Market and the connected TikTok Shop / Metricool channels can be monitored and operated with minimal owner effort. The worker must be independently observable and must not depend on an open ChatGPT conversation.

## Verified starting point

- Repository: `kushxwookiex420/Habitat`
- Staging baseline: `staging/integration` at `b1972d9d366043bb9a1b177bfe91d326ad7e37b0`
- Isolated work branch: `mission/300-drop-pilot-ops-worker`
- Render staging service: `habitat-staging-e3ie`, free plan, branch `staging/integration`, auto-deploy disabled.
- Existing Habitat code already contains Shopify OAuth, TikTok OAuth/publishing, encrypted D1 secret-vault support, and a durable lease-based scheduler. These are implementation surfaces to inspect and reuse; their presence does not prove credentials, scopes, durable storage, or a live connection are configured.
- Metricool and Windsor.ai connections are currently available to ChatGPT, but those credentials are not automatically available to Habitat.

## Owner operating policy

- Default operating spend is USD $0. No paid ads, boosts, apps, subscriptions, trials that convert to paid, inventory purchases, or supplier commitments.
- Dropshipping still incurs supplier fulfillment costs when an order is placed. Never describe it as cost-free.
- Never promote or import a product unless supplier identity/fulfillment, current stock, item cost, shipping, customer shipping charged, platform/payment fees, discounts, and a reasonable returns/refunds reserve are known and expected contribution is positive.
- Never infer sales demand from views, likes, reviews, or hype alone. Keep measured purchases and conversion separate from attention metrics.
- Use only approved creative assets and verified buyable product URLs. Preserve source post identifiers and make updates idempotent.
- Routine factual public product questions may be answered only from verified listing facts. Escalate complaints, refunds/returns, delivery disputes, chargebacks, privacy issues, legal/medical/safety questions, and order-specific private data.
- Any action that may cost money or alter payout, tax, identity, account security, store terms, or supplier commitments requires separate explicit owner approval.
- Production stays protected. No production access, deployment, merge, migration, database provisioning, credential/permission changes, or live OAuth reconnection in this milestone.
- All credentials remain in server-side secret storage. Never log or return tokens, never request secrets in chat, and never reuse ChatGPT connector credentials as if Habitat can access them.

## Target architecture

1. **Operations policy engine** — evaluates action proposals against cost, stock freshness, margin, account permissions, owner limits, and escalation rules. Default-deny.
2. **Provider adapters** — provider-neutral contracts for Shopify, TikTok Shop, Metricool, and supplier data. Every adapter reports source, timestamp, freshness, scopes, pagination completeness, and unsupported fields.
3. **Durable job queue and scheduler** — reuse Habitat's existing lease/idempotency patterns. Jobs have bounded retries, dead-letter state, audit records, and a kill switch. A scheduler tick must not run two copies of the same operation.
4. **Action executor** — separately gated read and write capabilities. Writes require an allowlisted action, idempotency key, precondition check, and post-write read-back. If a precondition or read-back fails, stop and escalate.
5. **Owner cockpit** — phone-first status for sales, sessions, conversion, inventory confidence, supplier health, scheduled content, comments, exceptions, last successful sync, and the next safe action.
6. **Notifications** — notify the owner only for exceptions, approvals, failed jobs, or meaningful business results. Do not claim 24/7 availability until a real hosted worker and delivery path are proven.

## Delivery stages

### Stage A — staging preflight and connector contracts

- Inspect existing scheduler, workforce, content, Shopify, TikTok, authentication, route-policy, and secret-vault implementations.
- Define provider-neutral read contracts and mock fixtures.
- Prove that no production resource can be selected from staging.
- Verify current free-plan/runtime constraints without creating resources.
- No live store writes.

### Stage B — read-only operations worker

- Pull catalog/listing state, variants and stock; orders and performance where supported; scheduled/published content; product URLs; and provider health.
- Reconcile product links across stores and posts.
- Mark missing, stale, partial, or unsupported data explicitly.
- Generate ranked product opportunities, but do not import them.
- Provide an owner-facing dashboard and auditable reports.

### Stage C — gated organic operations

Only after Stage B is independently tested and the owner approves activation:
- Allow no-cost factual caption/link corrections, draft/hold of unsafe posts, approved organic scheduling, and routine public replies.
- Allow supplier product imports only when all economic and fulfillment checks pass and import is truly no-cost.
- Keep all price, inventory, fulfillment, customer-private-data, refund, payout, tax, identity, store-creation, and paid operations blocked or separately approved.
- Add per-action limits, idempotency, pre/post state snapshots, audit trail, rollback where the provider supports it, and a global pause switch.

### Stage D — proven unattended operation

- Run on an existing verified free resource or another explicitly approved no-cost runtime.
- Demonstrate scheduled execution while ChatGPT is closed, recovery after restart, alert delivery, duplicate suppression, and safe handling of provider outages/rate limits.
- Do not call this autonomous or production-ready until those tests pass.

## Acceptance gates

- Unit and contract tests cover stale data, missing costs, unknown stock, provider outages, rate limits, pagination, duplicate jobs, idempotency, secret redaction, authorization failure, and production isolation.
- Independent audit verifies that prohibited writes, spend, production actions, and secrets exposure are unreachable.
- Every dashboard metric includes source and last-checked time.
- Every completed write has a provider read-back proving the intended state.
- Report exact commit/tree hashes, tests, audit findings, blockers, and READY / NOT READY classification.
- Stop before merge, deployment, migrations, provisioning, or live credential setup.


## Implementation checkpoint — read-only Shopify adapter

- Added `drop-pilot-shopify-adapter.mjs`: read-only Shopify Admin GraphQL adapter using Habitat's existing encrypted token vault. It reads product listing fields and daily order totals only; it does not request customer, address, payment, fulfilment, or mutation data.
- Adapter requires an existing saved Shopify token and explicit read scopes. It does not start OAuth, create a vault, or alter provider settings.
- Added adapter contract tests in `tests/drop-pilot-shopify-adapter.test.mjs`; the repository's `npm test` script already discovers all `*.test.mjs` files, and `npm run check` now includes syntax checks for both DropPilot modules and their tests.
- The generic cycle remains read-only and requires injected adapters. Shopify is the first concrete adapter. TikTok Shop and Metricool are intentionally reported unconfigured until their distinct credentials, scopes, and supported read APIs are proven in Habitat.
- No test runtime was available through the current GitHub connector: no GitHub Actions run was returned for the latest commit. These tests are authored but **not yet executed**.
- No scheduler callback is wired into the live server, no cron/worker is deployed, and no provider API was called. This branch remains 9 commits ahead of `staging/integration`, 0 behind; it has not been merged or deployed.
- Next gate: execute the full test suite in an isolated staging checkout; then wire a bounded read-only cycle behind Habitat's existing durable scheduler and owner/service authorization, with no new D1 resource or migration.
