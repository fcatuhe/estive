import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const bindMountSchema = z.object({
  host: z.string().min(1),
  sandbox: z.string().min(1),
  readOnly: z.boolean().default(false),
});

export const sandboxMatchSchema = z.object({
  workspaceIds: z.array(z.string().min(1)).default([]),
  cwdPrefixes: z.array(z.string().min(1)).default([]),
  metadataKey: z.string().min(1).optional(),
  labelKey: z.string().min(1).optional(),
});

export const secretServiceMatcherSchema = z.record(z.string().min(1), z.string()).refine((entry) => Object.keys(entry).length > 0, {
  message: "Each secretServiceAllowlist entry must match at least one attribute",
});

const SAFE_SANDBOX_RULE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export const sandboxRuleSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    enabled: z.boolean().default(true),
    match: sandboxMatchSchema,
    persistentHome: z.boolean().default(false),
    providerAuthBinds: z.array(bindMountSchema).default([]),
    extraRoBinds: z.array(z.string().min(1)).default([]),
    extraRwBinds: z.array(z.string().min(1)).default([]),
    extraEnv: z.record(z.string().min(1), z.string()).default({}),
    secretServiceAllowlist: z.array(secretServiceMatcherSchema).default([]),
    unshareNet: z.boolean().default(false),
    isolateLoopback: z.boolean().default(true),
    allowPaseoMcp: z.boolean().default(false),
    wrapTerminals: z.boolean().default(true),
    appendSystemPrompt: z.string().default(""),
  })
  .refine((rule) => !rule.persistentHome || (SAFE_SANDBOX_RULE_ID_RE.test(rule.id) && rule.id !== "." && rule.id !== ".."), {
    message: "persistentHome requires rule.id to match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$",
    path: ["id"],
  });

export const sandboxSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  bwrapPath: z.string().min(1).default("/usr/bin/bwrap"),
  pastaPath: z.string().min(1).default("/usr/bin/pasta"),
  rules: z.array(sandboxRuleSchema).default([]),
});

export type BindMount = z.infer<typeof bindMountSchema>;
export type SecretServiceMatcher = z.infer<typeof secretServiceMatcherSchema>;
export type SandboxRule = z.infer<typeof sandboxRuleSchema>;
export type SandboxSettings = z.infer<typeof sandboxSettingsSchema>;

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
