import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const secretToolRefSchema = z.object({
  service: z.string().min(1),
  type: z.string().min(1),
});

export const telegramTopicOverrideSchema = z.object({
  enabled: z.boolean().optional(),
  allowedUserIds: z.array(z.string().min(1)).optional(),
  requireMentionInGroup: z.boolean().optional(),
  groupContextWindow: z.number().int().min(0).max(50).optional(),
  workspaceCwd: z.string().min(1).optional(),
  agentId: z.string().min(1).optional(),
  profileId: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
  modeId: z.string().min(1).optional(),
  thinkingOptionId: z.string().min(1).optional(),
  agentTitle: z.string().min(1).optional(),
  systemPrompt: z.string().optional(),
  replyToMessageInGroup: z.boolean().optional(),
  idleCloseMinutes: z.number().int().min(0).max(1440).optional(),
});

export const telegramRouteSchema = z
  .object({
    id: z.string().min(1),
    enabled: z.boolean().default(true),
    botToken: z.string().min(1).optional(),
    botTokenEnv: z.string().min(1).optional(),
    botTokenSecretTool: secretToolRefSchema.optional(),
    chatId: z.string().min(1),
    topicId: z.number().int().positive().optional(),
    perTopicSessions: z.boolean().default(false),
    topicOverrides: z.record(z.string().min(1), telegramTopicOverrideSchema).default({}),
    allowedUserIds: z.array(z.string().min(1)).default([]),
    requireMentionInGroup: z.boolean().default(true),
    groupContextWindow: z.number().int().min(0).max(50).default(10),
    workspaceCwd: z.string().min(1),
    agentId: z.string().min(1).optional(),
    profileId: z.string().min(1).optional(),
    provider: z.string().min(1).optional(),
    modeId: z.string().min(1).optional(),
    thinkingOptionId: z.string().min(1).optional(),
    agentTitle: z.string().min(1).optional(),
    systemPrompt: z.string().optional(),
    agentMetadata: z.record(z.string(), z.union([z.string(), z.boolean(), z.number()])).default({}),
    partialUpdates: z.boolean().default(true),
    editThrottleMs: z.number().int().min(400).max(10000).default(1200),
    replyToMessageInPrivate: z.boolean().default(false),
    replyToMessageInGroup: z.boolean().optional(),
    muteChime: z.boolean().default(true),
    transcribeVoice: z.boolean().default(true),
    echoVoiceTranscript: z.boolean().default(true),
    activeTurnBehavior: z.enum(["steer", "queue", "interrupt"]).default("steer"),
    /** Close (hibernate) idle Telegram agents after N minutes without archiving (0 = disabled). */
    idleCloseMinutes: z.number().int().min(0).max(1440).default(0),
  })
  .refine((route) => Boolean(route.profileId || route.provider), {
    message: "Each route must specify either profileId or provider",
  })
  .refine((route) => !route.chatId.startsWith("-") || route.allowedUserIds.length > 0, {
    message: "Group routes (negative chatId) must specify a non-empty allowedUserIds allowlist",
  });

export const telegramSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  routes: z.array(telegramRouteSchema).default([]),
});

export type SecretToolRef = z.infer<typeof secretToolRefSchema>;
export type TelegramTopicOverride = z.infer<typeof telegramTopicOverrideSchema>;
export type TelegramRoute = z.infer<typeof telegramRouteSchema>;
export type TelegramSettings = z.infer<typeof telegramSettingsSchema>;

export const telegramSettings = defineSettings({
  id: "telegram",
  scope: "host",
  version: 1,
  schema: telegramSettingsSchema,
});

export const telegramRouteStatusSchema = z.object({
  routeId: z.string(),
  chatId: z.string(),
  botUsername: z.string().nullable(),
  polling: z.boolean(),
  agentId: z.string().nullable(),
  lastError: z.string().nullable(),
});

export const telegramUnmatchedChatSchema = z.object({
  chatId: z.string(),
  chatType: z.string(),
  title: z.string().nullable(),
  topicId: z.number().nullable(),
  fromId: z.string().nullable(),
  fromName: z.string().nullable(),
  botUsername: z.string().nullable(),
  seenAt: z.string(),
});

export const telegramStatusRpc = defineRpc({
  name: "telegram.status",
  input: z.object({}),
  output: z.object({
    enabled: z.boolean(),
    routes: z.array(telegramRouteStatusSchema),
    recentUnmatchedChats: z.array(telegramUnmatchedChatSchema),
  }),
});
