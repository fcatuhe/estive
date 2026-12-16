import { homedir } from "node:os";
import { resolve } from "node:path";
import type { PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { AUTO_TAB_NAME_HELPER_KEY } from "../../shared/auto-tab-name/index.ts";

type InjectedMcpServerMap = PluginSessionOpenRequest["mcpServers"];
type InjectedMcpServerConfig = InjectedMcpServerMap[string];
import {
  type McpRemoteServerEntry,
  type McpSecretValue,
  type McpServerAuthState,
  type McpServerEntry,
  type McpServerRuntimeStatus,
  type McpServersSettings,
  mcpServersCompleteAuthRpc,
  mcpServersDisconnectRpc,
  mcpServersSettings,
  mcpServersSettingsSchema,
  mcpServersStartAuthRpc,
  mcpServersStatusRpc,
} from "../../shared/mcp-servers/settings.ts";
import { resolveSecretSource } from "../agent-airial/http-proxy.ts";
import type { BitwardenVaultManager } from "../vault/bitwarden.ts";
import { McpOAuthManager } from "./oauth.ts";
import { McpAuthProxy } from "./proxy.ts";
import { FileMcpTokenStore, type McpTokenStore, defaultMcpTokensPath } from "./token-store.ts";

export interface McpServersServerHandle {
  start: () => () => void;
  shutdown: () => Promise<void>;
  getProxyPort: () => number | null;
}

export function resolveMcpSecretValue(value: McpSecretValue, homeDir: string = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  if (typeof value === "string") return value;
  const prefix = value.prefix ?? "";
  if ("env" in value) {
    return `${prefix}${resolveSecretSource({ env: value.env }, homeDir, env)}`;
  }
  if ("file" in value) {
    return `${prefix}${resolveSecretSource({ file: value.file }, homeDir, env)}`;
  }
  throw new Error(`mcp-servers: Bitwarden secret "${value.bitwarden}" requires async Bitwarden vault resolution`);
}

export async function resolveMcpSecretValueAsync(
  value: McpSecretValue,
  options: {
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    resolveBitwardenSecret?: (itemIdOrName: string) => Promise<string | null>;
  } = {},
): Promise<string> {
  if (typeof value === "string") return value;
  const prefix = value.prefix ?? "";
  if ("bitwarden" in value) {
    if (!options.resolveBitwardenSecret) {
      throw new Error(`mcp-servers: Bitwarden vault is unavailable for secret "${value.bitwarden}"`);
    }
    const secret = await options.resolveBitwardenSecret(value.bitwarden);
    if (!secret) {
      throw new Error(`mcp-servers: Bitwarden secret "${value.bitwarden}" not found or vault is locked`);
    }
    return `${prefix}${secret}`;
  }
  return resolveMcpSecretValue(value, options.homeDir ?? homedir(), options.env ?? process.env);
}

function normalizePathPrefix(prefix: string, homeDir: string): string {
  const expanded = prefix === "~" ? homeDir : prefix.startsWith("~/") ? `${homeDir}${prefix.slice(1)}` : prefix;
  return resolve(expanded).replace(/\/+$/, "") || "/";
}

export function matchesMcpServerScope(
  entry: McpServerEntry,
  context: {
    provider: string;
    cwd: string;
    background: boolean;
    capabilities?: { mcpServers?: boolean };
  },
  options: {
    homeDir?: string;
    defaultProviders?: readonly string[];
  } = {},
): boolean {
  const homeDir = options.homeDir ?? homedir();
  if (!entry.enabled) return false;
  if (context.background && !entry.includeBackground) return false;
  if (entry.providers && entry.providers.length > 0) {
    if (!entry.providers.includes(context.provider)) return false;
  } else if (context.capabilities?.mcpServers !== true && options.defaultProviders && options.defaultProviders.length > 0) {
    if (!options.defaultProviders.includes(context.provider)) return false;
  }
  if (entry.cwdPrefixes && entry.cwdPrefixes.length > 0) {
    const normalizedCwd = resolve(context.cwd).replace(/\/+$/, "") || "/";
    const matched = entry.cwdPrefixes.some((rawPrefix) => {
      const normalizedPrefix = normalizePathPrefix(rawPrefix, homeDir);
      if (normalizedPrefix === "/") return true;
      return normalizedCwd === normalizedPrefix || normalizedCwd.startsWith(`${normalizedPrefix}/`);
    });
    if (!matched) return false;
  }
  return true;
}

export function computeServerRuntimeStatus(
  name: string,
  entry: McpServerEntry,
  oauth: McpOAuthManager,
  runtimeError: string | null,
  now: number = Date.now(),
): McpServerRuntimeStatus {
  const lastError = runtimeError ?? oauth.getLastError(name);

  if (entry.type === "stdio") {
    const hasEnv = Object.keys(entry.env).length > 0;
    return {
      name,
      type: "stdio",
      enabled: entry.enabled,
      target: [entry.command, ...entry.args].join(" "),
      authMode: hasEnv ? "static" : "none",
      authState: lastError ? "error" : hasEnv ? "static" : "open",
      registrationUsed: null,
      expiresAt: null,
      hasRefreshToken: false,
      scope: null,
      pendingAuthUrl: null,
      pendingRedirectUri: null,
      loopbackListening: false,
      lastError,
    };
  }

  if (!entry.auth) {
    const hasHeaders = Object.keys(entry.headers).length > 0;
    return {
      name,
      type: entry.type,
      enabled: entry.enabled,
      target: entry.url,
      authMode: hasHeaders ? "static" : "none",
      authState: lastError ? "error" : hasHeaders ? "static" : "open",
      registrationUsed: null,
      expiresAt: null,
      hasRefreshToken: false,
      scope: null,
      pendingAuthUrl: null,
      pendingRedirectUri: null,
      loopbackListening: false,
      lastError,
    };
  }

  const token = oauth.getToken(name);
  const pending = oauth.getPending(name);

  let authState: McpServerAuthState;
  if (pending) {
    authState = "pending";
  } else if (token) {
    const expiredWithoutRefresh = token.expiresAt !== null && token.expiresAt <= now && !token.refreshToken;
    authState = expiredWithoutRefresh ? "expired" : "connected";
  } else if (lastError) {
    authState = "error";
  } else {
    authState = "needs_auth";
  }

  return {
    name,
    type: entry.type,
    enabled: entry.enabled,
    target: entry.url,
    authMode: "oauth",
    authState,
    registrationUsed: pending?.registrationUsed ?? token?.registrationUsed ?? null,
    expiresAt: token?.expiresAt ?? null,
    hasRefreshToken: Boolean(token?.refreshToken),
    scope: token?.scope ?? null,
    pendingAuthUrl: pending?.authorizationUrl ?? null,
    pendingRedirectUri: pending?.redirectUri ?? null,
    loopbackListening: Boolean(pending?.loopbackServer),
    lastError,
  };
}

export interface BuildInjectedMcpServersOptions {
  settings: McpServersSettings;
  request: {
    provider: string;
    cwd: string;
    background: boolean;
    purpose: string;
    capabilities?: { mcpServers?: boolean };
    mcpServers: InjectedMcpServerMap;
  };
  oauth: McpOAuthManager;
  ensureProxy: () => Promise<{ urlFor: (name: string) => string; authHeaders: (name: string) => Record<string, string> }>;
  resolveSecret?: (value: McpSecretValue) => string | Promise<string>;
  homeDir?: string;
  onError?: (serverName: string, message: string) => void;
}

export async function buildInjectedMcpServers(options: BuildInjectedMcpServersOptions): Promise<InjectedMcpServerMap | null> {
  const { settings, request, oauth, ensureProxy, onError } = options;
  const homeDir = options.homeDir ?? homedir();
  const resolveSecret = options.resolveSecret ?? ((value: McpSecretValue) => resolveMcpSecretValue(value, homeDir));

  if (!settings.enabled) return null;
  if (request.purpose === "history" || request.capabilities?.mcpServers === false) return null;

  const entries = Object.entries(settings.servers);
  if (entries.length === 0) return null;

  const injected: Record<string, InjectedMcpServerConfig> = {};
  let addedAny = false;

  for (const [name, entry] of entries) {
    if (name === "paseo" || Object.hasOwn(request.mcpServers, name)) continue;
    if (!matchesMcpServerScope(entry, request, { homeDir, defaultProviders: settings.defaultProviders })) continue;

    if (entry.type === "stdio") {
      try {
        const env: Record<string, string> = {};
        for (const [key, secretValue] of Object.entries(entry.env)) {
          env[key] = await resolveSecret(secretValue);
        }
        injected[name] = {
          type: "stdio",
          command: entry.command,
          ...(entry.args.length > 0 ? { args: entry.args } : {}),
          ...(Object.keys(env).length > 0 ? { env } : {}),
          ...(entry.alwaysLoad !== undefined ? { alwaysLoad: entry.alwaysLoad } : {}),
        };
        addedAny = true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        onError?.(name, message);
      }
      continue;
    }

    const usesOAuth = entry.auth?.type === "oauth";
    const hasHeaders = Object.keys(entry.headers).length > 0;

    if (request.provider === "pi" && entry.type === "sse") {
      // Pi's built-in MCP only supports Streamable HTTP and stdio; skip SSE so Pi sessions open cleanly.
      continue;
    }

    if (usesOAuth && !oauth.hasUsableAuth(name)) {
      // Skip unauthenticated OAuth servers so opening agents never fails with 401 before login.
      continue;
    }

    if (usesOAuth || hasHeaders) {
      const proxy = await ensureProxy();
      injected[name] = {
        type: entry.type,
        url: proxy.urlFor(name),
        headers: proxy.authHeaders(name),
        ...(entry.alwaysLoad !== undefined ? { alwaysLoad: entry.alwaysLoad } : {}),
      };
      addedAny = true;
    } else {
      injected[name] = {
        type: entry.type,
        url: entry.url,
        ...(entry.alwaysLoad !== undefined ? { alwaysLoad: entry.alwaysLoad } : {}),
      };
      addedAny = true;
    }
  }

  return addedAny ? { ...request.mcpServers, ...injected } : null;
}

export function registerMcpServersServer(
  server: PluginServerContext,
  featuresReady: Promise<boolean>,
  options: { tokenStore?: McpTokenStore; bitwarden?: BitwardenVaultManager } = {},
): McpServersServerHandle {
  const settingsHandle = server.registerSettings(mcpServersSettings);
  const tokenStore = options.tokenStore ?? new FileMcpTokenStore(defaultMcpTokensPath());
  const runtimeErrors = new Map<string, string>();
  const resolveSecretAsync = (value: McpSecretValue) =>
    resolveMcpSecretValueAsync(value, {
      resolveBitwardenSecret: options.bitwarden ? (idOrName) => options.bitwarden!.resolveSecretValue(idOrName) : undefined,
    });
  const oauth = new McpOAuthManager(tokenStore, {
    resolveSecret: resolveSecretAsync,
  });

  let cachedSettings: McpServersSettings = mcpServersSettingsSchema.parse({});
  let settingsReady: Promise<void> | null = null;
  let featureEnabled = false;
  let generation = 0;

  const getRemoteServer = (name: string): McpRemoteServerEntry | undefined => {
    const entry = cachedSettings.servers[name];
    return entry && entry.type !== "stdio" ? entry : undefined;
  };

  const proxy = new McpAuthProxy({
    getServer: getRemoteServer,
    resolveHeaders: async (_name, entry) => {
      const resolved: Record<string, string> = {};
      for (const [key, value] of Object.entries(entry.headers)) {
        resolved[key] = await resolveSecretAsync(value);
      }
      return resolved;
    },
    oauth,
    onServerError: (name, message) => {
      runtimeErrors.set(name, message);
      console.error(`[mcp-servers] proxy error for "${name}": ${message}`);
    },
    onServerSuccess: (name) => {
      runtimeErrors.delete(name);
    },
  });

  const ensureReadySettings = async (): Promise<McpServersSettings | null> => {
    await featuresReady;
    if (!featureEnabled) return null;
    if (settingsReady) {
      await settingsReady;
    }
    if (!featureEnabled) return null;
    return cachedSettings;
  };

  const ensureProxyStarted = async () => {
    await proxy.ensureStarted();
    return proxy;
  };

  const maybeStartProxy = () => {
    const needsProxy =
      featureEnabled &&
      cachedSettings.enabled &&
      Object.values(cachedSettings.servers).some(
        (entry) => entry.enabled && entry.type !== "stdio" && (entry.auth?.type === "oauth" || Object.keys(entry.headers).length > 0),
      );
    if (needsProxy) {
      void proxy.ensureStarted().catch((error) => {
        console.error("[mcp-servers] failed to start blind proxy:", error);
      });
    } else {
      void proxy.stop().catch(() => {});
    }
  };

  server.handle(mcpServersStatusRpc, async () => {
    await featuresReady;
    if (featureEnabled && settingsReady) {
      await settingsReady;
    }
    const servers = Object.entries(cachedSettings.servers).map(([name, entry]) =>
      computeServerRuntimeStatus(name, entry, oauth, runtimeErrors.get(name) ?? null),
    );
    return {
      featureEnabled,
      settingsEnabled: cachedSettings.enabled,
      proxyUrl: proxy.baseUrl,
      servers,
    };
  });

  server.handle(mcpServersStartAuthRpc, async ({ name }) => {
    const current = await ensureReadySettings();
    if (!current) {
      throw new Error("MCP servers feature is disabled. Enable it under Settings → Estive.");
    }
    const entry = current.servers[name];
    if (!entry || entry.type === "stdio" || !entry.auth) {
      throw new Error(`Server "${name}" is not configured as an OAuth remote MCP server.`);
    }
    runtimeErrors.delete(name);
    const result = await oauth.startAuth(name, entry, current.oauth);
    return {
      name,
      authorizationUrl: result.authorizationUrl,
      redirectUri: result.redirectUri,
      registrationUsed: result.registrationUsed,
      loopbackListening: result.loopbackListening,
    };
  });

  server.handle(mcpServersCompleteAuthRpc, async ({ name, callbackUrl }) => {
    const current = await ensureReadySettings();
    if (!current) {
      throw new Error("MCP servers feature is disabled.");
    }
    const { token } = await oauth.completeAuth(name, callbackUrl);
    runtimeErrors.delete(name);
    maybeStartProxy();
    return {
      name,
      expiresAt: token.expiresAt,
      hasRefreshToken: Boolean(token.refreshToken),
      scope: token.scope ?? null,
    };
  });

  server.handle(mcpServersDisconnectRpc, async ({ name }) => {
    runtimeErrors.delete(name);
    const disconnected = oauth.disconnect(name);
    return { name, disconnected };
  });

  const stopAgentOpen = server.addHook("agent.open.before", async ({ request }) => {
    if (request.metadata?.[AUTO_TAB_NAME_HELPER_KEY] === true) return;
    const current = await ensureReadySettings();
    if (!current) return;
    const nextServers = await buildInjectedMcpServers({
      settings: current,
      request,
      oauth,
      ensureProxy: ensureProxyStarted,
      resolveSecret: resolveSecretAsync,
      onError: (name, message) => {
        runtimeErrors.set(name, message);
        console.error(`[mcp-servers] skipping "${name}" on agent open: ${message}`);
      },
    });
    if (!nextServers) return;
    return {
      ...request,
      mcpServers: nextServers,
    };
  });

  return {
    start() {
      featureEnabled = true;
      const startGen = ++generation;

      settingsReady = settingsHandle
        .read()
        .then((state) => {
          if (!featureEnabled || startGen !== generation) return;
          if (state.status === "ready") {
            cachedSettings = state.values;
            maybeStartProxy();
          }
        })
        .catch((error) => {
          console.error("[mcp-servers] failed reading settings:", error);
        });

      const stopSettings = settingsHandle.subscribe((state) => {
        if (!featureEnabled || startGen !== generation) return;
        if (state.status === "ready") {
          cachedSettings = state.values;
          runtimeErrors.clear();
          maybeStartProxy();
        }
      });

      return () => {
        featureEnabled = false;
        generation += 1;
        stopSettings();
        oauth.dispose();
        void proxy.stop().catch(() => {});
      };
    },

    async shutdown() {
      featureEnabled = false;
      generation += 1;
      stopAgentOpen();
      oauth.dispose();
      await proxy.stop();
    },

    getProxyPort() {
      return proxy.port;
    },
  };
}
