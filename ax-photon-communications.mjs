import { createHash, timingSafeEqual } from "node:crypto";
import { redactMessageText, MESSAGE_LIMITS } from "./ax-message-channel.mjs";

/**
 * Photon / Spectrum communications transport for Habitat AX.
 *
 * What this is: a *transport* in front of the one durable Ax <-> NEXUS message channel that already
 * exists (`ax-message-channel.mjs` + `d1-ax-message-repository.mjs`). It owns no queue, no memory, no
 * agent and no authorization system. Every inbound message becomes an ordinary channel record, and
 * every record keeps its correlation id, so Telegram, the cockpit and the relay all read one history.
 *
 * What this is deliberately not: an approval surface. A messaging identity is never an AX command
 * credential. The sender allowlist is a separate, explicit list; the text of a message is never an
 * authorization source; and the consequential verbs below are refused by name before anything is
 * stored or dispatched. Owner approval stays behind the paired-device path.
 *
 * Providers:
 *   - `telegram`  Telegram Bot API over HTTPS. Inbound is a webhook POST that Telegram signs with a
 *                 secret token header. Outbound is `sendMessage`. No Telegram SDK, no dependency.
 *   - `spectrum`  Photon `spectrum-ts`. Optional and lazily imported. Per Photon's own documentation
 *                 the Telegram provider receives inbound through Fusor, which requires a Spectrum
 *                 Cloud project, so this provider reports `spectrum_cloud_required` (and
 *                 `spectrum_sdk_not_installed` when the package is absent) instead of pretending to
 *                 work. See docs/PHOTON_COMMUNICATIONS.md for the evidence and the decision.
 *
 * There is no polling loop, no timer and no background connection anywhere in this module: with
 * `HABITAT_PHOTON_ENABLED` unset, nothing is constructed, imported or contacted.
 */

export const PHOTON_PROVIDERS = Object.freeze(["telegram", "spectrum"]);

/** Read-only pilot commands. Anything else is recorded, refused, or answered without acting. */
export const PHOTON_ALLOWED_COMMANDS = Object.freeze(["/help", "/status", "/inbox"]);

/**
 * Consequential verbs. These are refused by name, before storage and before any transport reply is
 * composed from them. They are listed so the refusal is explicit and testable, not incidental.
 */
export const PHOTON_REFUSED_COMMANDS = Object.freeze([
  "/approve",
  "/deny",
  "/deploy",
  "/release",
  "/purchase",
  "/pay",
  "/execute",
  "/run",
  "/shell",
  "/migrate",
  "/credential",
  "/credentials",
  "/secret",
  "/autonomy",
  "/stop",
  "/pause",
  "/resume",
  "/reset",
  "/grant"
]);

/**
 * The hard byte cap for one inbound webhook. Exported so the server bootstrap can bound the body
 * *before* the global JSON parser reads it, instead of checking a size after parsing.
 */
export const PHOTON_WEBHOOK_BODY_LIMIT = 64 * 1024;

export const PHOTON_LIMITS = Object.freeze({
  inboundChars: 3500,
  outboundChars: 3500,
  supportChars: 300,
  rateMax: 20,
  rateWindowMs: 60_000,
  inboxItems: 5,
  inboxBodyChars: 140,
  deliveryAttempts: 3,
  // A Telegram update that carries one text message is a few hundred bytes. Enforced by the
  // route-scoped raw parser before parsing, by content-length in the adapter, and again on the parsed
  // body, so a hostile delivery never reaches the inbox, D1 or a provider.
  webhookMaxBytes: PHOTON_WEBHOOK_BODY_LIMIT
});

const TELEGRAM_SECRET_HEADER = "x-telegram-bot-api-secret-token";

function clean(value, max) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function flag(value) {
  return String(value ?? "").trim().toLowerCase() === "true";
}

function nowIso(clock) {
  const value = clock();
  return value instanceof Date ? value.toISOString() : String(value);
}

/**
 * The bot token is part of the request path, so a plaintext origin would put it on the wire. Only
 * https is accepted; plain http survives solely for a loopback test double, never for a real host.
 */
export function isSecureTelegramOrigin(value, { allowInsecureLoopback = false } = {}) {
  let parsed;
  try { parsed = new URL(String(value ?? "")); } catch { return false; }
  // The token already travels in the path, so any credential, query or fragment is a request shape
  // the Bot API never needs and this transport refuses to construct.
  if (parsed.username || parsed.password) return false;
  if (parsed.search) return false;
  if (parsed.hash) return false;
  // Base-path policy: the transport appends `/bot<token>/<method>` to the origin root, so a subpath
  // is a misconfiguration. Accepting one would silently send the token to a different endpoint.
  if (parsed.pathname !== "/" && parsed.pathname !== "") return false;
  if (parsed.protocol === "https:") return true;
  // Plain http is test-only and loopback-only, and it is reachable only through an explicit
  // constructor option. No environment variable can enable it.
  if (!allowInsecureLoopback || parsed.protocol !== "http:") return false;
  return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsed.hostname);
}

/**
 * Route-scoped, pre-parse body bound for the Photon webhook.
 *
 * The server's global parser is `express.json({ limit: "1mb" })`, which runs before the bridge mounts
 * any route, so a 64 KiB check inside the adapter could only ever inspect an already-parsed 1 MiB
 * body. These two middlewares are registered ahead of that parser for this path only: the raw parser
 * refuses anything over the cap before reading it, and the guard turns the parser's own failure into
 * a small JSON 413. No other route is touched.
 */
export function photonWebhookMiddleware(express) {
  const raw = express.raw({ type: () => true, limit: PHOTON_WEBHOOK_BODY_LIMIT });
  const guard = (error, _req, res, next) => {
    if (error && (error.type === "entity.too.large" || error.status === 413)) {
      res.status(413).json({ ok: false, code: "payload_too_large" });
      return;
    }
    next(error);
  };
  return { raw, guard };
}

/** Constant-time comparison that does not leak length through an early return. */
function sameSecret(presented, expected) {
  const left = createHash("sha256").update(String(presented ?? ""), "utf8").digest();
  const right = createHash("sha256").update(String(expected ?? ""), "utf8").digest();
  return timingSafeEqual(left, right);
}

/** Numeric Telegram user ids only. A malformed list is an empty list, never a wildcard. */
export function parseTelegramAllowlist(value) {
  const raw = String(value ?? "").split(",").map(item => item.trim()).filter(Boolean);
  const ids = raw.filter(item => /^\d{4,20}$/.test(item));
  return { ids, invalid: raw.filter(item => !/^\d{4,20}$/.test(item)) };
}

/**
 * Configuration, read once. Only `configured` booleans leave this function; the bot token, the
 * webhook secret and any project secret stay in the closure and never reach status output or logs.
 */
export function readPhotonConfig(env = {}) {
  const allowlist = parseTelegramAllowlist(env.HABITAT_PHOTON_ALLOWED_TELEGRAM_USERS);
  const telegramToken = String(env.HABITAT_PHOTON_TELEGRAM_BOT_TOKEN || env.SPECTRUM_TELEGRAM_BOT_TOKEN || "").trim();
  const webhookSecret = String(env.HABITAT_PHOTON_WEBHOOK_SECRET || env.SPECTRUM_TELEGRAM_WEBHOOK_SECRET || "").trim();
  const projectId = String(env.HABITAT_PHOTON_PROJECT_ID || env.SPECTRUM_PROJECT_ID || "").trim();
  const projectSecret = String(env.HABITAT_PHOTON_PROJECT_SECRET || env.SPECTRUM_PROJECT_SECRET || "").trim();
  return {
    enabled: flag(env.HABITAT_PHOTON_ENABLED),
    provider: clean(env.HABITAT_PHOTON_PROVIDER || "telegram", 32).toLowerCase() || "telegram",
    allowedUsers: allowlist.ids,
    allowlistInvalid: allowlist.invalid,
    telegramToken,
    webhookSecret,
    projectId,
    projectSecret,
    ownerChatId: /^\d{4,20}$/.test(String(env.HABITAT_PHOTON_OWNER_CHAT_ID || "").trim())
      ? String(env.HABITAT_PHOTON_OWNER_CHAT_ID).trim()
      : null,
    telegramBaseUrl: String(env.HABITAT_PHOTON_TELEGRAM_BASE_URL || "https://api.telegram.org").replace(/\/+$/, ""),
    limits: {
      inboundChars: PHOTON_LIMITS.inboundChars,
      outboundChars: PHOTON_LIMITS.outboundChars,
      rateMax: PHOTON_LIMITS.rateMax,
      rateWindowMs: PHOTON_LIMITS.rateWindowMs
    }
  };
}

/**
 * The reason this transport cannot run, or null when it can. Ordered so the first missing fact is the
 * one reported: an operator fixes configuration in the order it is checked.
 */
export function photonUnavailableReason(config, { spectrumInstalled = false } = {}) {
  if (!config.enabled) return "disabled_by_config";
  if (!PHOTON_PROVIDERS.includes(config.provider)) return "provider_not_supported";
  if (config.allowlistInvalid.length) return "allowlist_malformed";
  if (!config.allowedUsers.length) return "sender_allowlist_missing";
  if (!config.webhookSecret) return "webhook_secret_missing";
  if (config.provider === "telegram" && !config.telegramToken) return "bot_token_missing";
  if (config.provider === "spectrum") {
    // Photon's Telegram provider receives inbound through Fusor, which needs a Spectrum project.
    // Saying so is better than mounting a webhook that can never deliver a single message.
    if (!config.projectId || !config.projectSecret) return "spectrum_cloud_required";
    if (!spectrumInstalled) return "spectrum_sdk_not_installed";
  }
  return null;
}

/**
 * Telegram Bot API transport. Two methods, HTTPS only, no SDK and no background work.
 *
 * `send` is the only function that performs network I/O, and it is only reachable after the
 * allowlist, the size check and the durable record have all succeeded.
 */
export function createTelegramTransport({
  token,
  baseUrl = "https://api.telegram.org",
  fetchImpl = fetch,
  timeoutMs = 10_000,
  allowInsecureLoopback = false
} = {}) {
  const credential = String(token || "").trim();
  const root = String(baseUrl || "").replace(/\/+$/, "");
  if (!isSecureTelegramOrigin(root, { allowInsecureLoopback })) {
    // Fail closed without sending: an insecure origin means the token would be transmitted in
    // cleartext, so this transport reports the fault instead of ever attempting a request.
    return Object.freeze({
      name: "telegram",
      durable: false,
      insecure: true,
      async send() { return { ok: false, code: "insecure_base_url" }; }
    });
  }

  async function call(method, payload) {
    if (!credential) return { ok: false, code: "bot_token_missing" };
    let response;
    try {
      response = await fetchImpl(root + "/bot" + encodeURIComponent(credential) + "/" + method, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        // A redirect would re-send the token-bearing URL to whatever host it names, so the request
        // fails instead of following one. The caller sees a failed delivery, never a second request.
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      return { ok: false, code: "transport_error", detail: clean(error?.message || error, 160) };
    }
    let body = null;
    try { body = await response.json(); } catch { body = null; }
    if (!response.ok || body?.ok !== true) {
      return {
        ok: false,
        code: "transport_refused",
        status: response.status,
        // Telegram's description is diagnostic text, never a credential.
        detail: clean(body?.description || "telegram request failed", 160)
      };
    }
    return { ok: true, result: body.result ?? null };
  }

  return Object.freeze({
    name: "telegram",
    durable: false,
    async send({ conversationId, text } = {}) {
      if (!conversationId) return { ok: false, code: "conversation_required" };
      const bounded = redactMessageText(text, PHOTON_LIMITS.outboundChars);
      if (!bounded) return { ok: false, code: "empty_reply" };
      return call("sendMessage", { chat_id: conversationId, text: bounded, disable_web_page_preview: true });
    }
  });
}

/**
 * Optional Spectrum transport. Never imported at module load: `import("spectrum-ts")` happens only
 * when the operator has chosen that provider, has cloud credentials, and has installed the package.
 * The failure mode is a reported reason, not a crash and not a silent downgrade.
 */
export async function createSpectrumTransport({ config, importImpl = name => import(name) } = {}) {
  if (!config.enabled || config.provider !== "spectrum") {
    return { ok: false, code: "provider_disabled" };
  }
  if (!config.projectId || !config.projectSecret) {
    return { ok: false, code: "spectrum_cloud_required" };
  }
  let sdk;
  try {
    sdk = await importImpl("spectrum-ts");
  } catch {
    return { ok: false, code: "spectrum_sdk_not_installed" };
  }
  const Spectrum = sdk?.Spectrum;
  const telegramConfig = sdk?.telegram?.config;
  if (typeof Spectrum !== "function" || typeof telegramConfig !== "function") {
    return { ok: false, code: "spectrum_sdk_shape_unexpected" };
  }
  let app;
  try {
    app = await Spectrum({
      projectId: config.projectId,
      projectSecret: config.projectSecret,
      providers: [telegramConfig({ botToken: config.telegramToken || undefined })],
      webhookSecret: config.webhookSecret
    });
  } catch (error) {
    return { ok: false, code: "spectrum_startup_failed", detail: clean(error?.message || error, 160) };
  }
  return {
    ok: true,
    transport: Object.freeze({
      name: "spectrum",
      durable: true,
      // Outbound uses the same space the inbound message arrived on, so a reply lands in the same
      // conversation by construction rather than by a guessed identifier.
      async send({ space, conversationId, text } = {}) {
        const bounded = redactMessageText(text, PHOTON_LIMITS.outboundChars);
        if (!bounded) return { ok: false, code: "empty_reply" };
        try {
          if (space && typeof space.send === "function") { await space.send(bounded); return { ok: true }; }
          if (!conversationId) return { ok: false, code: "conversation_required" };
          return { ok: false, code: "spectrum_space_required" };
        } catch (error) {
          return { ok: false, code: "transport_error", detail: clean(error?.message || error, 160) };
        }
      }
    })
  };
}

function commandOf(text) {
  const first = clean(text, 80).split(" ")[0].toLowerCase();
  if (!first.startsWith("/")) return null;
  // "/status@habitat_bot" is how Telegram addresses a command in a group.
  return first.split("@")[0].slice(0, 40);
}

/** Normalize one Telegram update. Returns null for updates that carry no owner-typed text. */
export function normalizeTelegramUpdate(update) {
  if (!update || typeof update !== "object") return null;
  const message = update.message || update.edited_message || null;
  if (!message || typeof message !== "object") return null;
  const from = message.from || {};
  const chat = message.chat || {};
  const text = typeof message.text === "string" ? message.text : "";
  if (!text.trim()) return null;
  if (from.is_bot === true) return null;
  const senderId = String(from.id ?? "").trim();
  const conversationId = String(chat.id ?? "").trim();
  const messageId = String(message.message_id ?? "").trim();
  if (!senderId || !conversationId || !messageId) return null;
  return {
    provider: "telegram",
    senderId,
    conversationId,
    messageId,
    text,
    receivedAt: message.date ? new Date(Number(message.date) * 1000).toISOString() : null,
    // Reported verbatim, never defaulted. A missing type is not treated as private: the caller in
    // handleInbound refuses anything that is not an explicit private conversation.
    chatType: clean(chat.type, 20).toLowerCase() || null
  };
}

function formatHelp() {
  return [
    "Habitat AX — read-only pilot",
    "",
    "Available:",
    "  /help    this message",
    "  /status  current Habitat status",
    "  /inbox   recent messages",
    "",
    "Anything else is recorded as a note or question for the owner's review. It does not start work.",
    "Approvals, deployments, purchases and credentials are not available from messaging. They stay"
  ].join("\n") + " behind the owner's paired-device authorization in the Habitat cockpit.";
}

function formatStatus(status) {
  if (!status || typeof status !== "object") return "Status is unavailable right now.";
  const lines = ["Habitat status"];
  const commit = clean(status.commit, 12);
  if (commit) lines.push("commit: " + commit);
  const environment = clean(status.environment, 40);
  if (environment) lines.push("environment: " + environment);
  const control = clean(status.control, 20);
  if (control) lines.push("execution: " + control);
  const scheduler = clean(status.scheduler, 40);
  if (scheduler) lines.push("scheduler: " + scheduler);
  const queue = status.queue;
  if (queue && typeof queue === "object") {
    lines.push("queue: " + Number(queue.queued || 0) + " queued, " + Number(queue.working || 0) + " working");
  }
  const autonomy = clean(status.autonomy, 40);
  if (autonomy) lines.push("autonomy: " + autonomy);
  return redactMessageText(lines.join("\n"), PHOTON_LIMITS.outboundChars);
}

function formatInbox(messages) {
  const rows = Array.isArray(messages) ? messages.slice(0, PHOTON_LIMITS.inboxItems) : [];
  if (!rows.length) return "Inbox is empty.";
  const lines = ["Recent messages"];
  for (const row of rows) {
    const kind = clean(row.kind, 20) || "note";
    const status = clean(row.status, 20) || "unknown";
    const body = clean(row.body, PHOTON_LIMITS.inboxBodyChars) || "(no body)";
    lines.push("- " + kind + " / " + status + ": " + body);
  }
  return redactMessageText(lines.join("\n"), PHOTON_LIMITS.outboundChars);
}

/**
 * The service. `channel` is the existing durable message channel; `statusProvider` and
 * `inboxProvider` are read-only callbacks injected by the deployment (and by tests).
 */
export function createPhotonCommunications({
  env = {},
  channel = null,
  transport = null,
  notifications = null,
  statusProvider = null,
  inboxProvider = null,
  security = null,
  config = null,
  transportFactory = null,
  allowInsecureLoopback = false,
  now = () => new Date().toISOString(),
  nowMs = () => Date.now(),
  log = console
} = {}) {
  const settings = config || readPhotonConfig(env);
  const active = transport || (settings.provider === "telegram" && settings.telegramToken
    ? createTelegramTransport({
      token: settings.telegramToken,
      baseUrl: settings.telegramBaseUrl,
      allowInsecureLoopback: allowInsecureLoopback === true
    })
    : null);
  // An insecure base URL is a hard unavailable state, not a warning: the first message would put
  // the bot token on the wire in cleartext.
  const reason = active?.insecure === true
    ? "insecure_base_url"
    : photonUnavailableReason(settings, { spectrumInstalled: Boolean(transport) });
  const allowed = new Set(settings.allowedUsers);
  const recent = new Map();

  // One durable-history lookup, reused for every path so a refusal is recorded like any message.
  async function record({ kind, body, correlationId, idempotencyKey, metadata = null }) {
    if (!channel || typeof channel.submit !== "function") {
      return { ok: false, code: "message_channel_unavailable" };
    }
    return channel.submit({
      kind,
      body,
      correlationId,
      idempotencyKey,
      from: "ax",
      client: "photon-" + settings.provider
    });
  }

  async function audit(entry) {
    if (!security || typeof security.record !== "function") return;
    try { await security.record(entry); } catch { /* audit failure must not duplicate a reply */ }
  }

  function limited(senderId) {
    const at = nowMs();
    const windowStart = at - settings.limits.rateWindowMs;
    const stamps = (recent.get(senderId) || []).filter(stamp => stamp > windowStart);
    if (stamps.length >= settings.limits.rateMax) {
      recent.set(senderId, stamps);
      return true;
    }
    stamps.push(at);
    recent.set(senderId, stamps);
    return false;
  }

  function correlationFor(inbound) {
    // Stable per conversation, so every exchange from the same chat stays one thread and two
    // different chats can never share one.
    return "photon" + ":" + settings.provider + ":" + String(inbound.conversationId).slice(0, 60);
  }

  function idempotencyFor(inbound) {
    return "photon:" + settings.provider + ":" + inbound.conversationId + ":" + inbound.messageId;
  }

  async function reply(inbound, text) {
    if (!active || typeof active.send !== "function") return { ok: false, code: "transport_unavailable" };
    try {
      const receipt = await active.send({
        conversationId: inbound.conversationId,
        text,
        space: inbound.space || null
      });
      if (receipt?.ok === true) return { ok: true };
      return { ok: false, code: receipt?.code || "delivery_failed", detail: clean(receipt?.detail || "", 160) };
    } catch (error) {
      return { ok: false, code: "delivery_failed", detail: clean(error?.message || error, 160) };
    }
  }

  async function reportDeliveryFailure(inbound, outcome) {
    if (!notifications || typeof notifications.record !== "function") return;
    try {
      await notifications.record({
        type: "photon.delivery_failed",
        severity: "warning",
        title: "A Telegram reply could not be delivered",
        body: "conversation " + String(inbound.conversationId).slice(0, 40) + " failed: " + clean(outcome?.code || outcome?.detail || "delivery_failed", 160),
        dedupeKey: "photon-delivery:" + idempotencyFor(inbound)
      });
    } catch { /* the failure is already returned to the caller */ }
  }

  /**
   * The transport-neutral inbound entry point. A webhook adapter, a test or a future provider all
   * call this with the same shape; nothing below depends on Telegram's payload.
   */
  async function handleInbound(inbound) {
    if (reason) return { ok: false, code: reason, status: 503 };
    if (!inbound || typeof inbound !== "object") return { ok: false, code: "invalid_inbound" };
    const senderId = String(inbound.senderId ?? "").trim();
    const conversationId = String(inbound.conversationId ?? "").trim();
    const messageId = String(inbound.messageId ?? "").trim();
    if (!senderId || !conversationId || !messageId) return { ok: false, code: "invalid_inbound" };

    // 1. Identity. The allowlist is the only source of authorization, and a missing or malformed
    //    entry list means nobody is authorized.
    if (!allowed.size) return { ok: false, code: "sender_allowlist_missing", status: 503 };
    if (!allowed.has(senderId)) {
      await audit({
        category: "photon.sender_rejected",
        severity: "medium",
        outcome: "denied",
        actor: "photon",
        summary: "A message from an unlisted sender was refused",
        evidence: JSON.stringify({ provider: settings.provider, conversationId: clean(conversationId, 20) })
      });
      return { ok: false, code: "sender_not_allowed", status: 403 };
    }

    // 1b. The pilot is a private owner conversation and nothing else. A group, supergroup or channel
    //     would disclose /inbox and /status to every member, and a conversation that is not the
    //     sender's own chat would redirect answers elsewhere. Both are refused here, before any
    //     inbox read, status read, durable write or outbound reply.
    const chatType = String(inbound.chatType ?? "").trim().toLowerCase();
    if (chatType !== "private" || conversationId !== senderId) {
      await audit({
        category: "photon.conversation_rejected",
        severity: "high",
        outcome: "denied",
        actor: "photon",
        summary: "A message outside a private owner conversation was refused",
        evidence: JSON.stringify({
          provider: settings.provider,
          chatType: chatType || null,
          sameConversation: conversationId === senderId
        })
      });
      return { ok: false, code: "conversation_not_private", status: 403 };
    }

    // 2. Bounds, before any storage. A too-large body is refused and not truncated silently.
    const text = String(inbound.text ?? "");
    if (!text.trim()) return { ok: false, code: "empty_body", status: 400 };
    if (text.length > settings.limits.inboundChars) {
      return { ok: false, code: "message_too_large", status: 413, limit: settings.limits.inboundChars };
    }

    // 3. Rate, per sender, in memory only; the durable channel enforces its own window too.
    if (limited(senderId)) return { ok: false, code: "rate_limited", status: 429 };

    const command = commandOf(text);
    if (command && PHOTON_REFUSED_COMMANDS.includes(command)) {
      const refusal = "That action is not available from messaging. Approvals, deployments, purchases, " +
        "migrations and credential changes stay behind the owner's paired-device authorization in Habitat.";
      const recorded = await record({
        kind: "note",
        body: "[refused " + command + "] " + text,
        correlationId: correlationFor(inbound),
        idempotencyKey: idempotencyFor(inbound)
      });
      if (recorded.ok === false) return { ok: false, code: recorded.code || "message_channel_unavailable", status: 503 };
      // A redelivery cannot tell whether the first refusal reached Telegram. No second reply is sent
      // (Telegram has no idempotent send), and the outcome is reported as unknown rather than claimed.
      if (recorded.replayed === true) return { ok: true, duplicate: true, refused: command, replyOutcome: "unknown" };
      const sent = await reply(inbound, refusal);
      if (!sent.ok) await reportDeliveryFailure(inbound, sent);
      await audit({
        category: "photon.command_refused",
        severity: "high",
        outcome: "denied",
        actor: "photon",
        correlationId: correlationFor(inbound),
        summary: "A consequential command was refused: " + command,
        evidence: JSON.stringify({ provider: settings.provider })
      });
      return { ok: sent.ok, refused: command, delivered: sent.ok, code: sent.ok ? null : sent.code };
    }

    // 4. Durable record. The key is derived from the provider's own message id, so a redelivered
    //    webhook replays the original row instead of creating a second one.
    const kind = command && PHOTON_ALLOWED_COMMANDS.includes(command) ? "note" : "question";
    const body = command ? text : "[question] " + text;
    const recorded = await record({
      kind,
      body,
      correlationId: correlationFor(inbound),
      idempotencyKey: idempotencyFor(inbound)
    });
    if (recorded.ok === false) return { ok: false, code: recorded.code || "message_channel_unavailable", status: 503 };
    if (recorded.replayed === true) {
      // The durable record proves exactly one entry in the shared history. It does not prove the first
      // reply reached Telegram, and Telegram offers no idempotent send, so a resend here would produce
      // duplicate answers on ordinary webhook retries. The reply is therefore at most once and this
      // outcome is reported as unknown, with the message still visible through /inbox and the cockpit.
      return { ok: true, duplicate: true, messageId: recorded.message?.id || null, replyOutcome: "unknown" };
    }

    // 5. Compose the answer. Read-only by construction: these callbacks can only read.
    let answer;
    if (command === "/help") answer = formatHelp();
    else if (command === "/status") {
      let snapshot = null;
      try { snapshot = statusProvider ? await statusProvider() : null; } catch { snapshot = null; }
      answer = formatStatus(snapshot);
    } else if (command === "/inbox") {
      let listed = null;
      try { listed = inboxProvider ? await inboxProvider({ limit: PHOTON_LIMITS.inboxItems }) : null; } catch { listed = null; }
      answer = formatInbox(Array.isArray(listed) ? listed : listed?.messages);
    } else if (command) {
      answer = "Unknown command " + command + ". Use /help. This message was recorded; it does not start work.";
    } else {
      answer = "Recorded as a question for the owner. Messaging cannot start work, approve it, or change Habitat.";
    }

    const sent = await reply(inbound, answer);
    if (!sent.ok) {
      await reportDeliveryFailure(inbound, sent);
      // The inbound message is durable even when the reply failed; say so instead of claiming success.
      return { ok: false, code: sent.code || "delivery_failed", messageId: recorded.message?.id || null, delivered: false };
    }
    await audit({
      category: "photon.message_handled",
      severity: "info",
      outcome: "allowed",
      actor: "photon",
      correlationId: correlationFor(inbound),
      summary: "A Telegram message was handled: " + (command || "free text"),
      evidence: JSON.stringify({ provider: settings.provider, kind })
    });
    return { ok: true, duplicate: false, command: command || null, messageId: recorded.message?.id || null, delivered: true };
  }

  /**
   * Verify and handle exactly one Telegram webhook delivery.
   *
   * The signature is Telegram's `X-Telegram-Bot-Api-Secret-Token` header, which the Bot API sets from
   * the `secret_token` given to setWebhook. Nothing in the body can authenticate itself.
   */
  async function handleWebhook({ headers = {}, body = null, rawBody = null } = {}) {
    if (reason) return { status: 503, body: { ok: false, code: reason, error: "The Photon transport is not available." } };
    // Bounded before parsing and again after: a delivery that is not one small update never reaches
    // the inbox, the status callbacks or D1.
    const declared = Number(headers["content-length"] ?? headers["Content-Length"] ?? 0);
    if (Number.isFinite(declared) && declared > PHOTON_LIMITS.webhookMaxBytes) {
      return { status: 413, body: { ok: false, code: "payload_too_large" } };
    }
    if (typeof rawBody === "string" && rawBody.length > PHOTON_LIMITS.webhookMaxBytes) {
      return { status: 413, body: { ok: false, code: "payload_too_large" } };
    }
    const presented = typeof headers[TELEGRAM_SECRET_HEADER] === "string"
      ? headers[TELEGRAM_SECRET_HEADER]
      : headers[TELEGRAM_SECRET_HEADER.toUpperCase()];
    if (!settings.webhookSecret || !sameSecret(presented || "", settings.webhookSecret)) {
      await audit({
        category: "photon.webhook_rejected",
        severity: "high",
        outcome: "denied",
        actor: "photon",
        summary: "A webhook delivery failed secret verification",
        evidence: JSON.stringify({ provider: settings.provider, headerPresent: Boolean(presented) })
      });
      return { status: 401, body: { ok: false, code: "webhook_secret_invalid" } };
    }
    let update = body;
    if (update === null && typeof rawBody === "string") {
      try { update = JSON.parse(rawBody); } catch { return { status: 400, body: { ok: false, code: "invalid_json" } }; }
    }
    if (!update || typeof update !== "object") return { status: 400, body: { ok: false, code: "invalid_update" } };
    if (JSON.stringify(update).length > PHOTON_LIMITS.webhookMaxBytes) {
      return { status: 413, body: { ok: false, code: "payload_too_large" } };
    }
    const inbound = normalizeTelegramUpdate(update);
    if (!inbound) return { status: 200, body: { ok: true, ignored: "no_text_message" } };
    const outcome = await handleInbound(inbound);
    return {
      status: outcome.status || (outcome.ok ? 200 : outcome.code === "sender_not_allowed" ? 403 : 400),
      body: {
        ok: outcome.ok === true,
        code: outcome.code || null,
        duplicate: outcome.duplicate === true,
        delivered: outcome.delivered === true
      }
    };
  }

  /**
   * Deliver pending external notifications over this transport.
   *
   * Reuses the existing notification outbox: its own bounded attempts, backoff and claim lease. This
   * function adds no timer and no loop of its own — the caller (an existing tick or an owner action)
   * decides when delivery is attempted.
   */
  async function deliverPending({ limit = 20 } = {}) {
    if (reason) return { ok: false, code: reason, delivered: 0, failed: 0, skipped: 0, uncertain: 0 };
    if (!notifications || typeof notifications.deliverPending !== "function") {
      return { ok: false, code: "notifications_not_configured", delivered: 0, failed: 0, skipped: 0, uncertain: 0 };
    }
    if (!settings.ownerChatId) {
      return { ok: false, code: "owner_chat_id_missing", delivered: 0, failed: 0, skipped: 0, uncertain: 0 };
    }
    return notifications.deliverPending({
      limit,
      deliver: async (notification, { idempotencyKey } = {}) => {
        const title = clean(notification?.title, 120);
        const body = clean(notification?.body, 500);
        const text = redactMessageText([title, body].filter(Boolean).join("\n"), PHOTON_LIMITS.outboundChars);
        if (!text) return { ok: false, code: "empty_notification" };
        const receipt = await active.send({ conversationId: settings.ownerChatId, text });
        return receipt?.ok === true
          // The stable key is echoed so a reclaim after a crash is recognisably the same delivery.
          ? { ok: true, idempotencyKey }
          : { ok: false, code: receipt?.code || "delivery_failed" };
      }
    });
  }

  function status() {
    const live = active && typeof active.send === "function";
    return {
      ok: true,
      transport: "photon",
      enabled: settings.enabled,
      provider: settings.provider,
      state: reason ? (reason === "disabled_by_config" ? "disabled" : "unavailable") : live ? "ready" : "unavailable",
      reason,
      configured: {
        telegramToken: Boolean(settings.telegramToken),
        webhookSecret: Boolean(settings.webhookSecret),
        projectId: Boolean(settings.projectId),
        projectSecret: Boolean(settings.projectSecret),
        ownerChatId: Boolean(settings.ownerChatId)
      },
      senderAllowlist: { count: settings.allowedUsers.length },
      capabilities: {
        commands: [...PHOTON_ALLOWED_COMMANDS],
        refused: [...PHOTON_REFUSED_COMMANDS],
        readOnly: true,
        approvals: false,
        execution: false,
        controlPlane: false
      },
      chrome: {
        inbound: settings.provider === "telegram" ? "telegram_webhook" : "spectrum_fusor",
        outbound: live ? "bot_api" : null,
        polling: false,
        backgroundTimers: 0,
        insecureBaseUrl: active?.insecure === true,
        privateConversationOnly: true
      },
      // Stated, not implied. Telegram has no idempotent sendMessage, so a reply cannot be exactly once.
      delivery: {
        inboundHistory: "exactly_one_record_per_provider_message_id",
        replies: "best_effort_at_most_once",
        exactlyOnce: false,
        uncertainWindow:
          "after the durable record and before sendMessage: the retry is suppressed as a duplicate, " +
          "no second reply is sent, and the message remains visible in /inbox and the cockpit"
      },
      limits: { ...settings.limits }
    };
  }

  return Object.freeze({
    provider: settings.provider,
    state: () => status(),
    readiness: () => reason,
    handleInbound,
    handleWebhook,
    deliverPending,
    formatHelp,
    formatStatus,
    formatInbox,
    telegramSecretHeader: TELEGRAM_SECRET_HEADER,
    // Exposed for tests and for a future provider that needs the same mapping rules.
    mapping: { parseTelegramAllowlist, normalizeTelegramUpdate, commandOf }
  });
}

/** Notification events this transport is meant to carry. Names match `ax-notifications.mjs`. */
export const PHOTON_OUTBOUND_EVENTS = Object.freeze([
  "system.recovery",
  "run.completed",
  "run.failed",
  "run.needs_approval",
  "task.failed",
  "task.approval_required"
]);

export const PHOTON_MESSAGE_LIMITS = MESSAGE_LIMITS;
