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
    botTokenBitwardenItem: z.string().min(1).optional(),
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

export const RESERVED_TELEGRAM_COMMANDS: ReadonlySet<string> = new Set(["status", "new", "stop"]);

export const telegramModelShortcutNameSchema = z
  .string()
  .regex(/^[a-z0-9_]{1,32}$/, {
    message: "Shortcut name must be 1–32 lowercase letters, digits, or underscores",
  })
  .refine((name) => !RESERVED_TELEGRAM_COMMANDS.has(name), {
    message: "Shortcut name conflicts with a built-in Telegram command (status, new, stop)",
  });

export const telegramModelShortcutObjectSchema = z.object({
  provider: z.string().trim().min(1),
  model: z.string().trim().min(1).optional(),
  modeId: z.string().trim().min(1).optional(),
  thinkingOptionId: z.string().trim().min(1).optional(),
  description: z.string().trim().min(1).max(256).optional(),
});

export const telegramModelShortcutStringSchema = z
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
    { message: 'Shortcut target must be "<provider>" or "<provider>/<model>"' },
  );

export const telegramModelShortcutSchema = z.union([telegramModelShortcutStringSchema, telegramModelShortcutObjectSchema]);

export type TelegramModelShortcutInput = z.infer<typeof telegramModelShortcutSchema>;

export const DEFAULT_TELEGRAM_MODEL_SHORTCUTS: Readonly<Record<string, TelegramModelShortcutInput>> = {
  neon: "antigravity/gemini-4-neon",
  opus: "claude/claude-opus-5-5",
  sol: "codex/gpt-6.2-sol",
};

export const telegramSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  routes: z.array(telegramRouteSchema).default([]),
  modelShortcuts: z.record(telegramModelShortcutNameSchema, telegramModelShortcutSchema).optional(),
});

export type SecretToolRef = z.infer<typeof secretToolRefSchema>;
export type TelegramTopicOverride = z.infer<typeof telegramTopicOverrideSchema>;
export type TelegramRoute = z.infer<typeof telegramRouteSchema>;
export type TelegramSettings = z.infer<typeof telegramSettingsSchema>;

export interface ResolvedTelegramModelTarget {
  provider: string;
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
}

export interface ResolvedTelegramModelShortcut extends ResolvedTelegramModelTarget {
  name: string;
  description?: string;
}

export interface ResolvedTelegramRoute {
  id: string;
  enabled: boolean;
  botToken?: string;
  botTokenBitwardenItem?: string;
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
  modelShortcuts: ResolvedTelegramModelShortcut[];
}

export function resolveTelegramModelShortcut(name: string, entry: TelegramModelShortcutInput): ResolvedTelegramModelShortcut {
  const normalizedName = name.trim().toLowerCase();
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    const slashIdx = trimmed.indexOf("/");
    if (slashIdx === -1) {
      return { name: normalizedName, provider: trimmed };
    }
    return {
      name: normalizedName,
      provider: trimmed.slice(0, slashIdx).trim(),
      model: trimmed.slice(slashIdx + 1).trim(),
    };
  }
  return {
    name: normalizedName,
    provider: entry.provider.trim(),
    ...(entry.model ? { model: entry.model.trim() } : {}),
    ...(entry.modeId ? { modeId: entry.modeId.trim() } : {}),
    ...(entry.thinkingOptionId ? { thinkingOptionId: entry.thinkingOptionId.trim() } : {}),
    ...(entry.description ? { description: entry.description.trim() } : {}),
  };
}

export function resolveTelegramRoute(route: TelegramRoute): ResolvedTelegramRoute {
  return {
    id: route.id,
    enabled: route.enabled ?? true,
    botToken: route.botToken,
    botTokenBitwardenItem: route.botTokenBitwardenItem,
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

export function resolveTelegramSettings(settings: TelegramSettings | ResolvedTelegramSettings): ResolvedTelegramSettings {
  const modelShortcuts = Array.isArray(settings.modelShortcuts)
    ? settings.modelShortcuts
    : Object.entries(settings.modelShortcuts ?? DEFAULT_TELEGRAM_MODEL_SHORTCUTS).map(([name, entry]) =>
        resolveTelegramModelShortcut(name, entry),
      );
  return {
    enabled: settings.enabled ?? true,
    routes: settings.routes.map(resolveTelegramRoute),
    modelShortcuts,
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
