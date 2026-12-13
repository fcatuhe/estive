import {
  type ResolvedTelegramModelShortcut,
  type ResolvedTelegramModelTarget,
  type ResolvedTelegramRoute,
  type TelegramRoute,
  resolveTelegramRoute,
} from "../../shared/telegram-bridge/settings.ts";
import {
  BARE_FILE_URL_RE,
  MD_IMAGE_RE,
  MD_LINK_RE,
  formatFileLinkLabel,
  hrefToLocalPath,
  isSupportedLinkUrl,
  mediaTargetLabel,
  parseMediaDirective,
  splitBareFileReferences,
  stripAngleBrackets,
} from "./links.ts";

export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

export interface TelegramChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
  title?: string;
  username?: string;
  is_forum?: boolean;
}

export interface TelegramAudioAttachment {
  file_id: string;
  duration?: number;
  mime_type?: string;
  file_name?: string;
}

export interface TelegramPhotoSize {
  file_id: string;
  file_unique_id?: string;
  width: number;
  height: number;
  file_size?: number;
}

export interface TelegramDocument {
  file_id: string;
  file_unique_id?: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramVideo extends TelegramDocument {
  duration?: number;
  width?: number;
  height?: number;
}

export interface TelegramSticker {
  file_id: string;
  file_unique_id?: string;
  emoji?: string;
  is_animated?: boolean;
  is_video?: boolean;
  file_size?: number;
}

export interface TelegramMessage {
  message_id: number;
  message_thread_id?: number;
  is_topic_message?: boolean;
  from?: TelegramUser;
  chat: TelegramChat;
  date: number;
  text?: string;
  caption?: string;
  voice?: TelegramAudioAttachment;
  audio?: TelegramAudioAttachment;
  video_note?: TelegramAudioAttachment;
  photo?: TelegramPhotoSize[];
  document?: TelegramDocument;
  video?: TelegramVideo;
  animation?: TelegramDocument;
  sticker?: TelegramSticker;
  media_group_id?: string;
  forum_topic_created?: { name?: string };
  forum_topic_edited?: { name?: string };
  forum_topic_closed?: Record<string, never>;
  forum_topic_reopened?: Record<string, never>;
  general_forum_topic_hidden?: Record<string, never>;
  general_forum_topic_unhidden?: Record<string, never>;
  reply_to_message?: TelegramMessage;
}

export type InboundMediaKind = "photo" | "document" | "video" | "animation" | "sticker";

/** A downloadable inbound Telegram attachment (photo, document, video, animation, static sticker). */
export interface InboundMediaRef {
  kind: InboundMediaKind;
  fileId: string;
  fileUniqueId?: string;
  fileName?: string;
  mimeType?: string;
  fileSize?: number;
  /** True when the attachment is a raster image a vision model can ingest inline. */
  isImage: boolean;
}

/** MIME types Paseo providers accept as inline `images` blocks. */
export const INLINE_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

export function isInlineImageMimeType(mimeType?: string | null): boolean {
  return Boolean(mimeType && INLINE_IMAGE_MIME_TYPES.has(mimeType.toLowerCase()));
}

/** Picks the highest-resolution entry of a Telegram `photo` size array. */
export function pickLargestPhoto(sizes: readonly TelegramPhotoSize[] | undefined): TelegramPhotoSize | null {
  if (!sizes || sizes.length === 0) return null;
  let best: TelegramPhotoSize | null = null;
  for (const size of sizes) {
    if (!size?.file_id) continue;
    if (!best) {
      best = size;
      continue;
    }
    const area = (size.width ?? 0) * (size.height ?? 0);
    const bestArea = (best.width ?? 0) * (best.height ?? 0);
    if (area > bestArea || (area === bestArea && (size.file_size ?? 0) > (best.file_size ?? 0))) {
      best = size;
    }
  }
  return best;
}

/**
 * Extracts the single downloadable media attachment carried by a Telegram message, if any.
 * Voice/audio/video notes are handled by speech transcription and are not returned here.
 * Animated (TGS) and video (WebM) stickers are ignored: only static WebP stickers are images.
 */
export function extractInboundMedia(msg: TelegramMessage | undefined): InboundMediaRef | null {
  if (!msg) return null;
  const photo = pickLargestPhoto(msg.photo);
  if (photo) {
    return {
      kind: "photo",
      fileId: photo.file_id,
      fileUniqueId: photo.file_unique_id,
      mimeType: "image/jpeg",
      fileSize: photo.file_size,
      isImage: true,
    };
  }
  // Telegram sends GIFs as `animation` plus a mirrored `document`; prefer the animation metadata.
  if (msg.animation?.file_id) {
    const anim = msg.animation;
    return {
      kind: "animation",
      fileId: anim.file_id,
      fileUniqueId: anim.file_unique_id,
      fileName: anim.file_name,
      mimeType: anim.mime_type,
      fileSize: anim.file_size,
      isImage: isInlineImageMimeType(anim.mime_type),
    };
  }
  if (msg.document?.file_id) {
    const doc = msg.document;
    return {
      kind: "document",
      fileId: doc.file_id,
      fileUniqueId: doc.file_unique_id,
      fileName: doc.file_name,
      mimeType: doc.mime_type,
      fileSize: doc.file_size,
      isImage: isInlineImageMimeType(doc.mime_type),
    };
  }
  if (msg.video?.file_id) {
    const video = msg.video;
    return {
      kind: "video",
      fileId: video.file_id,
      fileUniqueId: video.file_unique_id,
      fileName: video.file_name,
      mimeType: video.mime_type ?? "video/mp4",
      fileSize: video.file_size,
      isImage: false,
    };
  }
  if (msg.sticker?.file_id && !msg.sticker.is_animated && !msg.sticker.is_video) {
    const sticker = msg.sticker;
    return {
      kind: "sticker",
      fileId: sticker.file_id,
      fileUniqueId: sticker.file_unique_id,
      mimeType: "image/webp",
      fileSize: sticker.file_size,
      isImage: true,
    };
  }
  return null;
}

export function hasInboundMedia(msg: TelegramMessage | undefined): boolean {
  return extractInboundMedia(msg) !== null;
}

/** Short placeholder used for non-triggering group context lines (never downloads anything). */
export function describeInboundMediaShort(ref: InboundMediaRef): string {
  switch (ref.kind) {
    case "photo":
      return "[Photo]";
    case "sticker":
      return "[Sticker]";
    case "video":
      return ref.fileName ? `[Vidéo : ${ref.fileName}]` : "[Vidéo]";
    case "animation":
      return "[GIF]";
    default:
      return ref.fileName ? `[Fichier : ${ref.fileName}]` : "[Fichier]";
  }
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function stripHtmlTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * Lightweight, safe Markdown-to-Telegram-HTML converter.
 * Always produces well-balanced HTML suitable for `parse_mode: "HTML"`.
 *
 * `file://`, relative, and unsupported-scheme links (which Telegram rejects in `<a href>`) collapse
 * into clean `<code>label:10-20</code>` labels, images render as their alt text / basename, `MEDIA:`
 * directives render as `📎 <code>file</code>`, and bare TLD-colliding filenames (`MEMORY.md`,
 * `bridge.ts`) are wrapped in `<code>` so Telegram does not auto-linkify them.
 */
export function markdownToTelegramHtml(input: string): string {
  const codeBlocks: string[] = [];
  let text = input.replace(/```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g, (_m, lang: string, code: string) => {
    const idx = codeBlocks.length;
    const cls = lang ? ` class="language-${escapeHtml(lang)}"` : "";
    codeBlocks.push(`<pre><code${cls}>${escapeHtml(code.replace(/\n$/, ""))}</code></pre>`);
    return `\u0000CODEBLOCK_${idx}\u0000`;
  });

  const stash: string[] = [];
  const stashHtml = (html: string): string => {
    const idx = stash.length;
    stash.push(html);
    return `\u0000STASH_${idx}\u0000`;
  };

  // Explicit `MEDIA: <path>` directive lines.
  text = text.replace(/^[ \t]*MEDIA:[^\n]*$/gm, (line) => {
    const target = parseMediaDirective(line);
    return target ? `📎 ${stashHtml(`<code>${escapeHtml(mediaTargetLabel(target))}</code>`)}` : line;
  });

  const inlineCodes: string[] = [];
  const inlineCodeRaw: string[] = [];
  text = text.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const idx = inlineCodes.length;
    inlineCodes.push(`<code>${escapeHtml(code)}</code>`);
    inlineCodeRaw.push(code);
    return `\u0000INLINECODE_${idx}\u0000`;
  });
  const toRawLabel = (label: string): string =>
    label
      .replace(/\u0000INLINECODE_(\d+)\u0000/g, (_m, idx: string) => inlineCodeRaw[Number(idx)] ?? "")
      .replace(/\*\*|__|~~/g, "")
      .trim();

  // Images: ![alt](src) — media are delivered separately; keep a clean label in the text.
  text = text.replace(MD_IMAGE_RE, (_m, alt: string, rawSrc: string) => {
    const src = stripAngleBrackets(rawSrc);
    const label = toRawLabel(alt) || mediaTargetLabel(src);
    if (/^https?:\/\//i.test(src)) return stashHtml(`<a href="${escapeHtmlAttr(src)}">${escapeHtml(label)}</a>`);
    return stashHtml(`<code>${escapeHtml(label)}</code>`);
  });

  // Links: [label](https://...) stay links; file:// / relative / unsupported schemes collapse to <code>.
  text = text.replace(MD_LINK_RE, (_m, label: string, rawHref: string) => {
    const href = stripAngleBrackets(rawHref);
    if (isSupportedLinkUrl(href)) {
      return `${stashHtml(`<a href="${escapeHtmlAttr(href)}">`)}${label}${stashHtml("</a>")}`;
    }
    const clean = formatFileLinkLabel(toRawLabel(label) || mediaTargetLabel(href), href);
    return stashHtml(`<code>${escapeHtml(clean)}</code>`);
  });

  // Bare file:// URLs in prose.
  text = text.replace(BARE_FILE_URL_RE, (_m, lead: string, url: string) => {
    const local = hrefToLocalPath(url);
    return local ? `${lead}${stashHtml(`<code>${escapeHtml(formatFileLinkLabel(local, url))}</code>`)}` : `${lead}${url}`;
  });

  text = escapeHtml(text);

  // Bold: **text**
  text = text.replace(/\*\*([^\n*]+?)\*\*/g, "<b>$1</b>");
  // Italic: *text* (avoid list bullets at start of line)
  text = text.replace(/(^|[^*\w])\*([^\n*]+?)\*(?!\*)/g, "$1<i>$2</i>");
  // Headings: # Title -> bold
  text = text.replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>");

  text = text.replace(/\u0000STASH_(\d+)\u0000/g, (_m, idx: string) => stash[Number(idx)] ?? "");
  text = text.replace(/\u0000INLINECODE_(\d+)\u0000/g, (_m, idx: string) => inlineCodes[Number(idx)] ?? "");
  text = text.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_m, idx: string) => codeBlocks[Number(idx)] ?? "");

  return wrapFileReferencesInHtml(text);
}

function escapeHtmlAttr(value: string): string {
  return escapeHtml(value).replace(/"/g, "&quot;");
}

/**
 * Safe HTML post-pass (inspired by OpenClaw's `wrapFileReferencesInHtml`): wraps bare file references
 * with TLD-colliding extensions in `<code>` inside text nodes only, skipping content already inside
 * `<code>`, `<pre>`, or `<a>` and never touching URLs, emails, or tag attributes.
 */
export function wrapFileReferencesInHtml(html: string): string {
  const parts = html.split(/(<[^>]*>)/);
  let protectedDepth = 0;
  let out = "";
  for (const part of parts) {
    if (part.startsWith("<") && part.endsWith(">")) {
      const tag = /^<\s*(\/)?\s*([a-zA-Z0-9-]+)/.exec(part);
      if (tag && /^(?:code|pre|a|tg-emoji)$/i.test(tag[2])) {
        protectedDepth = Math.max(0, protectedDepth + (tag[1] ? -1 : 1));
      }
      out += part;
      continue;
    }
    if (protectedDepth > 0 || part.length === 0) {
      out += part;
      continue;
    }
    for (const segment of splitBareFileReferences(part)) {
      out += segment.isFile ? `<code>${segment.text}</code>` : segment.text;
    }
  }
  return out;
}

export function splitTelegramChunks(text: string, maxLen = 4000): string[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];
  if (trimmed.length <= maxLen) return [trimmed];

  const chunks: string[] = [];
  let remaining = trimmed;

  while (remaining.length > maxLen) {
    let splitAt = remaining.lastIndexOf("\n\n", maxLen);
    if (splitAt < maxLen * 0.4) {
      splitAt = remaining.lastIndexOf("\n", maxLen);
    }
    if (splitAt < maxLen * 0.4) {
      splitAt = remaining.lastIndexOf(" ", maxLen);
    }
    if (splitAt <= 0) {
      splitAt = maxLen;
    }
    chunks.push(remaining.slice(0, splitAt).trimEnd());
    remaining = remaining.slice(splitAt).trimStart();
  }

  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

export function formatSenderName(from?: TelegramUser): string {
  if (!from) return "Unknown";
  if (from.username) return `@${from.username}`;
  return [from.first_name, from.last_name].filter(Boolean).join(" ") || `user:${from.id}`;
}

export function matchesCallsign(text: string, callsign?: string | null): boolean {
  const clean = callsign?.trim();
  if (!clean) return false;
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}_])@?${escaped}(?![\\p{L}\\p{N}_])`, "iu").test(text);
}

export function stripBotMention(text: string, botUsername: string | null): string {
  if (!botUsername) return text.trim();
  const escaped = botUsername.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text
    .replace(new RegExp(`@${escaped}\\b`, "ig"), "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * Normalizes a Telegram forum topic ID for outbound message API calls (sendMessage).
 * Telegram's General topic uses thread id 1 (or omitted) and rejects `message_thread_id: 1` on sendMessage.
 */
export function normalizeOutboundTopicId(topicId?: number | null): number | undefined {
  if (topicId === undefined || topicId === null || topicId <= 1) return undefined;
  return topicId;
}

/**
 * Normalizes a Telegram forum topic ID for `sendChatAction` ("typing").
 * Unlike `sendMessage`, Telegram forum clients require `message_thread_id: 1` to display
 * the typing indicator inside the General topic rather than only at the group root.
 */
export function normalizeChatActionTopicId(topicId?: number | null, isForum = false): number | undefined {
  if (topicId !== undefined && topicId !== null && topicId >= 1) return topicId;
  return isForum ? 1 : undefined;
}

export function extractEditedTopicName(msg: TelegramMessage): string | null {
  const edited = msg.forum_topic_edited?.name?.trim();
  return edited || null;
}

export function extractCreatedTopicName(msg: TelegramMessage): string | null {
  const direct = msg.forum_topic_created?.name?.trim();
  if (direct) return direct;
  const replyCreated = msg.reply_to_message?.forum_topic_created?.name?.trim();
  return replyCreated || null;
}

export function extractTopicName(msg: TelegramMessage): string | null {
  return extractEditedTopicName(msg) ?? extractCreatedTopicName(msg);
}

/**
 * Returns the forum topic thread ID only for genuine Telegram Forum topic messages.
 * Regular supergroup reply chains also carry `message_thread_id` without `is_topic_message`
 * or `chat.is_forum`, and must NOT be treated as forum topics.
 */
export function getForumThreadId(msg: TelegramMessage): number | undefined {
  if (msg.is_topic_message || msg.chat.is_forum) {
    return msg.message_thread_id;
  }
  return undefined;
}

export function resolveTopicLabel(msg: TelegramMessage, knownTopicName?: string | null): string {
  const outboundTopicId = normalizeOutboundTopicId(getForumThreadId(msg));
  // Prefer an explicit rename (`forum_topic_edited`), then our cached/persisted name (so Telegram's
  // stale `reply_to_message.forum_topic_created.name` never overwrites a renamed topic), then creation name.
  const topicName = extractEditedTopicName(msg) ?? (knownTopicName?.trim() || null) ?? extractCreatedTopicName(msg) ?? null;
  return topicName ?? (outboundTopicId !== undefined ? `Topic #${outboundTopicId}` : "Général");
}

export function resolveEffectiveRouteForTopicId(
  rawRoute: TelegramRoute | ResolvedTelegramRoute,
  rawTopicId: number | undefined,
  knownTopicName?: string | null,
): ResolvedTelegramRoute | null {
  const route = resolveTelegramRoute(rawRoute);
  if (!route.perTopicSessions || route.topicId !== undefined) {
    return route;
  }
  const outboundTopicId = normalizeOutboundTopicId(rawTopicId);
  const topicKey = outboundTopicId !== undefined ? String(outboundTopicId) : "general";
  const override = route.topicOverrides[topicKey] ?? (topicKey === "general" ? route.topicOverrides["1"] : undefined);
  if (override?.enabled === false) return null;

  const cleanKnown = knownTopicName?.trim() || null;
  const topicLabel = override?.topicName ?? cleanKnown ?? (outboundTopicId !== undefined ? `Topic #${outboundTopicId}` : "Général");
  const derivedTitle = override?.agentTitle ? override.agentTitle : route.agentTitle ? `${route.agentTitle} · ${topicLabel}` : undefined;

  return {
    ...route,
    ...(override ?? {}),
    enabled: true,
    id: `${route.id}:topic:${topicKey}`,
    topicId: outboundTopicId,
    agentTitle: derivedTitle,
  };
}

export function resolveEffectiveRouteForTopic(
  rawRoute: TelegramRoute | ResolvedTelegramRoute,
  msg: TelegramMessage,
  knownTopicName?: string | null,
): ResolvedTelegramRoute | null {
  return resolveEffectiveRouteForTopicId(rawRoute, getForumThreadId(msg), resolveTopicLabel(msg, knownTopicName));
}

export function matchesRouteChat(route: TelegramRoute | ResolvedTelegramRoute, msg: TelegramMessage): boolean {
  if (String(msg.chat.id) !== route.chatId) return false;
  if (route.topicId !== undefined) {
    const incoming = normalizeOutboundTopicId(getForumThreadId(msg));
    const expected = normalizeOutboundTopicId(route.topicId);
    if (incoming !== expected) return false;
  }
  return true;
}

export function isSenderAllowed(rawRoute: TelegramRoute | ResolvedTelegramRoute, msg: TelegramMessage): boolean {
  const allowedUserIds = rawRoute.allowedUserIds ?? [];
  if (allowedUserIds.length === 0) {
    // Fail closed for groups/supergroups; in private DMs chatId already pins the single user.
    return msg.chat.type === "private";
  }
  if (!msg.from) return false;
  return allowedUserIds.includes(String(msg.from.id));
}

export function shouldTriggerRoute(
  rawRoute: TelegramRoute | ResolvedTelegramRoute,
  msg: TelegramMessage,
  botUsername: string | null,
  botId: number | null,
): boolean {
  const route = resolveTelegramRoute(rawRoute);
  if (!matchesRouteChat(route, msg)) return false;
  if (!isSenderAllowed(route, msg)) return false;

  const body = (msg.text ?? msg.caption ?? "").trim();
  const hasVoice = Boolean(route.transcribeVoice && (msg.voice || msg.audio || msg.video_note));
  const hasMedia = Boolean(route.receiveMedia && hasInboundMedia(msg));
  if (body.length === 0 && !hasVoice && !hasMedia) return false;

  if (msg.chat.type === "private") return true;
  if (!route.requireMentionInGroup) return true;

  if (body.startsWith("/")) {
    const cmdToken = body.split(/\s+/)[0] ?? "";
    const atIdx = cmdToken.indexOf("@");
    if (atIdx === -1) return true;
    const targetBot = cmdToken.slice(atIdx + 1).toLowerCase();
    return Boolean(botUsername && targetBot === botUsername.toLowerCase());
  }
  const isTopicCreationStub = Boolean(msg.reply_to_message?.forum_topic_created);
  if (!isTopicCreationStub && botId !== null && msg.reply_to_message?.from?.id === botId) return true;
  if (botUsername && new RegExp(`@${botUsername.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(body)) {
    return true;
  }
  if (route.callsign && matchesCallsign(body, route.callsign)) {
    return true;
  }
  return false;
}

export interface FormatInboundPromptInput {
  isPrivate: boolean;
  singleAllowedUser: boolean;
  senderName: string;
  text: string;
  recentGroupMessages?: readonly string[];
}

export function formatInboundPrompt({
  isPrivate,
  singleAllowedUser,
  senderName,
  text,
  recentGroupMessages = [],
}: FormatInboundPromptInput): string {
  if (isPrivate) return text;
  const line = singleAllowedUser ? text : `${senderName}: ${text}`;
  if (recentGroupMessages.length > 0) {
    return `${recentGroupMessages.join("\n")}\n${line}`;
  }
  return line;
}

export interface ProgressPreviewState {
  partialText: string;
  activeTool: string | null;
  thinking?: boolean;
}

export function formatToolActivity(toolName: string): string {
  const key = toolName.trim().toLowerCase();
  if (key === "search_web" || key === "websearch" || key === "web_search" || key === "read_url_content") {
    return "🔍 Recherche web…";
  }
  if (key === "run_command" || key === "bash" || key === "shell" || key === "exec") {
    return "💻 À l'ouvrage…";
  }
  if (key === "read_file" || key === "read" || key === "view_file") {
    return "📖 Lecture…";
  }
  if (key === "write_file" || key === "edit_file" || key === "write" || key === "edit" || key === "replace_file_content") {
    return "✏️ Édition…";
  }
  if (key === "grep_search" || key === "find_by_name" || key === "list_dir" || key === "glob" || key === "grep") {
    return "🔎 Exploration…";
  }
  return `⚙️ ${toolName}…`;
}

export function formatProgressPreview({ partialText, activeTool, thinking = false }: ProgressPreviewState, maxLen = 3800): string | null {
  const trimmed = partialText.trim();
  if (trimmed.length > 0) {
    const clipped = trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}…` : trimmed;
    return activeTool ? `${clipped}\n\n${formatToolActivity(activeTool)}` : clipped;
  }
  if (activeTool) return formatToolActivity(activeTool);
  if (thinking) return "💭 Réflexion…";
  return null;
}

export interface StatusQuotaWindow {
  label: string;
  usedPct: number;
  resetsAt: string | null;
  durationSeconds: number | null;
}

export interface RawProviderQuotaWindow {
  id?: string;
  summary?: boolean;
  shortLabel?: string;
  label?: string;
  usedPct?: number;
  remainingPct?: number;
  resetsAt?: string | null;
  durationSeconds?: number;
}

function quotaWindowLabel(w: RawProviderQuotaWindow): string {
  const hay = `${w.id ?? ""} ${w.shortLabel ?? ""} ${w.label ?? ""}`.toLowerCase();
  if (w.durationSeconds === 18000 || /\b5h\b|5-?hour/.test(hay)) return "5h";
  if (w.durationSeconds === 604800 || /\b(week|weekly|wk|7d)\b/.test(hay)) return "Semaine";
  return w.shortLabel ?? w.label ?? "Quota";
}

function quotaSortRank(w: RawProviderQuotaWindow): number {
  const hay = `${w.id ?? ""} ${w.shortLabel ?? ""} ${w.label ?? ""}`.toLowerCase();
  if (w.durationSeconds === 18000 || /\b5h\b|5-?hour/.test(hay)) return 0;
  if (w.durationSeconds === 604800 || /\b(week|weekly|wk|7d)\b/.test(hay)) return 1;
  return w.durationSeconds ? 2 + w.durationSeconds : 10;
}

function inferWindowDurationMs(w: StatusQuotaWindow): number | null {
  if (w.durationSeconds && Number.isFinite(w.durationSeconds) && w.durationSeconds > 0) {
    return w.durationSeconds * 1000;
  }
  if (w.label === "5h") return 5 * 3_600_000;
  if (w.label === "Semaine") return 7 * 86_400_000;
  return null;
}

function formatFrenchDuration(diffMs: number): string {
  if (diffMs <= 0) return "maintenant";
  const minuteMs = 60_000;
  const hourMs = 60 * minuteMs;
  const dayMs = 24 * hourMs;
  const days = Math.floor(diffMs / dayMs);
  const hours = Math.floor((diffMs % dayMs) / hourMs);
  const minutes = Math.floor((diffMs % hourMs) / minuteMs);
  if (days > 0) return hours > 0 ? `${days}j ${hours}h` : `${days}j`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${Math.max(1, minutes)}m`;
}

function formatQuotaLine(w: StatusQuotaWindow, now: number): string {
  const parts: string[] = [`${Math.round(w.usedPct)} %`];

  if (w.resetsAt) {
    const resetsAtMs = Date.parse(w.resetsAt);
    const durationMs = inferWindowDurationMs(w);
    if (Number.isFinite(resetsAtMs) && resetsAtMs > now) {
      const untilResetMs = resetsAtMs - now;
      if (durationMs && untilResetMs <= durationMs + 5 * 60_000) {
        const clampedUntil = Math.min(untilResetMs, durationMs);
        const elapsedMs = durationMs - clampedUntil;
        const expectedPct = Math.max(0, Math.min(100, (elapsedMs / durationMs) * 100));
        const deltaPct = w.usedPct - expectedPct;
        const absDelta = Math.round(Math.abs(deltaPct));
        const dot = w.usedPct >= 100 || deltaPct > 12 ? "🔴" : deltaPct > 2 ? "🟡" : "🟢";
        const paceText =
          Math.abs(deltaPct) <= 2 || absDelta === 0
            ? `${dot} au rythme`
            : deltaPct > 0
              ? `${dot} +${absDelta} % au-dessus`
              : `${dot} ${absDelta} % de marge`;
        parts.push(paceText);
      }
      parts.push(`dans ${formatFrenchDuration(untilResetMs)}`);
    }
  }

  return `📊 ${escapeHtml(w.label)} : ${parts.join(" · ")}`;
}

/**
 * Picks the 5h and weekly consumed quota windows for the active provider/model,
 * ordered 5h first then weekly. Does NOT drop 5h when only weekly has `summary: true`.
 */
export function selectQuotaWindows(
  windows: readonly RawProviderQuotaWindow[],
  provider: string,
  model: string | null,
): StatusQuotaWindow[] {
  let pool = [...windows];
  if (provider === "antigravity" && pool.some((w) => w.id?.startsWith("gemini-") || w.id?.startsWith("3p-"))) {
    const isThirdParty = Boolean(model && !model.toLowerCase().startsWith("gemini"));
    const prefix = isThirdParty ? "3p-" : "gemini-";
    const scoped = pool.filter((w) => w.id?.startsWith(prefix));
    if (scoped.length > 0) pool = scoped;
  }

  pool.sort((a, b) => quotaSortRank(a) - quotaSortRank(b));

  const seenLabels = new Set<string>();
  const out: StatusQuotaWindow[] = [];
  for (const w of pool) {
    const used = typeof w.usedPct === "number" ? w.usedPct : typeof w.remainingPct === "number" ? 100 - w.remainingPct : null;
    if (used === null) continue;
    const label = quotaWindowLabel(w);
    if (seenLabels.has(label)) continue;
    seenLabels.add(label);
    out.push({
      label,
      usedPct: Math.max(0, Math.min(100, used)),
      resetsAt: w.resetsAt ?? null,
      durationSeconds: typeof w.durationSeconds === "number" ? w.durationSeconds : null,
    });
    if (out.length >= 2) break;
  }
  return out;
}

export function inferContextWindowMaxTokens(model: string | null): number | null {
  if (!model) return null;
  const lower = model.toLowerCase();
  if (lower.startsWith("gemini-")) return 1_000_000;
  return null;
}

export interface StatusMessageInput {
  title: string;
  status: string | null;
  provider: string;
  model: string | null;
  thinking: string | null;
  pendingModelSwitch?: ResolvedTelegramModelTarget | null;
  cwd: string;
  homeDir?: string;
  airialRule?: string | null;
  contextUsedTokens: number | null;
  contextMaxTokens: number | null;
  pendingPermissions: number;
  quotas: readonly StatusQuotaWindow[];
  now?: number;
}

export const KNOWN_THINKING_LEVELS: ReadonlySet<string> = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

export interface ParsedModelShortcutInvocation {
  shortcut: ResolvedTelegramModelShortcut;
  target: ResolvedTelegramModelTarget;
  thinkingOverride?: string;
  restText: string;
}

/**
 * Parses a Telegram model shortcut command such as `/opus`, `/opus high`, `/opus:high`,
 * `/opus <prompt>`, or `/opus:high <prompt>`. Returns null if the message does not start with
 * a configured shortcut (or targets another bot with `@other_bot`).
 */
export function parseModelShortcutCommand(
  text: string,
  shortcuts: readonly ResolvedTelegramModelShortcut[],
  botUsername: string | null,
): ParsedModelShortcutInvocation | null {
  if (shortcuts.length === 0) return null;
  const trimmed = text.trim();
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;

  const rawToken = match[1];
  const tail = (match[2] ?? "").trim();

  let rawCmd = rawToken;
  const atIdx = rawToken.indexOf("@");
  if (atIdx !== -1) {
    const targetBot = rawToken.slice(atIdx + 1).toLowerCase();
    if (!botUsername || targetBot !== botUsername.toLowerCase()) return null;
    rawCmd = rawToken.slice(0, atIdx);
  }

  let cmdName = rawCmd.toLowerCase();
  let explicitLevel: string | undefined;
  const colonIdx = rawCmd.indexOf(":");
  if (colonIdx !== -1) {
    cmdName = rawCmd.slice(0, colonIdx).toLowerCase();
    const candidate = rawCmd.slice(colonIdx + 1).toLowerCase();
    if (!KNOWN_THINKING_LEVELS.has(candidate)) return null;
    explicitLevel = candidate;
  }

  const shortcut = shortcuts.find((item) => item.name === cmdName);
  if (!shortcut) return null;

  let thinkingOverride = explicitLevel;
  let restText = tail;
  if (!thinkingOverride && tail.length > 0 && !/\s/.test(tail) && KNOWN_THINKING_LEVELS.has(tail.toLowerCase())) {
    thinkingOverride = tail.toLowerCase();
    restText = "";
  }

  const effectiveThinking = thinkingOverride ?? shortcut.thinkingOptionId;
  const target: ResolvedTelegramModelTarget = {
    provider: shortcut.provider,
    ...(shortcut.model ? { model: shortcut.model } : {}),
    ...(shortcut.modeId ? { modeId: shortcut.modeId } : {}),
    ...(effectiveThinking ? { thinkingOptionId: effectiveThinking } : {}),
  };

  return {
    shortcut,
    target,
    ...(thinkingOverride ? { thinkingOverride } : {}),
    restText,
  };
}

export function formatModelTargetHtml(target: { provider: string; model?: string | null; thinkingOptionId?: string | null }): string {
  const modelPart = target.model ? `${target.provider} / ${target.model}` : target.provider;
  const thinkingPart = target.thinkingOptionId ? ` (${target.thinkingOptionId})` : "";
  return `<code>${escapeHtml(modelPart)}</code>${escapeHtml(thinkingPart)}`;
}

export function buildBotCommands(shortcuts: readonly ResolvedTelegramModelShortcut[]): Array<{ command: string; description: string }> {
  const builtIns = [
    { command: "status", description: "Voir l'état de la session" },
    { command: "new", description: "Démarrer une nouvelle session" },
    { command: "stop", description: "Arrêter la réponse en cours" },
  ];
  const shortcutCommands = shortcuts.map((sc) => {
    const target = sc.model ? `${sc.provider}/${sc.model}` : sc.provider;
    const thinking = sc.thinkingOptionId ? ` (${sc.thinkingOptionId})` : "";
    const description = (sc.description ?? `Modèle ${target}${thinking}`).slice(0, 256);
    return { command: sc.name, description };
  });
  return [...builtIns, ...shortcutCommands].slice(0, 100);
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`;
  }
  return String(Math.round(tokens));
}

function formatFrenchStatus(status: string | null): string {
  switch (status) {
    case "running":
      return "en cours…";
    case "idle":
      return "prêt";
    case "closed":
      return "en veille";
    case "error":
      return "erreur";
    default:
      return "non démarrée";
  }
}

export function formatStatusMessage(input: StatusMessageInput): string {
  const lines: string[] = [];
  lines.push(`<b>${escapeHtml(input.title)}</b> · ${formatFrenchStatus(input.status)}`);

  lines.push(`🤖 ${formatModelTargetHtml({ provider: input.provider, model: input.model, thinkingOptionId: input.thinking })}`);
  if (input.pendingModelSwitch) {
    lines.push(`↪️ Prochain message : ${formatModelTargetHtml(input.pendingModelSwitch)}`);
  }

  if (input.contextUsedTokens !== null && input.contextUsedTokens > 0) {
    if (input.contextMaxTokens && input.contextMaxTokens > 0) {
      const pct = Math.min(100, Math.round((input.contextUsedTokens / input.contextMaxTokens) * 100));
      const ctxDot = pct >= 70 ? "🔴" : pct >= 40 ? "🟡" : "🟢";
      lines.push(
        `🧠 Contexte : ${ctxDot} ${formatTokenCount(input.contextUsedTokens)} / ${formatTokenCount(input.contextMaxTokens)} (${pct} %)`,
      );
    } else {
      lines.push(`🧠 Contexte : ${formatTokenCount(input.contextUsedTokens)} tokens`);
    }
  } else if (input.status !== null) {
    lines.push("🧠 Contexte : 🟢 nouvelle session");
  }

  const displayCwd =
    input.homeDir && input.cwd.startsWith(`${input.homeDir}/`) ? `~/${input.cwd.slice(input.homeDir.length + 1)}` : input.cwd;
  if (input.airialRule) {
    lines.push(`🔒 Airial : <code>${escapeHtml(input.airialRule)}</code> (<code>${escapeHtml(displayCwd)}</code>)`);
  } else {
    lines.push(`🔓 Hors airial (<code>${escapeHtml(displayCwd)}</code>)`);
  }

  const now = input.now ?? Date.now();
  for (const w of input.quotas) {
    lines.push(formatQuotaLine(w, now));
  }

  if (input.pendingPermissions > 0) {
    lines.push(`⏳ ${input.pendingPermissions} permission${input.pendingPermissions > 1 ? "s" : ""} en attente`);
  }

  return lines.join("\n");
}
