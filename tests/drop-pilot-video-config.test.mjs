import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_STAGING_BASE_URL, resolveDropPilotVideoConfig } from "../drop-pilot-video-config.mjs";

test("video batch defaults to the approved staging origin and requires scheduler auth", () => {
  assert.equal(DEFAULT_STAGING_BASE_URL, "https://habitat-staging-e3ie.onrender.com");
  assert.throws(() => resolveDropPilotVideoConfig(), /SCHEDULER_TOKEN is required/i);
  const config = resolveDropPilotVideoConfig({ schedulerToken: "test-token" });
  assert.equal(config.baseUrl, DEFAULT_STAGING_BASE_URL);
  assert.equal(config.headers["x-habitat-scheduler-token"], "test-token");
});

test("video batch rejects production and other non-staging hosts", () => {
  for (const baseUrl of [
    "https://habitat-1-szzd.onrender.com",
    "https://example.com",
    "http://habitat-staging-e3ie.onrender.com"
  ]) {
    assert.throws(() => resolveDropPilotVideoConfig({ baseUrl, schedulerToken: "test-token" }), /staging/i);
  }
});

test("video batch rejects URL paths, query strings and embedded credentials", () => {
  for (const baseUrl of [
    "https://habitat-staging-e3ie.onrender.com/render",
    "https://habitat-staging-e3ie.onrender.com/?x=1",
    "https://user:pass@habitat-staging-e3ie.onrender.com"
  ]) {
    assert.throws(() => resolveDropPilotVideoConfig({ baseUrl, schedulerToken: "test-token" }), /staging origin/i);
  }
});
