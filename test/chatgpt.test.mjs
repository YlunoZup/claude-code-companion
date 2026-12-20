// Tests for chatgpt.cjs: signing in with ChatGPT, keeping the sign-in fresh,
// and listing the GPT models.
//
// OpenAI is a stand-in on 127.0.0.1 that plays the documented flow — discovery,
// a dynamically registered client, PKCE, an RS256-signed ID token, rotating
// refresh tokens, revocation — and records what it was sent. Nothing here
// reaches OpenAI, and nothing touches the real ~/.claude-profiles.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { IS_WINDOWS, REPO_ROOT, makeSandbox } from "./helpers.test.mjs";

const require = createRequire(import.meta.url);
const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const stranger = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWK = { ...publicKey.export({ format: "jwk" }), kid: "test-key", alg: "RS256", use: "sig" };

function signJwt(payload, key = privateKey) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const data = `${enc({ alg: "RS256", typ: "JWT", kid: "test-key" })}.${enc(payload)}`;
  return `${data}.${crypto.sign("RSA-SHA256", Buffer.from(data), key).toString("base64url")}`;
}

const b64url = (buf) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// ── The stand-in ─────────────────────────────────────────────

const openai = {
  base: null,
  log: [],
  pending: new Map(),
  issued: 0,
  // Per-test behaviour.
  reset() {
    this.log.length = 0;
    this.issued = 0;
    this.authorizeError = null;
    this.idToken = null; // (claims) => token, to tamper with
    this.scope = "chatgpt.tokens.use.direct email offline_access openid profile resource.invoke";
    this.refresh = null; // { status, json } to answer refreshes with
    this.refreshDelayMs = 0;
    this.revokeDelayMs = 0;
    this.modelsStatus = 200;
  },
  count(kind) {
    return this.log.filter((e) => e.kind === kind).length;
  },
};

function readForm(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => resolve(Object.fromEntries(new URLSearchParams(raw))));
  });
}

function json(res, status, value) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, openai.base);
  const base = openai.base;
  if (url.pathname === "/.well-known/openid-configuration") {
    return json(res, 200, {
      issuer: base,
      authorization_endpoint: `${base}/api/accounts/authorize`,
      token_endpoint: `${base}/api/accounts/oauth/token`,
      revocation_endpoint: `${base}/api/accounts/oauth/revoke`,
      jwks_uri: `${base}/.well-known/jwks.json`,
    });
  }
  if (url.pathname === "/.well-known/jwks.json") return json(res, 200, { keys: [JWK] });

  if (url.pathname === "/api/accounts/authorize") {
    const q = Object.fromEntries(url.searchParams);
    openai.log.push({ kind: "authorize", query: q });
    const back = new URL(q.redirect_uri);
    back.searchParams.set("state", q.state);
    if (openai.authorizeError) back.searchParams.set("error", openai.authorizeError);
    else {
      const code = `code-${crypto.randomBytes(6).toString("hex")}`;
      const clientId = q.client_id === "dynamic_agent_client" ? "oaiapp_test" : q.client_id;
      openai.pending.set(code, { ...q, clientId });
      back.searchParams.set("code", code);
      if (q.client_id === "dynamic_agent_client") back.searchParams.set("client_id", clientId);
    }
    res.writeHead(302, { location: back.toString() });
    return res.end();
  }

  if (url.pathname === "/api/accounts/oauth/token" && req.method === "POST") {
    const form = await readForm(req);
    openai.log.push({ kind: form.grant_type, form });
    if (form.grant_type === "authorization_code") {
      const p = openai.pending.get(form.code);
      if (!p) return json(res, 400, { error: "invalid_grant" });
      const challenge = b64url(crypto.createHash("sha256").update(form.code_verifier).digest());
      if (challenge !== p.code_challenge || form.redirect_uri !== p.redirect_uri || form.client_id !== p.clientId || form.resource !== "https://api.openai.com/v1") {
        return json(res, 400, { error: "invalid_request" });
      }
      openai.pending.delete(form.code);
      const claims = { iss: base, aud: [p.clientId], sub: "user-1", email: "me@example.com", name: "Me", nonce: p.nonce, exp: Math.floor(Date.now() / 1000) + 3600 };
      const n = ++openai.issued;
      return json(res, 200, {
        access_token: `access-${n}`,
        refresh_token: `refresh-${n}`,
        id_token: openai.idToken ? openai.idToken(claims) : signJwt(claims),
        token_type: "bearer",
        expires_in: 3600,
        scope: openai.scope,
      });
    }
    if (form.grant_type === "refresh_token") {
      if (openai.refreshDelayMs) await new Promise((r) => setTimeout(r, openai.refreshDelayMs));
      if (openai.refresh) return json(res, openai.refresh.status, openai.refresh.json);
      const n = ++openai.issued;
      return json(res, 200, { access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_in: 3600, scope: openai.scope });
    }
    return json(res, 400, { error: "unsupported_grant_type" });
  }

  if (url.pathname === "/api/accounts/oauth/revoke" && req.method === "POST") {
    openai.log.push({ kind: "revoke", form: await readForm(req) });
    if (openai.revokeDelayMs) await new Promise((r) => setTimeout(r, openai.revokeDelayMs));
    res.writeHead(200);
    return res.end();
  }

  if (url.pathname === "/v1/models") {
    openai.log.push({ kind: "models", auth: req.headers.authorization });
    if (openai.modelsStatus !== 200) return json(res, openai.modelsStatus, { error: { message: "down" } });
    return json(res, 200, {
      models: [
        { slug: "gpt-6.1-sol", display_name: "GPT-6.1-Sol", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }], default_reasoning_level: "low", context_window: 500000 },
        { slug: "gpt-reserve", display_name: "GPT-Reserve", visibility: "hide" },
        { slug: "gpt-6-luna", display_name: "GPT-6-Luna", visibility: "list", supported_reasoning_levels: [{ effort: "low" }] },
      ],
    });
  }
  res.writeHead(404);
  res.end();
});

let chatgpt;
before(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  openai.base = `http://127.0.0.1:${server.address().port}`;
  // chatgpt.cjs reads where OpenAI is when it loads.
  process.env.CCC_CHATGPT_AUTH_URL = openai.base;
  process.env.CCC_OPENAI_API_URL = `${openai.base}/v1`;
  chatgpt = (await import("../src/chatgpt.cjs")).default;
});
after(() => new Promise((r) => server.close(r)));

// ── Driving a sign-in ────────────────────────────────────────

// Run login() and play the browser: open the link it prints, follow the
// redirect back to its loopback server.
async function signIn(home, opts = {}) {
  const lines = [];
  // Caught at once: a refused sign-in rejects while the browser part is still
  // being played.
  const pending = chatgpt.login({ home, browser: false, say: (l) => lines.push(l), ...opts }).catch((e) => e);
  let link;
  for (let i = 0; i < 200 && !link; i++) {
    link = lines.map((l) => l.trim()).find((l) => l.includes("/api/accounts/authorize?"));
    if (!link) await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(link, "login never printed the sign-in link");
  const redirect = await new Promise((resolve, reject) => {
    http.get(link, (res) => {
      res.resume();
      resolve(res.headers.location);
    }).on("error", reject);
  });
  const page = await new Promise((resolve, reject) => {
    http.get(redirect, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, body }));
    }).on("error", reject);
  });
  return { result: await pending, page, link, lines };
}

const fresh = () => {
  openai.reset();
  return makeSandbox();
};

describe("plan labels", () => {
  for (const [plan, label] of [
    ["prolite", "ChatGPT Pro 100"],
    ["pro", "ChatGPT Pro 200"],
    ["promax", "ChatGPT Pro 500"],
    ["plus", "ChatGPT Plus"],
    ["go", "ChatGPT Go"],
  ]) {
    test(`${plan} displays as ${label}`, () => {
      assert.equal(chatgpt.planLabel(plan), label);
      assert.equal(chatgpt.planLabel(plan.toUpperCase()), label);
    });
  }
});

describe("signing in", () => {
  test("registers this machine, checks the ID token and saves the sign-in for the user alone", async () => {
    const sb = fresh();
    try {
      const { result, page, link } = await signIn(sb.home);
      assert.equal(result instanceof Error, false, String(result && result.message));
      assert.equal(page.status, 200);
      assert.match(page.body, /You can close this tab/);
      assert.equal(result.email, "me@example.com");
      assert.equal(result.planUsage, true);
      assert.equal(result.firstTime, true);

      const q = openai.log.find((e) => e.kind === "authorize").query;
      assert.equal(q.client_id, "dynamic_agent_client");
      assert.equal(q.agent_name_hint, "Claude Code Companion");
      assert.match(q.ext_agent_host_id, /^urn:uuid:[0-9a-f-]{36}$/);
      assert.equal(q.response_type, "code");
      assert.equal(q.scope, "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct");
      assert.equal(q.resource, "https://api.openai.com/v1");
      assert.equal(q.code_challenge_method, "S256");
      assert.match(q.redirect_uri, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
      assert.ok(link.startsWith(`${openai.base}/api/accounts/authorize?`));

      const p = chatgpt.paths(sb.home);
      const auth = JSON.parse(readFileSync(p.auth, "utf8"));
      assert.equal(auth.client_id, "oaiapp_test");
      assert.equal(auth.refresh_token, "refresh-1");
      assert.equal(auth.plan_usage, true);
      assert.equal(JSON.parse(readFileSync(p.host, "utf8")).client_id, "oaiapp_test");
      if (!IS_WINDOWS) {
        assert.equal(statSync(p.auth).mode & 0o777, 0o600, "auth.json must be readable by the user alone");
        assert.equal(statSync(p.dir).mode & 0o777, 0o700);
      }
    } finally {
      sb.cleanup();
    }
  });

  test("signing in again reuses the registration", async () => {
    const sb = fresh();
    try {
      await signIn(sb.home);
      openai.log.length = 0;
      const { result } = await signIn(sb.home);
      assert.equal(result.firstTime, false);
      const q = openai.log.find((e) => e.kind === "authorize").query;
      assert.equal(q.client_id, "oaiapp_test");
      assert.equal(q.agent_name_hint, undefined);
      assert.equal(q.login_hint, undefined, "a saved email must not pin the browser account selector");
      assert.equal(q.id_token_hint, undefined);
    } finally {
      sb.cleanup();
    }
  });

  test("--new registers afresh", async () => {
    const sb = fresh();
    try {
      await signIn(sb.home);
      openai.log.length = 0;
      await signIn(sb.home, { fresh: true });
      assert.equal(openai.log.find((e) => e.kind === "authorize").query.client_id, "dynamic_agent_client");
    } finally {
      sb.cleanup();
    }
  });

  test("declining in the browser saves nothing", async () => {
    const sb = fresh();
    try {
      openai.authorizeError = "access_denied";
      const { result, page } = await signIn(sb.home);
      assert.ok(result instanceof Error);
      assert.equal(result.code, "declined");
      assert.equal(page.status, 400);
      assert.equal(existsSync(chatgpt.paths(sb.home).auth), false);
    } finally {
      sb.cleanup();
    }
  });

  test("an ID token not signed by OpenAI's published key is refused", async () => {
    const sb = fresh();
    try {
      openai.idToken = (claims) => signJwt(claims, stranger.privateKey);
      const { result } = await signIn(sb.home);
      assert.ok(result instanceof Error);
      assert.match(result.message, /signature/);
      assert.equal(existsSync(chatgpt.paths(sb.home).auth), false);
    } finally {
      sb.cleanup();
    }
  });

  test("an ID token that does not answer this sign-in's nonce is refused", async () => {
    const sb = fresh();
    try {
      openai.idToken = (claims) => signJwt({ ...claims, nonce: "someone else's" });
      const { result } = await signIn(sb.home);
      assert.ok(result instanceof Error);
      assert.match(result.message, /does not answer this sign-in/);
    } finally {
      sb.cleanup();
    }
  });

  test("an ID token for another client, from another issuer, or expired is refused", async () => {
    const doc = { issuer: openai.base, jwks_uri: `${openai.base}/.well-known/jwks.json` };
    const good = { iss: openai.base, aud: "oaiapp_test", sub: "u", nonce: "n", exp: Math.floor(Date.now() / 1000) + 600 };
    const check = (claims) => chatgpt.verifyIdToken(signJwt(claims), { doc, clientId: "oaiapp_test", nonce: "n" });
    await check(good);
    await assert.rejects(check({ ...good, aud: "oaiapp_other" }), /different client/);
    await assert.rejects(check({ ...good, iss: "https://evil.example" }), /unexpected issuer/);
    await assert.rejects(check({ ...good, exp: Math.floor(Date.now() / 1000) - 3600 }), /expired/);
  });

  test("a sign-in without plan usage is kept, but cannot run GPT models", async () => {
    const sb = fresh();
    try {
      openai.scope = "email offline_access openid profile";
      const { result } = await signIn(sb.home);
      assert.equal(result.planUsage, false);
      await assert.rejects(chatgpt.getAccessToken({ home: sb.home }), (e) => e.code === "no_plan_usage");
    } finally {
      sb.cleanup();
    }
  });

  test("the browser can be on another machine: pasting the address it lands on works", async () => {
    const sb = fresh();
    try {
      const { PassThrough } = await import("node:stream");
      const input = new PassThrough();
      const lines = [];
      const pending = chatgpt.login({ home: sb.home, browser: false, say: (l) => lines.push(l), input });
      let link;
      for (let i = 0; i < 200 && !link; i++) {
        link = lines.map((l) => l.trim()).find((l) => l.includes("/api/accounts/authorize?"));
        if (!link) await new Promise((r) => setTimeout(r, 10));
      }
      const landed = await new Promise((resolve) => http.get(link, (res) => (res.resume(), resolve(res.headers.location))));
      input.write(`${landed}\n`);
      const result = await pending;
      assert.equal(result.email, "me@example.com");
    } finally {
      sb.cleanup();
    }
  });
});

describe("staying signed in", () => {
  async function signedIn() {
    const sb = fresh();
    await signIn(sb.home);
    openai.log.length = 0;
    return sb;
  }
  const authOf = (sb) => JSON.parse(readFileSync(chatgpt.paths(sb.home).auth, "utf8"));
  const expire = (sb) => {
    const p = chatgpt.paths(sb.home);
    chatgpt.writePrivate(p.auth, { ...authOf(sb), expires_at: Date.now() - 1000 });
  };

  test("a fresh token is used as it is, without asking OpenAI", async () => {
    const sb = await signedIn();
    try {
      assert.equal(await chatgpt.getAccessToken({ home: sb.home }), "access-1");
      assert.equal(openai.count("refresh_token"), 0);
    } finally {
      sb.cleanup();
    }
  });

  test("a token about to expire is refreshed, and the replacement refresh token kept", async () => {
    const sb = await signedIn();
    try {
      expire(sb);
      assert.equal(await chatgpt.getAccessToken({ home: sb.home }), "access-2");
      const form = openai.log.find((e) => e.kind === "refresh_token").form;
      assert.deepEqual(form, { grant_type: "refresh_token", client_id: "oaiapp_test", refresh_token: "refresh-1", resource: "https://api.openai.com/v1" });
      assert.equal(authOf(sb).refresh_token, "refresh-2");
    } finally {
      sb.cleanup();
    }
  });

  test("callers refreshing at once share one refresh, as a second would use a spent token", async () => {
    const sb = await signedIn();
    try {
      expire(sb);
      openai.refreshDelayMs = 150;
      const tokens = await Promise.all(Array.from({ length: 5 }, () => chatgpt.getAccessToken({ home: sb.home })));
      assert.deepEqual(new Set(tokens), new Set(["access-2"]));
      assert.equal(openai.count("refresh_token"), 1);
    } finally {
      sb.cleanup();
    }
  });

  test("force refreshes even a fresh token, once OpenAI has turned it down", async () => {
    const sb = await signedIn();
    try {
      assert.equal(await chatgpt.getAccessToken({ home: sb.home, force: true }), "access-2");
    } finally {
      sb.cleanup();
    }
  });

  test("a refresh token OpenAI no longer accepts ends the sign-in, keeping the registration", async () => {
    const sb = await signedIn();
    try {
      expire(sb);
      openai.refresh = { status: 400, json: { error: "refresh_token_reused" } };
      await assert.rejects(chatgpt.getAccessToken({ home: sb.home }), (e) => e.code === "signed_out" && /ccc gpt login/.test(e.message));
      const auth = authOf(sb);
      assert.equal(auth.refresh_token, undefined);
      assert.equal(auth.access_token, undefined);
      assert.equal(auth.client_id, "oaiapp_test");
      assert.equal(chatgpt.status({ home: sb.home }).signedIn, false);
    } finally {
      sb.cleanup();
    }
  });

  test("a passing failure keeps the sign-in for the next try", async () => {
    const sb = await signedIn();
    try {
      expire(sb);
      openai.refresh = { status: 503, json: { error: { code: "unavailable" } } };
      await assert.rejects(chatgpt.getAccessToken({ home: sb.home }), (e) => e.code === "refresh_failed");
      assert.equal(authOf(sb).refresh_token, "refresh-1");
    } finally {
      sb.cleanup();
    }
  });

  test("signing out revokes at OpenAI and forgets the tokens, but not the registration", async () => {
    const sb = await signedIn();
    try {
      const result = await chatgpt.logout({ home: sb.home });
      assert.deepEqual(result, { wasSignedIn: true, revoked: true });
      assert.deepEqual(openai.log.find((e) => e.kind === "revoke").form, { token: "refresh-1", token_type_hint: "refresh_token", client_id: "oaiapp_test" });
      assert.equal(chatgpt.status({ home: sb.home }).signedIn, false);
      assert.equal(JSON.parse(readFileSync(chatgpt.paths(sb.home).host, "utf8")).client_id, "oaiapp_test");
      assert.deepEqual(await chatgpt.logout({ home: sb.home }), { wasSignedIn: false, revoked: false });
    } finally {
      sb.cleanup();
    }
  });

  async function waitForRequest(kind) {
    const deadline = Date.now() + 5000;
    while (!openai.count(kind) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    assert.ok(openai.count(kind), `no ${kind} request arrived`);
  }

  test("signing out while a refresh is running cannot restore the sign-in afterward", async () => {
    const sb = await signedIn();
    try {
      expire(sb);
      openai.refreshDelayMs = 150;
      const pending = chatgpt.getAccessToken({ home: sb.home });
      await waitForRequest("refresh_token");
      await chatgpt.logout({ home: sb.home });
      await pending;
      assert.equal(chatgpt.status({ home: sb.home }).signedIn, false);
      assert.equal(authOf(sb).refresh_token, undefined);
    } finally { sb.cleanup(); }
  });

  test("a pending refresh cannot overwrite a newer completed login", async () => {
    const sb = await signedIn();
    try {
      expire(sb);
      const previousLogin = authOf(sb).login_id;
      openai.refreshDelayMs = 150;
      const pending = chatgpt.getAccessToken({ home: sb.home });
      await waitForRequest("refresh_token");
      const { result } = await signIn(sb.home);
      assert.equal(result instanceof Error, false);
      const newer = authOf(sb);
      await pending;
      assert.notEqual(newer.login_id, previousLogin);
      assert.equal(authOf(sb).login_id, newer.login_id);
      assert.equal(authOf(sb).access_token, newer.access_token);
    } finally { sb.cleanup(); }
  });

  test("a delayed logout does not clear a newer login", async () => {
    const sb = await signedIn();
    try {
      openai.revokeDelayMs = 150;
      const pending = chatgpt.logout({ home: sb.home });
      await waitForRequest("revoke");
      await signIn(sb.home);
      const newer = authOf(sb);
      assert.equal((await pending).newerSignInKept, true);
      assert.equal(chatgpt.status({ home: sb.home }).signedIn, true);
      assert.equal(authOf(sb).login_id, newer.login_id);
      assert.equal(authOf(sb).refresh_token, newer.refresh_token);
    } finally { sb.cleanup(); }
  });

  test("status says who is signed in and never carries a token", async () => {
    const sb = await signedIn();
    try {
      const status = chatgpt.status({ home: sb.home });
      assert.equal(status.signedIn, true);
      assert.equal(status.email, "me@example.com");
      assert.equal(status.planLabel, "ChatGPT", "the plan is not in OpenAI's claims, so none is claimed");
      assert.doesNotMatch(JSON.stringify(status), /access-1|refresh-1|eyJ/);
    } finally {
      sb.cleanup();
    }
  });
});

describe("models", () => {
  test("lists the visible models with their efforts, and caches them", async () => {
    const sb = fresh();
    try {
      await signIn(sb.home);
      openai.log.length = 0;
      const models = await chatgpt.listModels({ home: sb.home });
      assert.deepEqual(
        models.map((m) => [m.id, m.name, m.efforts]),
        [
          ["gpt-6.1-sol", "GPT-6.1-Sol", ["low", "high"]],
          ["gpt-6-luna", "GPT-6-Luna", ["low"]],
        ]
      );
      assert.equal(models[0].contextWindow, 500000);
      assert.equal(openai.log.find((e) => e.kind === "models").auth, "Bearer access-1");

      await chatgpt.listModels({ home: sb.home });
      assert.equal(openai.count("models"), 1, "a recent list is not fetched again");

      openai.modelsStatus = 500;
      const fallback = await chatgpt.listModels({ home: sb.home, maxAgeMs: 0 });
      assert.equal(fallback.length, 2, "with OpenAI down, the cached list stands");
    } finally {
      sb.cleanup();
    }
  });

  test("signed out, there are no models to list", async () => {
    const sb = fresh();
    try {
      assert.deepEqual(await chatgpt.listModels({ home: sb.home }), []);
    } finally {
      sb.cleanup();
    }
  });

  test("a GPT model is known by the list, or by an OpenAI-only name", () => {
    const models = [{ id: "sol-x" }];
    assert.equal(chatgpt.isGptModelId("sol-x", models), true);
    assert.equal(chatgpt.isGptModelId("gpt-6.1-sol[1m]", []), true);
    assert.equal(chatgpt.isGptModelId("claude-opus-5-5", models), false);
    assert.equal(chatgpt.isGptModelId("opus", models), false);
  });
});

describe("ccc gpt", () => {
  test("status signed out says how to sign in", () => {
    const sb = fresh();
    try {
      const r = sb.node("src/chatgpt.cjs", ["status"]);
      assert.equal(r.status, 1);
      assert.match(r.stdout, /not signed in\. Run: ccc gpt login/);
    } finally {
      sb.cleanup();
    }
  });

  // Run the CLI without blocking this process, which is also the stand-in
  // OpenAI the CLI talks to: spawnSync would leave nobody to answer it.
  function cli(sb, args, extraEnv = {}) {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [join(REPO_ROOT, "src", "chatgpt.cjs"), ...args], { env: { ...sb.env, CCC_CHATGPT_AUTH_URL: openai.base, CCC_OPENAI_API_URL: `${openai.base}/v1`, ...extraEnv } });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => (stdout += c));
      child.stderr.on("data", (c) => (stderr += c));
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
  }

  test("status and models signed in", async () => {
    const sb = fresh();
    try {
      await signIn(sb.home);
      const status = await cli(sb, ["status"]);
      assert.equal(status.status, 0, status.stderr);
      assert.match(status.stdout, /signed in as me@example\.com/);
      assert.match(status.stdout, /GPT-6\.1-Sol \(gpt-6\.1-sol\)/);
      const models = await cli(sb, ["models", "--json"]);
      assert.deepEqual(JSON.parse(models.stdout).map((m) => m.id), ["gpt-6.1-sol", "gpt-6-luna"]);
    } finally {
      sb.cleanup();
    }
  });

  test("numeric CLI selectors and inherited context address only the chosen identity", async () => {
    const sb = fresh();
    try {
      sb.writeJson(sb.configPath, { accounts: { 6: { name: "Primary", provider: "chatgpt", configDir: "account6" }, 7: { name: "Loopsmiths", provider: "chatgpt", configDir: "account7", chatgptProfile: "7" } } });
      await signIn(sb.home);
      const original = readFileSync(chatgpt.paths(sb.home).auth, "utf8");
      openai.idToken = claims => signJwt({ ...claims, sub: "second-user", email: "second@example.com" });
      await signIn(sb.home, { profile: "7" });
      const second = await cli(sb, ["status", "7", "--json"]);
      assert.equal(second.status, 0, second.stderr);
      assert.equal(JSON.parse(second.stdout).email, "second@example.com");
      const primary = await cli(sb, ["status", "6", "--json"], { CCC_GPT_PROFILE: "7" });
      assert.equal(JSON.parse(primary.stdout).email, "me@example.com");
      const inherited = await cli(sb, ["status", "--json"], { CCC_GPT_PROFILE: "7" });
      assert.equal(JSON.parse(inherited.stdout).email, "second@example.com");
      assert.equal((await cli(sb, ["models", "7", "--json"])).status, 0);
      assert.equal(openai.log.findLast(e => e.kind === "models").auth, "Bearer access-2");
      for (const args of [["login", "7", "6"], ["login", "unknown"], ["status", "8", "--json"]]) assert.equal((await cli(sb, args)).status, 1);
      const signedOut = await cli(sb, ["logout", "7"]);
      assert.equal(signedOut.status, 0, signedOut.stderr);
      assert.equal(chatgpt.status({ home: sb.home, profile: "7" }).signedIn, false);
      assert.equal(readFileSync(chatgpt.paths(sb.home).auth, "utf8"), original);
    } finally { sb.cleanup(); }
  });

  test("login 7 registers that slot independently and never sends the primary email hint", async () => {
    const sb = fresh();
    let child;
    try {
      sb.writeJson(sb.configPath, { accounts: { 6: { name: "Primary", provider: "chatgpt", configDir: "account6" }, 7: { name: "Loopsmiths", configDir: "account7" } } });
      await signIn(sb.home);
      const original = readFileSync(chatgpt.paths(sb.home).auth, "utf8");
      openai.idToken = claims => signJwt({ ...claims, sub: "second-user", email: "second@example.com" });
      child = spawn(process.execPath, [join(REPO_ROOT, "src/chatgpt.cjs"), "login", "7", "--no-browser"], { env: { ...sb.env, CCC_CHATGPT_AUTH_URL: openai.base, CCC_OPENAI_API_URL: `${openai.base}/v1` } });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", chunk => stdout += chunk);
      child.stderr.on("data", chunk => stderr += chunk);
      const closed = new Promise(resolve => child.once("close", resolve));
      const deadline = Date.now() + 10000;
      let link;
      while (!link && Date.now() < deadline) {
        link = stdout.split("\n").map(l => l.trim()).find(l => l.includes("/api/accounts/authorize?"));
        if (!link) await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.ok(link, "slot login did not print an authorization link");
      const q = new URL(link).searchParams;
      assert.equal(q.get("client_id"), "dynamic_agent_client");
      assert.equal(q.has("login_hint"), false);
      assert.equal(q.has("id_token_hint"), false);
      const redirect = await new Promise((resolve, reject) => http.get(link, res => { res.resume(); resolve(res.headers.location); }).on("error", reject));
      await new Promise((resolve, reject) => http.get(redirect, res => { res.resume(); res.on("end", resolve); }).on("error", reject));
      assert.equal(await closed, 0, stderr);
      assert.match(stdout, /Account 7 runs Claude Code on GPT models/);
      assert.equal(chatgpt.status({ home: sb.home, profile: "7" }).email, "second@example.com");
      assert.equal(readFileSync(chatgpt.paths(sb.home).auth, "utf8"), original);
      assert.equal(sb.readJson(sb.configPath).accounts["7"].chatgptProfile, "7");
      assert.equal(sb.readJson(sb.configPath).accounts["7"].name, "Loopsmiths");
    } finally { if (child && child.exitCode === null) child.kill("SIGTERM"); sb.cleanup(); }
  });

  test("logout signed out is harmless", () => {
    const sb = fresh();
    try {
      const r = sb.node("src/chatgpt.cjs", ["logout"]);
      assert.equal(r.status, 0);
      assert.match(r.stdout, /was not signed in/);
    } finally {
      sb.cleanup();
    }
  });

  test("an unknown command prints the help", () => {
    const sb = fresh();
    try {
      const r = sb.node("src/chatgpt.cjs", ["frobnicate"]);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /usage: ccc gpt/);
    } finally {
      sb.cleanup();
    }
  });
});

describe("independent ChatGPT profiles", () => {
  test("different profiles keep their registrations, tokens, models and logout isolated", async () => {
    const sb = fresh();
    try {
      await signIn(sb.home);
      const primary = chatgpt.paths(sb.home);
      const primaryAuth = readFileSync(primary.auth, "utf8");
      const primaryHost = readFileSync(primary.host, "utf8");
      sb.writeJson(primary.models, { fetchedAt: Date.now(), models: [{ id: "gpt-primary" }] });
      openai.idToken = claims => signJwt({ ...claims, sub: "second-user", email: "second@example.com" });
      const second = await signIn(sb.home, { profile: "7" });
      const p = chatgpt.paths(sb.home, "7");
      const q = Object.fromEntries(new URL(second.link).searchParams);
      assert.equal(q.client_id, "dynamic_agent_client");
      assert.equal(q.login_hint, undefined);
      assert.equal(q.id_token_hint, undefined);
      assert.equal(q.ext_agent_host_id, JSON.parse(primaryHost).ext_agent_host_id);
      assert.equal(chatgpt.status({ home: sb.home }).email, "me@example.com");
      assert.equal(chatgpt.status({ home: sb.home, profile: "7" }).email, "second@example.com");
      assert.equal(await chatgpt.getAccessToken({ home: sb.home }), "access-1");
      assert.equal(await chatgpt.getAccessToken({ home: sb.home, profile: "7" }), "access-2");
      const models = await chatgpt.listModels({ home: sb.home, profile: "7" });
      assert.equal(models[0].id, "gpt-6.1-sol");
      assert.equal(openai.log.findLast(e => e.kind === "models").auth, "Bearer access-2");
      assert.deepEqual(await chatgpt.listModels({ home: sb.home }), [{ id: "gpt-primary" }]);
      await chatgpt.getAccessToken({ home: sb.home, profile: "7", force: true });
      assert.equal(readFileSync(primary.auth, "utf8"), primaryAuth);
      const secondToken = JSON.parse(readFileSync(p.auth, "utf8")).refresh_token;
      await chatgpt.logout({ home: sb.home, profile: "7" });
      assert.equal(openai.log.findLast(e => e.kind === "revoke").form.token, secondToken);
      assert.equal(chatgpt.status({ home: sb.home, profile: "7" }).signedIn, false);
      assert.equal(chatgpt.status({ home: sb.home }).signedIn, true);
      assert.equal(readFileSync(primary.auth, "utf8"), primaryAuth);
      assert.equal(readFileSync(primary.host, "utf8"), primaryHost);
      assert.ok(existsSync(primary.models));
      assert.equal(existsSync(p.models), false);
      if (!IS_WINDOWS) assert.equal(statSync(p.dir).mode & 0o777, 0o700);
    } finally { sb.cleanup(); }
  });

  test("a declined replacement keeps both the saved registration and primary sign-in", async () => {
    const sb = fresh();
    try {
      await signIn(sb.home);
      await signIn(sb.home, { profile: "7" });
      const primary = readFileSync(chatgpt.paths(sb.home).auth, "utf8");
      const p = chatgpt.paths(sb.home, "7");
      const auth = readFileSync(p.auth, "utf8");
      const host = readFileSync(p.host, "utf8");
      openai.authorizeError = "access_denied";
      const result = await signIn(sb.home, { profile: "7", fresh: true });
      assert.equal(result.result.code, "declined");
      assert.equal(readFileSync(p.auth, "utf8"), auth);
      assert.equal(readFileSync(p.host, "utf8"), host);
      assert.equal(readFileSync(chatgpt.paths(sb.home).auth, "utf8"), primary);
    } finally { sb.cleanup(); }
  });

  test("a missing or invalid independent identity never falls back to the primary", async () => {
    const sb = fresh();
    try {
      await signIn(sb.home);
      assert.equal(chatgpt.status({ home: sb.home, profile: "7" }).signedIn, false);
      await assert.rejects(chatgpt.getAccessToken({ home: sb.home, profile: "7" }), e => e.code === "signed_out");
      for (const profile of ["../default", "", "7/../", 7, null]) assert.throws(() => chatgpt.paths(sb.home, profile), /Invalid ChatGPT profile/);
      assert.equal(chatgpt.status({ home: sb.home }).signedIn, true);
    } finally { sb.cleanup(); }
  });
});

describe("plan limits, as Codex reports them", () => {
  // A stand-in for `codex app-server`: answers initialize, then the rate-limit
  // read, over JSON lines on stdio.
  const STUB = `
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const answer = JSON.parse(process.env.CODEX_STUB_ANSWER || "null");
const account = JSON.parse(process.env.CODEX_STUB_ACCOUNT || '{"type":"chatgpt","email":"me@example.com","planType":"pro"}');
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (process.env.CODEX_STUB_LOG) appendFileSync(process.env.CODEX_STUB_LOG, JSON.stringify(m) + "\\n");
  if (m.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: { userAgent: "stub" } }) + "\\n");
  if (m.method === "account/read") process.stdout.write(JSON.stringify({id: m.id, result: {account}}) + "\\n");
  if (m.method === "account/rateLimits/read") setTimeout(() => process.stdout.write(JSON.stringify(answer ? { id: m.id, result: answer } : { id: m.id, error: { message: "not signed in" } }) + "\\n"), Number(process.env.CODEX_STUB_DELAY) || 0);
});
`;
  const ANSWER = {
    rateLimits: {
      limitId: "codex",
      primary: { usedPercent: 4, windowDurationMins: 10080, resetsAt: 1793436290 },
      secondary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1792870000 },
      credits: { hasCredits: false, unlimited: false, balance: "0" },
      planType: "pro",
      rateLimitReachedType: null,
    },
    rateLimitResetCredits: { availableCount: 1 },
  };

  function stubCodex(sb) {
    const file = join(sb.root, "codex-stub.mjs");
    require("node:fs").writeFileSync(file, STUB);
    return file;
  }

  function stubCommand(sb) {
    const fs = require("node:fs");
    const wrapper = join(sb.root, IS_WINDOWS ? "codex.cmd" : "codex");
    const script = stubCodex(sb);
    fs.writeFileSync(wrapper, IS_WINDOWS ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    fs.chmodSync(wrapper, 0o755);
    return wrapper;
  }

  function codexEnv(sb, extra = {}) {
    return { ...sb.env, CCC_CODEX_BIN: stubCommand(sb), CODEX_STUB_ANSWER: JSON.stringify(ANSWER), ...extra };
  }

  test("checks the account before reading usage, without starting a model turn", async () => {
    const sb = fresh();
    try {
      const log = join(sb.root, "protocol.log");
      const result = await chatgpt.askCodex({ command: process.execPath, args: [stubCodex(sb)], expectedEmail: "ME@example.com", env: { ...sb.env, CODEX_STUB_ANSWER: JSON.stringify(ANSWER), CODEX_STUB_LOG: log } });
      assert.equal(result.status, "ok");
      const sent = readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
      assert.deepEqual(sent.map((m) => m.method), ["initialize", "initialized", "account/read", "account/rateLimits/read"]);
      assert.equal(sent[0].params.clientInfo.title, "Claude Code Companion");
      assert.deepEqual(sent[2].params, { refreshToken: false });
    } finally {
      sb.cleanup();
    }
  });

  test("different, signed-out, API-key and unidentified Codex accounts cannot supply usage", async () => {
    const sb = fresh();
    try {
      for (const [account, status] of [
        [{ type: "chatgpt", email: "other@example.com" }, "account_mismatch"],
        [null, "codex_signed_out"],
        [{ type: "apiKey" }, "codex_signed_out"],
        [{ type: "chatgpt" }, "unverified"],
      ]) {
        const result = await chatgpt.askCodex({ command: process.execPath, args: [stubCodex(sb)], expectedEmail: "me@example.com", env: { ...sb.env, CODEX_STUB_ACCOUNT: JSON.stringify(account), CODEX_STUB_ANSWER: JSON.stringify(ANSWER) } });
        assert.equal(result.status, status);
        assert.equal(result.windows, undefined);
      }
      assert.equal((await chatgpt.askCodex({ command: process.execPath })).status, "unverified");
    } finally {
      sb.cleanup();
    }
  });

  test("a silent or malformed Codex exits within the timeout", async () => {
    const sb = fresh();
    try {
      const script = join(sb.root, "silent.mjs");
      require("node:fs").writeFileSync(script, 'process.stdin.resume(); process.stdout.write("not json\\n");');
      const result = await chatgpt.askCodex({ command: process.execPath, args: [script], expectedEmail: "me@example.com", env: sb.env, timeoutMs: 150 });
      assert.equal(result.status, "error");
      assert.match(result.error, /did not answer/);
    } finally {
      sb.cleanup();
    }
  });

  test("reads the plan's windows, shortest first, with their resets", async () => {
    const sb = fresh();
    try {
      const result = await chatgpt.askCodex({ command: process.execPath, args: [stubCodex(sb)], expectedEmail: "me@example.com", env: { ...process.env, CODEX_STUB_ANSWER: JSON.stringify(ANSWER) } });
      assert.equal(result.status, "ok");
      assert.equal(result.planType, "pro");
      assert.deepEqual(result.windows.map((w) => [w.label, w.left, w.resetsAt]), [
        ["5h", 70, 1792870000000],
        ["week", 96, 1793436290000],
      ]);
      assert.equal(result.resetCredits, 1);
      assert.equal(result.credits.hasCredits, false);
    } finally {
      sb.cleanup();
    }
  });

  test("a Codex that refuses, or none at all, is an answer too, never a throw", async () => {
    const sb = fresh();
    try {
      const refused = await chatgpt.askCodex({ command: process.execPath, args: [stubCodex(sb)], expectedEmail: "me@example.com", env: { ...process.env, CODEX_STUB_ANSWER: "null" } });
      assert.deepEqual([refused.status, refused.error], ["error", "not signed in"]);
      assert.equal((await chatgpt.askCodex({ command: null })).status, "unavailable");
      assert.equal((await chatgpt.askCodex({ command: join(sb.root, "no-such-codex"), expectedEmail: "me@example.com" })).status, "error");
    } finally {
      sb.cleanup();
    }
  });

  test("windows are named for their length", () => {
    assert.deepEqual([300, 10080, 1440, 120, 45, null].map(chatgpt.windowLabel), ["5h", "week", "1d", "2h", "45m", "limit"]);
  });

  test("the newest IDE extension's Codex is found, and CCC_CODEX_BIN can name one or turn it off", () => {
    const sb = fresh();
    try {
      const fs = require("node:fs");
      const make = (version) => {
        const dir = join(sb.home, ".vscode", "extensions", `openai.chatgpt-${version}-darwin-arm64`, "bin", "macos-aarch64");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(join(dir, "codex"), "");
        return join(dir, "codex");
      };
      make("26.917.62051");
      const newest = make("26.1021.22027");
      make("26.1007.21434");
      assert.equal(chatgpt.findCodex({ env: { PATH: "" }, home: sb.home, platform: "linux" }), newest);
      assert.equal(chatgpt.findCodex({ env: { CCC_CODEX_BIN: "none" }, home: sb.home }), null);
      assert.equal(chatgpt.findCodex({ env: { CCC_CODEX_BIN: newest }, home: sb.home }), newest);
      assert.equal(chatgpt.findCodex({ env: { PATH: "" }, home: join(sb.root, "empty"), platform: "linux" }), null);
    } finally {
      sb.cleanup();
    }
  });

  test("planLimits caches an answer, and falls back to the cached one when Codex cannot answer", async () => {
    const sb = fresh();
    try {
      await signIn(sb.home);
      const env = codexEnv(sb);
      const first = await chatgpt.planLimits({ home: sb.home, env, maxAgeMs: 0 });
      assert.equal(first.status, "ok");
      assert.ok(existsSync(chatgpt.paths(sb.home).limits));
      assert.equal(chatgpt.status({ home: sb.home }).planLabel, "ChatGPT Pro 200", "the plan comes from Codex's answer");

      const stale = await chatgpt.planLimits({ home: sb.home, env: { ...env, CCC_CODEX_BIN: "none" }, maxAgeMs: 0 });
      assert.equal(stale.status, "ok", "the last answer stands in");
      assert.equal(stale.fetchedAt, first.fetchedAt);
      assert.equal(stale.stale, true);
      assert.deepEqual(chatgpt.cachedPlanLimits({ home: sb.home }).windows, first.windows);
    } finally {
      sb.cleanup();
    }
  });

  test("an older running router cannot overwrite the verified usage cache", async () => {
    const sb = fresh();
    try {
      await signIn(sb.home);
      const first = await chatgpt.planLimits({ home: sb.home, env: codexEnv(sb) });
      const legacy = join(chatgpt.paths(sb.home).dir, "limits.json");
      sb.writeJson(legacy, { status: "ok", planType: "promax", windows: [{ label: "week", left: 1 }], fetchedAt: Date.now() });
      assert.deepEqual(chatgpt.cachedPlanLimits({ home: sb.home }), first);
      assert.equal(chatgpt.status({ home: sb.home }).planLabel, "ChatGPT Pro 200");
    } finally { sb.cleanup(); }
  });

  test("failed lookups share the cooldown, without making retained figures look fresh", async () => {
    const sb = fresh();
    try {
      await signIn(sb.home);
      const p = chatgpt.paths(sb.home);
      const first = await chatgpt.planLimits({ home: sb.home, env: { ...sb.env, CCC_CODEX_BIN: "none" } });
      assert.equal(first.status, "unavailable");
      const env = codexEnv(sb);
      assert.deepEqual(await chatgpt.planLimits({ home: sb.home, env }), first);
      const good = await chatgpt.planLimits({ home: sb.home, env, maxAgeMs: 0 });
      const fetchedAt = Date.now() - 10 * 60000;
      sb.writeJson(p.limits, { ...good, fetchedAt, checkedAt: fetchedAt });
      const stale = await chatgpt.planLimits({ home: sb.home, env: { ...env, CCC_CODEX_BIN: "none" } });
      assert.equal(stale.stale, true);
      assert.equal(stale.fetchedAt, fetchedAt);
      assert.ok(stale.checkedAt > fetchedAt);
      assert.deepEqual(await chatgpt.planLimits({ home: sb.home, env }), stale);
    } finally { sb.cleanup(); }
  });

  test("background refresh is detached, bounded by cache age, and skips disabled or in-flight lookups", async () => {
    const sb = fresh();
    try {
      const calls = [];
      let unreferenced = 0;
      const spawnProcess = (...args) => {
        calls.push(args);
        return { on() {}, unref() { unreferenced++; } };
      };
      const opts = { home: sb.home, env: { ...sb.env, CCC_NO_USAGE: "" }, spawnProcess };
      assert.equal(chatgpt.refreshPlanLimitsInBackground(opts), false, "no identifiable sign-in");
      await signIn(sb.home);
      assert.equal(chatgpt.refreshPlanLimitsInBackground({ ...opts, env: { ...opts.env, CCC_NO_USAGE: "1" } }), false);
      assert.equal(chatgpt.refreshPlanLimitsInBackground(opts), true);
      assert.equal(unreferenced, 1);
      const [command, args, options] = calls[0];
      assert.equal(command, process.execPath);
      assert.deepEqual(args, [join(REPO_ROOT, "src", "chatgpt.cjs"), "status", "--json", "--refresh"]);
      assert.equal(options.stdio, "ignore");
      assert.equal(options.detached, true);
      assert.equal(options.windowsHide, true);
      assert.equal(options.env.HOME, sb.home);
      assert.equal(options.env.USERPROFILE, sb.home);
      const p = chatgpt.paths(sb.home);
      require("node:fs").mkdirSync(p.limitsLock);
      assert.equal(chatgpt.refreshPlanLimitsInBackground(opts), false, "a lookup already owns the lock");
      require("node:fs").rmdirSync(p.limitsLock);
      const limits = await chatgpt.planLimits({ home: sb.home, env: opts.env });
      assert.equal(limits.status, "unavailable");
      assert.equal(chatgpt.refreshPlanLimitsInBackground(opts), false, "recent failures do not fork on every paint");
      assert.equal(chatgpt.refreshPlanLimitsInBackground({ ...opts, now: limits.checkedAt + 120001 }), true);
      assert.equal(calls.length, 2);
    } finally { sb.cleanup(); }
  });

  test("the statusline repairs a missing verified snapshot without a router or model turn", async () => {
    const sb = fresh();
    try {
      await signIn(sb.home);
      const env = codexEnv(sb, { CODEX_STUB_LOG: join(sb.root, "protocol.log"), CCC_NO_USAGE: "" });
      const session = JSON.stringify({ model: { id: "gpt-6.1-sol", display_name: "GPT-6.1-Sol" } });
      const first = sb.node("src/statusline.js", [], env, session);
      assert.equal(first.status, 0, first.stderr);
      assert.match(first.stdout, /Using ChatGPT plan/);
      const deadline = Date.now() + 10000;
      while (!chatgpt.cachedPlanLimits({ home: sb.home }) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      const limits = chatgpt.cachedPlanLimits({ home: sb.home });
      assert.equal(limits && limits.status, "ok", "the detached worker did not publish a verified snapshot");
      const second = sb.node("src/statusline.js", [], env, session);
      assert.equal(second.status, 0, second.stderr);
      assert.match(second.stdout, /96% left/);
      const sent = readFileSync(env.CODEX_STUB_LOG, "utf8").trim().split("\n").map(JSON.parse);
      assert.deepEqual(sent.map((m) => m.method), ["initialize", "initialized", "account/read", "account/rateLimits/read"]);
      assert.equal(openai.count("models"), 0);
    } finally { sb.cleanup(); }
  });

  test("a mismatched Codex sign-in invalidates cached figures and its plan label", async () => {
    const sb = fresh();
    try {
      await signIn(sb.home);
      const env = codexEnv(sb);
      await chatgpt.planLimits({ home: sb.home, env });
      assert.equal(chatgpt.status({ home: sb.home }).planLabel, "ChatGPT Pro 200");
      const mismatch = await chatgpt.planLimits({ home: sb.home, env: { ...env, CODEX_STUB_ACCOUNT: '{"type":"chatgpt","email":"other@example.com"}' }, maxAgeMs: 0 });
      assert.equal(mismatch.status, "account_mismatch");
      assert.equal(mismatch.windows, undefined);
      assert.equal(chatgpt.cachedPlanLimits({ home: sb.home }).status, "account_mismatch");
      assert.equal(chatgpt.status({ home: sb.home }).planLabel, "ChatGPT");
    } finally {
      sb.cleanup();
    }
  });

  test("old unbound snapshots, logout and a new login cannot leak the previous account's usage", async () => {
    const sb = fresh();
    try {
      await signIn(sb.home);
      const p = chatgpt.paths(sb.home);
      sb.writeJson(p.limits, { status: "ok", planType: "pro", windows: [], fetchedAt: Date.now() });
      assert.equal(chatgpt.cachedPlanLimits({ home: sb.home }), null);
      assert.equal(chatgpt.status({ home: sb.home }).planLabel, "ChatGPT");
      const env = codexEnv(sb);
      await chatgpt.planLimits({ home: sb.home, env });
      await signIn(sb.home);
      assert.equal(existsSync(p.limits), false);
      assert.equal(chatgpt.status({ home: sb.home }).planLabel, "ChatGPT");
      await chatgpt.planLimits({ home: sb.home, env });
      await chatgpt.logout({ home: sb.home });
      assert.equal(existsSync(p.limits), false);
      assert.equal(chatgpt.cachedPlanLimits({ home: sb.home }), null);
      assert.equal((await chatgpt.planLimits({ home: sb.home, env })).status, "signed_out");
    } finally {
      sb.cleanup();
    }
  });

  test("simultaneous usage queries share one app-server read", async () => {
    const sb = fresh();
    try {
      await signIn(sb.home);
      const log = join(sb.root, "protocol.log");
      const env = codexEnv(sb, { CODEX_STUB_LOG: log, CODEX_STUB_DELAY: "50" });
      const answers = await Promise.all([1, 2, 3].map(() => chatgpt.planLimits({ home: sb.home, env, maxAgeMs: 0 })));
      assert.ok(answers.every((r) => r.status === "ok"));
      const sent = readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
      assert.equal(sent.filter((m) => m.method === "account/rateLimits/read").length, 1);
      assert.equal(new Set(answers.map((r) => r.checkId)).size, 1);
    } finally {
      sb.cleanup();
    }
  });

  test("a lookup finishing after a new login cannot restore the old snapshot", async () => {
    const sb = fresh();
    try {
      await signIn(sb.home);
      const log = join(sb.root, "protocol.log");
      const env = codexEnv(sb, { CODEX_STUB_LOG: log, CODEX_STUB_DELAY: "500" });
      const pending = chatgpt.planLimits({ home: sb.home, env, maxAgeMs: 0 });
      const deadline = Date.now() + 5000;
      while ((!existsSync(log) || !readFileSync(log, "utf8").includes("account/rateLimits/read")) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      assert.ok(existsSync(log) && readFileSync(log, "utf8").includes("account/rateLimits/read"));
      await signIn(sb.home);
      assert.equal((await pending).status, "account_changed");
      assert.equal(existsSync(chatgpt.paths(sb.home).limits), false);
    } finally {
      sb.cleanup();
    }
  });

  test("invalid percentages cannot reach the picker", () => {
    const result = chatgpt.parsePlanLimits({ rateLimits: { primary: { usedPercent: NaN }, secondary: { usedPercent: Infinity } } });
    assert.deepEqual(result.windows, []);
  });

  test("a Windows npm Codex shim can be discovered on Path", () => {
    const sb = fresh();
    try {
      const shim = join(sb.stubs, "codex.cmd");
      require("node:fs").writeFileSync(shim, "@echo off\r\n");
      assert.equal(chatgpt.findCodex({ env: { Path: sb.stubs }, home: sb.home, platform: "win32" }), shim);
    } finally {
      sb.cleanup();
    }
  });
});
