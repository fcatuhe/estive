import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const bindMountObjectSchema = z.object({
  host: z.string().min(1),
  sandbox: z.string().min(1),
  readOnly: z.boolean().optional(),
});

export const bindMountSchema = z.union([z.string().min(1), bindMountObjectSchema]);

export const sandboxMatchSchema = z.object({
  workspaceIds: z.array(z.string().min(1)).optional(),
  cwdPrefixes: z.array(z.string().min(1)).optional(),
});

export const secretServiceMatcherSchema = z.record(z.string().min(1), z.string()).refine((entry) => Object.keys(entry).length > 0, {
  message: "Each secretServiceAllowlist entry must match at least one attribute",
});

export const sandboxRuleSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).optional(),
  enabled: z.boolean().optional(),
  match: sandboxMatchSchema,
  providerAuthBinds: z.array(bindMountSchema).optional(),
  extraRoBinds: z.array(z.string().min(1)).optional(),
  extraRwBinds: z.array(z.string().min(1)).optional(),
  extraEnv: z.record(z.string().min(1), z.string()).optional(),
  secretServiceAllowlist: z.array(secretServiceMatcherSchema).optional(),
  unshareNet: z.boolean().optional(),
  isolateLoopback: z.boolean().optional(),
  allowPaseoMcp: z.boolean().optional(),
  wrapTerminals: z.boolean().optional(),
});

export const sandboxSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  bwrapPath: z.string().min(1).optional(),
  pastaPath: z.string().min(1).optional(),
  rules: z.array(sandboxRuleSchema).default([]),
});

export type BindMountInput = z.infer<typeof bindMountSchema>;
export type SecretServiceMatcher = z.infer<typeof secretServiceMatcherSchema>;
export type SandboxRule = z.infer<typeof sandboxRuleSchema>;
export type SandboxSettings = z.infer<typeof sandboxSettingsSchema>;

export interface ResolvedBindMount {
  host: string;
  sandbox: string;
  readOnly: boolean;
}

export interface ResolvedSandboxRule {
  id: string;
  label: string;
  enabled: boolean;
  match: {
    workspaceIds: string[];
    cwdPrefixes: string[];
  };
  providerAuthBinds: ResolvedBindMount[];
  extraRoBinds: string[];
  extraRwBinds: string[];
  extraEnv: Record<string, string>;
  secretServiceAllowlist: SecretServiceMatcher[];
  unshareNet: boolean;
  isolateLoopback: boolean;
  allowPaseoMcp: boolean;
  wrapTerminals: boolean;
}

export interface ResolvedSandboxSettings {
  enabled: boolean;
  bwrapPath: string;
  pastaPath: string;
  rules: ResolvedSandboxRule[];
}

export function resolveBindMount(entry: BindMountInput): ResolvedBindMount {
  if (typeof entry === "string") {
    return { host: entry, sandbox: entry, readOnly: false };
  }
  return {
    host: entry.host,
    sandbox: entry.sandbox,
    readOnly: entry.readOnly ?? false,
  };
}

export function resolveSandboxRule(rule: SandboxRule): ResolvedSandboxRule {
  return {
    id: rule.id,
    label: rule.label ?? rule.id,
    enabled: rule.enabled ?? true,
    match: {
      workspaceIds: rule.match.workspaceIds ?? [],
      cwdPrefixes: rule.match.cwdPrefixes ?? [],
    },
    providerAuthBinds: (rule.providerAuthBinds ?? []).map(resolveBindMount),
    extraRoBinds: rule.extraRoBinds ?? [],
    extraRwBinds: rule.extraRwBinds ?? [],
    extraEnv: rule.extraEnv ?? {},
    secretServiceAllowlist: rule.secretServiceAllowlist ?? [],
    unshareNet: rule.unshareNet ?? false,
    isolateLoopback: rule.isolateLoopback ?? true,
    allowPaseoMcp: rule.allowPaseoMcp ?? false,
    wrapTerminals: rule.wrapTerminals ?? true,
  };
}

export function resolveSandboxSettings(settings: SandboxSettings): ResolvedSandboxSettings {
  return {
    enabled: settings.enabled ?? true,
    bwrapPath: settings.bwrapPath ?? "/usr/bin/bwrap",
    pastaPath: settings.pastaPath ?? "/usr/bin/pasta",
    rules: settings.rules.map(resolveSandboxRule),
  };
}

export const sandboxSettings = defineSettings({
  id: "sandbox",
  scope: "host",
  version: 1,
  schema: sandboxSettingsSchema,
});

export const sandboxStatusRpc = defineRpc({
  name: "sandbox.status",
  input: z.object({}),
  output: z.object({
    platform: z.string(),
    bwrapPath: z.string(),
    bwrapAvailable: z.boolean(),
    pastaPath: z.string(),
    pastaAvailable: z.boolean(),
    activeRuleCount: z.number(),
    secretProxyCount: z.number(),
  }),
});
