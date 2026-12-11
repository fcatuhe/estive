import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const DEFAULT_ERROR_PATTERNS = [
  "rate.?limit",
  "too many requests",
  "\\b429\\b",
  "\\b503\\b",
  "\\b529\\b",
  "quota",
  "credit",
  "insufficient_quota",
  "billing",
  "usage limit",
  "hit your limit",
  "limit reached",
  "capacity",
  "overloaded",
  "exhausted",
] as const;

export const fallbackTargetObjectSchema = z.object({
  provider: z.string().trim().min(1),
  model: z.string().trim().min(1).optional(),
  modeId: z.string().trim().min(1).optional(),
  thinkingOptionId: z.string().trim().min(1).optional(),
});

export const fallbackTargetStringSchema = z
  .string()
  .trim()
  .min(1)
  .refine(
    (value) => {
      const slashIdx = value.indexOf("/");
      if (slashIdx === -1) return true;
      const provider = value.slice(0, slashIdx).trim();
      const model = value.slice(slashIdx + 1).trim();
      return provider.length > 0 && model.length > 0;
    },
    { message: 'Target shorthand must be "<provider>" or "<provider>/<model>"' },
  );

export const fallbackTargetSchema = z.union([fallbackTargetStringSchema, fallbackTargetObjectSchema]);

export const fallbackMatchSchema = z.object({
  providers: z.array(z.string().trim().min(1)).optional(),
  workspaceIds: z.array(z.string().trim().min(1)).optional(),
  metadataKey: z.string().trim().min(1).optional(),
});

export const fallbackRuleSchema = z.object({
  id: z.string().trim().min(1),
  enabled: z.boolean().optional(),
  match: fallbackMatchSchema.optional(),
  chain: z.array(fallbackTargetSchema).min(1),
  errorPatterns: z.array(z.string().min(1)).optional(),
  maxSwitchesPerWindow: z.number().int().min(1).max(20).optional(),
  windowSeconds: z.number().int().min(30).max(86400).optional(),
  cooldownSeconds: z.number().int().min(0).max(300).optional(),
  exhaustedTtlSeconds: z.number().int().min(0).max(86400).optional(),
  preemptOnCreate: z.boolean().optional(),
  includeSubagents: z.boolean().optional(),
  replayLastPrompt: z.boolean().optional(),
});

export const fallbackSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  notifyOnSwitch: z.boolean().optional(),
  rules: z.array(fallbackRuleSchema).default([]),
});

export type FallbackTargetInput = z.infer<typeof fallbackTargetSchema>;
export type FallbackRule = z.infer<typeof fallbackRuleSchema>;
export type FallbackSettings = z.infer<typeof fallbackSettingsSchema>;

export interface ResolvedFallbackTarget {
  provider: string;
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
}

export interface ResolvedFallbackRule {
  id: string;
  enabled: boolean;
  match: {
    providers: string[];
    workspaceIds: string[];
    metadataKey?: string;
  };
  chain: ResolvedFallbackTarget[];
  errorPatterns: string[];
  maxSwitchesPerWindow: number;
  windowSeconds: number;
  cooldownSeconds: number;
  exhaustedTtlSeconds: number;
  preemptOnCreate: boolean;
  includeSubagents: boolean;
  replayLastPrompt: boolean;
}

export interface ResolvedFallbackSettings {
  enabled: boolean;
  notifyOnSwitch: boolean;
  rules: ResolvedFallbackRule[];
}

export function resolveFallbackTarget(entry: FallbackTargetInput): ResolvedFallbackTarget {
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    const slashIdx = trimmed.indexOf("/");
    if (slashIdx === -1) {
      return { provider: trimmed };
    }
    return {
      provider: trimmed.slice(0, slashIdx).trim(),
      model: trimmed.slice(slashIdx + 1).trim(),
    };
  }
  return {
    provider: entry.provider.trim(),
    ...(entry.model ? { model: entry.model.trim() } : {}),
    ...(entry.modeId ? { modeId: entry.modeId.trim() } : {}),
    ...(entry.thinkingOptionId ? { thinkingOptionId: entry.thinkingOptionId.trim() } : {}),
  };
}

export function resolveFallbackRule(rule: FallbackRule): ResolvedFallbackRule {
  const windowSeconds = rule.windowSeconds ?? 300;
  return {
    id: rule.id,
    enabled: rule.enabled ?? true,
    match: {
      providers: rule.match?.providers ?? [],
      workspaceIds: rule.match?.workspaceIds ?? [],
      ...(rule.match?.metadataKey ? { metadataKey: rule.match.metadataKey } : {}),
    },
    chain: rule.chain.map(resolveFallbackTarget),
    errorPatterns: rule.errorPatterns ?? [...DEFAULT_ERROR_PATTERNS],
    maxSwitchesPerWindow: rule.maxSwitchesPerWindow ?? 4,
    windowSeconds,
    cooldownSeconds: rule.cooldownSeconds ?? 0,
    exhaustedTtlSeconds: rule.exhaustedTtlSeconds ?? windowSeconds,
    preemptOnCreate: rule.preemptOnCreate ?? true,
    includeSubagents: rule.includeSubagents ?? true,
    replayLastPrompt: rule.replayLastPrompt ?? true,
  };
}

export function resolveFallbackSettings(settings: FallbackSettings): ResolvedFallbackSettings {
  return {
    enabled: settings.enabled ?? true,
    notifyOnSwitch: settings.notifyOnSwitch ?? true,
    rules: settings.rules.map(resolveFallbackRule),
  };
}

export const fallbackSettings = defineSettings({
  id: "fallback",
  scope: "host",
  version: 1,
  schema: fallbackSettingsSchema,
});

export const switchRecordSchema = z.object({
  timestamp: z.string(),
  agentId: z.string(),
  ruleId: z.string(),
  from: z.string(),
  to: z.string(),
  kind: z.enum(["model", "provider", "preempt"]),
  reason: z.string(),
});

export const exhaustedTargetSchema = z.object({
  target: z.string(),
  expiresAt: z.string(),
  reason: z.string(),
});

export type SwitchRecord = z.infer<typeof switchRecordSchema>;
export type ExhaustedTargetRecord = z.infer<typeof exhaustedTargetSchema>;

export const fallbackStatusRpc = defineRpc({
  name: "fallback.status",
  input: z.object({}),
  output: z.object({
    enabled: z.boolean(),
    activeRuleCount: z.number(),
    exhaustedTargets: z.array(exhaustedTargetSchema),
    recentSwitches: z.array(switchRecordSchema),
  }),
});

export const fallbackClearExhaustedRpc = defineRpc({
  name: "fallback.clear_exhausted",
  input: z.object({}),
  output: z.object({
    cleared: z.number(),
  }),
});
