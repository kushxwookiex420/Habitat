import test from "node:test";
import assert from "node:assert/strict";
import {
  ATTENTION_LEVELS,
  ATTENTION_POLICY,
  ROUTING_DEFAULTS,
  androidNotification,
  auditEntries,
  auditEntry,
  classify,
  describePolicy,
  emptyRoutingState,
  routeBatch,
  routingKey,
  sanitizeText
} from "../ax-notification-routing.mjs";
import { EXCEPTION_KINDS } from "../ax-exceptions.mjs";

const NOW = Date.parse("2026-12-06T20:00:00.000Z");

function detection(kind, overrides = {}) {
  return {
    kind,
    severity: "warning",
    dedupeKey: kind + ":subject",
    title: "Something needs attention",
    detail: "Observed by the status projection.",
    action: "Inspect it.",
    ...overrides
  };
}

test("every exception kind has an explicit attention policy", () => {
  for (const kind of EXCEPTION_KINDS) {
    assert.ok(ATTENTION_POLICY[kind], "policy for " + kind);
    const result = classify(detection(kind));
    assert.ok(ATTENTION_LEVELS.includes(result.attention), kind + " -> " + result.attention);
    assert.equal(result.known, true);
    assert.equal(result.channel, result.attention === "now" ? "critical" : result.attention === "soon" ? "action" : "status");
  }
  // The two that must page immediately.
  assert.equal(classify(detection("emergency_stop")).attention, "now");
  assert.equal(classify(detection("approval_requested")).attention, "now");
  // Recovery is information, not an alarm.
  assert.equal(classify(detection("recovery_event")).attention, "digest");
});

test("an unknown kind fails safe to soon, never silent", () => {
  const result = classify({ kind: "invented_kind", severity: "info" });
  assert.equal(result.attention, "soon");
  assert.equal(result.channel, "action");
  assert.equal(result.known, false);
  assert.equal(result.reason, "unknown_kind_fails_safe");
  const routed = routeBatch([{ kind: "invented_kind", title: "New detector", dedupeKey: "x" }], null, { nowMs: NOW });
  assert.equal(routed.notify.length, 1, "an unknown kind is still surfaced");
});

test("a critical severity raises a digest item but never demotes a now item", () => {
  assert.equal(classify(detection("recovery_event", { severity: "critical" })).attention, "soon");
  assert.equal(classify(detection("emergency_stop", { severity: "info" })).attention, "now");
});

test("the same exception inside the quiet window is counted, not re-sent", () => {
  const state = emptyRoutingState();
  const first = routeBatch([detection("task_failed")], state, { nowMs: NOW });
  assert.equal(first.notify.length, 1);
  assert.equal(first.suppressed.length, 0);
  const second = routeBatch([detection("task_failed")], first.state, { nowMs: NOW + 1000 });
  assert.equal(second.notify.length, 0);
  assert.equal(second.suppressed.length, 1);
  assert.equal(second.suppressed[0].repeat, 2);
  // The third repeat reaches the escalation threshold: exactly one escalation, still no new alert.
  const third = routeBatch([detection("task_failed")], second.state, { nowMs: NOW + 2000 });
  assert.equal(third.notify.length, 1);
  assert.equal(third.escalated.length, 1);
  assert.equal(third.notify[0].classification.attention, "now");
});

test("repeats escalate exactly once, then stay quiet until the window resets", () => {
  let state = null;
  const notifications = [];
  const escalations = [];
  for (let index = 1; index <= 6; index += 1) {
    const routed = routeBatch([detection("worker_crashed")], state, { nowMs: NOW + index * 1000 });
    state = routed.state;
    notifications.push(...routed.notify);
    escalations.push(...routed.escalated);
  }
  // One notification on the first occurrence, one escalation at the threshold; four suppressed.
  assert.equal(notifications.length, 2, "one alert plus one escalation, no storm");
  assert.equal(escalations.length, 1);
  assert.equal(notifications[1].classification.attention, "now");
  assert.equal(notifications[1].android.channelId, "habitat_critical");
  assert.equal(notifications[1].repeat, ROUTING_DEFAULTS.escalationThreshold);
});

test("a new quiet window is a new incident and notifies again", () => {
  const first = routeBatch([detection("scheduler_stale")], null, { nowMs: NOW });
  const later = routeBatch(
    [detection("scheduler_stale")],
    first.state,
    { nowMs: NOW + ROUTING_DEFAULTS.quietWindowMs + 1 }
  );
  assert.equal(later.notify.length, 1);
  assert.equal(later.notify[0].repeat, 1, "the window reset the repeat counter");
});

test("different subjects do not suppress each other", () => {
  const routed = routeBatch(
    [
      detection("task_failed", { dedupeKey: "task:a" }),
      detection("task_failed", { dedupeKey: "task:b" })
    ],
    null,
    { nowMs: NOW }
  );
  assert.equal(routed.notify.length, 2);
  assert.notEqual(routed.notify[0].key, routed.notify[1].key);
});

test("android payloads are bounded and carry no secrets, emails or database identifiers", () => {
  const payload = androidNotification(
    detection("integration_failure", {
      title: "Integration failed for owner@example.com with sk-" + "a".repeat(24),
      detail:
        "database 0fdf1ac9-65a3-4e83-8042-f3fa52282068 refused the write; token ghp_" + "b".repeat(20) +
        " was leaked into the error. " + "x".repeat(400),
      dedupeKey: "cmd_abc123"
    }),
    classify(detection("integration_failure")),
    { nowMs: NOW }
  );
  assert.ok(payload.title.length <= ROUTING_DEFAULTS.titleMax, "title bounded");
  assert.ok(payload.body.length <= ROUTING_DEFAULTS.bodyMax, "body bounded");
  for (const text of [payload.title, payload.body, JSON.stringify(payload.data)]) {
    assert.equal(/sk-[A-Za-z0-9_-]{8,}/.test(text), false, "no api token");
    assert.equal(/ghp_[A-Za-z0-9]{12,}/.test(text), false, "no github token");
    assert.equal(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-z]{2,}/i.test(text), false, "no email");
    assert.equal(/0fdf1ac9-65a3-4e83-8042-f3fa52282068/.test(text), false, "no database id");
  }
  assert.equal(payload.channelId, "habitat_action");
  assert.equal(payload.data.taskRef, "cmd_abc123", "a short task reference is allowed");
  assert.ok(payload.tag.length <= ROUTING_DEFAULTS.tagMax);
  assert.equal(payload.collapseKey, "integration_failure");
});

test("sanitizeText strips query strings, bearer tokens and private keys", () => {
  const text = sanitizeText(
    "GET https://example.test/hook?token=abc123 failed Authorization: Bearer abcdefghijklmnop -----BEGIN RSA PRIVATE KEY-----"
  );
  assert.equal(text.includes("token=abc123"), false);
  assert.equal(text.includes("abcdefghijklmnop"), false);
  assert.equal(text.includes("PRIVATE KEY"), false);
});

test("routing is deterministic and performs no I/O", () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("network is not allowed in routing"); };
  try {
    const run = () => routeBatch([detection("approval_requested"), detection("task_failed")], null, { nowMs: NOW });
    assert.deepEqual(run(), run());
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("state is serializable and bounded", () => {
  let state = null;
  for (let index = 0; index < 25; index += 1) {
    state = routeBatch(
      [detection("task_failed", { dedupeKey: "task:" + index })],
      state,
      { nowMs: NOW + index, maxTrackedKeys: 10 }
    ).state;
  }
  assert.ok(Object.keys(state.items).length <= 10, "state stays bounded");
  const roundTripped = JSON.parse(JSON.stringify(state));
  assert.deepEqual(roundTripped, state, "state survives a JSON round trip");
  const after = routeBatch([detection("task_failed", { dedupeKey: "task:24" })], roundTripped, { nowMs: NOW + 100 });
  assert.equal(after.suppressed.length, 1, "a restored state still suppresses");
});

test("audit entries are append-only shapes with unique repeat-aware keys", () => {
  const routed = routeBatch([detection("emergency_stop")], null, { nowMs: NOW });
  const entries = auditEntries(routed);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].event, "exception.notified");
  assert.equal(entries[0].kind, "emergency_stop");
  assert.equal(entries[0].outcome, "now");
  const suppressed = routeBatch([detection("emergency_stop")], routed.state, { nowMs: NOW + 1 });
  const suppressedAudit = auditEntries(suppressed);
  assert.equal(suppressedAudit[0].event, "exception.suppressed");
  assert.notEqual(suppressedAudit[0].dedupeKey, entries[0].dedupeKey, "a repeat is a distinct audit row");
  assert.equal(auditEntry(detection("task_failed")).actor, "system");
});

test("an empty or malformed batch changes nothing", () => {
  const routed = routeBatch([null, undefined, "nope", 42], null, { nowMs: NOW });
  assert.deepEqual(routed.notify, []);
  assert.deepEqual(routed.suppressed, []);
  assert.deepEqual(routed.state, emptyRoutingState());
  const restored = routeBatch([detection("task_failed")], { version: 1, items: "not-an-object" }, { nowMs: NOW });
  assert.equal(restored.notify.length, 1, "a corrupt state degrades to empty, not to a crash");
});

test("the policy is described without claiming external delivery", () => {
  const described = describePolicy();
  assert.deepEqual(described.levels, ATTENTION_LEVELS.slice());
  assert.equal(described.externalDelivery, "not_implemented");
  assert.equal(routingKey(detection("task_failed")).startsWith("task_failed|"), true);
});
