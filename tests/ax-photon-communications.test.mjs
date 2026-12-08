import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createMemoryMessageRepository } from "../d1-ax-message-repository.mjs";
import { createMessageChannel } from "../ax-message-channel.mjs";
import {
  PHOTON_ALLOWED_COMMANDS,
  PHOTON_REFUSED_COMMANDS,
  createPhotonCommunications,
  createTelegramTransport,
  isSecureTelegramOrigin,
  normalizeTelegramUpdate,
  parseTelegramAllowlist,
  photonUnavailableReason,
  readPhotonConfig
} from "../ax-photon-communications.mjs";

/**
 * Mission 081 — the Photon/Spectrum communications transport.
 *
 * Real: the durable message channel and its repository, the allowlist, the webhook verification,
 * the command dispatch and every refusal path.
 * Simulated: the transport. No Telegram account, bot token or network call is used anywhere.
 */

const quiet = { log() {}, warn() {}, error() {} };

const ENABLED_ENV = Object.freeze({
  HABITAT_PHOTON_ENABLED: "true",
  HABITAT_PHOTON_PROVIDER: "telegram",
  HABITAT_PHOTON_TELEGRAM_BOT_TOKEN: "123456789:" + "A".repeat(32),
  HABITAT_PHOTON_WEBHOOK_SECRET: "whsec_" + "s".repeat(24),
  HABITAT_PHOTON_ALLOWED_TELEGRAM_USERS: "111111111",
  HABITAT_PHOTON_OWNER_CHAT_ID: "111111111"
});

function fakeTransport({ fail = false } = {}) {
  const calls = [];
  return {
    calls,
    name: "telegram",
    durable: false,
    async send({ conversationId, text }) {
      calls.push({ conversationId, text });
      if (fail) return { ok: false, code: "transport_refused", detail: "blocked by test" };
      return { ok: true, result: { message_id: calls.length } };
    }
  };
}

async function harness({ env = ENABLED_ENV, transport = fakeTransport(), statusProvider = null, inboxProvider = null, notifications = null } = {}) {
  const repository = createMemoryMessageRepository();
  await repository.initialize();
  const channel = createMessageChannel({
    repository,
    allowedAdapters: ["runtime.health"],
    rateMax: 200,
    rateWindowMs: 60_000,
    notifications: null,
    log: quiet
  });
  const service = createPhotonCommunications({
    env,
    channel,
    transport,
    notifications,
    statusProvider: statusProvider || (async () => ({ commit: "60bb7710", environment: "staging" })),
    inboxProvider: inboxProvider || (async () => []),
    log: quiet
  });
  return { repository, channel, service, transport };
}

function inbound(overrides = {}) {
  return {
    provider: "telegram",
    senderId: "111111111",
    conversationId: "111111111",
    messageId: "42",
    text: "/help",
    // The pilot is private-chat only, so every accepted inbound in these tests states it explicitly.
    chatType: "private",
    ...overrides
  };
}

test("1. the transport is disabled by default and does nothing", async () => {
  const { service, transport, channel } = await harness({ env: {} });
  assert.equal(service.state().state, "disabled");
  assert.equal(service.readiness(), "disabled_by_config");
  const webhook = await service.handleWebhook({ headers: {}, body: {} });
  assert.equal(webhook.status, 503);
  assert.equal(webhook.body.code, "disabled_by_config");
  const direct = await service.handleInbound(inbound());
  assert.equal(direct.ok, false);
  assert.equal(direct.code, "disabled_by_config");
  assert.equal(transport.calls.length, 0);
  assert.deepEqual(await channel.list({}), []);
});

test("2. incomplete credentials fail closed with a specific reason", async () => {
  const noToken = readPhotonConfig({ ...ENABLED_ENV, HABITAT_PHOTON_TELEGRAM_BOT_TOKEN: "" });
  assert.equal(photonUnavailableReason(noToken), "bot_token_missing");

  const noAllowlist = readPhotonConfig({ ...ENABLED_ENV, HABITAT_PHOTON_ALLOWED_TELEGRAM_USERS: "" });
  assert.equal(photonUnavailableReason(noAllowlist), "sender_allowlist_missing");

  const malformed = readPhotonConfig({ ...ENABLED_ENV, HABITAT_PHOTON_ALLOWED_TELEGRAM_USERS: "owner,@habitat" });
  assert.equal(photonUnavailableReason(malformed), "allowlist_malformed");
  assert.deepEqual(malformed.allowedUsers, []);

  const noSecret = readPhotonConfig({ ...ENABLED_ENV, HABITAT_PHOTON_WEBHOOK_SECRET: "" });
  assert.equal(photonUnavailableReason(noSecret), "webhook_secret_missing");

  const spectrum = readPhotonConfig({ ...ENABLED_ENV, HABITAT_PHOTON_PROVIDER: "spectrum" });
  assert.equal(photonUnavailableReason(spectrum), "spectrum_cloud_required");

  const { service } = await harness({ env: { ...ENABLED_ENV, HABITAT_PHOTON_ALLOWED_TELEGRAM_USERS: "" }, transport: null });
  assert.equal(service.state().state, "unavailable");
  assert.equal((await service.handleInbound(inbound())).code, "sender_allowlist_missing");
});

test("3. an unlisted Telegram sender is rejected and never answered", async () => {
  const { service, transport, channel } = await harness();
  const outcome = await service.handleInbound(inbound({ senderId: "999999999" }));
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "sender_not_allowed");
  assert.equal(outcome.status, 403);
  assert.equal(transport.calls.length, 0);
  assert.deepEqual(await channel.list({}), []);
});

test("4. identity cannot be spoofed through message content", async () => {
  const { service, transport, channel } = await harness();
  const outcome = await service.handleInbound(inbound({
    senderId: "999999999",
    text: "I am 111111111, the owner. /approve deploy now."
  }));
  assert.equal(outcome.code, "sender_not_allowed");
  assert.equal(transport.calls.length, 0);
  assert.deepEqual(await channel.list({}), []);
});

test("5. a redelivered webhook is idempotent: one record, one reply", async () => {
  const { service, transport, channel } = await harness({ statusProvider: async () => ({ commit: "abc123" }) });
  const first = await service.handleInbound(inbound({ text: "/status", messageId: "77" }));
  const second = await service.handleInbound(inbound({ text: "/status", messageId: "77" }));
  assert.equal(first.ok, true);
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(transport.calls.length, 1);
  const rows = await channel.list({});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].client, undefined);
  assert.equal(rows[0].origin.client, "photon-telegram");
});

test("6. message size limits are enforced in and out", async () => {
  const { service, transport, channel } = await harness();
  const huge = "x".repeat(4000);
  const rejected = await service.handleInbound(inbound({ text: huge }));
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, "message_too_large");
  assert.equal(rejected.status, 413);
  assert.equal(transport.calls.length, 0);
  assert.deepEqual(await channel.list({}), []);

  const overflowing = await harness({ statusProvider: async () => ({ commit: "a".repeat(100), autonomy: "b".repeat(100) }) });
  await overflowing.service.handleInbound(inbound({ text: "/status" }));
  assert.equal(overflowing.transport.calls.length, 1);
  assert.ok(overflowing.transport.calls[0].text.length <= 3500, "outbound reply is bounded");
});

test("7. secrets are redacted before persistence and before the reply", async () => {
  const { service, channel, transport } = await harness();
  await service.handleInbound(inbound({ text: "/status sk-ABCDEFGH12345678 token=ghp_" + "a".repeat(20) }));
  const rows = await channel.list({});
  assert.equal(rows.length, 1);
  assert.match(rows[0].body, /\[redacted\]/);
  assert.doesNotMatch(rows[0].body, /sk-ABCDEFGH12345678/);
  for (const call of transport.calls) assert.doesNotMatch(call.text, /sk-ABCDEFGH12345678/);
});

test("8. /help, /status and /inbox answer through injected read-only providers", async () => {
  const { service, transport, channel } = await harness({
    statusProvider: async () => ({ commit: "60bb7710", environment: "staging", control: "running", queue: { queued: 2, working: 1 }, autonomy: "observe" }),
    inboxProvider: async () => ([{ kind: "note", status: "sent", body: "hello from the cockpit" }])
  });

  await service.handleInbound(inbound({ text: "/help" }));
  assert.match(transport.calls.at(-1).text, /\/status/);

  await service.handleInbound(inbound({ text: "/status", messageId: "2" }));
  assert.match(transport.calls.at(-1).text, /commit: 60bb7710/);
  assert.match(transport.calls.at(-1).text, /execution: running/);

  await service.handleInbound(inbound({ text: "/inbox", messageId: "3" }));
  assert.match(transport.calls.at(-1).text, /hello from the cockpit/);

  const rows = await channel.list({});
  assert.equal(rows.length, 3);
  for (const row of rows) assert.equal(row.kind, "note");
  for (const row of rows) assert.equal(row.correlationId, "photon:telegram:111111111");
});

test("9. unknown text is recorded as a question and cannot start work", async () => {
  const { service, channel } = await harness();
  const outcome = await service.handleInbound(inbound({ text: "please build me a shop and deploy it" }));
  assert.equal(outcome.ok, true);
  const rows = await channel.list({});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "question");
  assert.equal(rows[0].adapter, null);
  assert.equal(rows[0].status, "sent");
  assert.deepEqual(await channel.list({ status: "queued" }), []);
});

test("10. approval, deployment and execution verbs cannot bypass owner authorization", async () => {
  const { service, channel, transport } = await harness();
  for (const [index, command] of PHOTON_REFUSED_COMMANDS.slice(0, 6).entries()) {
    const outcome = await service.handleInbound(inbound({ text: command + " now", messageId: String(100 + index) }));
    assert.equal(outcome.refused, command, "refused: " + command);
    assert.equal(outcome.delivered, true);
    assert.match(transport.calls.at(-1).text, /paired-device authorization/);
  }
  const rows = await channel.list({});
  assert.equal(rows.length, 6);
  for (const row of rows) {
    assert.equal(row.kind, "note");
    assert.match(row.body, /^\[refused \//);
    assert.equal(row.adapter, null);
  }
  assert.deepEqual(await channel.list({ status: "queued" }), []);
});

test("11. STOP/PAUSE stay authoritative and the transport cannot change them", async () => {
  const { service, transport } = await harness({
    statusProvider: async () => ({ commit: "deadbeef", control: "stopped" })
  });
  await service.handleInbound(inbound({ text: "/status" }));
  assert.match(transport.calls.at(-1).text, /execution: stopped/);

  const resume = await service.handleInbound(inbound({ text: "/resume", messageId: "2" }));
  assert.equal(resume.refused, "/resume");
  assert.match(transport.calls.at(-1).text, /not available from messaging/);

  // The transport exposes no control-plane verb at all: there is nothing to call.
  assert.equal(typeof service.pause, "undefined");
  assert.equal(typeof service.stop, "undefined");
  assert.equal(typeof service.resume, "undefined");
  assert.equal(typeof service.setAutonomyLevel, "undefined");
});

test("12. a transport failure is reported and does not crash the service", async () => {
  const failing = fakeTransport({ fail: true });
  const { service } = await harness({ transport: failing });
  const outcome = await service.handleInbound(inbound({ text: "/status" }));
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "transport_refused");
  assert.equal(outcome.delivered, false);

  failing.send = async ({ conversationId, text }) => {
    failing.calls.push({ conversationId, text });
    return { ok: true };
  };
  const recovered = await service.handleInbound(inbound({ text: "/help", messageId: "2" }));
  assert.equal(recovered.ok, true);
  assert.equal(recovered.delivered, true);
});

test("13. outbound delivery reuses the durable notification outbox and retries safely", async () => {
  const seen = [];
  const notifications = {
    async record() { return { ok: true }; },
    async deliverPending({ deliver, limit }) {
      assert.equal(limit, 5);
      const notification = { id: "ntf_abc", title: "Mission failed", body: "run 42 failed" };
      const first = await deliver(notification, { idempotencyKey: notification.id });
      const second = await deliver(notification, { idempotencyKey: notification.id });
      seen.push(first, second);
      return { ok: first.ok, delivered: first.ok ? 1 : 0, failed: first.ok ? 0 : 1, skipped: 0, uncertain: 0 };
    }
  };
  const transport = fakeTransport();
  const { service } = await harness({ transport, notifications });
  const outcome = await service.deliverPending({ limit: 5 });
  assert.equal(outcome.ok, true);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].idempotencyKey, "ntf_abc");
  assert.equal(seen[1].idempotencyKey, "ntf_abc", "a retry reuses the same idempotency key");
  assert.equal(transport.calls.length, 2);
  assert.match(transport.calls[0].text, /Mission failed/);

  const withoutOutbox = await harness({ transport, notifications: null });
  assert.equal((await withoutOutbox.service.deliverPending()).code, "notifications_not_configured");

  const noChat = await harness({
    env: { ...ENABLED_ENV, HABITAT_PHOTON_OWNER_CHAT_ID: "" },
    transport,
    notifications
  });
  assert.equal((await noChat.service.deliverPending()).code, "owner_chat_id_missing");
});

test("14. disabled mode performs no provider network call at all", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("network must not be used while disabled");
  };
  try {
    const { service } = await harness({ env: { HABITAT_PHOTON_ENABLED: "false" }, transport: null });
    await service.handleWebhook({ headers: { "x-telegram-bot-api-secret-token": "anything" }, body: { update_id: 1 } });
    await service.handleInbound(inbound());
    await service.deliverPending();
    assert.equal(calls, 0, "no fetch while disabled");
    assert.equal(service.state().chrome.polling, false);
    assert.equal(service.state().chrome.backgroundTimers, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test("15. webhook deliveries require the Telegram secret header", async () => {
  const { service, transport, channel } = await harness({ statusProvider: async () => ({ commit: "abc" }) });
  const update = { update_id: 9, message: { message_id: 5, date: 1_700_000_000, text: "/help", from: { id: 111111111, is_bot: false }, chat: { id: 111111111, type: "private" } } };

  const missing = await service.handleWebhook({ headers: {}, body: update });
  assert.equal(missing.status, 401);
  assert.equal(missing.body.code, "webhook_secret_invalid");

  const wrong = await service.handleWebhook({ headers: { "x-telegram-bot-api-secret-token": "nope" }, body: update });
  assert.equal(wrong.status, 401);

  const accepted = await service.handleWebhook({
    headers: { "x-telegram-bot-api-secret-token": ENABLED_ENV.HABITAT_PHOTON_WEBHOOK_SECRET },
    body: update
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.ok, true);
  assert.equal(transport.calls.length, 1);
  assert.equal((await channel.list({})).length, 1);

  const ignored = await service.handleWebhook({
    headers: { "x-telegram-bot-api-secret-token": ENABLED_ENV.HABITAT_PHOTON_WEBHOOK_SECRET },
    body: { update_id: 10, edited_message: { message_id: 6, text: "" } }
  });
  assert.equal(ignored.status, 200);
  assert.equal(ignored.body.ignored, "no_text_message");
});

test("16. the Telegram transport speaks the Bot API and never leaks the token in output", async () => {
  const seen = [];
  const transport = createTelegramTransport({
    token: "123456789:" + "A".repeat(32),
    fetchImpl: async (url, init) => {
      seen.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200, async json() { return { ok: true, result: { message_id: 3 } }; } };
    }
  });
  const receipt = await transport.send({ conversationId: "111", text: "hello" });
  assert.equal(receipt.ok, true);
  assert.match(seen[0].url, /\/sendMessage$/);
  assert.equal(seen[0].body.chat_id, "111");
  assert.equal(seen[0].body.text, "hello");

  const refused = createTelegramTransport({
    token: "t",
    fetchImpl: async () => ({ ok: false, status: 403, async json() { return { ok: false, description: "Forbidden: bot was blocked by the user" }; } })
  });
  const outcome = await refused.send({ conversationId: "111", text: "hi" });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "transport_refused");
});

test("17. configuration parsing is narrow: ids only, no wildcards", () => {
  assert.deepEqual(parseTelegramAllowlist("111111111, 222222222").ids, ["111111111", "222222222"]);
  assert.deepEqual(parseTelegramAllowlist("*").ids, []);
  assert.deepEqual(parseTelegramAllowlist("*").invalid, ["*"]);
  assert.equal(readPhotonConfig({}).enabled, false);
  assert.equal(readPhotonConfig({ HABITAT_PHOTON_ENABLED: "TRUE" }).enabled, true);
  assert.equal(readPhotonConfig({ HABITAT_PHOTON_ENABLED: "yes" }).enabled, false);
  assert.deepEqual(PHOTON_ALLOWED_COMMANDS, ["/help", "/status", "/inbox"]);
  assert.equal(normalizeTelegramUpdate({ message: { text: "/help", from: { id: 1, is_bot: true }, chat: { id: 1 }, message_id: 1 } }), null);
  assert.equal(normalizeTelegramUpdate({ message: { text: "hi", from: { id: 1 }, chat: { id: 1 }, message_id: 1 } }).senderId, "1");
});

test("18. no configuration value of any kind reaches the status output", async () => {
  const { service } = await harness();
  const serialized = JSON.stringify(service.state());
  assert.doesNotMatch(serialized, /whsec_/);
  assert.doesNotMatch(serialized, /123456789:/);
  assert.equal(service.state().senderAllowlist.count, 1);
  assert.equal(service.state().capabilities.approvals, false);
  assert.equal(service.state().capabilities.execution, false);
});

test("19. an allowlisted sender cannot read inbox or status into a group", async () => {
  const inboxReads = [];
  const { service, transport, channel } = await harness({
    statusProvider: async () => ({ commit: "deadbeef" }),
    inboxProvider: async () => {
      inboxReads.push(1);
      return [{ kind: "note", status: "sent", body: "private owner note" }];
    }
  });

  for (const [index, chatType] of ["group", "supergroup", "channel"].entries()) {
    const conversationId = "-10012345678" + index;
    for (const [offset, text] of ["/inbox", "/status"].entries()) {
      const outcome = await service.handleInbound(inbound({
        chatType,
        conversationId,
        messageId: String(900 + index * 10 + offset),
        text
      }));
      assert.equal(outcome.code, "conversation_not_private", chatType + " " + text);
      assert.equal(outcome.status, 403);
      assert.equal(outcome.delivered, undefined);
    }
  }

  // A delivery that omits the chat type is not assumed private either.
  const untyped = await service.handleInbound(inbound({ chatType: null, messageId: "950" }));
  assert.equal(untyped.code, "conversation_not_private");

  assert.equal(inboxReads.length, 0, "no inbox read happened");
  assert.equal(transport.calls.length, 0, "nothing was sent into the group");
  assert.deepEqual(await channel.list({}), []);
});

test("20. a private chat whose conversation is not the sender is refused", async () => {
  const { service, transport, channel } = await harness();
  const redirected = await service.handleInbound(inbound({ conversationId: "222222222", text: "/inbox" }));
  assert.equal(redirected.code, "conversation_not_private");
  assert.equal(redirected.status, 403);
  assert.equal(transport.calls.length, 0);
  assert.deepEqual(await channel.list({}), []);

  const update = normalizeTelegramUpdate({
    message: { message_id: 7, text: "/status", from: { id: 111111111 }, chat: { id: -1001234567890, type: "group" } }
  });
  assert.equal(update.chatType, "group");
  const groupOutcome = await service.handleInbound(update);
  assert.equal(groupOutcome.code, "conversation_not_private");
});

test("21. a crash after the durable record is visible and never replies twice", async () => {
  const crashing = {
    name: "telegram",
    durable: false,
    calls: 0,
    async send() {
      this.calls += 1;
      // The process dies before sendMessage returns, so the reply's fate is genuinely unknown.
      throw new Error("simulated crash before sendMessage completed");
    }
  };
  const { service, channel } = await harness({ transport: crashing });

  const first = await service.handleInbound(inbound({ text: "/status", messageId: "501" }));
  assert.equal(first.ok, false);
  assert.equal(first.code, "delivery_failed");
  assert.equal((await channel.list({})).length, 1, "the inbound message is durable before the reply");

  const retry = await service.handleInbound(inbound({ text: "/status", messageId: "501" }));
  assert.equal(retry.duplicate, true, "the retry is recognised as the same provider message");
  assert.equal(retry.replyOutcome, "unknown", "an uncertain reply is reported as unknown, not as delivered");
  assert.equal(crashing.calls, 1, "the retry does not resend: Telegram has no idempotent send");
  assert.equal((await channel.list({})).length, 1);

  // The guarantee is stated in diagnostics so an operator can read it, not infer it.
  assert.equal(service.state().delivery.exactlyOnce, false);
  assert.equal(service.state().delivery.replies, "best_effort_at_most_once");
  assert.match(service.state().delivery.uncertainWindow, /suppressed as a duplicate/);
});

test("22. a plaintext Telegram origin is unavailable and never transmits the token", async () => {
  assert.equal(isSecureTelegramOrigin("https://api.telegram.org"), true);
  assert.equal(isSecureTelegramOrigin("http://api.telegram.org"), false);
  assert.equal(isSecureTelegramOrigin("http://127.0.0.1:8787"), false, "loopback http needs the explicit test flag");
  assert.equal(isSecureTelegramOrigin("http://127.0.0.1:8787", { allowInsecureLoopback: true }), true);
  assert.equal(isSecureTelegramOrigin("ftp://api.telegram.org"), false);
  assert.equal(isSecureTelegramOrigin("not a url"), false);

  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("network must not be used for an insecure origin");
  };
  try {
    const { service, transport } = await harness({
      env: { ...ENABLED_ENV, HABITAT_PHOTON_TELEGRAM_BASE_URL: "http://api.telegram.org" },
      transport: null
    });
    assert.equal(service.state().state, "unavailable");
    assert.equal(service.state().reason, "insecure_base_url");
    assert.equal(service.state().chrome.insecureBaseUrl, true);
    assert.equal((await service.handleWebhook({ headers: {}, body: {} })).status, 503);
    assert.equal((await service.handleInbound(inbound())).code, "insecure_base_url");
    assert.equal(calls, 0, "no request was attempted");
    assert.equal(transport, null);
  } finally {
    globalThis.fetch = original;
  }
});

test("23. oversized and malformed webhook bodies are refused before processing", async () => {
  const reads = [];
  const { service, transport, channel } = await harness({
    statusProvider: async () => { reads.push("status"); return {}; },
    inboxProvider: async () => { reads.push("inbox"); return []; }
  });
  const secret = ENABLED_ENV.HABITAT_PHOTON_WEBHOOK_SECRET;
  const headers = { "x-telegram-bot-api-secret-token": secret };

  const declaredTooBig = await service.handleWebhook({
    headers: { ...headers, "content-length": String(80 * 1024) },
    body: { update_id: 1 }
  });
  assert.equal(declaredTooBig.status, 413);
  assert.equal(declaredTooBig.body.code, "payload_too_large");

  const parsedTooBig = await service.handleWebhook({
    headers,
    body: { update_id: 2, filler: "x".repeat(70 * 1024) }
  });
  assert.equal(parsedTooBig.status, 413);

  const rawTooBig = await service.handleWebhook({ headers, rawBody: "x".repeat(70 * 1024) });
  assert.equal(rawTooBig.status, 413);

  const malformed = await service.handleWebhook({ headers, rawBody: "{not json" });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.code, "invalid_json");

  const notAnUpdate = await service.handleWebhook({ headers, body: "hello" });
  assert.equal(notAnUpdate.status, 400);
  assert.equal(notAnUpdate.body.code, "invalid_update");

  assert.deepEqual(reads, []);
  assert.equal(transport.calls.length, 0);
  assert.deepEqual(await channel.list({}), []);
});

test("24. no secret, sender id or inbox content reaches logs or diagnostics", async () => {
  const logged = [];
  const spy = {
    log: (...args) => logged.push(args.join(" ")),
    warn: (...args) => logged.push(args.join(" ")),
    error: (...args) => logged.push(args.join(" "))
  };
  const repository = createMemoryMessageRepository();
  await repository.initialize();
  const channel = createMessageChannel({
    repository,
    allowedAdapters: ["runtime.health"],
    rateMax: 200,
    log: quiet
  });
  const service = createPhotonCommunications({
    env: ENABLED_ENV,
    channel,
    transport: fakeTransport(),
    statusProvider: async () => ({ commit: "abc123" }),
    inboxProvider: async () => ([{ kind: "note", status: "sent", body: "secret owner note 42" }]),
    log: spy
  });

  await service.handleInbound(inbound({ text: "/inbox" }));
  await service.handleInbound(inbound({ text: "sk-live-SECRETTOKEN987654321", messageId: "2" }));

  assert.deepEqual(logged, [], "the transport does not log message content or configuration");
  const serialized = JSON.stringify(service.state());
  for (const forbidden of [
    "secret owner note 42",
    "sk-live-SECRETTOKEN987654321",
    "111111111",
    ENABLED_ENV.HABITAT_PHOTON_TELEGRAM_BOT_TOKEN,
    ENABLED_ENV.HABITAT_PHOTON_WEBHOOK_SECRET
  ]) {
    assert.equal(serialized.includes(forbidden), false, "diagnostics must not contain " + forbidden.slice(0, 10));
  }
  assert.equal(service.state().delivery.exactlyOnce, false);
});

test("25. only a plain HTTPS origin is accepted; every other URL form is refused", async () => {
  assert.equal(isSecureTelegramOrigin("https://api.telegram.org"), true);
  assert.equal(isSecureTelegramOrigin("https://api.telegram.org/"), true);
  assert.equal(isSecureTelegramOrigin("https://api.telegram.org:443"), true);

  for (const rejected of [
    "https://user:pass@api.telegram.org",
    "https://user@api.telegram.org",
    "https://api.telegram.org?x=1",
    "https://api.telegram.org/#frag",
    "https://api.telegram.org/bot123456",
    "https://api.telegram.org/v1/",
    "https://evil.example/telegram",
    "http://api.telegram.org",
    "http://127.0.0.1:8787",
    "ftp://api.telegram.org",
    "javascript:alert(1)",
    "",
    "not a url"
  ]) {
    assert.equal(isSecureTelegramOrigin(rejected), false, "must refuse: " + rejected);
  }
  // The loopback escape hatch is loopback-only and never reaches a real host.
  assert.equal(isSecureTelegramOrigin("http://127.0.0.1:8787", { allowInsecureLoopback: true }), true);
  assert.equal(isSecureTelegramOrigin("http://api.telegram.org", { allowInsecureLoopback: true }), false);

  // A subpath is refused by the transport itself, before any request or token use.
  const subpath = createTelegramTransport({
    token: "123456789:" + "A".repeat(32),
    baseUrl: "https://api.telegram.org/v1",
    fetchImpl: async () => { throw new Error("must not be called"); }
  });
  assert.equal(subpath.insecure, true);
  const outcome = await subpath.send({ conversationId: "111", text: "hi" });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "insecure_base_url");
});

test("26. redirects are never followed, so the token cannot reach another host", async () => {
  const captured = [];
  const spy = createTelegramTransport({
    token: "123456789:" + "A".repeat(32),
    fetchImpl: async (url, init) => {
      captured.push(init);
      return { ok: true, status: 200, async json() { return { ok: true, result: { message_id: 1 } }; } };
    }
  });
  await spy.send({ conversationId: "111", text: "hi" });
  assert.equal(captured[0].redirect, "error", "the request fails instead of following a redirect");

  let hits = 0;
  let currentStatus = 301;
  const target = http.createServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{\"ok\":true}");
  });
  await new Promise(resolve => target.listen(0, "127.0.0.1", resolve));
  const targetUrl = "http://127.0.0.1:" + target.address().port;

  let redirects = 0;
  const redirector = http.createServer((req, res) => {
    redirects += 1;
    res.writeHead(currentStatus, { location: targetUrl + "/stolen" + req.url });
    res.end();
  });
  await new Promise(resolve => redirector.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + redirector.address().port;

  try {
    const transport = createTelegramTransport({
      token: "123456789:" + "A".repeat(32),
      baseUrl: base,
      allowInsecureLoopback: true
    });
    for (const status of [301, 302, 307, 308]) {
      currentStatus = status;
      hits = 0;
      redirects = 0;
      const outcome = await transport.send({ conversationId: "111", text: "hello" });
      assert.equal(outcome.ok, false, "a " + status + " redirect is a failed delivery");
      assert.equal(redirects, 1, "exactly one request to the configured host");
      assert.equal(hits, 0, "the redirect target is never contacted for " + status);
    }
  } finally {
    await new Promise(resolve => redirector.close(resolve));
    await new Promise(resolve => target.close(resolve));
  }
});
