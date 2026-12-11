import { type ResolvedTelegramRoute, type TelegramRoute, resolveTelegramRoute } from "../../shared/telegram-bridge/settings.ts";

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
  forum_topic_created?: { name?: string };
  forum_topic_edited?: { name?: string };
  reply_to_message?: TelegramMessage;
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
 */
export function markdownToTelegramHtml(input: string): string {
  const codeBlocks: string[] = [];
  let text = input.replace(/```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g, (_m, lang: string, code: string) => {
    const idx = codeBlocks.length;
    const cls = lang ? ` class="language-${escapeHtml(lang)}"` : "";
    codeBlocks.push(`<pre><code${cls}>${escapeHtml(code.replace(/\n$/, ""))}</code></pre>`);
    return `\u0000CODEBLOCK_${idx}\u0000`;
  });

  const inlineCodes: string[] = [];
  text = text.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const idx = inlineCodes.length;
    inlineCodes.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000INLINECODE_${idx}\u0000`;
  });

  text = escapeHtml(text);

  // Links: [label](https://...)
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>');
  // Bold: **text**
  text = text.replace(/\*\*([^\n*]+?)\*\*/g, "<b>$1</b>");
  // Italic: *text* (avoid list bullets at start of line)
  text = text.replace(/(^|[^*\w])\*([^\n*]+?)\*(?!\*)/g, "$1<i>$2</i>");
  // Headings: # Title -> bold
  text = text.replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>");

  text = text.replace(/\u0000INLINECODE_(\d+)\u0000/g, (_m, idx: string) => inlineCodes[Number(idx)] ?? "");
  text = text.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_m, idx: string) => codeBlocks[Number(idx)] ?? "");

  return text;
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

export function extractTopicName(msg: TelegramMessage): string | null {
  const created = msg.reply_to_message?.forum_topic_created?.name?.trim();
  if (created) return created;
  const edited = msg.forum_topic_edited?.name?.trim();
  if (edited) return edited;
  return null;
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
  const topicName = extractTopicName(msg) ?? knownTopicName ?? null;
  return topicName ?? (outboundTopicId !== undefined ? `Topic #${outboundTopicId}` : "Général");
}

export function resolveEffectiveRouteForTopic(
  rawRoute: TelegramRoute | ResolvedTelegramRoute,
  msg: TelegramMessage,
  knownTopicName?: string | null,
): ResolvedTelegramRoute | null {
  const route = resolveTelegramRoute(rawRoute);
  if (!route.perTopicSessions || route.topicId !== undefined) {
    return route;
  }
  const outboundTopicId = normalizeOutboundTopicId(getForumThreadId(msg));
  const topicKey = outboundTopicId !== undefined ? String(outboundTopicId) : "general";
  const override = route.topicOverrides[topicKey] ?? (topicKey === "general" ? route.topicOverrides["1"] : undefined);
  if (override?.enabled === false) return null;

  const topicLabel = override?.topicName ?? resolveTopicLabel(msg, knownTopicName);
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
  if (body.length === 0 && !hasVoice) return false;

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
  cwd: string;
  homeDir?: string;
  airialRule?: string | null;
  contextUsedTokens: number | null;
  contextMaxTokens: number | null;
  pendingPermissions: number;
  quotas: readonly StatusQuotaWindow[];
  now?: number;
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

  const modelPart = input.model ? `${input.provider} / ${input.model}` : input.provider;
  const thinkingPart = input.thinking ? ` (${input.thinking})` : "";
  lines.push(`🤖 <code>${escapeHtml(modelPart)}</code>${escapeHtml(thinkingPart)}`);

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
