import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const bindMountObjectSchema = z
  .object({
    host: z.string().min(1),
    target: z.string().min(1).optional(),
    /** Legacy alias for `target`. */
    sandbox: z.string().min(1).optional(),
    readOnly: z.boolean().optional(),
  })
  .refine((entry) => Boolean(entry.target || entry.sandbox), {
    message: "Bind mount must specify `target`",
  });

export const bindMountSchema = z.union([z.string().min(1), bindMountObjectSchema]);

export const airialMatchSchema = z.object({
  workspaceIds: z.array(z.string().min(1)).optional(),
  cwdPrefixes: z.array(z.string().min(1)).optional(),
});

export const secretServiceMatcherSchema = z.record(z.string().min(1), z.string()).refine((entry) => Object.keys(entry).length > 0, {
  message: "Each secretServiceAllowlist entry must match at least one attribute",
});

export const secretSourceSchema = z.union([
  z.object({ file: z.string().min(1) }).strict(),
  z.object({ env: z.string().min(1) }).strict(),
  z.object({ secretService: secretServiceMatcherSchema }).strict(),
]);

export const sshHostSchema = z.object({
  host: z.string().min(1),
  hostName: z.string().min(1).optional(),
  user: z.string().min(1).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  key: z.string().min(1),
});

export const httpGitHubPresetSchema = z.object({
  preset: z.literal("github"),
  secret: secretSourceSchema,
  allowedRepos: z.array(z.string().min(1)).optional(),
  placeholderEnv: z.string().min(1).optional(),
});

export const httpCustomAuthSchema = z.object({
  hosts: z.array(z.string().min(1)).min(1),
  header: z.string().min(1).optional(),
  prefix: z.string().optional(),
  authScheme: z.enum(["header", "basic"]).optional(),
  basicUser: z.string().optional(),
  allowedPathPrefixes: z.array(z.string().min(1)).optional(),
  placeholderEnv: z.string().min(1).optional(),
  secret: secretSourceSchema,
});

export const httpAuthRuleSchema = z.union([httpGitHubPresetSchema, httpCustomAuthSchema]);

export const airialRuleSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).optional(),
  enabled: z.boolean().optional(),
  match: airialMatchSchema,
  providerAuthBinds: z.array(bindMountSchema).optional(),
  ssh: z.array(sshHostSchema).optional(),
  http: z.array(httpAuthRuleSchema).optional(),
  extraRoBinds: z.array(z.string().min(1)).optional(),
  extraRwBinds: z.array(z.string().min(1)).optional(),
  extraEnv: z.record(z.string().min(1), z.string()).optional(),
  secretServiceAllowlist: z.array(secretServiceMatcherSchema).optional(),
  unshareNet: z.boolean().optional(),
  isolateLoopback: z.boolean().optional(),
  allowPaseoMcp: z.boolean().optional(),
  allowedMcpServers: z.array(z.string().min(1)).optional(),
  wrapTerminals: z.boolean().optional(),
});

export const airialSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  bwrapPath: z.string().min(1).optional(),
  pastaPath: z.string().min(1).optional(),
  rules: z.array(airialRuleSchema).default([]),
});

export type BindMountInput = z.infer<typeof bindMountSchema>;
export type SecretServiceMatcher = z.infer<typeof secretServiceMatcherSchema>;
export type SecretSource = z.infer<typeof secretSourceSchema>;
export type SshHostInput = z.infer<typeof sshHostSchema>;
export type HttpGitHubPreset = z.infer<typeof httpGitHubPresetSchema>;
export type HttpCustomAuth = z.infer<typeof httpCustomAuthSchema>;
export type HttpAuthRule = z.infer<typeof httpAuthRuleSchema>;
export type AirialRule = z.infer<typeof airialRuleSchema>;
export type AirialSettings = z.infer<typeof airialSettingsSchema>;

export interface ResolvedBindMount {
  host: string;
  target: string;
  readOnly: boolean;
}

export interface ResolvedSshHost {
  host: string;
  hostName?: string;
  user?: string;
  port?: number;
  key: string;
}

export interface ResolvedHttpTarget {
  hosts: string[];
  header: string;
  prefix: string;
  authScheme: "header" | "basic";
  basicUser: string;
  allowedPathPrefixes: string[];
  secret: SecretSource;
}

export interface ResolvedHttpAuth {
  targets: ResolvedHttpTarget[];
  placeholderEnvVars: Record<string, string>;
}

export interface ResolvedAirialRule {
  id: string;
  label: string;
  enabled: boolean;
  match: {
    workspaceIds: string[];
    cwdPrefixes: string[];
  };
  providerAuthBinds: ResolvedBindMount[];
  ssh: ResolvedSshHost[];
  http: HttpAuthRule[];
  extraRoBinds: string[];
  extraRwBinds: string[];
  extraEnv: Record<string, string>;
  secretServiceAllowlist: SecretServiceMatcher[];
  unshareNet: boolean;
  isolateLoopback: boolean;
  allowPaseoMcp: boolean;
  allowedMcpServers: string[];
  wrapTerminals: boolean;
}

export interface ResolvedAirialSettings {
  enabled: boolean;
  bwrapPath: string;
  pastaPath: string;
  rules: ResolvedAirialRule[];
}

export const AIRIAL_PLACEHOLDER_TOKEN = "airial-proxy-injected";

export function resolveHttpAuthRules(rules: readonly HttpAuthRule[]): ResolvedHttpAuth {
  const targets: ResolvedHttpTarget[] = [];
  const placeholderEnvVars: Record<string, string> = {};

  for (const rule of rules) {
    if ("preset" in rule && rule.preset === "github") {
      const repos = (rule.allowedRepos ?? []).map((r) => r.trim().replace(/^\/+|\/+$/g, "")).filter(Boolean);
      const gitPathPrefixes = repos.flatMap((repo) => [`/${repo}/`, `/${repo}.git/`, `/${repo}`]);
      const apiPathPrefixes =
        repos.length > 0 ? ["/user", "/graphql", ...repos.flatMap((repo) => [`/repos/${repo}/`, `/repos/${repo}`])] : [];

      targets.push({
        hosts: ["api.github.com", "uploads.github.com"],
        header: "Authorization",
        prefix: "Bearer ",
        authScheme: "header",
        basicUser: "x-access-token",
        allowedPathPrefixes: apiPathPrefixes,
        secret: rule.secret,
      });
      targets.push({
        hosts: ["github.com"],
        header: "Authorization",
        prefix: "Basic ",
        authScheme: "basic",
        basicUser: "x-access-token",
        allowedPathPrefixes: gitPathPrefixes,
        secret: rule.secret,
      });

      const envName = rule.placeholderEnv ?? "GH_TOKEN";
      placeholderEnvVars[envName] = AIRIAL_PLACEHOLDER_TOKEN;
    } else {
      const custom = rule as HttpCustomAuth;
      const authScheme = custom.authScheme ?? "header";
      targets.push({
        hosts: custom.hosts.map((h) => h.trim().toLowerCase()).filter(Boolean),
        header: custom.header ?? "Authorization",
        prefix: custom.prefix ?? (authScheme === "basic" ? "Basic " : "Bearer "),
        authScheme,
        basicUser: custom.basicUser ?? "x-access-token",
        allowedPathPrefixes: custom.allowedPathPrefixes ?? [],
        secret: custom.secret,
      });
      if (custom.placeholderEnv) {
        placeholderEnvVars[custom.placeholderEnv] = AIRIAL_PLACEHOLDER_TOKEN;
      }
    }
  }

  return { targets, placeholderEnvVars };
}

export function resolveBindMount(entry: BindMountInput): ResolvedBindMount {
  if (typeof entry === "string") {
    return { host: entry, target: entry, readOnly: false };
  }
  return {
    host: entry.host,
    target: entry.target ?? entry.sandbox ?? entry.host,
    readOnly: entry.readOnly ?? false,
  };
}

export function resolveAirialRule(rule: AirialRule): ResolvedAirialRule {
  return {
    id: rule.id,
    label: rule.label ?? rule.id,
    enabled: rule.enabled ?? true,
    match: {
      workspaceIds: rule.match.workspaceIds ?? [],
      cwdPrefixes: rule.match.cwdPrefixes ?? [],
    },
    providerAuthBinds: (rule.providerAuthBinds ?? []).map(resolveBindMount),
    ssh: (rule.ssh ?? []).map((entry) => ({
      host: entry.host,
      ...(entry.hostName ? { hostName: entry.hostName } : {}),
      ...(entry.user ? { user: entry.user } : {}),
      ...(entry.port ? { port: entry.port } : {}),
      key: entry.key,
    })),
    http: rule.http ?? [],
    extraRoBinds: rule.extraRoBinds ?? [],
    extraRwBinds: rule.extraRwBinds ?? [],
    extraEnv: rule.extraEnv ?? {},
    secretServiceAllowlist: rule.secretServiceAllowlist ?? [],
    unshareNet: rule.unshareNet ?? false,
    isolateLoopback: rule.isolateLoopback ?? true,
    allowPaseoMcp: rule.allowPaseoMcp ?? false,
    allowedMcpServers: [...new Set((rule.allowedMcpServers ?? []).map((name) => name.trim()).filter(Boolean))],
    wrapTerminals: rule.wrapTerminals ?? true,
  };
}

export function resolveAirialSettings(settings: AirialSettings): ResolvedAirialSettings {
  return {
    enabled: settings.enabled ?? true,
    bwrapPath: settings.bwrapPath ?? "/usr/bin/bwrap",
    pastaPath: settings.pastaPath ?? "/usr/bin/pasta",
    rules: settings.rules.map(resolveAirialRule),
  };
}

export const airialSettings = defineSettings({
  id: "airial",
  scope: "host",
  version: 1,
  schema: airialSettingsSchema,
});

export const airialStatusRpc = defineRpc({
  name: "airial.status",
  input: z.object({}),
  output: z.object({
    platform: z.string(),
    bwrapPath: z.string(),
    bwrapAvailable: z.boolean(),
    pastaPath: z.string(),
    pastaAvailable: z.boolean(),
    opensslAvailable: z.boolean(),
    activeRuleCount: z.number(),
    sshAgentCount: z.number(),
    httpProxyCount: z.number(),
    secretProxyCount: z.number(),
  }),
});
