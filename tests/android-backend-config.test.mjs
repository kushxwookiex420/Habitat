import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

// A staging build must not be able to reach production through a literal URL. The origin comes from
// BuildConfig.HABITAT_BASE_URL (app/build.gradle.kts, `-PhabitatBaseUrl=` / HABITAT_BASE_URL), and no
// Kotlin source may carry an origin of its own. This is checked from the repository, not from a
// compiled APK, so it fails the moment a hardcoded host is reintroduced.

const ROOT = new URL("../", import.meta.url);

async function kotlinSources() {
  const dir = new URL("app/src/main/java/com/habitat/", ROOT);
  const names = await readdir(dir);
  return Promise.all(
    names.filter(name => name.endsWith(".kt")).map(async name => ({
      name,
      text: await readFile(join(dir.pathname, name), "utf8")
    }))
  );
}

test("no Kotlin source hardcodes a Habitat origin", async () => {
  const sources = await kotlinSources();
  assert.ok(sources.length >= 8, "the Android sources must be found");
  for (const { name, text } of sources) {
    const literal = text.match(/https:\/\/[a-z0-9.-]+\.onrender\.com/i);
    // A comment may quote the documented staging command; a string literal may not exist.
    if (!literal) continue;
    const line = text.slice(0, literal.index).split("\n").length;
    const source = text.split("\n")[line - 1].trim();
    assert.match(source, /^(\*|\/\/|\/#)/, `${name}:${line} hardcodes an origin: ${source}`);
  }
});

test("BrainAdapter builds every URL from the build-time origin", async () => {
  const adapter = await readFile(new URL("app/src/main/java/com/habitat/BrainAdapter.kt", ROOT), "utf8");
  assert.match(adapter, /BuildConfig\.HABITAT_BASE_URL/, "the origin must come from BuildConfig");
  assert.match(adapter, /private fun habitatUrl\(/, "all URLs must go through one helper");
  for (const path of ["/chat", "/orchestrate/dropilot", "/orchestrate/vicecity", "/tasks", "/workers", "/device/heartbeat"]) {
    assert.ok(adapter.includes(path), "missing documented path " + path);
  }
  // No leftover concatenated origin strings.
  assert.equal(/https:\/\/[a-z0-9.-]+\.onrender\.com[\"']/i.test(adapter), false);
});

test("the Gradle build exposes one validated origin and a documented staging switch", async () => {
  const gradle = await readFile(new URL("app/build.gradle.kts", ROOT), "utf8");
  assert.match(gradle, /buildConfigField\("String", "HABITAT_BASE_URL"/);
  assert.match(gradle, /findProperty\("habitatBaseUrl"\)/);
  assert.match(gradle, /startsWith\("https:\/\/"\)/, "a non-https origin must be rejected at build time");
  assert.match(gradle, /-PhabitatBaseUrl=https:\/\/habitat-staging-e3ie\.onrender\.com/, "the staging command must be documented");
});

test("the APK build script passes the staging origin through", async () => {
  const script = await readFile(new URL("scripts/build-android-apk.sh", ROOT), "utf8");
  assert.match(script, /HABITAT_BASE_URL/, "the build script must accept the staging origin");
  assert.match(script, /-PhabitatBaseUrl=\$HABITAT_BASE_URL/, "and pass it to Gradle");
  assert.match(script, /must start with https:\/\//, "and refuse a non-https origin");
});
