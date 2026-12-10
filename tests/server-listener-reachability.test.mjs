import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function portFree(port) {
  return new Promise(resolve => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "0.0.0.0", () => s.close(() => resolve(true)));
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function tcpOpen(port, timeoutMs = 1000) {
  return new Promise(resolve => {
    const socket = net.connect({ port, host: "127.0.0.1" });
    const done = ok => { socket.destroy(); resolve(ok); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function waitHealth(port, timeoutMs = 30000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.status === 200) return await r.json();
    } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  return null;
}

function startServer(port, extraEnv = {}) {
  const env = {
    ...process.env,
    PORT: String(port),
    ...extraEnv,
    NEXUS_RUNTIME_ENABLED: "false",
    HABITAT_AX_BRIDGE_TOKEN: "listener-test-token"
  };
  for (const key of ["HABITAT_WORKFORCE_ENABLED", "CLOUDFLARE_ACCOUNT_ID",
    "HABITAT_D1_DATABASE_ID", "HABITAT_D1_API_TOKEN", "HABITAT_ENVIRONMENT"]) {
    delete env[key]; // memory-only: /health must not need D1
  }
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  child.stdout.on("data", c => { output += String(c); });
  child.stderr.on("data", c => { output += String(c); });
  return { child, log: () => output };
}

function waitExit(child, timeoutMs = 5000) {
  return Promise.race([
    new Promise(resolve => child.once("exit", () => resolve(true))),
    new Promise(resolve => setTimeout(() => resolve(false), timeoutMs))
  ]);
}

async function waitClosed(port, timeoutMs = 2000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (!(await tcpOpen(port))) return true;
    await new Promise(r => setTimeout(r, 100));
  }
  return false;
}

test("the injected PORT is reachable over TCP", async t => {
  const port = await freePort();
  const { child, log } = startServer(port);
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });

  const health = await waitHealth(port);
  assert.ok(health, "no /health answer; log:\n" + log().slice(-1500));
  assert.equal(health.backend, "ready");
  assert.equal(await tcpOpen(port), true, "no TCP socket on PORT; log:\n" + log().slice(-1500));

  const listen = log().match(/Habitat Ax Core listening on port (\d+)/g) || [];
  assert.equal(listen.length, 1, "exactly one listen callback expected");
  assert.match(listen[0], new RegExp(`port ${port}$`));

  // Survive the deferred startup work (provider probe at 1.5 s), then re-check.
  await new Promise(r => setTimeout(r, 2500));
  assert.equal(child.exitCode, null, "process exited after listening:\n" + log().slice(-1500));
  assert.equal(await tcpOpen(port), true, "socket stopped accepting after startup work");
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
});

test("only a signal closes the listener", async t => {
  const port = await freePort();
  const { child, log } = startServer(port);
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });

  assert.ok(await waitHealth(port), "server did not start; log:\n" + log().slice(-1500));
  await new Promise(r => setTimeout(r, 2500));
  assert.equal(await tcpOpen(port), true, "socket closed without a signal");

  child.kill("SIGTERM");
  const exited = await waitExit(child);
  if (!exited) child.kill("SIGKILL");
  assert.equal(exited, true, "process did not exit after SIGTERM");
  assert.equal(await waitClosed(port), true, "socket still open after SIGTERM");
});

test("the port is open while startup is still running", async t => {
  const port = await freePort();
  const { child, log } = startServer(port, { HABITAT_STARTUP_DELAY_MS: "4000" });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });

  const until = Date.now() + 4000;
  let opened = false;
  while (Date.now() < until && !opened) {
    opened = await tcpOpen(port, 250);
    if (!opened) await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(opened, true, "no TCP socket while startup was delayed; log:\n" + log().slice(-1500));
  const early = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(early.status, 503, "a starting process must not claim readiness");
  assert.equal((await early.json()).habitat, "starting");
  assert.ok(await waitHealth(port), "server never became ready; log:\n" + log().slice(-1500));
});

test("PORT=10000 works when the port is free", async t => {
  if (!(await portFree(10000))) return t.skip("port 10000 is in use");
  const { child, log } = startServer(10000);
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  assert.ok(await waitHealth(10000), "no answer on 10000; log:\n" + log().slice(-1500));
  assert.equal(await tcpOpen(10000), true);
});
