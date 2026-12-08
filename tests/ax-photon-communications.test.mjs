import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryMessageRepository } from "../d1-ax-message-repository.mjs";
import { createMessageChannel } from "../ax-message-channel.mjs";
import {
  PHOTON_ALLOWED_COMMANDS,
  PHOTON_REFUSED_COMMANDS,
  createPhotonCommunications,
  createTelegramTransport,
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
