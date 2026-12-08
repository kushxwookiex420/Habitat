# Photon / Spectrum communications for Habitat AX

**Mission 081 (+ 081-S hardening). Status: read-only pilot, disabled by default, no new dependency,
no migration.**

Branch dependency, recorded rather than assumed: `mission/081-photon-communications` descends from
`60bb7710`, the head of PR #223, and must be reviewed after #223. It is not rebased onto any other
base. Hardening pass 081-S added private-chat-only inbound enforcement, an explicit reply-delivery
guarantee, and the transport security checks in §8b.

This document is the operator's guide to the one optional external messaging transport that exists in
this repository, plus the evidence behind the decision not to enable Photon Spectrum at $0.

---

## 1. What this is, and what it is not

Habitat already has exactly one durable Ax ↔ NEXUS conversation:
`ax-message-channel.mjs` (semantics, redaction, limits) over `d1-ax-message-repository.mjs`
(`habitat_ax_messages`). The cockpit, the relay and the scheduler all read that one history.

`ax-photon-communications.mjs` is a **transport in front of that channel**. It owns:

* configuration gating and a truthful readiness verdict;
* provider-specific inbound normalization (Telegram update → neutral inbound message);
* provider-specific outbound delivery (reply, notification push);
* the sender allowlist and the refusal list.

It owns **no** agent, task queue, scheduler, memory store, approval system or authorization system.
An inbound Telegram message becomes an ordinary channel record with a stable correlation id, so it
appears in the same history the owner reads in the cockpit. Nothing in messaging can create a task,
change autonomy, or approve anything.

```
Telegram ──webhook(secret)──▶ ax-photon-communications ──▶ ax-message-channel ──▶ D1 habitat_ax_messages
   ▲                                    │                          │
   └──── sendMessage ◀── reply ─────────┘                          └──▶ cockpit / relay / status
                                        └── deliverPending ──▶ ax-notifications outbox
```

## 2. Provider support: what actually ships

| Provider | Inbound | Outbound | State in this repository |
| --- | --- | --- | --- |
| Telegram (Bot API, zero dependency) | Webhook POST, signed with `X-Telegram-Bot-Api-Secret-Token` | `sendMessage` | **Implemented**, tested, pilot scope |
| Telegram via Photon Spectrum (`spectrum-ts`) | Fusor webhook (requires Spectrum Cloud) | Spectrum client | **Not enabled.** Reported as `spectrum_cloud_required` / `spectrum_sdk_not_installed` |
| WhatsApp Business, Slack, Discord, iMessage, SMS/RCS | — | — | **Not implemented.** No claim of support anywhere |

The adapter is transport-neutral (`handleInbound`, `active.send`), so a future provider is a new
`send` implementation plus a normalizer — not a second message path. Until such a provider has an
implementation *and* tests here, it is listed as unimplemented.

## 3. The $0 finding (why Spectrum is not switched on)

Photon's own material is explicit that the Telegram provider receives inbound messages **through
Fusor**, and that Fusor needs a Spectrum Cloud project:

* <https://github.com/photon-hq/spectrum-ts> — provider contracts, custom providers, Telegram setup.
* `spectrum-ts` npm package (12.11.0) re-exports every provider; `@spectrum-ts/core` (Apache-2.0) and
  `@spectrum-ts/telegram` (Apache-2.0) carry the Telegram space implementation.

Consequence, recorded rather than worked around:

> Spectrum's Telegram inbound is cloud-backed (Fusor). Without a Spectrum Cloud project there is no
> inbound delivery, so a `spectrum` provider in this deployment could not receive a single message.

Therefore this mission ships the **direct Telegram Bot API** path, which needs no cloud project, no
paid number, no subscription and no dependency. Spectrum remains available as an explicitly injected,
lazily imported provider for a future owner decision; it fails closed with a named reason instead of
silently pretending to work. No account, subscription, number or credential was created.

If the owner later decides a Spectrum Cloud project is acceptable, the only code change is
`createSpectrumTransport()` being reached with `HABITAT_PHOTON_PROVIDER=spectrum` and project
credentials; `npm i spectrum-ts` would then be required. Nothing else in this file changes.

## 4. Configuration

All names are read once per process by `readPhotonConfig()`. No value is ever written to a log,
a response body, an APK or a GitHub variable.

| Variable | Required when | Meaning |
| --- | --- | --- |
| `HABITAT_PHOTON_ENABLED` | — | Exactly `true` enables. Anything else (including `1`, `yes`) is **off**. |
| `HABITAT_PHOTON_PROVIDER` | enabled | `telegram` (default) or `spectrum`. |
| `HABITAT_PHOTON_TELEGRAM_BOT_TOKEN` | telegram | BotFather token. Alias: `SPECTRUM_TELEGRAM_BOT_TOKEN`. |
| `HABITAT_PHOTON_WEBHOOK_SECRET` | enabled | The `secret_token` given to `setWebhook`. Alias: `SPECTRUM_TELEGRAM_WEBHOOK_SECRET`. |
| `HABITAT_PHOTON_ALLOWED_TELEGRAM_USERS` | enabled | Comma-separated numeric Telegram user ids. **The only source of sender authorization.** |
| `HABITAT_PHOTON_OWNER_CHAT_ID` | outbound push | Numeric chat id that receives notification pushes. |
| `HABITAT_PHOTON_PROJECT_ID` | spectrum | Spectrum Cloud project id. |
| `HABITAT_PHOTON_PROJECT_SECRET` | spectrum | Spectrum Cloud project secret. |
| `HABITAT_PHOTON_TELEGRAM_BASE_URL` | — | Defaults to `https://api.telegram.org`. Must be a bare HTTPS origin: no credentials, query, fragment or subpath. Plain `http` cannot be enabled by configuration. |

Readiness reasons, in the order they are checked: `disabled_by_config`, `provider_not_supported`,
`allowlist_malformed`, `sender_allowlist_missing`, `webhook_secret_missing`, `bot_token_missing`,
`spectrum_cloud_required`, `spectrum_sdk_not_installed`.

A malformed allowlist (anything that is not a numeric id, e.g. `*` or `@handle`) is an **empty**
allowlist. There is no wildcard, and no fallback to "anyone who knows the bot".

## 5. Owner setup (not performed by this mission)

Nothing below was executed. It is the owner's action, in this order:

1. **Create the bot** in Telegram with `@BotFather` → `/newbot` → keep the token private.
2. **Choose a webhook secret**: a random string (for example `openssl rand -hex 32`). It is *not* the
   token and is sent as a header by Telegram on every delivery.
3. **Set the webhook** once, against the deployed URL, with only the allowlisted updates:

   ```bash
   curl -fsS "https://api.telegram.org/bot<TOKEN>/setWebhook" \
     -d "url=https://<habitat-host>/ax/photon/webhook" \
     -d "secret_token=<WEBHOOK_SECRET>" \
     -d 'allowed_updates=["message"]'
   ```

4. **Find your numeric Telegram id** (for example by messaging `@userinfobot`). This is the value of
   `HABITAT_PHOTON_ALLOWED_TELEGRAM_USERS`; without it every message is refused.
5. **Add the variables** in the deployment's own environment (Render → the service → Environment).
   Not GitHub variables, not the repository, not the APK.
6. **Verify** `GET /ax/command/photon` with the AX command token: `state` must be `ready`, and
   `reason` must be `null`.
7. **Send `/help`** from an allowlisted account.

To turn it off: unset `HABITAT_PHOTON_ENABLED` (or set it to `false`) and redeploy. The webhook route
is then not mounted at all; Telegram's deliveries receive the platform's ordinary 404.

## 6. Inbound rules

Order of checks, all inside `handleInbound` — every one returns without side effects except an audit
row where noted:

1. **Readiness.** Not ready → `503` with the reason. No storage, no reply, no transport call.
2. **Sender allowlist.** Unlisted → `sender_not_allowed` (`403`), audited as `photon.sender_rejected`,
   no reply and no record. Nothing in the message text can change this: an inbound is authorized by
   the numeric sender id alone.

   **2b. Private conversation only.** `chatType` must be exactly `private` **and**
   `conversationId` must equal `senderId`, otherwise the message is refused with
   `conversation_not_private` (`403`) before any inbox read, status read, durable write or reply. A
   group, supergroup or channel is refused even when the sender is allowlisted, because `/inbox` and
   `/status` would otherwise be disclosed to every member. A private chat whose id is not the
   sender's own chat is refused too, so an allowlisted sender cannot redirect answers into another
   conversation. A delivery that omits `chat.type` is not assumed private.
3. **Bounds.** Empty body → `400`; over `3500` characters → `message_too_large` (`413`), not truncated.
4. **Rate.** More than 20 accepted messages per sender per 60 s → `rate_limited` (`429`).
5. **Durable record**, keyed `photon:<provider>:<conversation>:<message id>`. A redelivered webhook
   replays the original row and is answered `{ duplicate: true }` — exactly one record, exactly one
   reply.
6. **Refusals.** `/approve`, `/deny`, `/deploy`, `/release`, `/purchase`, `/pay`, `/execute`, `/run`,
   `/shell`, `/migrate`, `/credential`, `/secret`, `/autonomy`, `/stop`, `/pause`, `/resume`,
   `/reset`, `/grant` are refused by name, recorded as a `note` (`[refused /deploy] …`), audited as
   `photon.command_refused`, and answered with where those actions actually live: the owner's
   paired-device authorization in Habitat.
7. **Read-only commands.** `/help`, `/status`, `/inbox` call injected, read-only providers.
8. **Anything else** is stored as a `question` and answered as recorded. It cannot become a task:
   `submit` is called with no adapter, and only read-only adapters are allowlisted on the channel.

The insight behind rule 8: a `question` is a message, not work. The scheduler's autonomy pass is the
only thing that turns work into execution, and it never reads a question as a task.

STOP and PAUSE stay authoritative because the transport has **no control verb at all** — no `pause`,
`stop`, `resume` or `setAutonomyLevel`. `/status` reports `execution: stopped` when the control plane
says so, and `/resume` is a refused command.

## 7. Outbound

Two paths, both over the same transport:

* **Replies** go to the conversation the message arrived on. The reply is redacted and bounded to
  3500 characters before it is sent; a failed send is reported (`{ ok: false, code }`) and recorded as
  a `photon.delivery_failed` notification when a notification sink is configured. The inbound record
  is never rolled back — the durable history keeps the message even when the reply failed.
* **Notification pushes** reuse the existing durable outbox (`ax-notifications.mjs`):
  `deliverPending({ limit, deliver })` with its own attempts, backoff and claim lease. This module
  adds no timer, no loop and no queue. The stable `idempotencyKey` (`notification.id`) is echoed back
  so a reclaim after a crash is recognisably the same delivery, and an unset
  `HABITAT_PHOTON_OWNER_CHAT_ID` reports `owner_chat_id_missing` rather than dropping events.

Target events (existing notification types): `system.recovery`, `run.completed`, `run.failed`,
`run.needs_approval`, `task.failed`, `task.approval_required`. Approval *requests* may be pushed;
the approval itself cannot happen in a chat.

### 7b. Delivery guarantee, stated exactly

| What | Guarantee |
| --- | --- |
| Inbound history | Exactly one durable record per `(provider, conversation, message id)`. A redelivery replays that row. |
| Replies | **Best effort, at most once.** Never exactly once. |
| Notification pushes | At least once, through the existing outbox with bounded attempts and backoff. |

Why replies are at most once: the order is *durable record, then `sendMessage`*. If the process dies
in that window, Telegram's retry finds the durable record, treats the delivery as a duplicate and
**does not send a second reply** — because Telegram's Bot API has no idempotent `sendMessage`, so a
resend would duplicate answers on ordinary webhook retries, not just after a crash. The duplicate
response therefore reports `replyOutcome: "unknown"` rather than claiming delivery, and the message
itself is never lost: it is visible in `/inbox` and in the cockpit.

Could a safe durable reply state fix it? Not without a larger design. The existing notification
outbox has claim/`markDelivered`/`markFailed` and a stable dedupe id, but its schema
(`habitat_ax_notifications`) has no per-conversation target or metadata column, and its delivery
function is global. Routing replies through it would need either a migration (forbidden in this
mission) or overloading `run_id`/`task_id` as a chat id (a lie in the schema). So the window is
documented and surfaced in diagnostics instead of papered over, and the guarantee is
`delivery.replies = "best_effort_at_most_once"`, `delivery.exactlyOnce = false` in
`GET /ax/command/photon`.

## 8. Diagnostics

`GET /ax/command/photon` (AX credential required, `cache-control: no-store`) returns readiness,
booleans for which settings are present, the allowlist **count**, the allowed and refused command
lists, capability flags (`readOnly: true`, `approvals: false`, `execution: false`,
`controlPlane: false`) and the absence of polling (`polling: false`, `backgroundTimers: 0`). It never
contains a token, a secret, a sender id or an SDK handle.

Example, disabled:

```json
{
  "ok": true,
  "transport": "photon",
  "enabled": false,
  "provider": "telegram",
  "state": "disabled",
  "reason": "disabled_by_config",
  "configured": { "telegramToken": false, "webhookSecret": false, "ownerChatId": false },
  "senderAllowlist": { "count": 0 },
  "capabilities": { "readOnly": true, "approvals": false, "execution": false, "controlPlane": false },
  "chrome": {
    "inbound": "telegram_webhook", "outbound": null, "polling": false,
    "backgroundTimers": 0, "insecureBaseUrl": false, "privateConversationOnly": true
  },
  "delivery": {
    "inboundHistory": "exactly_one_record_per_provider_message_id",
    "replies": "best_effort_at_most_once",
    "exactlyOnce": false
  }
}
```

`POST /ax/photon/webhook` is the only unauthenticated route and is **mounted only when the transport
is enabled**. It authenticates a delivery with the provider secret header (constant-time comparison),
answers `401` otherwise, `200 { ignored: "no_text_message" }` for updates that carry no text, and never
throws into the server.

### 8b. Transport security checks

* **No plaintext token, no ambiguous URL.** The bot token is part of the Bot API request path, so the
  only accepted base URL is a bare HTTPS origin. `isSecureTelegramOrigin()` rejects embedded
  credentials (`https://user:pass@…`), any query string, any fragment, and any subpath — the
  transport appends `/bot<token>/<method>` itself, so a path is a misconfiguration rather than
  something to honour. Plain `http:` is refused from configuration entirely; it is reachable only
  through the explicit `allowInsecureLoopback` constructor option, only for `127.0.0.1`, `localhost`
  and `::1`, and only so tests can run without TLS. A rejected origin makes the transport
  `unavailable` with reason `insecure_base_url`, reports `chrome.insecureBaseUrl: true`, and performs
  no request at all — the token is never put on the wire.
* **No redirects.** Every Bot API request is issued with `redirect: "error"`. A 301, 302, 303, 307 or
  308 is a failed delivery: the redirect target is never contacted, because following one would
  re-send the token-bearing URL to a host the owner never configured. Tests run the real `fetch`
  against local redirectors for 301, 302, 307 and 308 and assert one request to the configured host
  and zero to the target.
* **Bounded deliveries — at the parser, not after it.** The parser facts, exactly: `server.mjs`
  creates the app at line 60, registers the global parser at line 64 as
  `express.json({ limit: "1mb", verify })` (1 MiB, and it stores `req.rawBody`), and the bridge mounts
  its routes at line 379. So a size check inside the adapter runs **after** a body of up to 1 MiB has
  already been parsed — it cannot protect parsing, and earlier revisions of this document should not
  be read as claiming it did.

  The fix is route-scoped and pre-parse: `server.mjs` now registers, immediately **before** the global
  parser and only when `HABITAT_PHOTON_ENABLED` is true, `app.use("/ax/photon/webhook",
  photonWebhookBody.raw)` (an `express.raw` with a 64 KiB limit) plus a guard that turns the parser's
  own `entity.too.large` error into `413 { ok: false, code: "payload_too_large" }`. A disabled
  deployment registers nothing here. body-parser marks the request as parsed, so the
  global JSON parser then skips that path; every other route still uses the 1 MiB parser unchanged.
  The route receives a Buffer (bounded to 64 KiB) and converts it, so invalid JSON answers
  `400 invalid_json` and a non-object update answers `400 invalid_update`.

  The adapter keeps its declared `content-length`, raw-body and parsed-size checks as defence in
  depth — they are the bound for an embedding that does not go through `server.mjs` — but the
  protection against parsing an oversized body is the raw parser above.
* **Nothing secret is logged.** The transport writes no log line at all — not the token, the webhook
  secret, a sender id, or inbox content. The only log statement in the wiring names the provider when
  the webhook is mounted. Diagnostics are asserted, by test, to contain no configuration value, no
  sender id and no message body.

The route is classified in `scripts/ax-openapi-contract.mjs` as an operator exclusion, alongside
recovery, providers and diagnostics, so the ChatGPT-facing OpenAPI document stays at its thirteen
operations and the contract check still refuses any unclassified route.

`/system/status` was deliberately left untouched: it is built in `server.mjs` from process-level
state, and this transport lives in the bridge. The authenticated route above is the same read-only
diagnostics surface, without spreading a new dependency into the status builder.

## 9. Tests

```bash
node --test tests/ax-photon-communications.test.mjs tests/ax-photon-bridge-wiring.test.mjs
node --test tests/ax-message-channel.test.mjs tests/ax-notifications.test.mjs \
  tests/ax-notification-routing.test.mjs tests/ax-relay.test.mjs tests/device-command-bridge.test.mjs
```

`tests/ax-photon-communications.test.mjs` covers, with an injected fake transport and the real
durable channel:

| Mission requirement | Test |
| --- | --- |
| 1. Disabled by default | 1 |
| 2. Missing credentials fail closed | 2, 17 |
| 3. Unauthorized sender rejected | 3 |
| 4. Identity cannot be spoofed via content | 4 |
| 5. Duplicate delivery is idempotent | 5 |
| 6. Size limits enforced | 6 |
| 7. Secret redaction | 7 |
| 8. `/help`, `/status`, `/inbox` via injected providers | 8 |
| 9. Unknown commands cannot start work | 9 |
| 10. Approval/deploy cannot bypass owner authorization | 10 |
| 11. STOP/PAUSE remain authoritative | 11 |
| 12. Provider failures do not crash Habitat | 12 |
| 13. Outbound delivery retries safely (stable key) | 13 |
| 14. No provider network calls while disabled | 14 |
| 15. Existing message-channel tests remain green | the five suites above: 72 tests pass |

Additional coverage: 15 (webhook secret), 16 (Bot API request shape), 17 (configuration parsing),
18 (no configuration value in diagnostics), 19–20 (group, supergroup, channel and mismatched
conversation refusals for `/inbox` and `/status`, with no inbox read and no reply), 21 (crash after the
durable record: the retry is a duplicate, no second reply, outcome reported `unknown`), 22 (plaintext
origin never sends the token), 23 (oversized and malformed webhook bodies), 24 (no secret, sender id or
inbox content in logs or diagnostics), 25 (URL forms: credentials, query, fragment, subpath, plaintext
and non-HTTPS schemes refused; subpath refused by the transport before use), 26 (301/302/307/308 are
never followed, with real local redirectors), and `tests/ax-photon-bridge-wiring.test.mjs` (the route
is authenticated and absent when disabled; an enabled webhook refuses an unverified delivery and an
oversized one).

`tests/ax-photon-webhook-limit.test.mjs` proves the body bound through the real Express middleware
stack rather than a mocked request: an 80 KiB and a 64 KiB+1 byte delivery are answered 413 by the
route-scoped raw parser before the route runs, a body at exactly 64 KiB arrives as a bounded Buffer,
a 70 KiB body on another route is still accepted by the global 1 MiB parser, and the source order in
`server.mjs` puts the webhook bound before the global parser.

Full repository suite in this worktree, after `npm install` (the repository ships no lockfile):
**2532 tests, 2532 pass, 0 fail**. The two route-count assertions in `tests/command-routes.test.mjs`
and `tests/ax-openapi-contract.test.mjs` were updated from 115 to 116 because this mission mounts one
new route; that is the only change either test needed.

## 10. Dependency and license audit

**Nothing was added to `package.json`.** The pilot runs on Node's built-in `fetch`, `crypto` and
`AbortSignal`, so the footprint is zero packages and zero transitive licenses.

For the deferred Spectrum path, from the published packages:

| Package | Version inspected | License | Notes |
| --- | --- | --- | --- |
| `spectrum-ts` | 12.11.0 | MIT | Re-exports all providers; pulls every provider package. |
| `@spectrum-ts/core` | 12.17.0 | Apache-2.0 | Deps: `vcf`, `zod@^4.2.1`, `marked@^18`, `uncrypto`, `mime-types`, `@photon-ai/otel`, `@photon-ai/proto`, `open-graph-scraper`, `@repeaterjs/repeater`. ~612 KB unpacked, ESM, no `engines` field. |
| `@spectrum-ts/telegram` | 12.17.0 | Apache-2.0 | Deps: `zod`, `marked`, `@photon-ai/telegram-ts@10.0.0`; peer `@spectrum-ts/core ^12`, `typescript ^5 || ^6`. |

Compatibility: ESM only, so it must be loaded through dynamic `import()` (which is exactly how
`createSpectrumTransport` loads it) and not required from CJS. Built against Node 24, which is
compatible with Habitat's `>=22.13` runtime but untested here for the reasons in §3. Apache-2.0 is
compatible with this repository; the transitive set (including `open-graph-scraper` and an OpenTelemetry
dependency) is the real cost, and is why it is not installed speculatively.

## 11. Memory and startup cost

Measured for the shipped pilot:

* Module: 683 lines / 29,322 bytes of source. No top-level I/O, no timers, no top-level `await`, one
  transitive import (`ax-message-channel.mjs`, already loaded by the bridge).
* Per service: one closure, one `Set` of allowlisted ids, one `Map` of per-sender timestamps bounded by
  `rateMax` entries per sender, and one small status object built on demand.
* Startup: no SDK import, no socket, no DNS, no polling. The only new startup work is reading nine
  environment strings and comparing them; the webhook route is registered conditionally.
* Requests: one JSON body, one D1 write plus one outbound HTTPS request per accepted message.

For comparison, the deferred `spectrum-ts` path would import ~612 KB + transitive packages, start a
WebSocket-capable client and require a cloud project. That is the memory and operational cost the $0
pilot avoids.

## 12. Known limits

* Telegram only. Typed text and commands; no media, no attachments, no edits-as-new-messages.
* Private chats only. Groups, supergroups and channels are refused, even for an allowlisted sender,
  because `/inbox` and `/status` would be disclosed to every member.
* Replies are at most once (§7b). After a crash in the record-to-send window the owner sees the
  message in `/inbox` but may not receive a reply; this is not silently retried, by design.
* The rate limiter is per process and in memory; D1 remains the durable record, and the channel
  enforces its own window.
* Notification pushes need `HABITAT_PHOTON_OWNER_CHAT_ID`; without it `deliverPending` reports
  `owner_chat_id_missing` and nothing is silently dropped.
* `spectrum` provider is code-complete against the published SDK shape but **unverified** against a
  live Spectrum Cloud project, and therefore not claimed as supported.
