import { homedir } from "node:os";
import type { PaseoAgentSendOptions, PaseoApi } from "@getpaseo/client";
import type { AgentProfile } from "@getpaseo/protocol/agent-profile";
import type { AgentTimelineItem, AgentUsage } from "@getpaseo/protocol/agent-types";
import {
  DEFAULT_TELEGRAM_MODEL_SHORTCUTS,
  type ResolvedTelegramModelShortcut,
  type ResolvedTelegramModelTarget,
  type ResolvedTelegramRoute,
  type ResolvedTelegramSettings,
  type TelegramRoute,
  type TelegramSettings,
  resolveTelegramModelShortcut,
  resolveTelegramSettings,
} from "../../shared/telegram-bridge/settings.ts";
import type { FallbackChainBridge } from "../model-fallback/index.ts";
import { targetKey } from "../model-fallback/fallback.ts";

export interface ResolvedRouteAgentConfig {
  provider: string;
  modeId?: string;
  thinkingOptionId?: string;
  systemPrompt?: string;
  title: string;
}

export function resolveRouteAgentConfig(
  route: TelegramRoute | ResolvedTelegramRoute,
  profiles: readonly AgentProfile[],
  topicLabel?: string | null,
  modelOverride?: ResolvedTelegramModelTarget | null,
): ResolvedRouteAgentConfig {
  let profile: AgentProfile | undefined;
  if (route.profileId) {
    profile = profiles.find((p) => p.id === route.profileId);
    if (!profile) {
      throw new Error(`Paseo agent profile "${route.profileId}" not found`);
    }
  }

  const profileProvider = profile ? (profile.model ? `${profile.provider}/${profile.model}` : profile.provider) : undefined;
  const baseProviderSpec = route.provider ?? profileProvider;
  if (!baseProviderSpec && !modelOverride) {
    throw new Error(`Route "${route.id}" has neither provider nor profileId`);
  }

  const baseProvider = baseProviderSpec?.split("/")[0];
  const providerChanged = Boolean(modelOverride && baseProvider && modelOverride.provider !== baseProvider);
  const provider = modelOverride
    ? modelOverride.model
      ? `${modelOverride.provider}/${modelOverride.model}`
      : modelOverride.provider
    : (baseProviderSpec as string);

  const modeId = modelOverride?.modeId ?? (providerChanged ? undefined : (route.modeId ?? profile?.modeId));
  const thinkingOptionId =
    modelOverride?.thinkingOptionId ?? (providerChanged ? undefined : (route.thinkingOptionId ?? profile?.thinkingOptionId));

  const baseSystemPrompt = profile?.systemPrompt?.trim() || undefined;
  const cleanTopic = topicLabel?.trim() || undefined;
  const topicContext = cleanTopic ? `# Contexte Telegram\nTu réponds dans le topic Telegram « ${cleanTopic} » du groupe.` : undefined;
  const systemPrompt = [baseSystemPrompt, topicContext].filter(Boolean).join("\n\n") || undefined;
  const baseTitle = route.agentTitle ?? profile?.name ?? route.id;
  const title = !route.agentTitle && cleanTopic ? `${baseTitle} · ${cleanTopic}` : baseTitle;

  return {
    provider,
    modeId,
    thinkingOptionId,
    systemPrompt,
    title,
  };
}

const TIMELINE_REFETCH_LIMIT = 200;

export function appendAssistantChunk(current: string, chunk: string, hadToolBreak: boolean): string {
  if (!chunk) return current;
  if (!current) return chunk;
  if (hadToolBreak && current.trim().length > 0 && !current.endsWith("\n")) {
    return `${current}\n\n${chunk}`;
  }
  return `${current}${chunk}`;
}

function normalizeAssistantMessageId(item: AgentTimelineItem): string | null {
  if (item.type !== "assistant_message") return null;
  return typeof item.messageId === "string" && item.messageId.length > 0 ? item.messageId : null;
}

/**
 * Extracts distinct assistant message bubbles from the latest Paseo turn.
 * Adjacent streaming deltas for the same message are concatenated, while tool calls,
 * reasoning blocks, steered user messages, or a new `messageId` open a fresh bubble.
 */
export function extractLatestTurnReplies(items: readonly AgentTimelineItem[], includePriorUserTurns = 0): string[] {
  let startIndex = 0;
  let remainingUserTurns = Math.max(0, includePriorUserTurns) + 1;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].type === "user_message") {
      remainingUserTurns -= 1;
      if (remainingUserTurns === 0) {
        startIndex = i + 1;
        break;
      }
    }
  }

  const segments: string[] = [];
  let current = "";
  let currentMessageId: string | null = null;
  let sawBreakSinceText = false;

  const flushCurrent = () => {
    const trimmed = current.trim();
    if (trimmed.length > 0) {
      segments.push(trimmed);
    }
    current = "";
    currentMessageId = null;
    sawBreakSinceText = false;
  };

  for (let i = startIndex; i < items.length; i++) {
    const item = items[i];
    if (item.type === "assistant_message" && typeof item.text === "string") {
      const nextId = normalizeAssistantMessageId(item);
      const hasContent = current.trim().length > 0;
      const messageIdChanged = hasContent && currentMessageId !== null && nextId !== null && nextId !== currentMessageId;
      if (hasContent && (sawBreakSinceText || messageIdChanged)) {
        flushCurrent();
      }
      current = current.length === 0 ? item.text : `${current}${item.text}`;
      if (currentMessageId === null && nextId !== null) {
        currentMessageId = nextId;
      }
      sawBreakSinceText = false;
    } else if (item.type === "tool_call" || item.type === "reasoning" || item.type === "user_message") {
      if (current.trim().length > 0) {
        sawBreakSinceText = true;
      }
    }
  }
  flushCurrent();
  return segments;
}

export function extractLatestTurnReply(items: readonly AgentTimelineItem[], includePriorUserTurns = 0): string {
  return extractLatestTurnReplies(items, includePriorUserTurns).join("\n\n");
}

/**
 * Reconciles authoritative timeline segments against segments already delivered live
 * (or prior to a bridge reload/restart) so only the undelivered tail is sent to Telegram.
 */
export function selectUndeliveredReplies(
  extracted: readonly string[],
  options: {
    deliveredCount: number;
    lastDeliveredText?: string | null;
    fallbackPartialText?: string;
  },
): string[] {
  const deliveredCount = Math.max(0, options.deliveredCount);
  const lastDeliveredText = options.lastDeliveredText?.trim() || null;
  const fallbackPartial = options.fallbackPartialText?.trim() || "";

  if (extracted.length > 0) {
    if (deliveredCount === 0) {
      return [...extracted];
    }
    if (deliveredCount <= extracted.length && (!lastDeliveredText || extracted[deliveredCount - 1] === lastDeliveredText)) {
      return extracted.slice(deliveredCount);
    }
    if (lastDeliveredText) {
      const anchorIndex = extracted.lastIndexOf(lastDeliveredText);
      if (anchorIndex !== -1) {
        return extracted.slice(anchorIndex + 1);
      }
    }
    if (deliveredCount < extracted.length) {
      return extracted.slice(deliveredCount);
    }
    if (fallbackPartial.length > 0 && fallbackPartial !== lastDeliveredText) {
      return [fallbackPartial];
    }
    return [];
  }

  return fallbackPartial.length > 0 ? [fallbackPartial] : [];
}
import {
  buildBotCommands,
  describeInboundMediaShort,
  escapeHtml,
  extractCreatedTopicName,
  extractEditedTopicName,
  extractInboundMedia,
  extractTopicName,
  formatInboundPrompt,
  formatModelTargetHtml,
  formatProgressPreview,
  formatSenderName,
  formatStatusMessage,
  getForumThreadId,
  inferContextWindowMaxTokens,
  isSenderAllowed,
  matchesRouteChat,
  normalizeChatActionTopicId,
  normalizeOutboundTopicId,
  parseModelShortcutCommand,
  type InboundMediaRef,
  type RawProviderQuotaWindow,
  resolveEffectiveRouteForTopic,
  resolveEffectiveRouteForTopicId,
  resolveTopicLabel,
  selectQuotaWindows,
  shouldTriggerRoute,
  splitTelegramChunks,
  stripBotMention,
  type StatusQuotaWindow,
  type TelegramMessage,
} from "./format.ts";
import {
  type CollectedInboundMedia,
  INLINE_IMAGE_MAX_TOTAL_BYTES,
  MEDIA_GROUP_MAX_ITEMS,
  MEDIA_GROUP_QUIET_MS,
  MediaGroupBuffer,
  buildInboundMediaPayload,
  downloadInboundMedia,
  formatInboundMediaWarning,
  selectInboundMediaSources,
} from "./inbound-media.ts";
import { hasPotentialOutboundMedia } from "./links.ts";
import {
  type OutboundMediaItem,
  OutboundMediaCollector,
  type TelegramUploadAttachment,
  type TelegramUploadFile,
  collectRichAttachNames,
  collectRichMediaRefs,
  pruneRichMediaBlocks,
} from "./outbound-media.ts";
import {
  convertMarkdownTablesToCodeBlocks,
  hasMarkdownTable,
  markdownToTelegramRichBlocks,
  richMessageToPlainText,
  splitTelegramRichMessages,
  type TelegramRichMessage,
} from "./rich.ts";
import { type PendingReplyStore, type PendingTurnReply } from "./pending-store.ts";
import { type TopicNameStore } from "./topic-store.ts";
import { type PaseoDictationClient, transcribeAudioViaPaseo } from "./speech.ts";
import {
  TelegramApiClient,
  TelegramApiError,
  type TelegramSendMediaOptions,
  type TelegramSendRichMessageOptions,
  resolveRouteBotToken,
} from "./telegram-api.ts";

export interface TelegramReplyDeliveryClient {
  sendMessage(
    chatId: string,
    text: string,
    options?: { topicId?: number; replyToMessageId?: number; html?: boolean; rawHtml?: boolean },
  ): Promise<TelegramMessage>;
  editMessageText(chatId: string, messageId: number, text: string, options?: { html?: boolean }): Promise<void>;
  sendRichMessage(chatId: string, richMessage: TelegramRichMessage, options?: TelegramSendRichMessageOptions): Promise<TelegramMessage>;
  deleteMessage(chatId: string, messageId: number): Promise<void>;
  sendPhoto?(chatId: string, photo: TelegramUploadFile | string, options?: TelegramSendMediaOptions): Promise<TelegramMessage>;
  sendDocument?(chatId: string, document: TelegramUploadFile | string, options?: TelegramSendMediaOptions): Promise<TelegramMessage>;
}

const PHOTO_FALLBACK_TO_DOCUMENT_RE =
  /\((?:400|413)\)|PHOTO_|IMAGE_|dimension|too (?:big|large)|file size|wrong (?:file|type)|failed to get http url content/i;

/**
 * Sends one rich message, loading (and re-validating) the local uploads it references. Media blocks
 * whose file can no longer be read are pruned instead of failing the whole message.
 */
async function sendRichWithAttachments(
  client: TelegramReplyDeliveryClient,
  chatId: string,
  message: TelegramRichMessage,
  media: OutboundMediaCollector,
  options: { topicId?: number; replyToMessageId?: number },
): Promise<void> {
  const names = collectRichAttachNames(message.blocks);
  let outgoing = message;
  let attachments: TelegramUploadAttachment[] = [];
  if (names.length > 0) {
    const loaded = await media.loadAttachments(names);
    attachments = loaded.attachments;
    if (loaded.failed.size > 0) {
      outgoing = { ...message, blocks: pruneRichMediaBlocks(message.blocks, (name) => !loaded.failed.has(name)) };
    }
  }
  if (outgoing.blocks.length === 0) return;
  await client.sendRichMessage(chatId, outgoing, {
    ...(options.topicId !== undefined ? { topicId: options.topicId } : {}),
    ...(options.replyToMessageId !== undefined ? { replyToMessageId: options.replyToMessageId } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
  });
}

/**
 * Fallback media delivery when `sendRichMessage` is unavailable: photos via `sendPhoto` (retrying as
 * `sendDocument` on size/dimension/format errors), animations and documents via `sendDocument`.
 * Never throws; failures are logged and skipped.
 */
async function sendMediaFallback(
  client: TelegramReplyDeliveryClient,
  chatId: string,
  media: OutboundMediaCollector,
  items: readonly OutboundMediaItem[],
  topicId: number | undefined,
): Promise<void> {
  for (const item of items) {
    try {
      const payload = await media.loadPayload(item);
      if (!payload) continue;
      const options: TelegramSendMediaOptions = {
        ...(item.caption ? { caption: item.caption } : {}),
        ...(topicId !== undefined ? { topicId } : {}),
      };
      if (item.kind === "photo" && client.sendPhoto) {
        try {
          await client.sendPhoto(chatId, payload, options);
          continue;
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          console.error("[telegram-bridge] sendPhoto failed:", msg);
          if (!PHOTO_FALLBACK_TO_DOCUMENT_RE.test(msg)) continue;
        }
      }
      if (client.sendDocument) {
        await client.sendDocument(chatId, payload, options);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`[telegram-bridge] media fallback failed for ${item.filename}:`, msg);
    }
  }
}

function mediaItemsForBlocks(media: OutboundMediaCollector, blocks: TelegramRichMessage["blocks"]): OutboundMediaItem[] {
  return collectRichMediaRefs(blocks)
    .map((ref) => media.itemForMediaRef(ref))
    .filter((item): item is OutboundMediaItem => item !== undefined);
}

/**
 * Delivers a finalized assistant reply to Telegram.
 * Uses Bot API 10.3–10.5 `sendRichMessage` when the reply contains a Markdown table or resolvable
 * media (Markdown images, `file://` links to images / deliverables, `MEDIA:` directives — local files
 * are uploaded as multipart `attach://` only when they live inside `workspaceCwd`), deleting any
 * plain-text streaming draft once the rich message lands. Falls back cleanly to standard HTML
 * `sendMessage`/`editMessageText` (plus `sendPhoto` / `sendDocument` for media) if `sendRichMessage`
 * fails, or uses HTML directly when no table or media is present.
 */
export async function deliverTelegramReply(params: {
  client: TelegramReplyDeliveryClient;
  chatId: string;
  text: string;
  topicId?: number;
  replyToMessageId?: number;
  draftMessageId: number | null;
  allowRich?: boolean;
  /** Route workspace: the only directory local media may be read from. */
  workspaceCwd?: string | null;
  homeDir?: string;
}): Promise<void> {
  const { client, chatId, text, topicId, replyToMessageId, draftMessageId, allowRich = true, workspaceCwd, homeDir } = params;
  if (!text) return;

  let htmlFallbackText = text;
  let fallbackMedia: OutboundMediaItem[] = [];
  if (allowRich && (hasMarkdownTable(text) || hasPotentialOutboundMedia(text))) {
    const media = new OutboundMediaCollector({ workspaceCwd, ...(homeDir ? { homeDir } : {}) });
    const blocks = markdownToTelegramRichBlocks(text, { resolveMedia: (ref) => media.resolve(ref) });
    const richMessages = hasMarkdownTable(text) || media.items.length > 0 ? splitTelegramRichMessages(blocks) : [];
    if (richMessages.length > 0) {
      try {
        await sendRichWithAttachments(client, chatId, richMessages[0], media, { topicId, replyToMessageId });
        if (draftMessageId !== null) {
          await client.deleteMessage(chatId, draftMessageId).catch(() => {});
        }
        for (let i = 1; i < richMessages.length; i++) {
          try {
            await sendRichWithAttachments(client, chatId, richMessages[i], media, { topicId });
          } catch (chunkError) {
            const msg = chunkError instanceof Error ? chunkError.message : String(chunkError);
            console.error("[telegram-bridge] sendRichMessage continuation chunk failed, falling back to plain text:", msg);
            const fallbackChunks = splitTelegramChunks(richMessageToPlainText(richMessages[i]), 4000);
            for (const fallbackChunk of fallbackChunks) {
              await client.sendMessage(chatId, fallbackChunk, { topicId, html: false });
            }
            await sendMediaFallback(client, chatId, media, mediaItemsForBlocks(media, richMessages[i].blocks), topicId);
          }
        }
        return;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.error("[telegram-bridge] sendRichMessage failed, falling back to HTML sendMessage:", msg);
        htmlFallbackText = convertMarkdownTablesToCodeBlocks(text);
        fallbackMedia = [...media.items];
      }
    }
    if (fallbackMedia.length > 0) {
      await sendHtmlChunks(client, chatId, htmlFallbackText, { topicId, replyToMessageId, draftMessageId });
      await sendMediaFallback(client, chatId, media, fallbackMedia, topicId);
      return;
    }
  }

  await sendHtmlChunks(client, chatId, htmlFallbackText, { topicId, replyToMessageId, draftMessageId });
}

async function sendHtmlChunks(
  client: TelegramReplyDeliveryClient,
  chatId: string,
  text: string,
  options: { topicId?: number; replyToMessageId?: number; draftMessageId: number | null },
): Promise<void> {
  const { topicId, replyToMessageId, draftMessageId } = options;
  const chunks = splitTelegramChunks(text, 4000);
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    if (i === 0 && draftMessageId !== null) {
      await client.editMessageText(chatId, draftMessageId, chunk, { html: true }).catch(async (error) => {
        // Telegram returns 400 "message is not modified" when the plain-text preview already matches
        // the final HTML text byte-for-byte; treat that as already delivered instead of double-sending.
        const msg = error instanceof Error ? error.message : String(error);
        if (/message is not modified/i.test(msg)) return;
        await client.sendMessage(chatId, chunk, {
          topicId,
          replyToMessageId,
          html: true,
        });
      });
    } else {
      await client.sendMessage(chatId, chunk, {
        topicId,
        replyToMessageId: i === 0 ? replyToMessageId : undefined,
        html: true,
      });
    }
  }
}

export interface TelegramDaemonActions extends PaseoDictationClient {
  cancelAgent(agentId: string): Promise<void>;
  closeItems?(input: { agentIds?: string[]; terminalIds?: string[] }): Promise<unknown>;
  setAgentModel?(agentId: string, modelId: string | null, options?: { expectedProvider?: string }): Promise<void>;
  setAgentThinkingOption?(agentId: string, thinkingOptionId: string | null, options?: { expectedProvider?: string }): Promise<unknown>;
  setAgentMode?(agentId: string, modeId: string, options?: { expectedProvider?: string }): Promise<unknown>;
  switchAgentProvider?(
    agentId: string,
    options: {
      provider: string;
      model?: string | null;
      modeId?: string | null;
      thinkingOptionId?: string | null;
      text: string;
      images?: TurnSendExtras["images"];
      attachments?: TurnSendExtras["attachments"];
      activeTurnBehavior?: "queue";
    },
  ): Promise<unknown>;
  updateAgent?(agentId: string, updates: { name?: string }): Promise<void>;
}

const MAX_TOPIC_CACHE_SIZE = 200;
const MAX_VOICE_DURATION_SECONDS = 300;
const POLL_BACKOFF_MIN_MS = 1_000;
const POLL_BACKOFF_MAX_MS = 30_000;

export function computePollRetryDelayMs(attempt: number, retryAfterSeconds?: number, random = Math.random): number {
  if (typeof retryAfterSeconds === "number" && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
    return Math.ceil(retryAfterSeconds * 1000);
  }
  const base = Math.min(POLL_BACKOFF_MAX_MS, POLL_BACKOFF_MIN_MS * 2 ** Math.max(0, attempt));
  const jitter = 0.8 + random() * 0.4;
  return Math.round(base * jitter);
}

export const TELEGRAM_ROUTE_METADATA_KEY = "telegram-bridge.route";
export const AGENT_CHIME_MUTE_METADATA_KEY = "agent-chime.mute";

/** Inline images and file attachments forwarded with a turn's `agent.send`. */
export type TurnSendExtras = Pick<PaseoAgentSendOptions, "images" | "attachments">;

interface QueuedPrompt {
  prompt: string;
  replyToMessageId?: number;
  extras?: TurnSendExtras;
}

/** Telegram Bot API surface used by the bridge (a `TelegramApiClient` in production). */
export type TelegramBridgeClient = TelegramReplyDeliveryClient &
  Pick<TelegramApiClient, "getMe" | "getUpdates" | "sendChatAction" | "syncBotCommands" | "downloadFileStream" | "downloadFileWithMeta">;

export interface TelegramBridgeManagerOptions {
  /** Factory for per-token Telegram clients (tests inject fakes). */
  createClient?: (token: string) => TelegramBridgeClient;
  /** Quiet window before an album (`media_group_id`) is flushed as one turn. */
  mediaGroupQuietMs?: number;
  mediaGroupMaxItems?: number;
  /** Max total raw bytes of images sent inline per turn. */
  inlineImageMaxTotalBytes?: number;
  /** Optional persistent store for recovering in-flight replies across plugin reloads/restarts. */
  pendingStore?: PendingReplyStore;
  /** Optional persistent store for discovered and renamed Telegram forum topic names. */
  topicStore?: TopicNameStore;
  fallbackBridge?: FallbackChainBridge;
  resolveBitwardenSecret?: (itemIdOrName: string) => Promise<string | null>;
  now?: () => Date;
}

interface PendingModelSwitchTarget extends ResolvedTelegramModelTarget {
  requestedAlias?: string;
}

interface MediaGroupItem {
  rt: RouteRuntime;
  msg: TelegramMessage;
  triggered: boolean;
}

interface RouteRuntime {
  /** Base route ID from settings (`routes[].id`; equals `route.id` for non-topic routes). */
  parentRouteId: string;
  route: ResolvedTelegramRoute;
  token: string;
  client: TelegramBridgeClient;
  botId: number | null;
  botUsername: string | null;
  isForum: boolean;
  topicLabel: string | null;
  polling: boolean;
  agentId: string | null;
  agentVerifiedAt: number;
  lastUsage: AgentUsage | null;
  lastError: string | null;
  recentGroupMessages: string[];
  queuedPrompts: QueuedPrompt[];
  activeReply: ActiveTurnReply | null;
  pendingModelSwitch: PendingModelSwitchTarget | null;
  idleCloseTimer: ReturnType<typeof setTimeout> | null;
  /** Serializes dispatches per route so async album flushes never race inline messages. */
  dispatchChain: Promise<void>;
}

interface SegmentDraft {
  draftMessageId: number | null;
  sealed: boolean;
}

interface ActiveTurnReply {
  agentId: string;
  replyToMessageId?: number;
  /** Draft state for the currently streaming segment; swapped atomically on seal so previews never race finalization. */
  currentDraft: SegmentDraft;
  partialText: string;
  currentMessageId: string | null;
  /** Number of segments sealed (synchronized with timeline events; determines first-bubble reply quoting). */
  sealedCount: number;
  /** Number of segments whose Telegram delivery actually succeeded (persisted for crash recovery). */
  deliveredCount: number;
  /** Trimmed text of the most recently delivered segment (persisted to anchor recovery on long timelines). */
  lastDeliveredText: string | null;
  /** Strict FIFO delivery chain so sealed bubbles always finalize before subsequent bubbles preview/send. */
  deliveryChain: Promise<void>;
  previewInFlight: boolean;
  activeTool: string | null;
  thinkingShown: boolean;
  steerCount: number;
  lastEditAt: number;
  lastRenderedText: string;
  typingTimer: ReturnType<typeof setInterval>;
  thinkingTimer: ReturnType<typeof setTimeout> | null;
  flushTimer: ReturnType<typeof setTimeout> | null;
  schedulePreviewFlush: () => void;
  unsubscribeTimeline: () => void;
  startedAt: number;
  finished: boolean;
}

export class TelegramBridgeManager {
  private readonly getPaseo: () => Promise<PaseoApi>;
  private readonly getDaemonActions?: () => Promise<TelegramDaemonActions>;
  private abortController = new AbortController();
  private readonly runtimes = new Map<string, RouteRuntime>();
  private readonly topicRuntimes = new Map<string, RouteRuntime>();
  private readonly topicNames = new Map<string, string>();
  private readonly tokenOffsets = new Map<string, number>();
  private readonly recentUnmatched = new Map<
    string,
    {
      chatId: string;
      chatType: string;
      title: string | null;
      topicId: number | null;
      fromId: string | null;
      fromName: string | null;
      botUsername: string | null;
      seenAt: string;
    }
  >();
  private readonly botLoops: Promise<void>[] = [];
  private modelShortcuts: ResolvedTelegramModelShortcut[] = [];
  private rawTelegramShortcuts: TelegramSettings["modelShortcuts"] | ResolvedTelegramModelShortcut[] | undefined = undefined;
  private stopFallbackWatch: (() => void) | null = null;
  private readonly activeBotClients = new Map<string, TelegramBridgeClient>();
  private readonly options: TelegramBridgeManagerOptions;
  private readonly pendingStore?: PendingReplyStore;
  private readonly topicStore?: TopicNameStore;
  private readonly fallbackBridge?: FallbackChainBridge;
  private readonly mediaGroups: MediaGroupBuffer<MediaGroupItem>;
  private readonly inflightMediaTasks = new Set<Promise<void>>();
  private readonly recoveryTasks = new Set<Promise<void>>();

  constructor(
    getPaseo: () => Promise<PaseoApi>,
    getDaemonActions?: () => Promise<TelegramDaemonActions>,
    options: TelegramBridgeManagerOptions = {},
  ) {
    this.getPaseo = getPaseo;
    this.getDaemonActions = getDaemonActions;
    this.options = options;
    this.pendingStore = options.pendingStore;
    this.topicStore = options.topicStore;
    this.fallbackBridge = options.fallbackBridge;
    this.mediaGroups = new MediaGroupBuffer<MediaGroupItem>({
      quietMs: options.mediaGroupQuietMs ?? MEDIA_GROUP_QUIET_MS,
      maxItems: options.mediaGroupMaxItems ?? MEDIA_GROUP_MAX_ITEMS,
      onFlush: (_key, items) => this.handleMediaGroupFlush(items),
    });
  }

  private computeModelShortcuts(): ResolvedTelegramModelShortcut[] {
    const fallbackShortcuts: ResolvedTelegramModelShortcut[] = this.fallbackBridge ? this.fallbackBridge.getShortcuts() : [];

    // Explicit `modelShortcuts: {}` in Telegram settings disables all shortcuts.
    if (this.rawTelegramShortcuts !== undefined) {
      const explicitList: ResolvedTelegramModelShortcut[] = Array.isArray(this.rawTelegramShortcuts)
        ? this.rawTelegramShortcuts
        : Object.entries(this.rawTelegramShortcuts).map(([name, entry]) => resolveTelegramModelShortcut(name, entry));
      if (explicitList.length === 0) return [];
      const merged = new Map<string, ResolvedTelegramModelShortcut>();
      for (const s of fallbackShortcuts) merged.set(s.name, s);
      for (const s of explicitList) merged.set(s.name, s);
      return [...merged.values()];
    }

    if (fallbackShortcuts.length > 0) {
      return fallbackShortcuts;
    }

    return Object.entries(DEFAULT_TELEGRAM_MODEL_SHORTCUTS).map(([name, entry]) => resolveTelegramModelShortcut(name, entry));
  }

  private syncCommandsForActiveBots(): void {
    const commands = buildBotCommands(this.modelShortcuts);
    const signal = this.abortController.signal;
    for (const client of this.activeBotClients.values()) {
      void client.syncBotCommands(commands, signal).catch(() => {});
    }
  }

  private formatFallbackNoticeHtml(
    requestedAlias: string,
    selected: { provider: string; model?: string; alias?: string; thinkingOptionId?: string; modeId?: string },
    reason?: string,
  ): string {
    const targetHtml = formatModelTargetHtml(selected);
    const selectedLabel = selected.alias ? `<b>${escapeHtml(selected.alias)}</b> (${targetHtml})` : targetHtml;
    const reasonClean = reason?.trim().replace(/\s+/g, " ").slice(0, 90);
    const reasonPart = reasonClean ? ` (${escapeHtml(reasonClean)})` : "";
    return `⚠️ <code>/${escapeHtml(requestedAlias)}</code> indisponible${reasonPart} → bascule sur ${selectedLabel}.`;
  }

  private resolveShortcutWithFallback(invocation: NonNullable<ReturnType<typeof parseModelShortcutCommand>>): {
    target: PendingModelSwitchTarget;
    fallbackNoticeHtml: string | null;
  } {
    const alias = invocation.shortcut.name;
    const fallbackResult = this.fallbackBridge?.resolveAlias(alias);
    if (!fallbackResult || !fallbackResult.fellBack) {
      return {
        target: { ...invocation.target, requestedAlias: alias },
        fallbackNoticeHtml: null,
      };
    }

    if (!fallbackResult.selected) {
      const reasonPart = fallbackResult.reason ? ` (${escapeHtml(fallbackResult.reason.slice(0, 90))})` : "";
      return {
        target: { ...invocation.target, requestedAlias: alias },
        fallbackNoticeHtml: `⚠️ <code>/${escapeHtml(alias)}</code> indisponible${reasonPart} et aucun autre modèle disponible sur la chaîne — tentative quand même.`,
      };
    }

    const selected = fallbackResult.selected;
    const sameProviderAsRequested = selected.provider === fallbackResult.requested.provider;
    const effectiveTarget: PendingModelSwitchTarget = {
      provider: selected.provider,
      ...(selected.model ? { model: selected.model } : {}),
      ...(selected.modeId ? { modeId: selected.modeId } : {}),
      ...(sameProviderAsRequested && invocation.thinkingOverride
        ? { thinkingOptionId: invocation.thinkingOverride }
        : selected.thinkingOptionId
          ? { thinkingOptionId: selected.thinkingOptionId }
          : {}),
      requestedAlias: alias,
    };

    return {
      target: effectiveTarget,
      fallbackNoticeHtml: this.formatFallbackNoticeHtml(
        alias,
        { ...effectiveTarget, ...(selected.alias ? { alias: selected.alias } : {}) },
        fallbackResult.reason,
      ),
    };
  }

  /** Number of albums currently buffered (waiting for their quiet window). */
  getPendingMediaGroupCount(): number {
    return this.mediaGroups.size;
  }

  getStatus(enabled: boolean) {
    const allRuntimes = [...this.runtimes.values(), ...this.topicRuntimes.values()];
    return {
      enabled,
      routes: allRuntimes.map((rt) => ({
        routeId: rt.route.id,
        chatId: rt.route.chatId,
        botUsername: rt.botUsername,
        polling: rt.polling,
        agentId: rt.agentId,
        lastError: rt.lastError,
      })),
      recentUnmatchedChats: Array.from(this.recentUnmatched.values()).slice(-10),
    };
  }

  async stop(): Promise<void> {
    this.abortController.abort();
    this.mediaGroups.clear();
    for (const rt of [...this.runtimes.values(), ...this.topicRuntimes.values()]) {
      rt.queuedPrompts.length = 0;
      this.clearIdleCloseTimer(rt);
      this.cleanupActiveReply(rt);
      rt.polling = false;
    }
    await Promise.allSettled([...this.botLoops, ...this.inflightMediaTasks, ...this.recoveryTasks]);
    this.botLoops.length = 0;
    this.mediaGroups.clear();
    // Run cleanup a second time after botLoops settle so any in-flight handleIncomingMessage
    // that created an activeReply right before abort cannot leak timers or subscriptions.
    for (const rt of [...this.runtimes.values(), ...this.topicRuntimes.values()]) {
      rt.queuedPrompts.length = 0;
      this.clearIdleCloseTimer(rt);
      this.cleanupActiveReply(rt);
      rt.polling = false;
    }
    this.runtimes.clear();
    this.topicRuntimes.clear();
    this.topicNames.clear();
    this.activeBotClients.clear();
    this.stopFallbackWatch?.();
    this.stopFallbackWatch = null;
    this.modelShortcuts = [];
    this.rawTelegramShortcuts = undefined;
    await Promise.all([this.pendingStore?.flush(), this.topicStore?.flush()]);
  }

  async applySettings(rawSettings: TelegramSettings | ResolvedTelegramSettings): Promise<void> {
    await this.stop();
    const settings = resolveTelegramSettings(rawSettings);
    if (!settings.enabled) return;

    if (this.topicStore) {
      const savedTopics = await this.topicStore.load().catch(() => ({}));
      for (const [k, v] of Object.entries(savedTopics)) {
        this.topicNames.set(k, v);
      }
    }

    this.rawTelegramShortcuts = "modelShortcuts" in rawSettings ? rawSettings.modelShortcuts : undefined;
    await this.fallbackBridge?.ensureLoaded();
    this.modelShortcuts = this.computeModelShortcuts();
    if (this.fallbackBridge) {
      this.stopFallbackWatch = this.fallbackBridge.onChange(() => {
        this.modelShortcuts = this.computeModelShortcuts();
        this.syncCommandsForActiveBots();
      });
    }
    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    // Group enabled routes by resolved bot token so each token runs exactly one getUpdates loop.
    const byToken = new Map<string, RouteRuntime[]>();

    for (const route of settings.routes) {
      if (!route.enabled) continue;
      const token = await resolveRouteBotToken(route, {
        resolveBitwardenSecret: this.options.resolveBitwardenSecret,
      });
      if (!token) {
        const placeholder: RouteRuntime = {
          parentRouteId: route.id,
          route,
          token: "",
          client: new TelegramApiClient("missing"),
          botId: null,
          botUsername: null,
          isForum: route.perTopicSessions || route.topicId !== undefined,
          topicLabel: null,
          polling: false,
          agentId: route.agentId ?? null,
          agentVerifiedAt: 0,
          lastUsage: null,
          lastError: "Bot token not configured or secret lookup failed",
          recentGroupMessages: [],
          queuedPrompts: [],
          activeReply: null,
          pendingModelSwitch: null,
          idleCloseTimer: null,
          dispatchChain: Promise.resolve(),
        };
        this.runtimes.set(route.id, placeholder);
        continue;
      }

      const client = this.options.createClient?.(token) ?? new TelegramApiClient(token);
      this.activeBotClients.set(token, client);
      const runtime: RouteRuntime = {
        parentRouteId: route.id,
        route,
        token,
        client,
        botId: null,
        botUsername: null,
        isForum: route.perTopicSessions || route.topicId !== undefined,
        topicLabel: null,
        polling: false,
        agentId: route.agentId ?? null,
        agentVerifiedAt: 0,
        lastUsage: null,
        lastError: null,
        recentGroupMessages: [],
        queuedPrompts: [],
        activeReply: null,
        pendingModelSwitch: null,
        idleCloseTimer: null,
        dispatchChain: Promise.resolve(),
      };
      this.runtimes.set(route.id, runtime);
      const group = byToken.get(token) ?? [];
      group.push(runtime);
      byToken.set(token, group);
    }

    // Load any in-flight replies persisted before a reload/restart and enqueue their recovery
    // ahead of incoming Telegram updates on each route's serial dispatch chain.
    await this.schedulePendingRecovery(signal);
    if (signal.aborted) return;

    for (const [token, group] of byToken.entries()) {
      const client = group[0].client;
      this.botLoops.push(this.runBotLoop(token, client, group, signal));
    }
  }

  private async sleepAbortable(delayMs: number, signal: AbortSignal): Promise<void> {
    await new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, delayMs);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }

  private async runBotLoop(token: string, client: TelegramBridgeClient, routes: RouteRuntime[], signal: AbortSignal): Promise<void> {
    let initAttempts = 0;
    while (!signal.aborted) {
      try {
        const me = await client.getMe(signal);
        for (const rt of routes) {
          rt.botId = me.id;
          rt.botUsername = me.username ?? null;
          rt.polling = true;
          rt.lastError = null;
        }
        await client.syncBotCommands(buildBotCommands(this.modelShortcuts), signal).catch(() => {});
        break;
      } catch (error) {
        if (signal.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        const retryAfter = error instanceof TelegramApiError ? error.retryAfterSeconds : undefined;
        const delayMs = computePollRetryDelayMs(initAttempts, retryAfter);
        initAttempts += 1;
        for (const rt of routes) {
          rt.polling = false;
          rt.lastError = `getMe failed: ${message}`;
        }
        if (initAttempts === 1 || initAttempts % 5 === 0) {
          console.error(`[telegram-bridge] getMe failed (attempt ${initAttempts}, retry in ${delayMs}ms):`, message);
        }
        await this.sleepAbortable(delayMs, signal);
      }
    }

    if (signal.aborted) return;

    let offset = this.tokenOffsets.get(token) ?? 0;
    let consecutiveErrors = 0;
    while (!signal.aborted) {
      try {
        const updates = await client.getUpdates(offset, 25, signal);
        consecutiveErrors = 0;
        for (const update of updates) {
          offset = Math.max(offset, update.update_id + 1);
          this.tokenOffsets.set(token, offset);
          if (signal.aborted) break;
          if (!update.message) continue;
          await this.handleIncomingMessage(routes, update.message);
        }
      } catch (error) {
        if (signal.aborted) break;
        const message = error instanceof Error ? error.message : String(error);
        const retryAfter = error instanceof TelegramApiError ? error.retryAfterSeconds : undefined;
        const delayMs = computePollRetryDelayMs(consecutiveErrors, retryAfter);
        consecutiveErrors += 1;
        for (const rt of routes) rt.lastError = message;
        if (consecutiveErrors === 1 || consecutiveErrors % 5 === 0) {
          console.error(`[telegram-bridge] polling error (attempt ${consecutiveErrors}, retry in ${delayMs}ms):`, message);
        }
        await this.sleepAbortable(delayMs, signal);
      }
    }

    for (const rt of routes) rt.polling = false;
  }

  private computeReplyToMessageId(route: ResolvedTelegramRoute, msg: TelegramMessage): number | undefined {
    if (msg.chat.type === "private") {
      return route.replyToMessageInPrivate ? msg.message_id : undefined;
    }
    const replyInGroup = route.replyToMessageInGroup ?? route.requireMentionInGroup;
    return replyInGroup ? msg.message_id : undefined;
  }

  private getChatActionTopicId(rt: RouteRuntime): number | undefined {
    return normalizeChatActionTopicId(rt.route.topicId, rt.isForum);
  }

  private getOrCreateTopicRuntime(
    parentRt: RouteRuntime,
    effectiveRoute: ResolvedTelegramRoute,
    isForum: boolean,
    topicLabel: string | null,
  ): RouteRuntime {
    const existing = this.topicRuntimes.get(effectiveRoute.id);
    if (existing) {
      existing.route = effectiveRoute;
      existing.botId = parentRt.botId;
      existing.botUsername = parentRt.botUsername;
      existing.isForum = existing.isForum || isForum;
      existing.topicLabel = topicLabel ?? existing.topicLabel;
      existing.polling = parentRt.polling;
      return existing;
    }
    const child: RouteRuntime = {
      parentRouteId: parentRt.parentRouteId,
      route: effectiveRoute,
      token: parentRt.token,
      client: parentRt.client,
      botId: parentRt.botId,
      botUsername: parentRt.botUsername,
      isForum: parentRt.isForum || isForum,
      topicLabel,
      polling: parentRt.polling,
      agentId: effectiveRoute.agentId ?? null,
      agentVerifiedAt: 0,
      lastUsage: null,
      lastError: null,
      recentGroupMessages: [],
      queuedPrompts: [],
      activeReply: null,
      pendingModelSwitch: null,
      idleCloseTimer: null,
      dispatchChain: Promise.resolve(),
    };
    this.topicRuntimes.set(effectiveRoute.id, child);
    if (this.topicRuntimes.size > MAX_TOPIC_CACHE_SIZE) {
      for (const [id, rt] of this.topicRuntimes.entries()) {
        if (!rt.activeReply && rt.queuedPrompts.length === 0 && !rt.pendingModelSwitch && id !== effectiveRoute.id) {
          this.topicRuntimes.delete(id);
          if (this.topicRuntimes.size <= MAX_TOPIC_CACHE_SIZE) break;
        }
      }
    }
    return child;
  }

  private async handleIncomingMessage(routes: RouteRuntime[], msg: TelegramMessage): Promise<void> {
    if (this.abortController.signal.aborted) return;
    if (msg.from?.is_bot) return;

    const audioAttachment = msg.voice ?? msg.audio ?? msg.video_note;

    // Prefer explicit topicId routes over catch-all perTopicSessions routes for the same chat.
    const explicitMatches = routes.filter((rt) => rt.route.topicId !== undefined && matchesRouteChat(rt.route, msg));
    const candidates = explicitMatches.length > 0 ? explicitMatches : routes.filter((rt) => matchesRouteChat(rt.route, msg));

    let matchedAny = false;
    for (const parentRt of candidates) {
      if (this.abortController.signal.aborted) return;
      matchedAny = true;

      let rt = parentRt;
      const msgIsForum = Boolean(msg.chat.is_forum || msg.is_topic_message);
      if (msgIsForum) parentRt.isForum = true;
      const isTopicRoute = parentRt.route.perTopicSessions && parentRt.route.topicId === undefined;
      const editedTopicName = isTopicRoute ? extractEditedTopicName(msg) : null;
      const createdTopicName = isTopicRoute ? extractCreatedTopicName(msg) : null;
      let topicCacheKey: string | null = null;
      let effectiveTopicLabel: string | null = null;
      if (isTopicRoute) {
        const outboundTopicId = normalizeOutboundTopicId(getForumThreadId(msg));
        topicCacheKey = `${parentRt.route.id}:${outboundTopicId ?? "general"}`;
        const topicKey = outboundTopicId !== undefined ? String(outboundTopicId) : "general";
        const override =
          parentRt.route.topicOverrides[topicKey] ?? (topicKey === "general" ? parentRt.route.topicOverrides["1"] : undefined);
        const cachedName = this.topicNames.get(topicCacheKey);
        const effectiveRoute = resolveEffectiveRouteForTopic(parentRt.route, msg, cachedName);
        if (!effectiveRoute) continue;
        // Drop unauthorized senders BEFORE touching runtime state, topic cache, or lifecycle handlers.
        if (!isSenderAllowed(effectiveRoute, msg)) continue;
        effectiveTopicLabel = override?.topicName ?? resolveTopicLabel(msg, cachedName);
        rt = this.getOrCreateTopicRuntime(parentRt, effectiveRoute, msgIsForum, effectiveTopicLabel);
      } else {
        if (!isSenderAllowed(rt.route, msg)) continue;
      }

      if (isTopicRoute && topicCacheKey) {
        const nextNameToCache = editedTopicName ?? (!this.topicNames.has(topicCacheKey) ? createdTopicName : null);
        if (nextNameToCache) {
          this.topicNames.set(topicCacheKey, nextNameToCache);
          if (this.topicNames.size > MAX_TOPIC_CACHE_SIZE) {
            const oldestKey = this.topicNames.keys().next().value;
            if (oldestKey !== undefined) this.topicNames.delete(oldestKey);
          }
          void this.topicStore?.set(topicCacheKey, nextNameToCache).catch(() => {});
        }
      }

      if (isTopicRoute && (msg.forum_topic_closed || msg.general_forum_topic_hidden)) {
        await this.runSerial(rt, () => this.handleTopicClosed(rt));
        continue;
      }

      if (isTopicRoute && (msg.forum_topic_reopened || msg.general_forum_topic_unhidden)) {
        rt.agentVerifiedAt = 0;
        continue;
      }

      if (isTopicRoute && editedTopicName) {
        const nextLabel = effectiveTopicLabel ?? editedTopicName;
        await this.runSerial(rt, () => this.handleTopicRenamed(rt, nextLabel));
        continue;
      }

      const rawText = (msg.text ?? msg.caption ?? "").trim();
      const canTranscribeAudio = Boolean(audioAttachment && rt.route.transcribeVoice && this.getDaemonActions);
      const mediaRef = rt.route.receiveMedia ? extractInboundMedia(msg) : null;
      if (!rawText && !canTranscribeAudio && !mediaRef) continue;

      const triggered = shouldTriggerRoute(rt.route, msg, rt.botUsername, rt.botId);

      // Album items arrive as separate updates; Telegram usually carries the caption (and thus the
      // mention) on one item only. Buffer every allowed item and decide/download at flush time.
      if (mediaRef && msg.media_group_id) {
        this.mediaGroups.add(`${rt.route.id}\u0000${msg.media_group_id}`, { rt, msg, triggered });
        continue;
      }

      if (!triggered) {
        this.pushGroupContext(rt, msg, rawText, mediaRef);
        continue;
      }

      let effectiveText = rawText;
      if (canTranscribeAudio && audioAttachment && this.getDaemonActions) {
        const replyToMessageId = this.computeReplyToMessageId(rt.route, msg);
        if (typeof audioAttachment.duration === "number" && audioAttachment.duration > MAX_VOICE_DURATION_SECONDS) {
          await rt.client
            .sendMessage(rt.route.chatId, `⚠️ Message vocal trop long (max ${Math.floor(MAX_VOICE_DURATION_SECONDS / 60)} min).`, {
              topicId: rt.route.topicId,
              replyToMessageId,
            })
            .catch(() => {});
          continue;
        }
        void rt.client.sendChatAction(rt.route.chatId, "typing", this.getChatActionTopicId(rt)).catch(() => {});
        try {
          const audioStream = await rt.client.downloadFileStream(audioAttachment.file_id, this.abortController.signal);
          const daemonActions = await this.getDaemonActions();
          const transcript = await transcribeAudioViaPaseo(daemonActions, audioStream, this.abortController.signal);
          if (!transcript) {
            if (!effectiveText) {
              await rt.client
                .sendMessage(rt.route.chatId, "⚠️ Message vocal vide ou incompréhensible.", {
                  topicId: rt.route.topicId,
                  replyToMessageId,
                })
                .catch(() => {});
              continue;
            }
          } else {
            if (rt.route.echoVoiceTranscript) {
              await rt.client
                .sendMessage(rt.route.chatId, `🎙️ <i>${escapeHtml(transcript)}</i>`, {
                  topicId: rt.route.topicId,
                  replyToMessageId,
                  rawHtml: true,
                })
                .catch(() => {});
              void rt.client.sendChatAction(rt.route.chatId, "typing", this.getChatActionTopicId(rt)).catch(() => {});
            }
            effectiveText = effectiveText ? `${effectiveText}\n\n[Voice message]\n${transcript}` : `[Voice message]\n${transcript}`;
          }
        } catch (error) {
          if (this.abortController.signal.aborted) return;
          const message = error instanceof Error ? error.message : String(error);
          rt.lastError = `Voice STT failed: ${message}`;
          await rt.client
            .sendMessage(rt.route.chatId, "⚠️ Échec de la transcription vocale.", {
              topicId: rt.route.topicId,
              replyToMessageId,
            })
            .catch(() => {});
          continue;
        }
      }

      await this.runSerial(rt, () => this.dispatchTriggeredMessage(rt, msg, effectiveText));
    }

    if (!matchedAny) {
      const chatId = String(msg.chat.id);
      const topicId = msg.message_thread_id ?? null;
      const key = `${chatId}:${topicId ?? ""}`;
      this.recentUnmatched.set(key, {
        chatId,
        chatType: msg.chat.type,
        title: msg.chat.title ?? msg.chat.username ?? null,
        topicId,
        fromId: msg.from ? String(msg.from.id) : null,
        fromName: formatSenderName(msg.from),
        botUsername: routes[0]?.botUsername ?? null,
        seenAt: new Date().toISOString(),
      });
      if (this.recentUnmatched.size > 10) {
        const oldestKey = this.recentUnmatched.keys().next().value;
        if (oldestKey !== undefined) this.recentUnmatched.delete(oldestKey);
      }
    }
  }

  private pushGroupContext(rt: RouteRuntime, msg: TelegramMessage, rawText: string, mediaRef: InboundMediaRef | null): void {
    if (rt.route.groupContextWindow <= 0 || msg.chat.type === "private") return;
    const content = [mediaRef ? describeInboundMediaShort(mediaRef) : "", rawText].filter(Boolean).join(" ");
    if (!content) return;
    const entry = rt.route.allowedUserIds.length === 1 ? content : `${formatSenderName(msg.from)}: ${content}`;
    rt.recentGroupMessages.push(entry);
    if (rt.recentGroupMessages.length > rt.route.groupContextWindow) {
      rt.recentGroupMessages.shift();
    }
  }

  private runSerial(rt: RouteRuntime, task: () => Promise<void>): Promise<void> {
    const run = rt.dispatchChain.then(task);
    rt.dispatchChain = run.catch(() => {});
    return run;
  }

  private handleMediaGroupFlush(items: MediaGroupItem[]): void {
    if (this.abortController.signal.aborted || items.length === 0) return;
    const task: Promise<void> = this.processMediaGroup(items)
      .catch((error) => {
        const rt = items[items.length - 1]?.rt;
        if (rt) rt.lastError = `Album handling failed: ${error instanceof Error ? error.message : String(error)}`;
      })
      .finally(() => {
        this.inflightMediaTasks.delete(task);
      });
    this.inflightMediaTasks.add(task);
  }

  private async processMediaGroup(items: MediaGroupItem[]): Promise<void> {
    const rt = items[items.length - 1].rt;
    const ordered = [...items].sort((a, b) => a.msg.message_id - b.msg.message_id);
    if (!ordered.some((item) => item.triggered)) {
      for (const item of ordered) {
        this.pushGroupContext(rt, item.msg, (item.msg.caption ?? "").trim(), extractInboundMedia(item.msg));
      }
      return;
    }
    const captions = [...new Set(ordered.map((item) => (item.msg.caption ?? "").trim()).filter(Boolean))];
    const primary = ordered.find((item) => (item.msg.caption ?? "").trim().length > 0) ?? ordered[0];
    await this.runSerial(rt, () =>
      this.dispatchTriggeredMessage(
        rt,
        primary.msg,
        captions.join("\n\n"),
        ordered.map((item) => item.msg),
      ),
    );
  }

  /**
   * Downloads the turn's media (or the replied-to message's media) into the workspace inbox and
   * warns the Telegram user about oversized/failed files. Returns null when there is no media.
   */
  private async collectTurnMedia(
    rt: RouteRuntime,
    primary: TelegramMessage,
    messages: readonly TelegramMessage[],
    replyToMessageId: number | undefined,
  ): Promise<CollectedInboundMedia | null> {
    const sources = selectInboundMediaSources(rt.route, messages, primary);
    if (sources.length === 0) return null;
    void rt.client.sendChatAction(rt.route.chatId, "typing", this.getChatActionTopicId(rt)).catch(() => {});
    const collected = await downloadInboundMedia({
      sources,
      downloader: rt.client,
      workspaceCwd: rt.route.workspaceCwd,
      now: this.options.now?.() ?? new Date(),
      signal: this.abortController.signal,
    });
    if (this.abortController.signal.aborted) return null;
    for (const failure of collected.failures) {
      await rt.client
        .sendMessage(rt.route.chatId, formatInboundMediaWarning(failure), {
          topicId: rt.route.topicId,
          replyToMessageId,
        })
        .catch(() => {});
    }
    return collected;
  }

  private async dispatchTriggeredMessage(
    rt: RouteRuntime,
    msg: TelegramMessage,
    rawText: string,
    mediaMessages: readonly TelegramMessage[] = [msg],
  ): Promise<void> {
    if (this.abortController.signal.aborted) return;
    const cleaned = stripBotMention(rawText, rt.botUsername);
    const command = cleaned.split(/\s+/)[0]?.toLowerCase().split("@")[0];
    const replyToMessageId = this.computeReplyToMessageId(rt.route, msg);

    if (command === "/status") {
      const html = await this.buildStatusHtml(rt);
      await rt.client.sendMessage(rt.route.chatId, html, {
        topicId: rt.route.topicId,
        replyToMessageId,
        rawHtml: true,
      });
      return;
    }

    if (command === "/stop") {
      const agentId = await this.resolveOrFindAgentId(rt, false);
      if (agentId) {
        rt.queuedPrompts.length = 0;
        let cancelled = false;
        if (this.getDaemonActions) {
          try {
            const daemon = await this.getDaemonActions();
            await daemon.cancelAgent(agentId);
            cancelled = true;
          } catch (error) {
            rt.lastError = `cancelAgent failed: ${error instanceof Error ? error.message : String(error)}`;
          }
        }
        this.cleanupActiveReply(rt, { clearPending: true });
        this.clearPendingReply(rt.route.id);
        await rt.client.sendMessage(rt.route.chatId, cancelled ? "⏹ Réponse arrêtée." : "⚠️ Impossible d’arrêter l’agent côté Paseo.", {
          topicId: rt.route.topicId,
          replyToMessageId,
        });
      } else {
        await rt.client.sendMessage(rt.route.chatId, "Aucune réponse en cours.", {
          topicId: rt.route.topicId,
          replyToMessageId,
        });
      }
      return;
    }

    if (command === "/new") {
      const paseo = await this.getPaseo();
      const agentId = await this.resolveOrFindAgentId(rt, false);
      if (agentId) {
        await paseo.agents
          .ref(agentId)
          .archive()
          .catch(() => {});
      }
      rt.agentId = null;
      rt.agentVerifiedAt = 0;
      rt.lastUsage = null;
      rt.pendingModelSwitch = null;
      rt.queuedPrompts.length = 0;
      this.clearIdleCloseTimer(rt);
      this.cleanupActiveReply(rt, { clearPending: true });
      this.clearPendingReply(rt.route.id);
      await rt.client.sendMessage(rt.route.chatId, "✨ Nouvelle session démarrée.", {
        topicId: rt.route.topicId,
        replyToMessageId,
      });
      return;
    }

    let effectiveMessageText = cleaned || rawText;
    const shortcutInvocation = parseModelShortcutCommand(cleaned, this.modelShortcuts, rt.botUsername);
    if (shortcutInvocation) {
      const { target: resolvedTarget, fallbackNoticeHtml } = this.resolveShortcutWithFallback(shortcutInvocation);
      const hasTurnMedia = selectInboundMediaSources(rt.route, mediaMessages, msg).length > 0;
      if (!shortcutInvocation.restText && !hasTurnMedia) {
        await this.handleBareModelShortcut(rt, resolvedTarget, replyToMessageId, msg.chat.type === "private", fallbackNoticeHtml);
        return;
      }
      if (fallbackNoticeHtml) {
        await rt.client
          .sendMessage(rt.route.chatId, fallbackNoticeHtml, {
            topicId: rt.route.topicId,
            replyToMessageId,
            rawHtml: true,
          })
          .catch(() => {});
      }
      rt.pendingModelSwitch = resolvedTarget;
      effectiveMessageText = shortcutInvocation.restText;
    }

    let extras: TurnSendExtras | undefined;
    let mediaBlock = "";
    const media = await this.collectTurnMedia(rt, msg, mediaMessages, replyToMessageId);
    if (this.abortController.signal.aborted) return;
    if (media) {
      const payload = buildInboundMediaPayload(media, {
        inlineImageMaxTotalBytes: this.options.inlineImageMaxTotalBytes ?? INLINE_IMAGE_MAX_TOTAL_BYTES,
      });
      mediaBlock = payload.promptBlock;
      if (payload.images.length > 0 || payload.attachments.length > 0) {
        extras = {
          ...(payload.images.length > 0 ? { images: payload.images } : {}),
          ...(payload.attachments.length > 0 ? { attachments: payload.attachments } : {}),
        };
      }
      // Every file failed and there is no text: the user already got a warning, skip the turn.
      if (media.files.length === 0 && !effectiveMessageText) return;
    }

    const text = [effectiveMessageText, mediaBlock].filter(Boolean).join("\n\n");
    if (!text) return;

    const buffered = msg.chat.type !== "private" && rt.recentGroupMessages.length > 0 ? [...rt.recentGroupMessages] : [];
    if (buffered.length > 0) {
      rt.recentGroupMessages.length = 0;
    }
    const prompt = formatInboundPrompt({
      isPrivate: msg.chat.type === "private",
      singleAllowedUser: rt.route.allowedUserIds.length === 1,
      senderName: formatSenderName(msg.from),
      text,
      recentGroupMessages: buffered,
    });

    try {
      this.clearIdleCloseTimer(rt);
      void rt.client.sendChatAction(rt.route.chatId, "typing", this.getChatActionTopicId(rt)).catch(() => {});
      const hadCachedAgent = Boolean(rt.agentId);
      const hadPendingModelSwitch = Boolean(rt.pendingModelSwitch);
      let agentId = await this.resolveOrFindAgentId(rt, true, { skipRefreshIfRecent: !hadPendingModelSwitch });
      if (!agentId) throw new Error("Failed to resolve or create Paseo agent");
      try {
        await this.startTurnAndStream(rt, agentId, prompt, replyToMessageId, undefined, extras);
      } catch (firstError) {
        if (!hadCachedAgent || hadPendingModelSwitch || this.abortController.signal.aborted) throw firstError;
        // Cached agent may have been archived externally: re-resolve/create once and retry.
        rt.agentId = null;
        rt.agentVerifiedAt = 0;
        agentId = await this.resolveOrFindAgentId(rt, true);
        if (!agentId) throw firstError;
        await this.startTurnAndStream(rt, agentId, prompt, replyToMessageId, undefined, extras);
      }
      rt.lastError = null;
    } catch (error) {
      if (this.abortController.signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      rt.lastError = message;
      const userFacingError = msg.chat.type === "private" ? `⚠️ ${message}` : "⚠️ Erreur lors du traitement du message.";
      await rt.client
        .sendMessage(rt.route.chatId, userFacingError, {
          topicId: rt.route.topicId,
          replyToMessageId,
        })
        .catch(() => {});
    }
  }

  private async applySameProviderModelTarget(
    agentId: string,
    target: ResolvedTelegramModelTarget,
    current: { model: string | null; thinkingOptionId: string | null; modeId: string | null },
  ): Promise<{ changed: boolean; applied: ResolvedTelegramModelTarget }> {
    const needModel = Boolean(target.model && target.model !== current.model);
    const needThinking = Boolean(target.thinkingOptionId && target.thinkingOptionId !== current.thinkingOptionId);
    const needMode = Boolean(target.modeId && target.modeId !== current.modeId);

    if (needModel || needThinking || needMode) {
      if (!this.getDaemonActions) {
        throw new Error("Paseo daemon actions unavailable for model switching");
      }
      const daemon = await this.getDaemonActions();
      if (needModel) {
        if (!daemon.setAgentModel) throw new Error("Paseo daemon client does not support setAgentModel");
        await daemon.setAgentModel(agentId, target.model ?? null, { expectedProvider: target.provider });
      }
      if (needThinking) {
        if (!daemon.setAgentThinkingOption) throw new Error("Paseo daemon client does not support setAgentThinkingOption");
        await daemon.setAgentThinkingOption(agentId, target.thinkingOptionId ?? null, { expectedProvider: target.provider });
      }
      if (needMode) {
        if (!daemon.setAgentMode) throw new Error("Paseo daemon client does not support setAgentMode");
        await daemon.setAgentMode(agentId, target.modeId!, { expectedProvider: target.provider });
      }
    }

    const effectiveModel = target.model ?? current.model ?? undefined;
    const effectiveThinking = target.thinkingOptionId ?? current.thinkingOptionId ?? undefined;
    const effectiveMode = target.modeId ?? current.modeId ?? undefined;
    return {
      changed: needModel || needThinking || needMode,
      applied: {
        provider: target.provider,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(effectiveThinking ? { thinkingOptionId: effectiveThinking } : {}),
        ...(effectiveMode ? { modeId: effectiveMode } : {}),
      },
    };
  }

  private async handleBareModelShortcut(
    rt: RouteRuntime,
    target: PendingModelSwitchTarget,
    replyToMessageId: number | undefined,
    isPrivate: boolean,
    fallbackNoticeHtml: string | null = null,
  ): Promise<void> {
    const withNotice = (bodyHtml: string) => (fallbackNoticeHtml ? `${fallbackNoticeHtml}\n${bodyHtml}` : bodyHtml);
    try {
      if (rt.activeReply && !rt.activeReply.finished) {
        rt.pendingModelSwitch = target;
        await rt.client.sendMessage(
          rt.route.chatId,
          withNotice(`🤖 Bascule prête vers ${formatModelTargetHtml(target)} (appliquée au prochain message).`),
          { topicId: rt.route.topicId, replyToMessageId, rawHtml: true },
        );
        return;
      }

      const agentId = await this.resolveOrFindAgentId(rt, false);
      if (!agentId) {
        rt.pendingModelSwitch = target;
        await rt.client.sendMessage(
          rt.route.chatId,
          withNotice(`🤖 Modèle défini : ${formatModelTargetHtml(target)} (actif au prochain message).`),
          {
            topicId: rt.route.topicId,
            replyToMessageId,
            rawHtml: true,
          },
        );
        return;
      }

      const paseo = await this.getPaseo();
      const info = await paseo.agents
        .ref(agentId)
        .refresh()
        .catch(() => null);
      if (!info || info.agent.archivedAt) {
        rt.agentId = null;
        rt.agentVerifiedAt = 0;
        rt.pendingModelSwitch = target;
        await rt.client.sendMessage(
          rt.route.chatId,
          withNotice(`🤖 Modèle défini : ${formatModelTargetHtml(target)} (actif au prochain message).`),
          {
            topicId: rt.route.topicId,
            replyToMessageId,
            rawHtml: true,
          },
        );
        return;
      }

      const currentProvider = info.agent.runtimeInfo?.provider ?? info.agent.provider;
      const currentModel = info.agent.runtimeInfo?.model ?? info.agent.model ?? null;
      const currentThinking =
        info.agent.runtimeInfo?.thinkingOptionId ?? info.agent.effectiveThinkingOptionId ?? info.agent.thinkingOptionId ?? null;
      const currentMode = info.agent.currentModeId ?? null;

      if (target.provider === currentProvider) {
        const hadPending = Boolean(rt.pendingModelSwitch);
        try {
          const { changed, applied } = await this.applySameProviderModelTarget(agentId, target, {
            model: currentModel,
            thinkingOptionId: currentThinking,
            modeId: currentMode,
          });
          rt.pendingModelSwitch = null;
          const replyHtml = changed
            ? `🤖 Modèle actif : ${formatModelTargetHtml(applied)}.`
            : hadPending
              ? `🤖 Bascule annulée — toujours sur ${formatModelTargetHtml(applied)}.`
              : `🤖 Déjà sur ${formatModelTargetHtml(applied)}.`;
          await rt.client.sendMessage(rt.route.chatId, withNotice(replyHtml), {
            topicId: rt.route.topicId,
            replyToMessageId,
            rawHtml: true,
          });
          rt.lastError = null;
          return;
        } catch (switchError) {
          const errMsg = switchError instanceof Error ? switchError.message : String(switchError);
          if (this.fallbackBridge && target.requestedAlias) {
            this.fallbackBridge.markTargetUnavailable(target, errMsg);
            const retry = this.fallbackBridge.resolveAlias(target.requestedAlias);
            if (retry?.selected) {
              const nextTarget: PendingModelSwitchTarget = {
                provider: retry.selected.provider,
                ...(retry.selected.model ? { model: retry.selected.model } : {}),
                ...(retry.selected.modeId ? { modeId: retry.selected.modeId } : {}),
                ...(retry.selected.thinkingOptionId ? { thinkingOptionId: retry.selected.thinkingOptionId } : {}),
                requestedAlias: target.requestedAlias,
              };
              const notice = this.formatFallbackNoticeHtml(target.requestedAlias, retry.selected, errMsg);
              rt.pendingModelSwitch = nextTarget;
              await rt.client.sendMessage(
                rt.route.chatId,
                `${notice}\n🤖 Bascule prête vers ${formatModelTargetHtml(nextTarget)} (appliquée au prochain message).`,
                { topicId: rt.route.topicId, replyToMessageId, rawHtml: true },
              );
              rt.lastError = null;
              return;
            }
          }
          throw switchError;
        }
      }

      rt.pendingModelSwitch = target;
      await rt.client.sendMessage(
        rt.route.chatId,
        withNotice(`🤖 Bascule prête vers ${formatModelTargetHtml(target)} (appliquée au prochain message).`),
        { topicId: rt.route.topicId, replyToMessageId, rawHtml: true },
      );
      rt.lastError = null;
    } catch (error) {
      if (this.abortController.signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      rt.lastError = message;
      const userFacingError = isPrivate ? `⚠️ ${message}` : "⚠️ Impossible de changer de modèle.";
      await rt.client
        .sendMessage(rt.route.chatId, userFacingError, {
          topicId: rt.route.topicId,
          replyToMessageId,
        })
        .catch(() => {});
    }
  }

  private async handleTopicClosed(rt: RouteRuntime): Promise<void> {
    if (this.abortController.signal.aborted) return;
    try {
      if (rt.activeReply && !rt.activeReply.finished && this.getDaemonActions) {
        const daemon = await this.getDaemonActions().catch(() => null);
        await daemon?.cancelAgent(rt.activeReply.agentId).catch(() => {});
      }
      this.clearIdleCloseTimer(rt);
      this.cleanupActiveReply(rt, { clearPending: true });
      this.clearPendingReply(rt.route.id);
      rt.queuedPrompts.length = 0;
      rt.pendingModelSwitch = null;

      const agentId = await this.resolveOrFindAgentId(rt, false);
      if (agentId) {
        const paseo = await this.getPaseo();
        await paseo.agents.ref(agentId).archive();
      }
      rt.agentId = null;
      rt.agentVerifiedAt = 0;
      rt.lastUsage = null;
      rt.lastError = null;
    } catch (error) {
      if (this.abortController.signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      rt.lastError = message;
      console.error(`[telegram-bridge] failed to archive closed topic ${rt.route.id}:`, message);
    }
  }

  private async handleTopicRenamed(rt: RouteRuntime, newTopicName: string): Promise<void> {
    if (this.abortController.signal.aborted) return;
    rt.topicLabel = newTopicName;
    if (!this.getDaemonActions) return;
    try {
      const agentId = await this.resolveOrFindAgentId(rt, false);
      if (!agentId) return;
      const paseo = await this.getPaseo();
      const profiles = rt.route.profileId ? ((await paseo.config.get()).config.agentProfiles ?? []) : [];
      const resolved = resolveRouteAgentConfig(rt.route, profiles, newTopicName);
      const daemon = await this.getDaemonActions();
      if (daemon.updateAgent) {
        await daemon.updateAgent(agentId, { name: resolved.title });
      }
    } catch (error) {
      if (this.abortController.signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[telegram-bridge] failed to rename agent for topic ${rt.route.id}:`, message);
    }
  }

  private clearIdleCloseTimer(rt: RouteRuntime): void {
    if (rt.idleCloseTimer) {
      clearTimeout(rt.idleCloseTimer);
      rt.idleCloseTimer = null;
    }
  }

  private scheduleIdleClose(rt: RouteRuntime): void {
    this.clearIdleCloseTimer(rt);
    const minutes = rt.route.idleCloseMinutes;
    if (!minutes || minutes <= 0 || !rt.agentId || !this.getDaemonActions) return;
    const agentId = rt.agentId;
    rt.idleCloseTimer = setTimeout(() => {
      rt.idleCloseTimer = null;
      if (this.abortController.signal.aborted || rt.activeReply || rt.queuedPrompts.length > 0 || rt.agentId !== agentId) {
        return;
      }
      void this.getDaemonActions?.()
        .then((daemon) => daemon.closeItems?.({ agentIds: [agentId] }))
        .catch(() => {});
    }, minutes * 60_000);
  }

  private async resolveOrFindAgentId(
    rt: RouteRuntime,
    createIfMissing: boolean,
    options: { skipRefreshIfRecent?: boolean } = {},
  ): Promise<string | null> {
    const paseo = await this.getPaseo();
    if (rt.agentId) {
      if (options.skipRefreshIfRecent && Date.now() - rt.agentVerifiedAt < 60_000) {
        return rt.agentId;
      }
      const existing = await paseo.agents
        .ref(rt.agentId)
        .refresh()
        .catch(() => null);
      if (existing && !existing.agent.archivedAt) {
        rt.agentVerifiedAt = Date.now();
        return rt.agentId;
      }
      rt.agentId = null;
      rt.agentVerifiedAt = 0;
    }

    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < 5; pageIndex++) {
      const list = await paseo.agents.list({ scope: "active", page: { limit: 100, ...(cursor ? { cursor } : {}) } }).catch(() => null);
      if (!list) break;
      const found = list.entries.find(
        (entry) => !entry.agent.archivedAt && entry.agent.metadata?.[TELEGRAM_ROUTE_METADATA_KEY] === rt.route.id,
      );
      if (found) {
        rt.agentId = found.agent.id;
        rt.agentVerifiedAt = Date.now();
        if (rt.route.muteChime && found.agent.metadata?.[AGENT_CHIME_MUTE_METADATA_KEY] !== true) {
          await paseo.agents
            .ref(found.agent.id)
            .setMetadata({ [AGENT_CHIME_MUTE_METADATA_KEY]: true })
            .catch(() => {});
        }
        return rt.agentId;
      }
      cursor = list.pageInfo?.nextCursor ?? undefined;
      if (!cursor) break;
    }

    if (!createIfMissing) return null;

    const profiles = rt.route.profileId ? ((await paseo.config.get()).config.agentProfiles ?? []) : [];
    const modelOverride = rt.pendingModelSwitch;
    const resolved = resolveRouteAgentConfig(rt.route, profiles, rt.topicLabel, modelOverride);

    const workspace = await paseo.workspaces.open(rt.route.workspaceCwd);
    let handle: Awaited<ReturnType<typeof workspace.agents.create>>;
    try {
      handle = await workspace.agents.create({
        config: {
          provider: resolved.provider,
          ...(resolved.modeId ? { modeId: resolved.modeId } : {}),
          ...(resolved.thinkingOptionId ? { thinkingOptionId: resolved.thinkingOptionId } : {}),
          ...(resolved.systemPrompt ? { systemPrompt: resolved.systemPrompt } : {}),
        },
        title: resolved.title,
        metadata: {
          [TELEGRAM_ROUTE_METADATA_KEY]: rt.route.id,
          ...(rt.route.muteChime ? { [AGENT_CHIME_MUTE_METADATA_KEY]: true } : {}),
        },
      });
    } finally {
      if (modelOverride && rt.pendingModelSwitch === modelOverride) {
        rt.pendingModelSwitch = null;
      }
    }

    rt.agentId = handle.id;
    rt.agentVerifiedAt = Date.now();
    return handle.id;
  }

  private async startTurnAndStream(
    rt: RouteRuntime,
    agentId: string,
    prompt: string,
    replyToMessageId?: number,
    sendBehavior?: "steer" | "queue" | "interrupt",
    extras?: TurnSendExtras,
  ): Promise<void> {
    if (this.abortController.signal.aborted) return;
    const paseo = await this.getPaseo();
    const agent = paseo.agents.ref(agentId);

    // Handle a message arriving while a turn is already active on this route.
    if (rt.activeReply && !rt.activeReply.finished) {
      if (rt.pendingModelSwitch || rt.route.activeTurnBehavior === "queue") {
        rt.queuedPrompts.push({ prompt, replyToMessageId, ...(extras ? { extras } : {}) });
        return;
      }
      if (rt.route.activeTurnBehavior === "steer") {
        if (rt.activeReply.partialText.trim().length > 0) {
          this.sealCurrentSegment(rt, rt.activeReply);
        }
        rt.activeReply.steerCount += 1;
        await agent.send(prompt, { activeTurnBehavior: "steer", ...extras });
        this.persistPendingReply(rt, rt.activeReply);
        return;
      }
      // "interrupt": tear down the interrupted turn's reply tracking and stream the new turn cleanly.
      this.cleanupActiveReply(rt, { clearPending: true });
      sendBehavior = "interrupt";
    }

    if (this.abortController.signal.aborted) return;

    let providerSwitch: PendingModelSwitchTarget | null = null;
    if (rt.pendingModelSwitch) {
      const target = rt.pendingModelSwitch;
      const info = await agent.refresh().catch(() => null);
      const currentProvider = info?.agent.runtimeInfo?.provider ?? info?.agent.provider ?? null;
      const currentModel = info?.agent.runtimeInfo?.model ?? info?.agent.model ?? null;
      const currentThinking =
        info?.agent.runtimeInfo?.thinkingOptionId ?? info?.agent.effectiveThinkingOptionId ?? info?.agent.thinkingOptionId ?? null;
      const currentMode = info?.agent.currentModeId ?? null;

      if (currentProvider && target.provider === currentProvider) {
        try {
          await this.applySameProviderModelTarget(agentId, target, {
            model: currentModel,
            thinkingOptionId: currentThinking,
            modeId: currentMode,
          });
        } finally {
          if (rt.pendingModelSwitch === target) {
            rt.pendingModelSwitch = null;
          }
        }
      } else {
        providerSwitch = target;
      }
    }

    if (this.abortController.signal.aborted) return;

    const { replyState, ready } = this.attachTurnReply(rt, agent, agentId, { replyToMessageId });
    try {
      await ready;
      if (replyState.finished || this.abortController.signal.aborted) {
        this.cleanupActiveReply(rt);
        return;
      }
      if (providerSwitch) {
        if (!this.getDaemonActions) {
          throw new Error("Paseo daemon actions unavailable for provider switching");
        }
        const daemon = await this.getDaemonActions();
        if (!daemon.switchAgentProvider) {
          throw new Error("Paseo daemon client does not support switchAgentProvider");
        }
        const triedSwitchKeys = new Set<string>();
        let activeSwitch: PendingModelSwitchTarget = providerSwitch;
        try {
          while (true) {
            triedSwitchKeys.add(targetKey(activeSwitch.provider, activeSwitch.model ?? null));
            try {
              await daemon.switchAgentProvider(agentId, {
                provider: activeSwitch.provider,
                model: activeSwitch.model ?? null,
                ...(activeSwitch.modeId ? { modeId: activeSwitch.modeId } : {}),
                ...(activeSwitch.thinkingOptionId ? { thinkingOptionId: activeSwitch.thinkingOptionId } : {}),
                text: prompt,
                ...(extras?.images && extras.images.length > 0 ? { images: extras.images } : {}),
                ...(extras?.attachments && extras.attachments.length > 0 ? { attachments: extras.attachments } : {}),
              });
              break;
            } catch (switchErr) {
              const errMsg = switchErr instanceof Error ? switchErr.message : String(switchErr);
              if (!this.fallbackBridge || !activeSwitch.requestedAlias) throw switchErr;
              this.fallbackBridge.markTargetUnavailable(activeSwitch, errMsg);
              const nextRes = this.fallbackBridge.resolveAlias(activeSwitch.requestedAlias, triedSwitchKeys);
              if (!nextRes?.selected) throw switchErr;
              const nextTarget: PendingModelSwitchTarget = {
                provider: nextRes.selected.provider,
                ...(nextRes.selected.model ? { model: nextRes.selected.model } : {}),
                ...(nextRes.selected.modeId ? { modeId: nextRes.selected.modeId } : {}),
                ...(nextRes.selected.thinkingOptionId ? { thinkingOptionId: nextRes.selected.thinkingOptionId } : {}),
                requestedAlias: activeSwitch.requestedAlias,
              };
              const notice = this.formatFallbackNoticeHtml(activeSwitch.requestedAlias, nextRes.selected, errMsg);
              await rt.client
                .sendMessage(rt.route.chatId, notice, {
                  topicId: rt.route.topicId,
                  replyToMessageId,
                  rawHtml: true,
                })
                .catch(() => {});
              activeSwitch = nextTarget;
            }
          }
        } finally {
          if (rt.pendingModelSwitch === providerSwitch) {
            rt.pendingModelSwitch = null;
          }
        }
      } else {
        await agent.send(prompt, { activeTurnBehavior: sendBehavior ?? rt.route.activeTurnBehavior, ...extras });
      }
      this.persistPendingReply(rt, replyState);
    } catch (error) {
      if (providerSwitch && rt.pendingModelSwitch === providerSwitch) {
        rt.pendingModelSwitch = null;
      }
      this.cleanupActiveReply(rt, { clearPending: true });
      throw error;
    }
  }

  private attachTurnReply(
    rt: RouteRuntime,
    agent: ReturnType<PaseoApi["agents"]["ref"]>,
    agentId: string,
    options: {
      replyToMessageId?: number;
      draftMessageId?: number | null;
      steerCount?: number;
      deliveredCount?: number;
      lastDeliveredText?: string | null;
      startedAt?: number;
    } = {},
  ): { replyState: ActiveTurnReply; ready: Promise<void> } {
    this.cleanupActiveReply(rt);

    const typingTopicId = this.getChatActionTopicId(rt);
    const shouldKeepTyping = (state: ActiveTurnReply) =>
      !state.finished && (state.currentDraft.draftMessageId === null || state.partialText.length === 0 || state.activeTool !== null);

    const initialDelivered = Math.max(0, options.deliveredCount ?? 0);
    const replyState: ActiveTurnReply = {
      agentId,
      replyToMessageId: options.replyToMessageId,
      currentDraft: {
        draftMessageId: options.draftMessageId ?? null,
        sealed: false,
      },
      partialText: "",
      currentMessageId: null,
      sealedCount: initialDelivered,
      deliveredCount: initialDelivered,
      lastDeliveredText: options.lastDeliveredText ?? null,
      deliveryChain: Promise.resolve(),
      previewInFlight: false,
      activeTool: null,
      thinkingShown: false,
      steerCount: options.steerCount ?? 0,
      lastEditAt: 0,
      lastRenderedText: "",
      typingTimer: setInterval(() => {
        if (shouldKeepTyping(replyState)) {
          void rt.client.sendChatAction(rt.route.chatId, "typing", typingTopicId).catch(() => {});
        }
      }, 4000),
      thinkingTimer: null,
      flushTimer: null,
      schedulePreviewFlush: () => {},
      unsubscribeTimeline: () => {},
      startedAt: options.startedAt ?? (this.options.now?.() ?? new Date()).getTime(),
      finished: false,
    };
    void rt.client.sendChatAction(rt.route.chatId, "typing", typingTopicId).catch(() => {});
    rt.activeReply = replyState;

    const schedulePreviewFlush = () => {
      if (!rt.route.partialUpdates || replyState.finished) return;
      const elapsed = Date.now() - replyState.lastEditAt;
      const delay = Math.max(0, rt.route.editThrottleMs - elapsed);
      if (replyState.flushTimer) return;
      replyState.flushTimer = setTimeout(() => {
        replyState.flushTimer = null;
        void this.flushPreview(rt, replyState);
      }, delay);
    };
    replyState.schedulePreviewFlush = schedulePreviewFlush;

    const subscription = agent.timeline.subscribe((event) => {
      if (replyState.finished) return;
      const inner = event.event;

      if (inner.type === "timeline") {
        const hadTool = replyState.activeTool !== null;
        const shouldFlushNow = this.applyTimelineItem(rt, replyState, inner.item, () => {
          replyState.thinkingShown = true;
          schedulePreviewFlush();
        });
        if (!hadTool && replyState.activeTool !== null && !replyState.finished) {
          void rt.client.sendChatAction(rt.route.chatId, "typing", typingTopicId).catch(() => {});
        }
        if (shouldFlushNow) {
          schedulePreviewFlush();
        }
        return;
      }

      if (inner.type === "turn_completed") {
        if ("usage" in inner && inner.usage) {
          rt.lastUsage = inner.usage as AgentUsage;
        }
        void this.finalizeReply(rt, replyState, null);
        return;
      }

      if (inner.type === "turn_failed") {
        void this.finalizeReply(rt, replyState, `⚠️ ${inner.error}`);
        return;
      }

      if (inner.type === "turn_canceled") {
        void this.finalizeReply(rt, replyState, null);
      }
    });

    replyState.unsubscribeTimeline = subscription;
    return { replyState, ready: subscription.ready };
  }

  private enqueueDelivery(state: ActiveTurnReply, task: () => Promise<void>): Promise<void> {
    const next = state.deliveryChain.then(task, task);
    state.deliveryChain = next.catch(() => {});
    return next;
  }

  /**
   * Freezes the current assistant segment and queues its final HTML/rich delivery immediately
   * when a turn-internal boundary occurs (tool call, reasoning, steer, or new `messageId`),
   * resetting live draft state so the next assistant text lands in a fresh Telegram bubble.
   */
  private sealCurrentSegment(rt: RouteRuntime, state: ActiveTurnReply): void {
    const text = state.partialText.trim();
    if (text.length === 0 || state.finished) return;

    if (state.flushTimer) {
      clearTimeout(state.flushTimer);
      state.flushTimer = null;
    }

    const draft = state.currentDraft;
    draft.sealed = true;
    const isFirstBubble = state.sealedCount === 0;
    const replyToMessageId = isFirstBubble ? state.replyToMessageId : undefined;
    state.sealedCount += 1;

    // Immediately isolate state for the next bubble before any async Telegram call resolves.
    state.partialText = "";
    state.currentMessageId = null;
    state.currentDraft = { draftMessageId: null, sealed: false };
    state.lastRenderedText = "";
    state.thinkingShown = false;

    void this.enqueueDelivery(state, async () => {
      try {
        await deliverTelegramReply({
          client: rt.client,
          chatId: rt.route.chatId,
          text,
          topicId: rt.route.topicId,
          replyToMessageId,
          draftMessageId: draft.draftMessageId,
          allowRich: true,
          workspaceCwd: rt.route.workspaceCwd,
        });
        state.deliveredCount += 1;
        state.lastDeliveredText = text;
        if (!state.finished) {
          this.persistPendingReply(rt, state);
        }
      } catch (error) {
        if (this.abortController.signal.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        console.error("[telegram-bridge] intermediate bubble delivery failed:", message);
      }
    });
  }

  private persistPendingReply(rt: RouteRuntime, state: ActiveTurnReply): void {
    if (!this.pendingStore || state.finished) return;
    const entry: PendingTurnReply = {
      routeId: rt.parentRouteId,
      effectiveRouteId: rt.route.id,
      agentId: state.agentId,
      chatId: rt.route.chatId,
      ...(rt.route.topicId !== undefined ? { topicId: rt.route.topicId } : {}),
      isForum: rt.isForum,
      topicLabel: rt.topicLabel,
      ...(state.replyToMessageId !== undefined ? { replyToMessageId: state.replyToMessageId } : {}),
      draftMessageId: state.currentDraft.draftMessageId,
      steerCount: state.steerCount,
      ...(state.deliveredCount > 0 ? { deliveredCount: state.deliveredCount } : {}),
      ...(state.lastDeliveredText ? { lastDeliveredText: state.lastDeliveredText } : {}),
      startedAt: state.startedAt,
    };
    void this.pendingStore.upsert(entry);
  }

  private clearPendingReply(effectiveRouteId: string): void {
    if (!this.pendingStore) return;
    void this.pendingStore.remove(effectiveRouteId);
  }

  private async schedulePendingRecovery(signal: AbortSignal): Promise<void> {
    if (!this.pendingStore) return;
    const nowMs = (this.options.now?.() ?? new Date()).getTime();
    const pending = await this.pendingStore.load(nowMs);
    if (pending.length === 0 || signal.aborted) return;

    for (const entry of pending) {
      const parentRt = this.runtimes.get(entry.routeId);
      if (!parentRt || !parentRt.token) {
        this.clearPendingReply(entry.effectiveRouteId);
        continue;
      }

      let rt: RouteRuntime = parentRt;
      if (entry.effectiveRouteId !== entry.routeId) {
        const effectiveRoute = resolveEffectiveRouteForTopicId(parentRt.route, entry.topicId, entry.topicLabel);
        if (!effectiveRoute) {
          this.clearPendingReply(entry.effectiveRouteId);
          continue;
        }
        rt = this.getOrCreateTopicRuntime(parentRt, effectiveRoute, entry.isForum, entry.topicLabel);
      }

      const task: Promise<void> = this.runSerial(rt, () => this.recoverPendingReply(rt, entry, signal))
        .catch((error) => {
          if (signal.aborted) return;
          const message = error instanceof Error ? error.message : String(error);
          rt.lastError = `Pending reply recovery failed: ${message}`;
          console.error(`[telegram-bridge] pending reply recovery failed for ${entry.agentId}:`, message);
        })
        .finally(() => {
          this.recoveryTasks.delete(task);
        });
      this.recoveryTasks.add(task);
    }
  }

  private async recoverPendingReply(rt: RouteRuntime, entry: PendingTurnReply, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const paseo = await this.getPaseo();
    if (signal.aborted) return;

    const agentRef = paseo.agents.ref(entry.agentId);
    let snapshot: NonNullable<Awaited<ReturnType<typeof agentRef.refresh>>>["agent"] | null = null;
    try {
      const refreshed = await agentRef.refresh();
      snapshot = refreshed?.agent ?? null;
    } catch (error) {
      if (signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      if (/not found|unknown agent|archived/i.test(message)) {
        this.clearPendingReply(entry.effectiveRouteId);
        return;
      }
      throw error;
    }

    if (signal.aborted) return;
    if (!snapshot || snapshot.archivedAt) {
      this.clearPendingReply(entry.effectiveRouteId);
      return;
    }

    rt.agentId = entry.agentId;
    rt.agentVerifiedAt = Date.now();

    if (snapshot.status === "running" || snapshot.status === "initializing") {
      const { replyState, ready } = this.attachTurnReply(rt, agentRef, entry.agentId, {
        replyToMessageId: entry.replyToMessageId,
        draftMessageId: entry.draftMessageId,
        steerCount: entry.steerCount,
        deliveredCount: entry.deliveredCount,
        lastDeliveredText: entry.lastDeliveredText,
        startedAt: entry.startedAt,
      });
      try {
        await ready;
      } catch (error) {
        this.cleanupActiveReply(rt);
        throw error;
      }
      if (signal.aborted) {
        this.cleanupActiveReply(rt);
        return;
      }
      if (replyState.finished) return;

      // Close the race window where the turn finished while the timeline subscription was attaching.
      const after = await agentRef.refresh().catch(() => null);
      if (
        !replyState.finished &&
        !signal.aborted &&
        after?.agent &&
        after.agent.status !== "running" &&
        after.agent.status !== "initializing"
      ) {
        await this.finalizeReply(
          rt,
          replyState,
          null,
          after.agent.status === "error" ? "⚠️ L’agent a rencontré une erreur pendant le traitement." : undefined,
        );
      }
      return;
    }

    // Turn already ended while the bridge was offline: refetch the authoritative replies and deliver the undelivered tail.
    const tl = await agentRef.timeline.refetch({ limit: TIMELINE_REFETCH_LIMIT });
    if (signal.aborted) return;
    const extracted = extractLatestTurnReplies(
      tl.entries.map((itemEntry) => itemEntry.item),
      entry.steerCount,
    );
    const deliveredCount = entry.deliveredCount ?? 0;
    const remaining = selectUndeliveredReplies(extracted, {
      deliveredCount,
      lastDeliveredText: entry.lastDeliveredText ?? null,
    });
    const fallbackError =
      remaining.length === 0 && deliveredCount === 0 && snapshot.status === "error"
        ? "⚠️ L’agent a rencontré une erreur pendant le traitement."
        : null;
    try {
      if (remaining.length > 0) {
        for (let i = 0; i < remaining.length; i++) {
          const isFirstBubble = deliveredCount === 0 && i === 0;
          await deliverTelegramReply({
            client: rt.client,
            chatId: rt.route.chatId,
            text: remaining[i],
            topicId: rt.route.topicId,
            replyToMessageId: isFirstBubble ? entry.replyToMessageId : undefined,
            draftMessageId: i === 0 ? entry.draftMessageId : null,
            allowRich: true,
            workspaceCwd: rt.route.workspaceCwd,
          });
        }
      } else if (fallbackError) {
        await deliverTelegramReply({
          client: rt.client,
          chatId: rt.route.chatId,
          text: fallbackError,
          topicId: rt.route.topicId,
          replyToMessageId: entry.replyToMessageId,
          draftMessageId: entry.draftMessageId,
          allowRich: false,
          workspaceCwd: rt.route.workspaceCwd,
        });
      } else if (entry.draftMessageId !== null) {
        await rt.client.deleteMessage(rt.route.chatId, entry.draftMessageId).catch(() => {});
      }
      this.clearPendingReply(entry.effectiveRouteId);
    } catch (error) {
      if (signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      rt.lastError = message;
      console.error("[telegram-bridge] recovered reply delivery failed:", message);
      this.clearPendingReply(entry.effectiveRouteId);
      return;
    }
    this.scheduleIdleClose(rt);
  }

  private applyTimelineItem(rt: RouteRuntime, state: ActiveTurnReply, item: AgentTimelineItem, onLongThinking: () => void): boolean {
    if (item.type === "assistant_message") {
      if (state.thinkingTimer) {
        clearTimeout(state.thinkingTimer);
        state.thinkingTimer = null;
      }
      const nextId = normalizeAssistantMessageId(item);
      const hasContent = state.partialText.trim().length > 0;
      if (hasContent && state.currentMessageId !== null && nextId !== null && nextId !== state.currentMessageId) {
        this.sealCurrentSegment(rt, state);
      }
      state.thinkingShown = false;
      state.partialText = state.partialText.length === 0 ? item.text : `${state.partialText}${item.text}`;
      if (state.currentMessageId === null && nextId !== null) {
        state.currentMessageId = nextId;
      }
      state.activeTool = null;
      return state.partialText.trim().length > 0;
    }
    if (item.type === "tool_call") {
      if (state.thinkingTimer) {
        clearTimeout(state.thinkingTimer);
        state.thinkingTimer = null;
      }
      state.thinkingShown = false;
      if (state.partialText.trim().length > 0) {
        this.sealCurrentSegment(rt, state);
      }
      if (item.status === "running") {
        state.activeTool = item.name;
        return state.sealedCount === 0;
      }
      state.activeTool = null;
      return false;
    }
    if (item.type === "user_message") {
      if (state.partialText.trim().length > 0) {
        this.sealCurrentSegment(rt, state);
      }
      return false;
    }
    if (item.type === "reasoning") {
      if (state.partialText.trim().length > 0) {
        this.sealCurrentSegment(rt, state);
        return false;
      }
      if (state.sealedCount === 0 && !state.activeTool && !state.thinkingShown && !state.thinkingTimer) {
        // Only show the thinking indicator before the first bubble if reasoning runs for >2s.
        state.thinkingTimer = setTimeout(() => {
          state.thinkingTimer = null;
          if (!state.finished && state.sealedCount === 0 && state.partialText.trim().length === 0 && !state.activeTool) {
            onLongThinking();
          }
        }, 2000);
      }
      return false;
    }
    return false;
  }

  private async flushPreview(rt: RouteRuntime, state: ActiveTurnReply): Promise<void> {
    if (state.finished || state.previewInFlight) return;
    const draft = state.currentDraft;
    if (draft.sealed) return;
    const sealedBeforeThis = state.sealedCount;

    state.previewInFlight = true;
    await this.enqueueDelivery(state, async () => {
      try {
        if (state.finished || draft.sealed || state.currentDraft !== draft) return;
        const previewText = state.partialText.trimStart();
        // After at least one real bubble is already sent, keep typing silently instead of
        // spawning a tool/thinking status-only bubble that triggers extra push notifications.
        if (sealedBeforeThis > 0 && previewText.length === 0) return;

        const preview = formatProgressPreview({
          partialText: previewText,
          activeTool: sealedBeforeThis === 0 ? state.activeTool : null,
          thinking: sealedBeforeThis === 0 && state.thinkingShown,
        });
        if (!preview || preview === state.lastRenderedText) return;

        state.lastEditAt = Date.now();
        state.lastRenderedText = preview;

        if (draft.draftMessageId === null) {
          const sent = await rt.client.sendMessage(rt.route.chatId, preview, {
            topicId: rt.route.topicId,
            replyToMessageId: sealedBeforeThis === 0 ? state.replyToMessageId : undefined,
            html: false,
          });
          draft.draftMessageId = sent.message_id;
          if (!state.finished && state.currentDraft === draft && !draft.sealed) {
            this.persistPendingReply(rt, state);
          }
          if (!state.finished && (previewText.length === 0 || state.activeTool !== null)) {
            void rt.client.sendChatAction(rt.route.chatId, "typing", this.getChatActionTopicId(rt)).catch(() => {});
          }
        } else {
          await rt.client.editMessageText(rt.route.chatId, draft.draftMessageId, preview, { html: false });
        }
      } catch (error) {
        if (error instanceof TelegramApiError && error.retryAfterSeconds) {
          // Honor Telegram 429 retry_after so we stop hammering edits until the window clears.
          state.lastEditAt = Date.now() + error.retryAfterSeconds * 1000;
        }
        // Best-effort partial preview; final message will still be delivered cleanly.
      } finally {
        state.previewInFlight = false;
        if (!state.finished && !draft.sealed && state.currentDraft === draft) {
          const latestPreviewText = state.partialText.trimStart();
          const latestPreview =
            sealedBeforeThis > 0 && latestPreviewText.length === 0
              ? null
              : formatProgressPreview({
                  partialText: latestPreviewText,
                  activeTool: sealedBeforeThis === 0 ? state.activeTool : null,
                  thinking: sealedBeforeThis === 0 && state.thinkingShown,
                });
          if (latestPreview && latestPreview !== state.lastRenderedText) {
            state.schedulePreviewFlush();
          }
        }
      }
    });
  }

  private async finalizeReply(
    rt: RouteRuntime,
    state: ActiveTurnReply,
    errorText: string | null,
    fallbackErrorText?: string,
  ): Promise<void> {
    if (state.finished) return;
    state.finished = true;
    clearInterval(state.typingTimer);
    if (state.thinkingTimer) {
      clearTimeout(state.thinkingTimer);
      state.thinkingTimer = null;
    }
    if (state.flushTimer) {
      clearTimeout(state.flushTimer);
      state.flushTimer = null;
    }
    state.unsubscribeTimeline();
    if (rt.activeReply === state) {
      rt.activeReply = null;
    }

    // Wait for all sealed intermediate bubbles and any in-flight preview so bubble order is
    // strictly preserved and we edit the existing draft instead of sending a duplicate bubble.
    await state.deliveryChain.catch(() => {});

    let extracted: string[] = [];
    if (!errorText) {
      try {
        const paseo = await this.getPaseo();
        const tl = await paseo.agents.ref(state.agentId).timeline.refetch({ limit: TIMELINE_REFETCH_LIMIT });
        extracted = extractLatestTurnReplies(
          tl.entries.map((entry) => entry.item),
          state.steerCount,
        );
      } catch {
        // Fall back to accumulated streaming text if refetch fails.
      }
    }

    const remainingSegments = errorText
      ? []
      : selectUndeliveredReplies(extracted, {
          deliveredCount: state.deliveredCount,
          lastDeliveredText: state.lastDeliveredText,
          fallbackPartialText: state.partialText,
        });

    try {
      if (errorText) {
        await deliverTelegramReply({
          client: rt.client,
          chatId: rt.route.chatId,
          text: errorText,
          topicId: rt.route.topicId,
          replyToMessageId: state.deliveredCount === 0 ? state.replyToMessageId : undefined,
          draftMessageId: state.currentDraft.draftMessageId,
          allowRich: false,
          workspaceCwd: rt.route.workspaceCwd,
        });
      } else if (remainingSegments.length > 0) {
        for (let i = 0; i < remainingSegments.length; i++) {
          const isFirstBubble = state.deliveredCount === 0 && i === 0;
          await deliverTelegramReply({
            client: rt.client,
            chatId: rt.route.chatId,
            text: remainingSegments[i],
            topicId: rt.route.topicId,
            replyToMessageId: isFirstBubble ? state.replyToMessageId : undefined,
            draftMessageId: i === 0 ? state.currentDraft.draftMessageId : null,
            allowRich: true,
            workspaceCwd: rt.route.workspaceCwd,
          });
          state.deliveredCount += 1;
          state.lastDeliveredText = remainingSegments[i];
        }
      } else if (fallbackErrorText && state.deliveredCount === 0) {
        await deliverTelegramReply({
          client: rt.client,
          chatId: rt.route.chatId,
          text: fallbackErrorText,
          topicId: rt.route.topicId,
          replyToMessageId: state.replyToMessageId,
          draftMessageId: state.currentDraft.draftMessageId,
          allowRich: false,
          workspaceCwd: rt.route.workspaceCwd,
        });
      } else if (state.currentDraft.draftMessageId !== null) {
        // Remove any leftover status-only preview (e.g. canceled or empty turn) instead of leaving it stranded.
        await rt.client.deleteMessage(rt.route.chatId, state.currentDraft.draftMessageId).catch(() => {});
      }
      this.clearPendingReply(rt.route.id);
    } catch (error) {
      if (this.abortController.signal.aborted) {
        // Shutting down mid-delivery: preserve the pending entry so the next startup delivers it.
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      rt.lastError = message;
      console.error("[telegram-bridge] reply delivery failed:", message);
      this.clearPendingReply(rt.route.id);
      return;
    }

    // Drain any prompt queued while this turn was running, or schedule idle hibernation.
    if (!this.abortController.signal.aborted && rt.queuedPrompts.length > 0) {
      const next = rt.queuedPrompts.shift();
      if (next) {
        void this.startTurnAndStream(rt, state.agentId, next.prompt, next.replyToMessageId, undefined, next.extras).catch((error) => {
          rt.lastError = error instanceof Error ? error.message : String(error);
        });
        return;
      }
    }
    this.scheduleIdleClose(rt);
  }

  private async buildStatusHtml(rt: RouteRuntime): Promise<string> {
    const paseo = await this.getPaseo();
    let agent: NonNullable<Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["refresh"]>>>["agent"] | null = null;
    let agentId: string | null = rt.agentId;

    if (agentId) {
      const existing = await paseo.agents
        .ref(agentId)
        .refresh()
        .catch(() => null);
      if (existing && !existing.agent.archivedAt) {
        agent = existing.agent;
        rt.agentVerifiedAt = Date.now();
      } else {
        rt.agentId = null;
        rt.agentVerifiedAt = 0;
        agentId = null;
      }
    }
    if (!agentId) {
      agentId = await this.resolveOrFindAgentId(rt, false);
      if (agentId) {
        const info = await paseo.agents
          .ref(agentId)
          .refresh()
          .catch(() => null);
        agent = info?.agent ?? null;
      }
    }

    const pending = rt.pendingModelSwitch;
    const provider =
      agent?.runtimeInfo?.provider ??
      agent?.provider ??
      pending?.provider ??
      rt.route.provider?.split("/")[0] ??
      rt.route.profileId ??
      "paseo";
    const model =
      agent?.runtimeInfo?.model ??
      agent?.model ??
      (agent
        ? null
        : pending
          ? (pending.model ?? null)
          : rt.route.provider?.includes("/")
            ? rt.route.provider.split("/").slice(1).join("/")
            : null);
    const thinking =
      agent?.runtimeInfo?.thinkingOptionId ??
      agent?.effectiveThinkingOptionId ??
      agent?.thinkingOptionId ??
      (agent ? null : pending ? (pending.thinkingOptionId ?? null) : (rt.route.thinkingOptionId ?? null));
    const airialRule =
      typeof agent?.metadata?.["agent-airial.rule"] === "string"
        ? agent.metadata["agent-airial.rule"]
        : typeof agent?.metadata?.["agent-sandbox.rule"] === "string"
          ? agent.metadata["agent-sandbox.rule"]
          : null;

    let contextUsedTokens: number | null = rt.lastUsage?.contextWindowUsedTokens ?? rt.lastUsage?.inputTokens ?? null;
    let contextMaxTokens: number | null = rt.lastUsage?.contextWindowMaxTokens ?? null;

    // Fetch timeline fallback, model catalog (if needed), and provider usage in parallel.
    const needTimeline = Boolean(agentId && contextUsedTokens === null);
    const needCatalog = Boolean(contextMaxTokens === null && model);
    const [tl, catalog, usageResult] = await Promise.all([
      needTimeline && agentId
        ? paseo.agents
            .ref(agentId)
            .timeline.refetch({ direction: "tail", limit: 20 })
            .catch(() => null)
        : Promise.resolve(null),
      needCatalog ? paseo.providers.listModels(provider).catch(() => null) : Promise.resolve(null),
      paseo.providers.listUsage().catch(() => null),
    ]);

    if (tl) {
      for (let i = tl.entries.length - 1; i >= 0; i--) {
        const item = tl.entries[i].item as Record<string, unknown>;
        if (item.type === "plugin" && item.kind === "token-rate" && item.data && typeof item.data === "object") {
          const data = item.data as Record<string, unknown>;
          if (typeof data.inputTokens === "number" && data.inputTokens > 0) {
            contextUsedTokens = data.inputTokens;
            break;
          }
        }
      }
    }

    if (contextUsedTokens !== null && contextMaxTokens === null && model) {
      const entry = catalog?.models?.find((m) => m.id === model);
      if (entry && typeof entry.contextWindowMaxTokens === "number" && entry.contextWindowMaxTokens > 0) {
        contextMaxTokens = entry.contextWindowMaxTokens;
      } else {
        contextMaxTokens = inferContextWindowMaxTokens(model);
      }
    }

    // Gather 5h + weekly consumed quota windows for the active provider/model.
    let quotas: StatusQuotaWindow[] = [];
    const providerReports = (usageResult as { providers?: unknown[] } | null)?.providers ?? [];
    for (const rawReport of providerReports) {
      if (!rawReport || typeof rawReport !== "object") continue;
      const report = rawReport as { providerId?: string; windows?: RawProviderQuotaWindow[] };
      if (report.providerId !== provider || !Array.isArray(report.windows)) continue;
      quotas = selectQuotaWindows(report.windows, provider, model);
      break;
    }

    return formatStatusMessage({
      title: agent?.title ?? rt.route.agentTitle ?? rt.route.id,
      status: agent?.status ?? null,
      provider,
      model,
      thinking,
      pendingModelSwitch: agent ? pending : null,
      cwd: agent?.cwd ?? rt.route.workspaceCwd,
      homeDir: homedir(),
      airialRule,
      contextUsedTokens,
      contextMaxTokens,
      pendingPermissions: Array.isArray(agent?.pendingPermissions) ? agent.pendingPermissions.length : 0,
      quotas,
    });
  }

  private cleanupActiveReply(rt: RouteRuntime, options: { clearPending?: boolean } = {}): void {
    const active = rt.activeReply;
    if (!active) return;
    active.finished = true;
    clearInterval(active.typingTimer);
    if (active.thinkingTimer) clearTimeout(active.thinkingTimer);
    if (active.flushTimer) clearTimeout(active.flushTimer);
    active.unsubscribeTimeline();
    rt.activeReply = null;
    if (options.clearPending) {
      this.clearPendingReply(rt.route.id);
    }
  }
}
