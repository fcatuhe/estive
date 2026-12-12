import { createHash, randomBytes } from "node:crypto";
import { type Server, createServer } from "node:http";
import type { McpOAuthConfig, McpOAuthDefaults, McpOAuthRegistration, McpRemoteServerEntry } from "../../shared/mcp-servers/settings.ts";
import type { McpTokenStore, StoredOAuthToken } from "./token-store.ts";

const PENDING_AUTH_TTL_MS = 10 * 60 * 1000;
const REFRESH_SKEW_MS = 60 * 1000;
const DISCOVERY_TIMEOUT_MS = 15 * 1000;

export interface ProtectedResourceMetadata {
  resource?: string;
  authorization_servers?: string[];
  scopes_supported?: string[];
}

export interface AuthorizationServerMetadata {
  issuer?: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
  code_challenge_methods_supported?: string[];
  client_id_metadata_document_supported?: boolean;
}

export interface PendingAuthFlow {
  serverName: string;
  state: string;
  codeVerifier: string;
  authorizationUrl: string;
  redirectUri: string;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  resource: string;
  registrationUsed: McpOAuthRegistration;
  createdAt: number;
  expiresAt: number;
  loopbackServer?: Server;
}

export interface StartAuthResult {
  authorizationUrl: string;
  redirectUri: string;
  registrationUsed: McpOAuthRegistration;
  loopbackListening: boolean;
}

export interface CompleteAuthResult {
  token: StoredOAuthToken;
}

export interface McpOAuthManagerOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  resolveSecret?: (value: NonNullable<McpOAuthConfig["clientSecret"]>) => string | Promise<string>;
}

export function isValidCimdClientIdUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return false;
    if (!parsed.pathname || parsed.pathname === "/") return false;
    if (parsed.hash || parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

export function canonicalizeResourceUrl(raw: string): string {
  const parsed = new URL(raw);
  parsed.hash = "";
  return parsed.toString();
}

export function parseWwwAuthenticateResourceMetadata(headerValue: string | null): {
  resourceMetadataUrl?: string;
  scope?: string;
} {
  if (!headerValue) return {};
  const result: { resourceMetadataUrl?: string; scope?: string } = {};
  const resourceMatch = headerValue.match(/\bresource_metadata="([^"]+)"/i);
  if (resourceMatch?.[1]) {
    result.resourceMetadataUrl = resourceMatch[1];
  }
  const scopeMatch = headerValue.match(/\bscope="([^"]+)"/i);
  if (scopeMatch?.[1]) {
    result.scope = scopeMatch[1];
  }
  return result;
}

export function parseCallbackInput(rawInput: string): {
  code?: string;
  state?: string;
  error?: string;
  errorDescription?: string;
} {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error("Callback URL is empty.");
  }
  let searchParams: URLSearchParams;
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    searchParams = new URL(trimmed).searchParams;
  } else if (trimmed.startsWith("?")) {
    searchParams = new URLSearchParams(trimmed.slice(1));
  } else if (trimmed.includes("=")) {
    searchParams = new URLSearchParams(trimmed);
  } else {
    throw new Error("Expected a full callback URL (e.g. https://.../callback.html?code=...&state=...).");
  }

  return {
    code: searchParams.get("code") ?? undefined,
    state: searchParams.get("state") ?? undefined,
    error: searchParams.get("error") ?? undefined,
    errorDescription: searchParams.get("error_description") ?? undefined,
  };
}

function base64UrlEncode(buffer: Buffer): string {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function generatePkce(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = base64UrlEncode(randomBytes(32));
  const codeChallenge = base64UrlEncode(createHash("sha256").update(codeVerifier).digest());
  return { codeVerifier, codeChallenge };
}

function buildProtectedResourceMetadataCandidates(mcpUrl: URL): string[] {
  const origin = mcpUrl.origin;
  const pathname = mcpUrl.pathname.replace(/\/+$/, "");
  const candidates: string[] = [];
  if (pathname && pathname !== "/") {
    candidates.push(`${origin}/.well-known/oauth-protected-resource${pathname}`);
  }
  candidates.push(`${origin}/.well-known/oauth-protected-resource`);
  return candidates;
}

function buildAuthServerMetadataCandidates(issuerUrl: URL): string[] {
  const origin = issuerUrl.origin;
  const pathname = issuerUrl.pathname.replace(/\/+$/, "");
  const candidates: string[] = [];
  if (pathname && pathname !== "/") {
    candidates.push(`${origin}/.well-known/oauth-authorization-server${pathname}`);
    candidates.push(`${origin}/.well-known/openid-configuration${pathname}`);
    candidates.push(`${origin}${pathname}/.well-known/openid-configuration`);
  } else {
    candidates.push(`${origin}/.well-known/oauth-authorization-server`);
    candidates.push(`${origin}/.well-known/openid-configuration`);
  }
  return candidates;
}

async function fetchJson<T>(fetchImpl: typeof fetch, url: string, init?: RequestInit): Promise<{ ok: boolean; status: number; data?: T }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      ...init,
      signal: controller.signal,
      headers: {
        accept: "application/json",
        ...(init?.headers ?? {}),
      },
    });
    if (!response.ok) {
      return { ok: false, status: response.status };
    }
    const data = (await response.json()) as T;
    return { ok: true, status: response.status, data };
  } catch {
    return { ok: false, status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverOAuthMetadata(
  mcpUrlRaw: string,
  options: { authorizationServer?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<{
  resource: string;
  protectedResource?: ProtectedResourceMetadata;
  authServer: AuthorizationServerMetadata;
  suggestedScope?: string;
}> {
  const mcpUrl = new URL(mcpUrlRaw);
  const canonicalResource = canonicalizeResourceUrl(mcpUrlRaw);

  let challengeResourceMetadataUrl: string | undefined;
  let challengeScope: string | undefined;

  if (!options.authorizationServer) {
    const probeController = new AbortController();
    const probeTimer = setTimeout(() => probeController.abort(), DISCOVERY_TIMEOUT_MS);
    try {
      const probe = await fetchImpl(mcpUrl.toString(), {
        method: "GET",
        signal: probeController.signal,
        headers: {
          accept: "application/json, text/event-stream",
        },
      });
      const parsedHeader = parseWwwAuthenticateResourceMetadata(probe.headers.get("www-authenticate"));
      challengeResourceMetadataUrl = parsedHeader.resourceMetadataUrl;
      challengeScope = parsedHeader.scope;
      try {
        await probe.body?.cancel();
      } catch {
        // Ignore body cancellation failures.
      }
    } catch {
      // Fall through to well-known URLs.
    } finally {
      clearTimeout(probeTimer);
    }
  }

  const prmCandidates = [
    ...(challengeResourceMetadataUrl ? [challengeResourceMetadataUrl] : []),
    ...buildProtectedResourceMetadataCandidates(mcpUrl),
  ];

  let protectedResource: ProtectedResourceMetadata | undefined;
  for (const candidate of prmCandidates) {
    const res = await fetchJson<ProtectedResourceMetadata>(fetchImpl, candidate);
    if (res.ok && res.data && Array.isArray(res.data.authorization_servers) && res.data.authorization_servers.length > 0) {
      protectedResource = res.data;
      break;
    }
  }

  const issuerRaw = options.authorizationServer ?? protectedResource?.authorization_servers?.[0] ?? mcpUrl.origin;
  const issuerUrl = new URL(issuerRaw);

  let authServer: AuthorizationServerMetadata | undefined;
  for (const candidate of buildAuthServerMetadataCandidates(issuerUrl)) {
    const res = await fetchJson<AuthorizationServerMetadata>(fetchImpl, candidate);
    if (res.ok && res.data && typeof res.data.authorization_endpoint === "string" && typeof res.data.token_endpoint === "string") {
      authServer = res.data;
      break;
    }
  }

  if (!authServer) {
    throw new Error(`Could not discover OAuth Authorization Server metadata for ${issuerUrl.toString()}.`);
  }

  const suggestedScope =
    challengeScope ?? (protectedResource?.scopes_supported?.length ? protectedResource.scopes_supported.join(" ") : undefined);

  return {
    resource: protectedResource?.resource ? canonicalizeResourceUrl(protectedResource.resource) : canonicalResource,
    protectedResource,
    authServer,
    suggestedScope,
  };
}

async function registerDynamicClient(
  registrationEndpoint: string,
  params: { clientName: string; redirectUri: string },
  fetchImpl: typeof fetch,
): Promise<{ clientId: string; clientSecret?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT_MS);
  try {
    const response = await fetchImpl(registrationEndpoint, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        client_name: params.clientName,
        redirect_uris: [params.redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`Dynamic Client Registration failed (${response.status}): ${text.slice(0, 300)}`);
    }
    const parsed = JSON.parse(text) as { client_id?: unknown; client_secret?: unknown };
    if (typeof parsed.client_id !== "string" || !parsed.client_id) {
      throw new Error("Dynamic Client Registration response did not include a client_id.");
    }
    return {
      clientId: parsed.client_id,
      clientSecret: typeof parsed.client_secret === "string" && parsed.client_secret ? parsed.client_secret : undefined,
    };
  } finally {
    clearTimeout(timer);
  }
}

interface TokenResponsePayload {
  access_token?: string;
  token_type?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

async function postTokenEndpoint(
  tokenEndpoint: string,
  formParams: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<TokenResponsePayload> {
  const body = new URLSearchParams(formParams);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT_MS);
  try {
    const response = await fetchImpl(tokenEndpoint, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: body.toString(),
    });
    const text = await response.text();
    let payload: TokenResponsePayload;
    try {
      payload = JSON.parse(text) as TokenResponsePayload;
    } catch {
      if (!response.ok) {
        throw new Error(`Token endpoint returned ${response.status}: ${text.slice(0, 300)}`);
      }
      throw new Error("Token endpoint returned non-JSON response.");
    }
    if (!response.ok || payload.error) {
      const detail = payload.error_description
        ? `${payload.error ?? response.status}: ${payload.error_description}`
        : (payload.error ?? `HTTP ${response.status}`);
      throw new Error(`OAuth token exchange failed (${detail}).`);
    }
    if (!payload.access_token) {
      throw new Error("OAuth token response missing access_token.");
    }
    return payload;
  } finally {
    clearTimeout(timer);
  }
}

function isLoopbackRedirectUri(rawUri: string): URL | null {
  try {
    const parsed = new URL(rawUri);
    if (parsed.protocol !== "http:") return null;
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") return null;
    if (!parsed.port) return null;
    return parsed;
  } catch {
    return null;
  }
}

export class McpOAuthManager {
  readonly #store: McpTokenStore;
  readonly #fetchImpl: typeof fetch;
  readonly #now: () => number;
  readonly #resolveSecret?: (value: NonNullable<McpOAuthConfig["clientSecret"]>) => string | Promise<string>;
  readonly #pending = new Map<string, PendingAuthFlow>();
  readonly #refreshInFlight = new Map<string, Promise<StoredOAuthToken>>();
  readonly #lastErrors = new Map<string, string>();

  constructor(store: McpTokenStore, options: McpOAuthManagerOptions = {}) {
    this.#store = store;
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#now = options.now ?? (() => Date.now());
    this.#resolveSecret = options.resolveSecret;
  }

  getToken(serverName: string): StoredOAuthToken | undefined {
    return this.#store.get(serverName);
  }

  getPending(serverName: string): PendingAuthFlow | undefined {
    const flow = this.#pending.get(serverName);
    if (!flow) return undefined;
    if (flow.expiresAt <= this.#now()) {
      this.#clearPending(serverName);
      return undefined;
    }
    return flow;
  }

  getLastError(serverName: string): string | null {
    return this.#lastErrors.get(serverName) ?? null;
  }

  #clearPending(serverName: string): void {
    const existing = this.#pending.get(serverName);
    if (!existing) return;
    this.#pending.delete(serverName);
    if (existing.loopbackServer) {
      try {
        existing.loopbackServer.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  async startAuth(serverName: string, server: McpRemoteServerEntry, defaults: McpOAuthDefaults): Promise<StartAuthResult> {
    const auth = server.auth;
    if (!auth || auth.type !== "oauth") {
      throw new Error(`Server "${serverName}" does not use OAuth.`);
    }

    this.#clearPending(serverName);
    this.#lastErrors.delete(serverName);

    const redirectUri = auth.redirectUri ?? defaults.redirectUri;
    const discovered = await discoverOAuthMetadata(server.url, { authorizationServer: auth.authorizationServer }, this.#fetchImpl);

    const resource = auth.resource ? canonicalizeResourceUrl(auth.resource) : discovered.resource;
    const registrationMode = auth.registration ?? "auto";
    const configuredClientId = auth.clientId ?? defaults.clientIdUrl;

    let clientId: string;
    let clientSecret: string | undefined;
    let registrationUsed: McpOAuthRegistration;

    if (registrationMode === "static") {
      if (!auth.clientId) {
        throw new Error(`Server "${serverName}" has registration="static" but no auth.clientId.`);
      }
      clientId = auth.clientId;
      clientSecret = auth.clientSecret ? await this.#resolveClientSecret(auth.clientSecret) : undefined;
      registrationUsed = "static";
    } else if (registrationMode === "cimd") {
      if (!isValidCimdClientIdUrl(configuredClientId)) {
        throw new Error(`CIMD requires an HTTPS client_id URL with a non-empty path (got "${configuredClientId}").`);
      }
      clientId = configuredClientId;
      registrationUsed = "cimd";
    } else if (registrationMode === "dcr") {
      if (!discovered.authServer.registration_endpoint) {
        throw new Error(
          `Server "${serverName}" requested registration="dcr", but the authorization server advertises no registration_endpoint.`,
        );
      }
      const reg = await registerDynamicClient(
        discovered.authServer.registration_endpoint,
        { clientName: defaults.clientName, redirectUri },
        this.#fetchImpl,
      );
      clientId = reg.clientId;
      clientSecret = reg.clientSecret;
      registrationUsed = "dcr";
    } else {
      // "auto": prefer CIMD per MCP spec, fall back to DCR, then explicit static clientId.
      if (discovered.authServer.client_id_metadata_document_supported && isValidCimdClientIdUrl(configuredClientId)) {
        clientId = configuredClientId;
        registrationUsed = "cimd";
      } else if (discovered.authServer.registration_endpoint) {
        const reg = await registerDynamicClient(
          discovered.authServer.registration_endpoint,
          { clientName: defaults.clientName, redirectUri },
          this.#fetchImpl,
        );
        clientId = reg.clientId;
        clientSecret = reg.clientSecret;
        registrationUsed = "dcr";
      } else if (auth.clientId) {
        clientId = auth.clientId;
        clientSecret = auth.clientSecret ? await this.#resolveClientSecret(auth.clientSecret) : undefined;
        registrationUsed = isValidCimdClientIdUrl(auth.clientId) ? "cimd" : "static";
      } else {
        throw new Error(
          `Authorization server does not advertise client_id_metadata_document_supported or registration_endpoint. Set auth.registration to "cimd" (to force CIMD) or "static" with auth.clientId.`,
        );
      }
    }

    const { codeVerifier, codeChallenge } = generatePkce();
    const state = base64UrlEncode(randomBytes(24));

    const authUrl = new URL(discovered.authServer.authorization_endpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("resource", resource);

    const scope = auth.scope ?? discovered.suggestedScope;
    if (scope) {
      authUrl.searchParams.set("scope", scope);
    }

    const now = this.#now();
    const flow: PendingAuthFlow = {
      serverName,
      state,
      codeVerifier,
      authorizationUrl: authUrl.toString(),
      redirectUri,
      tokenEndpoint: discovered.authServer.token_endpoint,
      clientId,
      clientSecret,
      resource,
      registrationUsed,
      createdAt: now,
      expiresAt: now + PENDING_AUTH_TTL_MS,
    };

    let loopbackListening = false;
    const loopbackUrl = defaults.listenLoopback ? isLoopbackRedirectUri(redirectUri) : null;
    if (loopbackUrl) {
      const loopbackServer = await this.#startLoopbackListener(serverName, loopbackUrl);
      if (loopbackServer) {
        flow.loopbackServer = loopbackServer;
        loopbackListening = true;
      }
    }

    this.#pending.set(serverName, flow);

    return {
      authorizationUrl: flow.authorizationUrl,
      redirectUri: flow.redirectUri,
      registrationUsed: flow.registrationUsed,
      loopbackListening,
    };
  }

  async #startLoopbackListener(serverName: string, loopbackUrl: URL): Promise<Server | null> {
    const port = Number.parseInt(loopbackUrl.port, 10);
    if (!Number.isFinite(port) || port <= 0) return null;

    return await new Promise<Server | null>((resolvePromise) => {
      const server = createServer((req, res) => {
        const reqUrl = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
        if (reqUrl.pathname !== loopbackUrl.pathname) {
          res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
          res.end("Not found");
          return;
        }
        void this.completeAuth(serverName, reqUrl.toString())
          .then(() => {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end("<!doctype html><title>Estive MCP</title><p>Connected! You can close this tab and return to Paseo.</p>");
          })
          .catch((error) => {
            const msg = error instanceof Error ? error.message : String(error);
            res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
            res.end(`Authorization failed: ${msg}`);
          });
      });

      server.once("error", () => {
        resolvePromise(null);
      });

      server.listen(port, "127.0.0.1", () => {
        resolvePromise(server);
      });
    });
  }

  async completeAuth(serverName: string, callbackUrl: string): Promise<CompleteAuthResult> {
    const flow = this.getPending(serverName);
    if (!flow) {
      throw new Error(`No pending OAuth login for "${serverName}". Click Connect first.`);
    }

    const parsed = parseCallbackInput(callbackUrl);
    if (parsed.error) {
      const message = parsed.errorDescription ? `${parsed.error}: ${parsed.errorDescription}` : parsed.error;
      this.#clearPending(serverName);
      this.#lastErrors.set(serverName, message);
      throw new Error(`Authorization server returned error: ${message}`);
    }
    if (!parsed.code) {
      throw new Error("Callback URL does not contain a `code` parameter.");
    }
    if (parsed.state !== flow.state) {
      throw new Error("OAuth state mismatch. Restart Connect for this server and paste the new callback URL.");
    }

    const params: Record<string, string> = {
      grant_type: "authorization_code",
      code: parsed.code,
      redirect_uri: flow.redirectUri,
      client_id: flow.clientId,
      code_verifier: flow.codeVerifier,
      resource: flow.resource,
    };
    if (flow.clientSecret) {
      params.client_secret = flow.clientSecret;
    }

    try {
      const payload = await postTokenEndpoint(flow.tokenEndpoint, params, this.#fetchImpl);
      const now = this.#now();
      const expiresAt =
        typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in) && payload.expires_in > 0
          ? now + payload.expires_in * 1000
          : null;

      const token: StoredOAuthToken = {
        accessToken: payload.access_token!,
        tokenType: payload.token_type ?? "Bearer",
        refreshToken: payload.refresh_token,
        expiresAt,
        scope: payload.scope,
        tokenEndpoint: flow.tokenEndpoint,
        clientId: flow.clientId,
        clientSecret: flow.clientSecret,
        resource: flow.resource,
        registrationUsed: flow.registrationUsed,
        updatedAt: now,
      };

      this.#store.set(serverName, token);
      this.#clearPending(serverName);
      this.#lastErrors.delete(serverName);
      return { token };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.#lastErrors.set(serverName, msg);
      throw error;
    }
  }

  disconnect(serverName: string): boolean {
    this.#clearPending(serverName);
    this.#lastErrors.delete(serverName);
    return this.#store.delete(serverName);
  }

  hasUsableAuth(serverName: string): boolean {
    const token = this.#store.get(serverName);
    if (!token) return false;
    if (token.refreshToken) return true;
    if (token.expiresAt === null) return true;
    return token.expiresAt > this.#now();
  }

  async getValidAccessToken(serverName: string, options: { forceRefresh?: boolean } = {}): Promise<string> {
    const token = this.#store.get(serverName);
    if (!token) {
      throw new Error(`MCP server "${serverName}" is not authenticated.`);
    }

    const now = this.#now();
    const needsRefresh = options.forceRefresh === true || (token.expiresAt !== null && token.expiresAt - REFRESH_SKEW_MS <= now);

    if (!needsRefresh) {
      return token.accessToken;
    }

    if (!token.refreshToken) {
      if (token.expiresAt !== null && token.expiresAt <= now) {
        const msg = `Access token for "${serverName}" expired and no refresh_token is available.`;
        this.#lastErrors.set(serverName, msg);
        throw new Error(msg);
      }
      if (options.forceRefresh) {
        const msg = `Server "${serverName}" rejected the access token and no refresh_token is available.`;
        this.#lastErrors.set(serverName, msg);
        throw new Error(msg);
      }
      return token.accessToken;
    }

    const existingRefresh = this.#refreshInFlight.get(serverName);
    if (existingRefresh) {
      const refreshed = await existingRefresh;
      return refreshed.accessToken;
    }

    const refreshPromise = this.#performRefresh(serverName, token).finally(() => {
      this.#refreshInFlight.delete(serverName);
    });
    this.#refreshInFlight.set(serverName, refreshPromise);
    const refreshed = await refreshPromise;
    return refreshed.accessToken;
  }

  async #performRefresh(serverName: string, current: StoredOAuthToken): Promise<StoredOAuthToken> {
    const params: Record<string, string> = {
      grant_type: "refresh_token",
      refresh_token: current.refreshToken!,
      client_id: current.clientId,
    };
    if (current.resource) {
      params.resource = current.resource;
    }
    if (current.clientSecret) {
      params.client_secret = current.clientSecret;
    }

    try {
      const payload = await postTokenEndpoint(current.tokenEndpoint, params, this.#fetchImpl);
      const now = this.#now();
      const expiresAt =
        typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in) && payload.expires_in > 0
          ? now + payload.expires_in * 1000
          : null;

      const updated: StoredOAuthToken = {
        ...current,
        accessToken: payload.access_token!,
        tokenType: payload.token_type ?? current.tokenType ?? "Bearer",
        // Preserve existing refresh_token if the AS did not rotate it.
        refreshToken: payload.refresh_token ?? current.refreshToken,
        expiresAt,
        scope: payload.scope ?? current.scope,
        updatedAt: now,
      };
      this.#store.set(serverName, updated);
      this.#lastErrors.delete(serverName);
      return updated;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.#lastErrors.set(serverName, msg);
      throw error;
    }
  }

  async #resolveClientSecret(value: NonNullable<McpOAuthConfig["clientSecret"]>): Promise<string> {
    if (typeof value === "string") return value;
    if (!this.#resolveSecret) {
      throw new Error("Secret resolver is unavailable for OAuth clientSecret.");
    }
    return await this.#resolveSecret(value);
  }

  dispose(): void {
    for (const name of [...this.#pending.keys()]) {
      this.#clearPending(name);
    }
  }
}
