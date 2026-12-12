import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildInjectedMcpServers,
  computeServerRuntimeStatus,
  matchesMcpServerScope,
  resolveMcpSecretValue,
  resolveMcpSecretValueAsync,
} from "../server/mcp-servers/index.ts";
import { McpOAuthManager, isValidCimdClientIdUrl, parseCallbackInput } from "../server/mcp-servers/oauth.ts";
import { McpAuthProxy, PROXY_AUTH_HEADER } from "../server/mcp-servers/proxy.ts";
import { FileMcpTokenStore } from "../server/mcp-servers/token-store.ts";
import {
  DEFAULT_CIMD_CLIENT_ID,
  DEFAULT_CIMD_REDIRECT_URI,
  DEFAULT_MCP_PROVIDERS,
  mcpServersSettingsSchema,
} from "../shared/mcp-servers/settings.ts";

function sha256Base64Url(input: string): string {
  return createHash("sha256").update(input).digest("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

test("mcpServersSettingsSchema defaults to Estive GitHub Pages CIMD metadata and rejects reserved names", () => {
  const parsed = mcpServersSettingsSchema.parse({});
  assert.equal(parsed.enabled, true);
  assert.deepEqual(parsed.defaultProviders, ["antigravity", "claude", "codex", "pi"]);
  assert.deepEqual([...DEFAULT_MCP_PROVIDERS], ["antigravity", "claude", "codex", "pi"]);
  assert.equal(parsed.oauth.clientIdUrl, DEFAULT_CIMD_CLIENT_ID);
  assert.equal(parsed.oauth.redirectUri, DEFAULT_CIMD_REDIRECT_URI);
  assert.deepEqual(parsed.servers, {});

  assert.throws(
    () =>
      mcpServersSettingsSchema.parse({
        servers: {
          paseo: { type: "http", url: "https://example.com/mcp" },
        },
      }),
    /reserved/,
  );

  assert.throws(
    () =>
      mcpServersSettingsSchema.parse({
        servers: {
          "bad name": { type: "http", url: "https://example.com/mcp" },
        },
      }),
    /letters, digits/,
  );
});

test("isValidCimdClientIdUrl and parseCallbackInput validate CIMD URLs and callback formats", () => {
  assert.equal(isValidCimdClientIdUrl(DEFAULT_CIMD_CLIENT_ID), true);
  assert.equal(isValidCimdClientIdUrl("http://example.com/client.json"), false);
  assert.equal(isValidCimdClientIdUrl("https://example.com/"), false);
  assert.equal(isValidCimdClientIdUrl("https://example.com/client.json#frag"), false);

  assert.deepEqual(parseCallbackInput("https://fcatuhe.github.io/estive/oauth/callback.html?code=abc&state=xyz"), {
    code: "abc",
    state: "xyz",
    error: undefined,
    errorDescription: undefined,
  });
  assert.deepEqual(parseCallbackInput("?code=123&state=456"), {
    code: "123",
    state: "456",
    error: undefined,
    errorDescription: undefined,
  });
});

test("CIMD OAuth 2.1 end-to-end flow: discovery, PKCE S256, paste-URL exchange, 0600 storage, and single-flight refresh", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "estive-mcp-oauth-"));
  const tokenPath = join(tempDir, "tokens.json");

  let issuedCodeChallenge = "";
  let issuedClientId = "";
  let issuedResource = "";
  let refreshCount = 0;

  const mockServer = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const origin = `http://127.0.0.1:${(mockServer.address() as AddressInfo).port}`;

    if (reqUrl.pathname === "/mcp" && req.method === "GET") {
      res.writeHead(401, {
        "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="mcp:read mcp:write"`,
      });
      res.end("Unauthorized");
      return;
    }

    if (reqUrl.pathname === "/.well-known/oauth-protected-resource/mcp") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          resource: `${origin}/mcp`,
          authorization_servers: [`${origin}/auth`],
          scopes_supported: ["mcp:read"],
        }),
      );
      return;
    }

    if (reqUrl.pathname === "/.well-known/oauth-authorization-server/auth") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          issuer: `${origin}/auth`,
          authorization_endpoint: `${origin}/auth/authorize`,
          token_endpoint: `${origin}/auth/token`,
          client_id_metadata_document_supported: true,
          code_challenge_methods_supported: ["S256"],
        }),
      );
      return;
    }

    if (reqUrl.pathname === "/auth/token" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      const grantType = body.get("grant_type");

      if (grantType === "authorization_code") {
        assert.equal(body.get("code"), "auth-code-42");
        assert.equal(body.get("client_id"), issuedClientId);
        assert.equal(body.get("redirect_uri"), DEFAULT_CIMD_REDIRECT_URI);
        assert.equal(body.get("resource"), issuedResource);
        const verifier = body.get("code_verifier") ?? "";
        assert.equal(sha256Base64Url(verifier), issuedCodeChallenge);

        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: "access-token-1",
            token_type: "Bearer",
            refresh_token: "refresh-token-1",
            expires_in: 120,
            scope: "mcp:read mcp:write",
          }),
        );
        return;
      }

      if (grantType === "refresh_token") {
        refreshCount += 1;
        assert.equal(body.get("refresh_token"), "refresh-token-1");
        assert.equal(body.get("client_id"), DEFAULT_CIMD_CLIENT_ID);
        assert.equal(body.get("resource"), `${origin}/mcp`);

        // Slight delay so concurrent callers hit single-flight lock.
        await new Promise((r) => setTimeout(r, 30));

        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: "access-token-2",
            token_type: "Bearer",
            refresh_token: "refresh-token-2",
            expires_in: 3600,
          }),
        );
        return;
      }
    }

    res.writeHead(404);
    res.end("Not found");
  });

  await new Promise<void>((resolvePromise) => mockServer.listen(0, "127.0.0.1", () => resolvePromise()));

  try {
    const port = (mockServer.address() as AddressInfo).port;
    const mcpUrl = `http://127.0.0.1:${port}/mcp`;

    let now = 1_700_000_000_000;
    const store = new FileMcpTokenStore(tokenPath);
    const manager = new McpOAuthManager(store, { now: () => now });
    const settings = mcpServersSettingsSchema.parse({
      servers: {
        linear: {
          type: "http",
          url: mcpUrl,
          auth: { type: "oauth" },
        },
      },
    });
    const entry = settings.servers.linear;
    assert.equal(entry.type, "http");

    const started = await manager.startAuth("linear", entry, settings.oauth);
    assert.equal(started.registrationUsed, "cimd");
    assert.equal(started.redirectUri, DEFAULT_CIMD_REDIRECT_URI);

    const authUrl = new URL(started.authorizationUrl);
    assert.equal(authUrl.searchParams.get("client_id"), DEFAULT_CIMD_CLIENT_ID);
    assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authUrl.searchParams.get("resource"), mcpUrl);
    assert.equal(authUrl.searchParams.get("scope"), "mcp:read mcp:write");

    issuedClientId = authUrl.searchParams.get("client_id")!;
    issuedCodeChallenge = authUrl.searchParams.get("code_challenge")!;
    issuedResource = authUrl.searchParams.get("resource")!;
    const state = authUrl.searchParams.get("state")!;

    await assert.rejects(
      () => manager.completeAuth("linear", `${DEFAULT_CIMD_REDIRECT_URI}?code=auth-code-42&state=wrong-state`),
      /state mismatch/,
    );

    const completed = await manager.completeAuth("linear", `${DEFAULT_CIMD_REDIRECT_URI}?code=auth-code-42&state=${state}`);
    assert.equal(completed.token.accessToken, "access-token-1");
    assert.equal(completed.token.refreshToken, "refresh-token-1");
    assert.equal(completed.token.registrationUsed, "cimd");

    // Verify 0600 file permissions on disk.
    const mode = statSync(tokenPath).mode & 0o777;
    assert.equal(mode, 0o600);

    // Token is valid right now without refresh.
    assert.equal(await manager.getValidAccessToken("linear"), "access-token-1");
    assert.equal(refreshCount, 0);

    // Advance time inside refresh skew window; two parallel callers must share one refresh call.
    now += 90_000;
    const [t1, t2] = await Promise.all([manager.getValidAccessToken("linear"), manager.getValidAccessToken("linear")]);
    assert.equal(t1, "access-token-2");
    assert.equal(t2, "access-token-2");
    assert.equal(refreshCount, 1);

    // Reload from disk in a fresh store and confirm rotated refresh token persisted.
    const reloaded = new FileMcpTokenStore(tokenPath).get("linear");
    assert.equal(reloaded?.accessToken, "access-token-2");
    assert.equal(reloaded?.refreshToken, "refresh-token-2");

    const status = computeServerRuntimeStatus("linear", entry, manager, null, now);
    assert.equal(status.authState, "connected");
    assert.equal(status.registrationUsed, "cimd");
    assert.equal(status.hasRefreshToken, true);

    manager.dispose();
  } finally {
    await new Promise<void>((resolvePromise) => mockServer.close(() => resolvePromise()));
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("OAuth auto mode falls back to DCR when authorization server does not advertise CIMD", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "estive-mcp-dcr-"));
  const store = new FileMcpTokenStore(join(tempDir, "tokens.json"));

  const mockServer = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const origin = `http://127.0.0.1:${(mockServer.address() as AddressInfo).port}`;

    if (reqUrl.pathname === "/.well-known/oauth-authorization-server") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
        }),
      );
      return;
    }

    if (reqUrl.pathname === "/register" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { redirect_uris: string[] };
      assert.deepEqual(body.redirect_uris, [DEFAULT_CIMD_REDIRECT_URI]);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ client_id: "dcr-client-99" }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolvePromise) => mockServer.listen(0, "127.0.0.1", () => resolvePromise()));

  try {
    const port = (mockServer.address() as AddressInfo).port;
    const manager = new McpOAuthManager(store);
    const settings = mcpServersSettingsSchema.parse({
      servers: {
        legacy: {
          type: "http",
          url: `http://127.0.0.1:${port}/mcp`,
          auth: { type: "oauth" },
        },
      },
    });
    const entry = settings.servers.legacy;
    assert.equal(entry.type, "http");

    const started = await manager.startAuth("legacy", entry, settings.oauth);
    assert.equal(started.registrationUsed, "dcr");
    assert.equal(new URL(started.authorizationUrl).searchParams.get("client_id"), "dcr-client-99");
    manager.dispose();
  } finally {
    await new Promise<void>((resolvePromise) => mockServer.close(() => resolvePromise()));
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("McpAuthProxy enforces local proxy secret, forwards MCP headers, and refreshes once on upstream 401", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "estive-mcp-proxy-"));
  const store = new FileMcpTokenStore(join(tempDir, "tokens.json"));

  let receivedAuthHeaders: string[] = [];
  let receivedSessionId: string | undefined;

  const upstream = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");

    if (reqUrl.pathname === "/token" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: "fresh-token",
          token_type: "Bearer",
          refresh_token: "refresh-2",
          expires_in: 3600,
        }),
      );
      return;
    }

    if (reqUrl.pathname === "/mcp" && req.method === "POST") {
      const authHeader = req.headers.authorization ?? "";
      receivedAuthHeaders.push(authHeader);
      receivedSessionId = req.headers["mcp-session-id"] as string | undefined;
      assert.equal(req.headers[PROXY_AUTH_HEADER], undefined, "local proxy secret must never leak upstream");

      if (authHeader === "Bearer stale-token") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_token" }));
        return;
      }

      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number; method: string };

      res.writeHead(200, {
        "content-type": "application/json",
        "mcp-session-id": "sess-99",
      });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { ok: true, method: rpc.method } }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolvePromise) => upstream.listen(0, "127.0.0.1", () => resolvePromise()));

  const upstreamPort = (upstream.address() as AddressInfo).port;
  const upstreamOrigin = `http://127.0.0.1:${upstreamPort}`;

  store.set("demo", {
    accessToken: "stale-token",
    tokenType: "Bearer",
    refreshToken: "refresh-1",
    expiresAt: Date.now() + 3600_000,
    tokenEndpoint: `${upstreamOrigin}/token`,
    clientId: DEFAULT_CIMD_CLIENT_ID,
    resource: `${upstreamOrigin}/mcp`,
    registrationUsed: "cimd",
    updatedAt: Date.now(),
  });

  const oauth = new McpOAuthManager(store);
  const settings = mcpServersSettingsSchema.parse({
    servers: {
      demo: {
        type: "http",
        url: `${upstreamOrigin}/mcp`,
        headers: { "X-Custom": "hello" },
        auth: { type: "oauth" },
      },
    },
  });

  const proxy = new McpAuthProxy({
    getServer: (name) => {
      const s = settings.servers[name];
      return s && s.type !== "stdio" ? s : undefined;
    },
    resolveHeaders: (_name, server) => Object.fromEntries(Object.entries(server.headers).map(([k, v]) => [k, resolveMcpSecretValue(v)])),
    oauth,
  });

  try {
    await proxy.ensureStarted();
    const proxyUrl = proxy.urlFor("demo");

    // Missing proxy secret is rejected with 403.
    const forbidden = await fetch(proxyUrl, { method: "POST", body: "{}" });
    assert.equal(forbidden.status, 403);

    // A secret issued for another MCP server name cannot access "demo" (per-server isolation).
    const wrongServer = await fetch(proxyUrl, {
      method: "POST",
      headers: { ...proxy.authHeaders("other") },
      body: "{}",
    });
    assert.equal(wrongServer.status, 403);

    // Authenticated local request transparently refreshes stale-token -> fresh-token on 401.
    const response = await fetch(proxyUrl, {
      method: "POST",
      headers: {
        ...proxy.authHeaders("demo"),
        "content-type": "application/json",
        "mcp-session-id": "sess-1",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("mcp-session-id"), "sess-99");
    assert.deepEqual(await response.json(), { jsonrpc: "2.0", id: 7, result: { ok: true, method: "tools/list" } });
    assert.deepEqual(receivedAuthHeaders, ["Bearer stale-token", "Bearer fresh-token"]);
    assert.equal(receivedSessionId, "sess-1");
  } finally {
    await proxy.stop();
    oauth.dispose();
    await new Promise<void>((resolvePromise) => upstream.close(() => resolvePromise()));
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("buildInjectedMcpServers scopes servers across providers, skips unauthenticated OAuth, and proxies credentials blindly", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "estive-mcp-inject-"));
  const store = new FileMcpTokenStore(join(tempDir, "tokens.json"));
  store.set("linear", {
    accessToken: "tok",
    tokenType: "Bearer",
    refreshToken: "ref",
    expiresAt: Date.now() + 3600_000,
    tokenEndpoint: "https://auth.example.com/token",
    clientId: DEFAULT_CIMD_CLIENT_ID,
    registrationUsed: "cimd",
    updatedAt: Date.now(),
  });
  const oauth = new McpOAuthManager(store);

  const settings = mcpServersSettingsSchema.parse({
    servers: {
      linear: { type: "http", url: "https://mcp.linear.app/mcp", auth: { type: "oauth" } },
      unauthed: { type: "http", url: "https://mcp.notion.so/mcp", auth: { type: "oauth" } },
      apikey: {
        type: "http",
        url: "https://api.example.com/mcp",
        headers: { Authorization: { env: "DEMO_API_KEY", prefix: "Bearer " } },
        providers: ["antigravity", "claude"],
      },
      publicdocs: { type: "http", url: "https://docs.example.com/mcp", cwdPrefixes: ["/work/proj"] },
      localtool: {
        type: "stdio",
        command: "my-mcp",
        args: ["--flag"],
        env: { API_KEY: { env: "DEMO_API_KEY" } },
      },
      legacysse: {
        type: "sse",
        url: "https://legacy.example.com/sse",
      },
    },
  });

  const fakeProxy = {
    urlFor: (name: string) => `http://127.0.0.1:44444/mcp/${name}`,
    authHeaders: (name: string) => ({ [PROXY_AUTH_HEADER]: `local-secret-${name}` }),
  };

  try {
    // Skips providers without MCP support (explicit capabilities=false or unlisted provider when capabilities absent).
    assert.equal(
      await buildInjectedMcpServers({
        settings,
        request: {
          provider: "other",
          cwd: "/work/proj",
          background: false,
          purpose: "interactive",
          capabilities: { mcpServers: false },
          mcpServers: {},
        },
        oauth,
        ensureProxy: async () => fakeProxy,
      }),
      null,
    );

    assert.equal(
      await buildInjectedMcpServers({
        settings,
        request: {
          provider: "other",
          cwd: "/work/proj",
          background: false,
          purpose: "interactive",
          mcpServers: {},
        },
        oauth,
        ensureProxy: async () => fakeProxy,
      }),
      null,
    );

    // Pi receives Streamable HTTP and stdio servers (exposed via codemode) and skips SSE.
    const piResult = await buildInjectedMcpServers({
      settings,
      request: {
        provider: "pi",
        cwd: "/work/proj",
        background: false,
        purpose: "interactive",
        mcpServers: {},
      },
      oauth,
      ensureProxy: async () => fakeProxy,
      resolveSecret: (v) => resolveMcpSecretValue(v, "/home/test", { DEMO_API_KEY: "secret-123" }),
    });
    assert.deepEqual(Object.keys(piResult ?? {}).sort(), ["linear", "localtool", "publicdocs"]);

    assert.equal(
      await buildInjectedMcpServers({
        settings,
        request: {
          provider: "antigravity",
          cwd: "/work/proj",
          background: false,
          purpose: "history",
          capabilities: { mcpServers: true },
          mcpServers: {},
        },
        oauth,
        ensureProxy: async () => fakeProxy,
      }),
      null,
    );

    // Interactive antigravity session in /work/proj/sub gets linear (proxied), apikey (proxied), publicdocs (direct), localtool (stdio); skips unauthed.
    const agyResult = await buildInjectedMcpServers({
      settings,
      request: {
        provider: "antigravity",
        cwd: "/work/proj/sub",
        background: false,
        purpose: "interactive",
        capabilities: { mcpServers: true },
        mcpServers: {},
      },
      oauth,
      ensureProxy: async () => fakeProxy,
      resolveSecret: (v) => resolveMcpSecretValue(v, "/home/test", { DEMO_API_KEY: "secret-123" }),
    });

    assert.deepEqual(agyResult, {
      linear: {
        type: "http",
        url: "http://127.0.0.1:44444/mcp/linear",
        headers: { [PROXY_AUTH_HEADER]: "local-secret-linear" },
      },
      apikey: {
        type: "http",
        url: "http://127.0.0.1:44444/mcp/apikey",
        headers: { [PROXY_AUTH_HEADER]: "local-secret-apikey" },
      },
      publicdocs: {
        type: "http",
        url: "https://docs.example.com/mcp",
      },
      localtool: {
        type: "stdio",
        command: "my-mcp",
        args: ["--flag"],
        env: { API_KEY: "secret-123" },
      },
      legacysse: {
        type: "sse",
        url: "https://legacy.example.com/sse",
      },
    });

    // Codex outside /work/proj does not get apikey (provider filter) or publicdocs (cwd filter).
    assert.equal(matchesMcpServerScope(settings.servers.apikey, { provider: "codex", cwd: "/other", background: false }), false);
    assert.equal(
      matchesMcpServerScope(settings.servers.publicdocs, { provider: "codex", cwd: "/work/proj-other", background: false }),
      false,
    );
  } finally {
    oauth.dispose();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("resolveMcpSecretValueAsync resolves Bitwarden secrets with optional prefix", async () => {
  const val = await resolveMcpSecretValueAsync(
    { bitwarden: "linear-api-key", prefix: "Bearer " },
    {
      resolveBitwardenSecret: async (ref) => (ref === "linear-api-key" ? "lin_secret_xyz" : null),
    },
  );
  assert.equal(val, "Bearer lin_secret_xyz");

  await assert.rejects(
    () =>
      resolveMcpSecretValueAsync(
        { bitwarden: "missing-key" },
        { resolveBitwardenSecret: async () => null },
      ),
    /not found or vault is locked/,
  );
});
