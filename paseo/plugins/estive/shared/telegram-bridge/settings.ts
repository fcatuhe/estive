import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const secretToolRefSchema = z.object({
  service: z.string().min(1),
  type: z.string().min(1),
});

export const telegramTopicOverrideSchema = z.object({
  enabled: z.boolean().optional(),
  topicName: z.string().min(1).optional(),
  allowedUserIds: z.array(z.string().min(1)).optional(),
  requireMentionInGroup: z.boolean().optional(),
  callsign: z.string().min(1).optional(),
  groupContextWindow: z.number().int().min(0).max(50).optional(),
  workspaceCwd: z.string().min(1).optional(),
  agentId: z.string().min(1).optional(),
  profileId: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
  modeId: z.string().min(1).optional(),
  thinkingOptionId: z.string().min(1).optional(),
  agentTitle: z.string().min(1).optional(),
  replyToMessageInGroup: z.boolean().optional(),
  idleCloseMinutes: z.number().int().min(0).max(1440).optional(),
  receiveMedia: z.boolean().optional(),
});

export const telegramRouteSchema = z
  .object({
    id: z.string().min(1),
    enabled: z.boolean().optional(),
    botToken: z.string().min(1).optional(),
    botTokenEnv: z.string().min(1).optional(),
    botTokenSecretTool: secretToolRefSchema.optional(),
    chatId: z.string().min(1),
    topicId: z.number().int().positive().optional(),
    perTopicSessions: z.boolean().optional(),
    topicOverrides: z.record(z.string().min(1), telegramTopicOverrideSchema).optional(),
    allowedUserIds: z.array(z.string().min(1)).optional(),
    requireMentionInGroup: z.boolean().optional(),
    callsign: z.string().min(1).optional(),
    groupContextWindow: z.number().int().min(0).max(50).optional(),
    workspaceCwd: z.string().min(1),
    agentId: z.string().min(1).optional(),
    profileId: z.string().min(1).optional(),
    provider: z.string().min(1).optional(),
    modeId: z.string().min(1).optional(),
    thinkingOptionId: z.string().min(1).optional(),
    agentTitle: z.string().min(1).optional(),
    partialUpdates: z.boolean().optional(),
    editThrottleMs: z.number().int().min(400).max(10000).optional(),
    replyToMessageInPrivate: z.boolean().optional(),
    replyToMessageInGroup: z.boolean().optional(),
    muteChime: z.boolean().optional(),
    transcribeVoice: z.boolean().optional(),
    echoVoiceTranscript: z.boolean().optional(),
    activeTurnBehavior: z.enum(["steer", "queue", "interrupt"]).optional(),
    /** Close (hibernate) idle Telegram agents after N minutes without archiving (0 = disabled, default 30). */
    idleCloseMinutes: z.number().int().min(0).max(1440).optional(),
    /** Download inbound photos/documents/videos into `<workspaceCwd>/.telegram-inbox/` (default true). */
    receiveMedia: z.boolean().optional(),
  })
  .refine((route) => Boolean(route.profileId || route.provider), {
    message: "Each route must specify either profileId or provider",
  })
  .refine((route) => !route.chatId.startsWith("-") || (route.allowedUserIds?.length ?? 0) > 0, {
    message: "Group routes (negative chatId) must specify a non-empty allowedUserIds allowlist",
  });

export const telegramSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  routes: z.array(telegramRouteSchema).default([]),
});

export type SecretToolRef = z.infer<typeof secretToolRefSchema>;
export type TelegramTopicOverride = z.infer<typeof telegramTopicOverrideSchema>;
export type TelegramRoute = z.infer<typeof telegramRouteSchema>;
export type TelegramSettings = z.infer<typeof telegramSettingsSchema>;

export interface ResolvedTelegramRoute {
  id: string;
  enabled: boolean;
  botToken?: string;
  botTokenEnv?: string;
  botTokenSecretTool?: SecretToolRef;
  chatId: string;
  topicId?: number;
  perTopicSessions: boolean;
  topicOverrides: Record<string, TelegramTopicOverride>;
  allowedUserIds: string[];
  requireMentionInGroup: boolean;
  callsign?: string;
  groupContextWindow: number;
  workspaceCwd: string;
  agentId?: string;
  profileId?: string;
  provider?: string;
  modeId?: string;
  thinkingOptionId?: string;
  agentTitle?: string;
  partialUpdates: boolean;
  editThrottleMs: number;
  replyToMessageInPrivate: boolean;
  replyToMessageInGroup?: boolean;
  muteChime: boolean;
  transcribeVoice: boolean;
  echoVoiceTranscript: boolean;
  activeTurnBehavior: "steer" | "queue" | "interrupt";
  idleCloseMinutes: number;
  receiveMedia: boolean;
}

export interface ResolvedTelegramSettings {
  enabled: boolean;
  routes: ResolvedTelegramRoute[];
}

export function resolveTelegramRoute(route: TelegramRoute): ResolvedTelegramRoute {
  return {
    id: route.id,
    enabled: route.enabled ?? true,
    botToken: route.botToken,
    botTokenEnv: route.botTokenEnv,
    botTokenSecretTool: route.botTokenSecretTool,
    chatId: route.chatId,
    topicId: route.topicId,
    perTopicSessions: route.perTopicSessions ?? false,
    topicOverrides: route.topicOverrides ?? {},
    allowedUserIds: route.allowedUserIds ?? [],
    requireMentionInGroup: route.requireMentionInGroup ?? true,
    callsign: route.callsign,
    groupContextWindow: route.groupContextWindow ?? 10,
    workspaceCwd: route.workspaceCwd,
    agentId: route.agentId,
    profileId: route.profileId,
    provider: route.provider,
    modeId: route.modeId,
    thinkingOptionId: route.thinkingOptionId,
    agentTitle: route.agentTitle,
    partialUpdates: route.partialUpdates ?? true,
    editThrottleMs: route.editThrottleMs ?? 1200,
    replyToMessageInPrivate: route.replyToMessageInPrivate ?? false,
    replyToMessageInGroup: route.replyToMessageInGroup,
    muteChime: route.muteChime ?? true,
    transcribeVoice: route.transcribeVoice ?? true,
    echoVoiceTranscript: route.echoVoiceTranscript ?? true,
    activeTurnBehavior: route.activeTurnBehavior ?? "steer",
    idleCloseMinutes: route.idleCloseMinutes ?? 30,
    receiveMedia: route.receiveMedia ?? true,
  };
}

export function resolveTelegramSettings(settings: TelegramSettings): ResolvedTelegramSettings {
  return {
    enabled: settings.enabled ?? true,
    routes: settings.routes.map(resolveTelegramRoute),
  };
}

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
