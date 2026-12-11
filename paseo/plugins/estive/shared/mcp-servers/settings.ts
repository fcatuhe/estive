import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const DEFAULT_CIMD_CLIENT_ID = "https://fcatuhe.github.io/estive/oauth/client.json";
export const DEFAULT_CIMD_REDIRECT_URI = "https://fcatuhe.github.io/estive/oauth/callback.html";
export const DEFAULT_LOOPBACK_REDIRECT_URI = "http://127.0.0.1:47891/oauth/callback";
export const DEFAULT_OAUTH_CLIENT_NAME = "Estive MCP Client";
export const DEFAULT_MCP_PROVIDERS = ["antigravity", "claude", "codex", "pi"] as const;

const secretServiceMatcherSchema = z.record(z.string().min(1), z.string()).refine((entry) => Object.keys(entry).length > 0, {
  message: "secretService matcher must specify at least one attribute",
});

export const mcpSecretValueSchema = z.union([
  z.string(),
  z.object({ env: z.string().min(1), prefix: z.string().optional() }).strict(),
  z.object({ file: z.string().min(1), prefix: z.string().optional() }).strict(),
  z.object({ secretService: secretServiceMatcherSchema, prefix: z.string().optional() }).strict(),
]);

export type McpSecretValue = z.infer<typeof mcpSecretValueSchema>;

export const mcpOAuthRegistrationSchema = z.enum(["auto", "cimd", "dcr", "static"]);
export type McpOAuthRegistration = z.infer<typeof mcpOAuthRegistrationSchema>;

export const mcpOAuthConfigSchema = z
  .object({
    type: z.literal("oauth"),
    registration: mcpOAuthRegistrationSchema.default("auto"),
    clientId: z.string().min(1).optional(),
    clientSecret: mcpSecretValueSchema.optional(),
    redirectUri: z.string().url().optional(),
    scope: z.string().min(1).optional(),
    resource: z.string().url().optional(),
    authorizationServer: z.string().url().optional(),
  })
  .strict();

export type McpOAuthConfig = z.infer<typeof mcpOAuthConfigSchema>;

const mcpServerCommonSchema = z.object({
  enabled: z.boolean().default(true),
  providers: z.array(z.string().min(1)).optional(),
  cwdPrefixes: z.array(z.string().min(1)).optional(),
  includeBackground: z.boolean().default(false),
  alwaysLoad: z.boolean().optional(),
});

export const mcpStdioServerSchema = mcpServerCommonSchema
  .extend({
    type: z.literal("stdio"),
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.record(z.string().min(1), mcpSecretValueSchema).default({}),
  })
  .strict();

export const mcpRemoteServerSchema = mcpServerCommonSchema
  .extend({
    type: z.enum(["http", "sse"]),
    url: z.string().url(),
    headers: z.record(z.string().min(1), mcpSecretValueSchema).default({}),
    auth: mcpOAuthConfigSchema.optional(),
  })
  .strict();

export const mcpServerEntrySchema = z.discriminatedUnion("type", [mcpStdioServerSchema, mcpRemoteServerSchema]);

export type McpStdioServerEntry = z.infer<typeof mcpStdioServerSchema>;
export type McpRemoteServerEntry = z.infer<typeof mcpRemoteServerSchema>;
export type McpServerEntry = z.infer<typeof mcpServerEntrySchema>;

export const mcpOAuthDefaultsSchema = z
  .object({
    clientIdUrl: z.string().url().default(DEFAULT_CIMD_CLIENT_ID),
    redirectUri: z.string().url().default(DEFAULT_CIMD_REDIRECT_URI),
    clientName: z.string().min(1).default(DEFAULT_OAUTH_CLIENT_NAME),
    listenLoopback: z.boolean().default(false),
  })
  .strict();

export type McpOAuthDefaults = z.infer<typeof mcpOAuthDefaultsSchema>;

const serverMapSchema = z.record(z.string().min(1), mcpServerEntrySchema).superRefine((servers, ctx) => {
  for (const name of Object.keys(servers)) {
    if (name === "paseo") {
      ctx.addIssue({
        code: "custom",
        path: [name],
        message: 'Server name "paseo" is reserved by Paseo.',
      });
    }
    if (!/^[A-Za-z0-9_-]+$/.test(name)) {
      ctx.addIssue({
        code: "custom",
        path: [name],
        message: `Server name "${name}" may only contain letters, digits, "_", and "-".`,
      });
    }
  }
});

export const mcpServersSettingsSchema = z
  .object({
    enabled: z.boolean().default(true),
    defaultProviders: z.array(z.string().min(1)).default([...DEFAULT_MCP_PROVIDERS]),
    oauth: mcpOAuthDefaultsSchema.default({
      clientIdUrl: DEFAULT_CIMD_CLIENT_ID,
      redirectUri: DEFAULT_CIMD_REDIRECT_URI,
      clientName: DEFAULT_OAUTH_CLIENT_NAME,
      listenLoopback: false,
    }),
    servers: serverMapSchema.default({}),
  })
  .strict();

export type McpServersSettings = z.infer<typeof mcpServersSettingsSchema>;

export const mcpServersSettings = defineSettings({
  id: "mcp-servers",
  scope: "host",
  version: 1,
  schema: mcpServersSettingsSchema,
});

export const mcpServerAuthStateSchema = z.enum(["open", "static", "connected", "needs_auth", "pending", "expired", "error"]);
export type McpServerAuthState = z.infer<typeof mcpServerAuthStateSchema>;

export const mcpServerRuntimeStatusSchema = z.object({
  name: z.string(),
  type: z.enum(["stdio", "http", "sse"]),
  enabled: z.boolean(),
  target: z.string(),
  authMode: z.enum(["none", "static", "oauth"]),
  authState: mcpServerAuthStateSchema,
  registrationUsed: mcpOAuthRegistrationSchema.nullable(),
  expiresAt: z.number().nullable(),
  hasRefreshToken: z.boolean(),
  scope: z.string().nullable(),
  pendingAuthUrl: z.string().nullable(),
  pendingRedirectUri: z.string().nullable(),
  loopbackListening: z.boolean(),
  lastError: z.string().nullable(),
});

export type McpServerRuntimeStatus = z.infer<typeof mcpServerRuntimeStatusSchema>;

export const mcpServersStatusRpc = defineRpc({
  name: "estive.mcp-servers.status",
  input: z.object({}),
  output: z.object({
    featureEnabled: z.boolean(),
    settingsEnabled: z.boolean(),
    proxyUrl: z.string().nullable(),
    servers: z.array(mcpServerRuntimeStatusSchema),
  }),
});

export const mcpServersStartAuthRpc = defineRpc({
  name: "estive.mcp-servers.start-auth",
  input: z.object({
    name: z.string().min(1),
  }),
  output: z.object({
    name: z.string(),
    authorizationUrl: z.string(),
    redirectUri: z.string(),
    registrationUsed: mcpOAuthRegistrationSchema,
    loopbackListening: z.boolean(),
  }),
});

export const mcpServersCompleteAuthRpc = defineRpc({
  name: "estive.mcp-servers.complete-auth",
  input: z.object({
    name: z.string().min(1),
    callbackUrl: z.string().min(1),
  }),
  output: z.object({
    name: z.string(),
    expiresAt: z.number().nullable(),
    hasRefreshToken: z.boolean(),
    scope: z.string().nullable(),
  }),
});

export const mcpServersDisconnectRpc = defineRpc({
  name: "estive.mcp-servers.disconnect",
  input: z.object({
    name: z.string().min(1),
  }),
  output: z.object({
    name: z.string(),
    disconnected: z.boolean(),
  }),
});
