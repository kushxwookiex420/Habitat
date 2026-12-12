import test from "node:test";
import assert from "node:assert/strict";
import {
  buildTikTokAuthorizationUrl,
  buildTikTokOAuthStatus,
  registerTikTokOAuth,
  TIKTOK_REDIRECT_URI,
  TIKTOK_SCOPES,
  resolveTikTokRedirectUri
} from "../tiktok-oauth.mjs";

function fakeResponse() {
  return {
    statusCode: 200,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    type(value) { this.contentType = value; return this; },
    setHeader(name, value) { this.headers[name] = value; },
    json(value) { this.body = value; return this; },
    send(value) { this.body = value; return this; },
    redirect(code, url) { this.statusCode = code; this.redirectUrl = url; return this; }
  };
}

function fakeApp() {
  const routes = new Map();
  return {
    routes,
    get(path, handler) { routes.set(path, handler); }
  };
}

function fakeVault() {
  const records = new Map();
  return {
    durable: true,
    records,
    async set(key, value) { records.set(key, structuredClone(value)); return { ok: true }; },
    async get(key) { return records.has(key) ? structuredClone(records.get(key)) : null; },
    async delete(key) { records.delete(key); return { ok: true }; }
  };
}

test("TikTok callback resolver pins staging to the staging host and rejects unsafe overrides", () => {
  assert.equal(
    resolveTikTokRedirectUri({ RENDER_EXTERNAL_URL: "https://habitat-staging-e3ie.onrender.com" }),
    "https://habitat-staging-e3ie.onrender.com/auth/tiktok/callback"
  );
  assert.equal(resolveTikTokRedirectUri({ TIKTOK_REDIRECT_URI: "http://attacker.test/auth/tiktok/callback" }), "");
  assert.equal(resolveTikTokRedirectUri({ TIKTOK_REDIRECT_URI: "https://attacker.test/other" }), "");
});

test("TikTok authorization URL uses the registered callback and requested scopes", () => {
  const url = new URL(buildTikTokAuthorizationUrl({ clientKey: "client-key", state: "nonce" }));
  assert.equal(url.origin + url.pathname, "https://www.tiktok.com/v2/auth/authorize/");
  assert.equal(url.searchParams.get("client_key"), "client-key");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("redirect_uri"), TIKTOK_REDIRECT_URI);
  assert.equal(url.searchParams.get("state"), "nonce");
  assert.deepEqual(url.searchParams.get("scope").split(","), TIKTOK_SCOPES);
});

test("TikTok status refuses connect readiness when the callback URL is unsafe", () => {
  const status = buildTikTokOAuthStatus({
    clientKey:"client", clientSecret:"secret", tokens:null, vaultReady:true,
    env:{ TIKTOK_REDIRECT_URI:"http://attacker.test/auth/tiktok/callback" }
  });
  assert.equal(status.canConnect, false);
  assert.equal(status.redirectUri, "");
  assert.match(status.note, /valid HTTPS TikTok callback URL/i);
});

test("TikTok status reports durable connection state without exposing tokens or secrets", () => {
  const status = buildTikTokOAuthStatus({
    clientKey: "private-client-key",
    clientSecret: "private-client-secret",
    tokens: { access_token: "private-access-token", scope: "user.info.basic,video.upload", connected_at: "2026-10-12T00:00:00Z" },
    vaultReady: true
  });
  assert.equal(status.configured, true);
  assert.equal(status.canConnect, true);
  assert.equal(status.connected, true);
  assert.equal(status.tokenStorage, "cloudflare-d1-aes-256-gcm");
  assert.deepEqual(status.scopes, ["user.info.basic", "video.upload"]);
  assert.deepEqual(status.requiredScopes, TIKTOK_SCOPES);
  assert.deepEqual(status.missingScopes, ["video.publish"]);
  assert.equal(status.scopesReady, false);
  assert.match(status.note, /missing required scopes.*video\.publish/i);
  const serialized = JSON.stringify(status);
  assert.ok(!serialized.includes("private-access-token"));
  assert.ok(!serialized.includes("private-client-secret"));
});

test("TikTok status does not label requested scopes as granted before connection", () => {
  const status=buildTikTokOAuthStatus({clientKey:"private-client-key",clientSecret:"private-client-secret",tokens:null,vaultReady:true});
  assert.equal(status.connected,false);
  assert.deepEqual(status.scopes,[]);
  assert.deepEqual(status.requiredScopes,TIKTOK_SCOPES);
  assert.deepEqual(status.missingScopes,[]);
  assert.equal(status.scopesReady,false);
});

test("Connect TikTok persists single-use OAuth state in the durable vault", async () => {
  const oldKey = process.env.TIKTOK_CLIENT_KEY;
  const oldSecret = process.env.TIKTOK_CLIENT_SECRET;
  process.env.TIKTOK_CLIENT_KEY = "test-client-key";
  process.env.TIKTOK_CLIENT_SECRET = "test-client-secret";
  try {
    const app = fakeApp();
    const vault = fakeVault();
    registerTikTokOAuth(app, vault);
    const res = fakeResponse();
    await app.routes.get("/auth/tiktok")({ headers: {}, query: {} }, res);
    assert.equal(res.statusCode, 302);
    assert.match(res.headers["Set-Cookie"], /HttpOnly; Secure; SameSite=Lax/);
    const url = new URL(res.redirectUrl);
    const state = url.searchParams.get("state");
    assert.ok(state);
    assert.equal(url.searchParams.get("client_key"), "test-client-key");
    assert.ok(vault.records.has("tiktok_oauth_state:" + state));
    assert.equal(vault.records.get("tiktok_oauth_state:" + state).state, state);
    assert.equal(vault.records.get("tiktok_oauth_state:" + state).redirectUri, TIKTOK_REDIRECT_URI);
  } finally {
    if (oldKey === undefined) delete process.env.TIKTOK_CLIENT_KEY; else process.env.TIKTOK_CLIENT_KEY = oldKey;
    if (oldSecret === undefined) delete process.env.TIKTOK_CLIENT_SECRET; else process.env.TIKTOK_CLIENT_SECRET = oldSecret;
  }
});

test("TikTok callback rejects missing or mismatched OAuth state before token exchange", async () => {
  const app = fakeApp();
  registerTikTokOAuth(app, fakeVault());
  const res = fakeResponse();
  await app.routes.get("/auth/tiktok/callback")({ headers: { cookie: "habitat_tiktok_state=wrong" }, query: { code: "test-code", state: "different" } }, res);
  assert.equal(res.statusCode, 400);
  assert.match(String(res.body), /state check failed/i);
});

test("TikTok callback preserves missing granted scopes instead of assuming requested scopes were granted", async () => {
  const oldKey=process.env.TIKTOK_CLIENT_KEY,oldSecret=process.env.TIKTOK_CLIENT_SECRET;
  process.env.TIKTOK_CLIENT_KEY="test-client-key";process.env.TIKTOK_CLIENT_SECRET="test-client-secret";
  try {
    const app=fakeApp(),vault=fakeVault(),state="scope-state";
    await vault.set("tiktok_oauth_state:"+state,{state,expiresAt:Date.now()+60000});
    registerTikTokOAuth(app,vault);
    const originalFetch=globalThis.fetch;
    globalThis.fetch=async()=>({ok:true,status:200,json:async()=>({access_token:"private-access-token",refresh_token:"refresh",expires_in:3600})});
    try {
      const res=fakeResponse();
      await app.routes.get("/auth/tiktok/callback")({headers:{cookie:"habitat_tiktok_state="+state},query:{code:"valid-code",state}},res);
      assert.equal(res.statusCode,200);
      const saved=await vault.get("tiktok_tokens");
      assert.equal(saved.scope,"");
      const status=buildTikTokOAuthStatus({clientKey:"test-client-key",clientSecret:"test-client-secret",tokens:saved,vaultReady:true});
      assert.equal(status.connected,true);
      assert.equal(status.scopesReady,false);
      assert.deepEqual(status.missingScopes,TIKTOK_SCOPES);
    } finally {globalThis.fetch=originalFetch;}
  } finally {if(oldKey===undefined)delete process.env.TIKTOK_CLIENT_KEY;else process.env.TIKTOK_CLIENT_KEY=oldKey;if(oldSecret===undefined)delete process.env.TIKTOK_CLIENT_SECRET;else process.env.TIKTOK_CLIENT_SECRET=oldSecret;}
});

test("TikTok profile verification fails closed when the basic profile scope is absent", async () => {
  const app = fakeApp();
  const vault = fakeVault();
  vault.records.set("tiktok_tokens", {
    access_token: "private-access-token",
    scope: "video.upload,video.publish"
  });
  registerTikTokOAuth(app, vault);
  const res = fakeResponse();
  await app.routes.get("/auth/tiktok/profile")({ headers: {}, query: {} }, res);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.missingScope, "user.info.basic");
  assert.ok(!JSON.stringify(res.body).includes("private-access-token"));
});

test("TikTok token exchange uses the same staging callback URL as authorization", async () => {
  const oldKey = process.env.TIKTOK_CLIENT_KEY;
  const oldSecret = process.env.TIKTOK_CLIENT_SECRET;
  const oldExternal = process.env.RENDER_EXTERNAL_URL;
  process.env.TIKTOK_CLIENT_KEY = "test-client-key";
  process.env.TIKTOK_CLIENT_SECRET = "test-client-secret";
  process.env.RENDER_EXTERNAL_URL = "https://habitat-staging-e3ie.onrender.com";
  const app = fakeApp();
  const vault = fakeVault();
  const state = "staging-redirect-state";
  await vault.set("tiktok_oauth_state:" + state, { state, expiresAt: Date.now() + 60000 });
  registerTikTokOAuth(app, vault);
  const originalFetch = globalThis.fetch;
  let exchangedRedirectUri = null;
  globalThis.fetch = async (_url, options) => {
    exchangedRedirectUri = new URLSearchParams(options.body).get("redirect_uri");
    return { ok:true, status:200, json:async()=>({ access_token:"private-token", scope:"user.info.basic,video.upload,video.publish" }) };
  };
  try {
    const res = fakeResponse();
    await app.routes.get("/auth/tiktok/callback")({
      headers:{ cookie:"habitat_tiktok_state=" + state },
      query:{ code:"valid-code", state }
    }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(exchangedRedirectUri, "https://habitat-staging-e3ie.onrender.com/auth/tiktok/callback");
  } finally {
    globalThis.fetch = originalFetch;
    if (oldKey === undefined) delete process.env.TIKTOK_CLIENT_KEY; else process.env.TIKTOK_CLIENT_KEY = oldKey;
    if (oldSecret === undefined) delete process.env.TIKTOK_CLIENT_SECRET; else process.env.TIKTOK_CLIENT_SECRET = oldSecret;
    if (oldExternal === undefined) delete process.env.RENDER_EXTERNAL_URL; else process.env.RENDER_EXTERNAL_URL = oldExternal;
  }
});

test("a public OAuth callback cannot replace an already-bound TikTok creator account", async () => {
  const oldKey = process.env.TIKTOK_CLIENT_KEY;
  const oldSecret = process.env.TIKTOK_CLIENT_SECRET;
  const oldSwitch = process.env.HABITAT_ALLOW_TIKTOK_ACCOUNT_CHANGE;
  process.env.TIKTOK_CLIENT_KEY = "test-client-key";
  process.env.TIKTOK_CLIENT_SECRET = "test-client-secret";
  delete process.env.HABITAT_ALLOW_TIKTOK_ACCOUNT_CHANGE;
  const app = fakeApp();
  const vault = fakeVault();
  const state = "bound-account-state";
  await vault.set("tiktok_tokens", { access_token:"existing-token", open_id:"owner-open-id", scope:"user.info.basic" });
  await vault.set("tiktok_oauth_state:" + state, { state, expiresAt:Date.now()+60000 });
  registerTikTokOAuth(app, vault);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok:true, status:200,
    json:async()=>({ access_token:"new-token", open_id:"different-open-id", scope:"user.info.basic" })
  });
  try {
    const res = fakeResponse();
    await app.routes.get("/auth/tiktok/callback")({
      headers:{ cookie:"habitat_tiktok_state=" + state },
      query:{ code:"valid-code", state }
    }, res);
    assert.equal(res.statusCode, 409);
    const preserved = await vault.get("tiktok_tokens");
    assert.equal(preserved.access_token, "existing-token");
    assert.equal(preserved.open_id, "owner-open-id");
  } finally {
    globalThis.fetch = originalFetch;
    if (oldKey === undefined) delete process.env.TIKTOK_CLIENT_KEY; else process.env.TIKTOK_CLIENT_KEY = oldKey;
    if (oldSecret === undefined) delete process.env.TIKTOK_CLIENT_SECRET; else process.env.TIKTOK_CLIENT_SECRET = oldSecret;
    if (oldSwitch === undefined) delete process.env.HABITAT_ALLOW_TIKTOK_ACCOUNT_CHANGE; else process.env.HABITAT_ALLOW_TIKTOK_ACCOUNT_CHANGE = oldSwitch;
  }
});

test("TikTok connect refuses an unsafe callback URL before writing OAuth state", async () => {
  const oldKey = process.env.TIKTOK_CLIENT_KEY;
  const oldSecret = process.env.TIKTOK_CLIENT_SECRET;
  const oldRedirect = process.env.TIKTOK_REDIRECT_URI;
  process.env.TIKTOK_CLIENT_KEY = "test-client-key";
  process.env.TIKTOK_CLIENT_SECRET = "test-client-secret";
  process.env.TIKTOK_REDIRECT_URI = "http://attacker.test/auth/tiktok/callback";
  try {
    const app = fakeApp();
    const vault = fakeVault();
    registerTikTokOAuth(app, vault);
    const res = fakeResponse();
    await app.routes.get("/auth/tiktok")({ headers:{}, query:{} }, res);
    assert.equal(res.statusCode, 503);
    assert.equal(vault.records.size, 0);
  } finally {
    if (oldKey === undefined) delete process.env.TIKTOK_CLIENT_KEY; else process.env.TIKTOK_CLIENT_KEY = oldKey;
    if (oldSecret === undefined) delete process.env.TIKTOK_CLIENT_SECRET; else process.env.TIKTOK_CLIENT_SECRET = oldSecret;
    if (oldRedirect === undefined) delete process.env.TIKTOK_REDIRECT_URI; else process.env.TIKTOK_REDIRECT_URI = oldRedirect;
  }
});
