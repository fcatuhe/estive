import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { describe, it } from "node:test";
import {
  appendAssistantChunk,
  computePollRetryDelayMs,
  deliverTelegramReply,
  extractLatestTurnReplies,
  extractLatestTurnReply,
  resolveRouteAgentConfig,
  selectUndeliveredReplies,
  type TelegramReplyDeliveryClient,
} from "../server/telegram-bridge/bridge.ts";
import {
  extractTopicName,
  formatInboundPrompt,
  formatProgressPreview,
  formatStatusMessage,
  isSenderAllowed,
  markdownToTelegramHtml,
  matchesCallsign,
  matchesRouteChat,
  normalizeChatActionTopicId,
  normalizeOutboundTopicId,
  resolveEffectiveRouteForTopic,
  selectQuotaWindows,
  shouldTriggerRoute,
  splitTelegramChunks,
  stripBotMention,
  stripHtmlTags,
  type TelegramMessage,
} from "../server/telegram-bridge/format.ts";
import {
  convertMarkdownTablesToCodeBlocks,
  hasMarkdownTable,
  markdownToTelegramRichBlocks,
  parseInlineRichText,
  splitTelegramRichMessages,
  type TelegramRichMessage,
} from "../server/telegram-bridge/rich.ts";
import {
  PASEO_STT_PCM_FORMAT,
  decodeAudioToPcm16,
  transcribeAudioViaPaseo,
  transcribePcmViaPaseo,
} from "../server/telegram-bridge/speech.ts";
import { resolveTelegramRoute, telegramRouteSchema, telegramSettingsSchema } from "../shared/telegram-bridge/settings.ts";

function hasFfmpeg(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe("telegram-bridge", () => {
  const groupRoute = telegramRouteSchema.parse({
    id: "huttix-group",
    chatId: "-100123456",
    allowedUserIds: ["42", "99"],
    requireMentionInGroup: true,
    workspaceCwd: "~/Work/huttix",
    provider: "pi/anthropic/claude-sonnet-5-5",
  });

  const baseMsg = (overrides: Partial<TelegramMessage> = {}): TelegramMessage => ({
    message_id: 10,
    date: 1700000000,
    from: { id: 42, first_name: "François", username: "fcatuhe" },
    chat: { id: -100123456, type: "supergroup", title: "La Hutte" },
    text: "Salut",
    ...overrides,
  });

  it("gates group messages by chatId, allowlist, mention, or reply to bot", () => {
    assert.equal(shouldTriggerRoute(groupRoute, baseMsg({ text: "just chatting" }), "huttix_bot", 777), false);
    assert.equal(shouldTriggerRoute(groupRoute, baseMsg({ text: "hey @huttix_bot check this" }), "huttix_bot", 777), true);
    assert.equal(
      shouldTriggerRoute(
        groupRoute,
        baseMsg({
          text: "yes please",
          reply_to_message: baseMsg({ from: { id: 777, is_bot: true, username: "huttix_bot" } }),
        }),
        "huttix_bot",
        777,
      ),
      true,
    );
    // Disallowed user is rejected even when mentioning the bot
    assert.equal(
      shouldTriggerRoute(groupRoute, baseMsg({ from: { id: 999, first_name: "Stranger" }, text: "@huttix_bot hi" }), "huttix_bot", 777),
      false,
    );
    // Group routes require non-empty allowedUserIds in schema and fail closed in isSenderAllowed
    assert.throws(
      () =>
        telegramRouteSchema.parse({
          id: "open-group",
          chatId: "-100123456",
          allowedUserIds: [],
          workspaceCwd: "~/Work/huttix",
          profileId: "huttix",
        }),
      /allowedUserIds/,
    );
    assert.equal(isSenderAllowed({ ...groupRoute, allowedUserIds: [] }, baseMsg()), false);
    // Slash commands targeting another bot do not trigger this bot
    assert.equal(shouldTriggerRoute(groupRoute, baseMsg({ text: "/status@other_bot" }), "huttix_bot", 777), false);
    assert.equal(shouldTriggerRoute(groupRoute, baseMsg({ text: "/status@huttix_bot" }), "huttix_bot", 777), true);
    assert.equal(shouldTriggerRoute(groupRoute, baseMsg({ text: "/status" }), "huttix_bot", 777), true);
    // Voice-only private DM triggers when transcribeVoice is enabled
    const dmRoute = telegramRouteSchema.parse({
      id: "dm",
      chatId: "42",
      allowedUserIds: ["42"],
      workspaceCwd: "/home/azade/Telegram/azade",
      profileId: "azade",
    });
    assert.equal(
      shouldTriggerRoute(
        dmRoute,
        { message_id: 2, date: 1, from: { id: 42 }, chat: { id: 42, type: "private" }, voice: { file_id: "v1" } },
        "AzadeCrabaBot",
        777,
      ),
      true,
    );
  });

  it("strips bot mentions cleanly", () => {
    assert.equal(stripBotMention("@huttix_bot   quelle météo ?", "huttix_bot"), "quelle météo ?");
  });

  it("converts Markdown to safe Telegram HTML", () => {
    const html = markdownToTelegramHtml("**Bonjour** `a < b` & [lien](https://azade.dev)\n```ts\nconst x = a < b;\n```");
    assert.equal(
      html,
      '<b>Bonjour</b> <code>a &lt; b</code> &amp; <a href="https://azade.dev">lien</a>\n<pre><code class="language-ts">const x = a &lt; b;</code></pre>',
    );
    assert.equal(stripHtmlTags("🎙️ <i>Bonjour &amp; a &lt; b</i>"), "🎙️ Bonjour & a < b");
  });

  it("splits long replies cleanly within Telegram limits", () => {
    const long = `${"a".repeat(2500)}\n\n${"b".repeat(2500)}`;
    const chunks = splitTelegramChunks(long, 4000);
    assert.equal(chunks.length, 2);
    assert.ok(chunks.every((c) => c.length <= 4000));
  });

  it("formats live streaming previews with friendly tool labels, cloud for thinking, or silent typing", () => {
    assert.equal(formatProgressPreview({ partialText: "", activeTool: null }), null);
    assert.equal(formatProgressPreview({ partialText: "", activeTool: null, thinking: true }), "💭 Réflexion…");
    assert.equal(formatProgressPreview({ partialText: "", activeTool: "bash" }), "💻 À l'ouvrage…");
    assert.equal(formatProgressPreview({ partialText: "", activeTool: "search_web" }), "🔍 Recherche web…");
    assert.equal(formatProgressPreview({ partialText: "", activeTool: "custom_mcp_tool" }), "⚙️ custom_mcp_tool…");
    assert.equal(formatProgressPreview({ partialText: "En cours", activeTool: null }), "En cours");
    assert.equal(formatProgressPreview({ partialText: "En cours", activeTool: "read" }), "En cours\n\n📖 Lecture…");
  });

  it("resolves Paseo agent profileId defaults and merges route overrides", () => {
    const profileRoute = telegramRouteSchema.parse({
      id: "azade-dm",
      chatId: "7721714219",
      workspaceCwd: "/home/azade/airial/azade",
      profileId: "azade",
    });
    // Minimal route stays minimal without hydrating defaults into JSON
    assert.deepEqual(Object.keys(profileRoute), ["id", "chatId", "workspaceCwd", "profileId"]);
    const resolvedRoute = resolveTelegramRoute(profileRoute);
    assert.equal(resolvedRoute.idleCloseMinutes, 30);
    assert.equal(resolvedRoute.transcribeVoice, true);
    assert.deepEqual(Object.keys(telegramSettingsSchema.parse({})), ["routes"]);

    const resolved = resolveRouteAgentConfig(profileRoute, [
      {
        id: "azade",
        name: "Azade 🐐",
        provider: "antigravity",
        model: "gemini-4-neon",
        modeId: "full-access",
        thinkingOptionId: "high",
        systemPrompt: "Tu es Azade 🐐.",
      },
    ]);
    assert.equal(resolved.provider, "antigravity/gemini-4-neon");
    assert.equal(resolved.modeId, "full-access");
    assert.equal(resolved.thinkingOptionId, "high");
    assert.equal(resolved.title, "Azade 🐐");
    assert.equal(resolved.systemPrompt, "Tu es Azade 🐐.");

    // Forum topic without explicit agentTitle inherits profile.name + " · <topic>"
    const topicResolved = resolveRouteAgentConfig(
      profileRoute,
      [
        {
          id: "azade",
          name: "Azade 🐐",
          provider: "antigravity",
          model: "gemini-4-neon",
        },
      ],
      "skyBlip",
    );
    assert.equal(topicResolved.title, "Azade 🐐 · skyBlip");

    // Fallback without profileId or agentTitle uses route.id cleanly (no "Telegram:" prefix)
    const fallbackRoute = telegramRouteSchema.parse({
      id: "huttix-dm",
      chatId: "42",
      workspaceCwd: "/home/azade/telegram/huttix",
      provider: "claude/claude-sonnet-5-5",
    });
    assert.equal(resolveRouteAgentConfig(fallbackRoute, []).title, "huttix-dm");
  });

  it("accumulates streamed assistant chunks and extracts separate bubbles across tool, reasoning, steer, and messageId boundaries", () => {
    let acc = "";
    acc = appendAssistantChunk(acc, "Ligne 1.\n", false);
    acc = appendAssistantChunk(acc, "Ligne 2.", false);
    acc = appendAssistantChunk(acc, "Après outil.", true);
    assert.equal(acc, "Ligne 1.\nLigne 2.\n\nAprès outil.");

    // Tool call separates assistant messages into distinct bubbles while adjacent deltas stay merged
    const toolItems = [
      { type: "user_message" as const, text: "old" },
      { type: "assistant_message" as const, text: "old reply" },
      { type: "user_message" as const, text: "new" },
      { type: "assistant_message" as const, text: "Premier " },
      { type: "assistant_message" as const, text: "paragraphe." },
      { type: "tool_call" as const, callId: "1", name: "run_command", status: "completed" as const, error: null },
      { type: "assistant_message" as const, text: "\n\nDeuxième paragraphe." },
    ];
    assert.deepEqual(extractLatestTurnReplies(toolItems), ["Premier paragraphe.", "Deuxième paragraphe."]);
    assert.equal(extractLatestTurnReply(toolItems), "Premier paragraphe.\n\nDeuxième paragraphe.");

    // Reasoning-only break (e.g. subagent wakeup without an intermediate tool call) splits cleanly
    assert.deepEqual(
      extractLatestTurnReplies([
        { type: "user_message", text: "Lance un sous-agent" },
        { type: "tool_call", callId: "sub1", name: "invoke_subagent", status: "completed", error: null },
        { type: "assistant_message", messageId: "step-13", text: "Je lance un sous-agent." },
        { type: "reasoning", text: "Subagent replied." },
        { type: "assistant_message", messageId: "step-15", text: "\n\nConfirmé — le sous-agent a répondu." },
      ]),
      ["Je lance un sous-agent.", "Confirmé — le sous-agent a répondu."],
    );

    // Back-to-back assistant messages with distinct messageIds (Codex / Antigravity) split even with no item in between
    assert.deepEqual(
      extractLatestTurnReplies([
        { type: "user_message", text: "Alors" },
        { type: "assistant_message", messageId: "msg-1", text: "En attente." },
        { type: "assistant_message", messageId: "msg-1", text: " Toujours." },
        { type: "assistant_message", messageId: "msg-2", text: "\n\nTerminé." },
      ]),
      ["En attente. Toujours.", "Terminé."],
    );

    // When a turn was steered mid-flight, includePriorUserTurns preserves both bubbles separately
    const steeredItems = [
      { type: "user_message" as const, text: "initial" },
      { type: "assistant_message" as const, text: "Avant steer." },
      { type: "user_message" as const, text: "steer" },
      { type: "assistant_message" as const, text: " Après steer." },
    ];
    assert.deepEqual(extractLatestTurnReplies(steeredItems, 1), ["Avant steer.", "Après steer."]);
    assert.equal(extractLatestTurnReply(steeredItems, 1), "Avant steer.\n\nAprès steer.");

    // Undelivered tail reconciliation handles normal counts, identical consecutive texts, and truncated timelines
    assert.deepEqual(selectUndeliveredReplies(["A", "B"], { deliveredCount: 0 }), ["A", "B"]);
    assert.deepEqual(selectUndeliveredReplies(["A", "B"], { deliveredCount: 1, lastDeliveredText: "A" }), ["B"]);
    assert.deepEqual(selectUndeliveredReplies(["OK", "OK"], { deliveredCount: 1, lastDeliveredText: "OK" }), ["OK"]);
    assert.deepEqual(selectUndeliveredReplies(["B", "C"], { deliveredCount: 2, lastDeliveredText: "B" }), ["C"]);
    assert.deepEqual(selectUndeliveredReplies(["A"], { deliveredCount: 1, lastDeliveredText: "A" }), []);
  });

  it("streams PCM16 chunks through Paseo's native dictation client", async () => {
    const calls: string[] = [];
    const mockClient = {
      async startDictationStream(id: string, format: string) {
        calls.push(`start:${id}:${format}`);
      },
      sendDictationStreamChunk(id: string, seq: number, audio: string, format: string) {
        calls.push(`chunk:${id}:${seq}:${Buffer.from(audio, "base64").length}:${format}`);
      },
      async finishDictationStream(id: string, finalSeq: number) {
        calls.push(`finish:${id}:${finalSeq}`);
        return { dictationId: id, text: "  Bonjour Azade  " };
      },
    };

    const pcm = Buffer.alloc(100, 1);
    const text = await transcribePcmViaPaseo(mockClient, pcm, { dictationId: "d1", chunkBytes: 40 });
    assert.equal(text, "Bonjour Azade");
    assert.deepEqual(calls, [
      `start:d1:${PASEO_STT_PCM_FORMAT}`,
      `chunk:d1:0:40:${PASEO_STT_PCM_FORMAT}`,
      `chunk:d1:1:40:${PASEO_STT_PCM_FORMAT}`,
      `chunk:d1:2:20:${PASEO_STT_PCM_FORMAT}`,
      "finish:d1:2",
    ]);
  });

  it("decodes OGG/Opus voice bytes into 16kHz mono PCM16 with ffmpeg", { skip: !hasFfmpeg() }, async () => {
    const ogg = execFileSync("ffmpeg", [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=48000:cl=mono",
      "-t",
      "0.25",
      "-c:a",
      "libopus",
      "-f",
      "ogg",
      "pipe:1",
    ]);
    const pcm = await decodeAudioToPcm16(ogg);
    // 0.25s at 16 kHz mono 16-bit PCM ≈ 8,000 bytes (Opus framing adds slight padding)
    assert.ok(pcm.length >= 6000 && pcm.length <= 12000, `unexpected PCM length: ${pcm.length}`);

    // Production pipeline: transcribeAudioViaPaseo streams ffmpeg stdout directly to dictation client
    let chunks = 0;
    const transcript = await transcribeAudioViaPaseo(
      {
        async startDictationStream() {},
        sendDictationStreamChunk() {
          chunks += 1;
        },
        async finishDictationStream(id) {
          return { dictationId: id, text: "  Salut Azade  " };
        },
      },
      ogg,
    );
    assert.equal(transcript, "Salut Azade");
    assert.ok(chunks >= 1);

    // Streaming ReadableStream input pipes directly into ffmpeg stdin without full-buffer copy
    let streamChunks = 0;
    const oggStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(ogg.subarray(0, Math.floor(ogg.length / 2))));
        controller.enqueue(new Uint8Array(ogg.subarray(Math.floor(ogg.length / 2))));
        controller.close();
      },
    });
    const streamedTranscript = await transcribeAudioViaPaseo(
      {
        async startDictationStream() {},
        sendDictationStreamChunk() {
          streamChunks += 1;
        },
        async finishDictationStream(id) {
          return { dictationId: id, text: "Flux direct" };
        },
      },
      oggStream,
    );
    assert.equal(streamedTranscript, "Flux direct");
    assert.ok(streamChunks >= 1);

    // Errors thrown inside sendDictationStreamChunk reject cleanly instead of crashing the process
    let cancelled = false;
    await assert.rejects(
      () =>
        transcribeAudioViaPaseo(
          {
            async startDictationStream() {},
            sendDictationStreamChunk() {
              throw new Error("socket closed");
            },
            async finishDictationStream(id) {
              return { dictationId: id, text: "" };
            },
            cancelDictationStream() {
              cancelled = true;
            },
          },
          ogg,
        ),
      /socket closed/,
    );
    assert.equal(cancelled, true);
  });

  it("formats a concise French /status summary with 5h + weekly pace, reset countdown, and context %", () => {
    const now = Date.parse("2026-12-10T01:08:00Z");
    const selected = selectQuotaWindows(
      [
        {
          id: "gemini-weekly",
          summary: true,
          usedPct: 17.3,
          resetsAt: "2026-12-16T12:20:00Z",
          durationSeconds: 604800,
        },
        // Intentionally omit `summary: true` on gemini-5h (real Antigravity payload)
        {
          id: "gemini-5h",
          usedPct: 11.9,
          resetsAt: "2026-12-10T03:20:00Z",
          durationSeconds: 18000,
        },
        { id: "3p-weekly", summary: true, usedPct: 0, durationSeconds: 604800 },
        { id: "3p-5h", usedPct: 0, durationSeconds: 18000 },
      ],
      "antigravity",
      "gemini-4-neon",
    );
    assert.equal(selected.length, 2);
    assert.equal(selected[0].label, "5h");
    assert.equal(selected[1].label, "Semaine");

    const html = formatStatusMessage({
      title: "Telegram Azade 🐐",
      status: "closed",
      provider: "antigravity",
      model: "gemini-4-neon",
      thinking: "high",
      cwd: "/home/azade/Telegram/azade",
      homeDir: "/home/azade",
      airialRule: "airial-azade",
      contextUsedTokens: 16247,
      contextMaxTokens: 1_000_000,
      pendingPermissions: 0,
      quotas: selected,
      now,
    });
    assert.match(html, /<b>Telegram Azade 🐐<\/b> · en veille/);
    assert.match(html, /🧠 Contexte : 🟢 16k \/ 1M \(2 %\)/);
    assert.match(html, /📊 5h : 12 % · 🟢 44 % de marge · dans 2h 12m/);
    assert.match(html, /📊 Semaine : 17 % · 🟡 \+10 % au-dessus · dans 6j 11h/);

    const warnHtml = formatStatusMessage({
      title: "Azade",
      status: "idle",
      provider: "antigravity",
      model: "gemini-4-neon",
      thinking: null,
      cwd: "/home/azade/Telegram/azade",
      contextUsedTokens: 420_000,
      contextMaxTokens: 1_000_000,
      pendingPermissions: 0,
      quotas: [],
    });
    assert.match(warnHtml, /🧠 Contexte : 🟡 420k \/ 1M \(42 %\)/);
  });

  it("handles Telegram Forum topics with perTopicSessions, General normalization, and per-topic overrides", () => {
    assert.equal(normalizeOutboundTopicId(undefined), undefined);
    assert.equal(normalizeOutboundTopicId(1), undefined);
    assert.equal(normalizeOutboundTopicId(42), 42);
    assert.equal(normalizeChatActionTopicId(undefined, false), undefined);
    assert.equal(normalizeChatActionTopicId(undefined, true), 1);
    assert.equal(normalizeChatActionTopicId(1, true), 1);
    assert.equal(normalizeChatActionTopicId(42, true), 42);

    const forumRoute = telegramRouteSchema.parse({
      id: "huttix-forum",
      chatId: "-1003430407760",
      allowedUserIds: ["7721714219"],
      perTopicSessions: true,
      requireMentionInGroup: false,
      workspaceCwd: "/home/azade/Telegram/huttix",
      profileId: "huttix",
      agentTitle: "Huttix 🦫",
      topicOverrides: {
        general: { requireMentionInGroup: true },
        "42": { requireMentionInGroup: true, agentTitle: "Huttix · Veille" },
        "99": { enabled: false },
      },
    });

    const generalMsg = baseMsg({
      chat: { id: -1003430407760, type: "supergroup", title: "La Hutte" },
      from: { id: 7721714219, first_name: "François" },
      message_thread_id: 1,
      text: "Salut sans mention",
    });
    const effGeneral = resolveEffectiveRouteForTopic(forumRoute, generalMsg);
    assert.ok(effGeneral);
    assert.equal(effGeneral.id, "huttix-forum:topic:general");
    assert.equal(effGeneral.topicId, undefined);
    assert.equal(effGeneral.requireMentionInGroup, true);
    assert.equal(effGeneral.agentTitle, "Huttix 🦫 · Général");
    assert.equal(shouldTriggerRoute(effGeneral, generalMsg, "HuttixBot", 777), false);

    // Explicit General route with topicId: 1 also matches messages with no message_thread_id
    const explicitGeneralRoute = telegramRouteSchema.parse({
      id: "general-only",
      chatId: "-1003430407760",
      topicId: 1,
      allowedUserIds: ["7721714219"],
      workspaceCwd: "/home/azade/Telegram/huttix",
      profileId: "huttix",
    });
    assert.equal(matchesRouteChat(explicitGeneralRoute, { ...generalMsg, message_thread_id: undefined }), true);

    // Non-forum supergroup reply chains with message_thread_id (without is_topic_message/is_forum) stay in general
    const nonForumReplyMsg = baseMsg({
      chat: { id: -1003430407760, type: "supergroup", title: "Normal Group" },
      from: { id: 7721714219, first_name: "François" },
      message_thread_id: 555,
      text: "Reply chain in normal group",
    });
    const effNonForum = resolveEffectiveRouteForTopic(forumRoute, nonForumReplyMsg);
    assert.ok(effNonForum);
    assert.equal(effNonForum.id, "huttix-forum:topic:general");
    assert.equal(effNonForum.topicId, undefined);

    // Numbered topic with auto-detected topic name from forum_topic_created stub
    const topic7Msg = baseMsg({
      chat: { id: -1003430407760, type: "supergroup", title: "La Hutte" },
      from: { id: 7721714219, first_name: "François" },
      message_thread_id: 7,
      is_topic_message: true,
      text: "Check météo LFBD",
      reply_to_message: {
        message_id: 7,
        date: 1700000000,
        from: { id: 777, is_bot: true, username: "HuttixBot" },
        chat: { id: -1003430407760, type: "supergroup" },
        forum_topic_created: { name: "Aviation" },
      },
    });
    assert.equal(extractTopicName(topic7Msg), "Aviation");
    const eff7 = resolveEffectiveRouteForTopic(forumRoute, topic7Msg);
    assert.ok(eff7);
    assert.equal(eff7.id, "huttix-forum:topic:7");
    assert.equal(eff7.topicId, 7);
    assert.equal(eff7.requireMentionInGroup, false);
    assert.equal(eff7.agentTitle, "Huttix 🦫 · Aviation");
    assert.equal(shouldTriggerRoute(eff7, topic7Msg, "HuttixBot", 777), true);

    // A bot-created topic's forum_topic_created stub must NOT bypass requireMentionInGroup: true
    const topic42Msg = { ...topic7Msg, message_thread_id: 42 };
    const eff42 = resolveEffectiveRouteForTopic(forumRoute, topic42Msg);
    assert.ok(eff42);
    assert.equal(eff42.requireMentionInGroup, true);
    assert.equal(eff42.agentTitle, "Huttix · Veille");
    assert.equal(shouldTriggerRoute(eff42, topic42Msg, "HuttixBot", 777), false);

    // Disabled topic is skipped
    const eff99 = resolveEffectiveRouteForTopic(forumRoute, { ...topic7Msg, message_thread_id: 99 });
    assert.equal(eff99, null);

    // Poll backoff scales exponentially up to 30s and honors Telegram 429 retry_after
    assert.equal(
      computePollRetryDelayMs(0, undefined, () => 0.5),
      1_000,
    );
    assert.equal(
      computePollRetryDelayMs(2, undefined, () => 0.5),
      4_000,
    );
    assert.equal(
      computePollRetryDelayMs(10, undefined, () => 0.5),
      30_000,
    );
    assert.equal(
      computePollRetryDelayMs(0, 12, () => 0.5),
      12_000,
    );

    // idleCloseMinutes is omitted from raw JSON, resolves to 30 by default, and supports per-topic overrides
    assert.equal(forumRoute.idleCloseMinutes, undefined);
    assert.equal(resolveTelegramRoute(forumRoute).idleCloseMinutes, 30);
    const hibernating = telegramRouteSchema.parse({
      id: "huttix-vps",
      chatId: "-1003430407760",
      allowedUserIds: ["7721714219"],
      workspaceCwd: "/home/azade/airial/huttix",
      profileId: "huttix",
      idleCloseMinutes: 0,
      topicOverrides: { "42": { idleCloseMinutes: 60 } },
    });
    assert.equal(resolveTelegramRoute(hibernating).idleCloseMinutes, 0);
    assert.equal(hibernating.topicOverrides?.["42"]?.idleCloseMinutes, 60);

    // Compact group prompt: no prefix in DM or single-user group, "@user: text" in multi-user group
    assert.equal(formatInboundPrompt({ isPrivate: true, singleAllowedUser: false, senderName: "@fcatuhe", text: "Salut" }), "Salut");
    assert.equal(formatInboundPrompt({ isPrivate: false, singleAllowedUser: true, senderName: "@fcatuhe", text: "Azade ?" }), "Azade ?");
    assert.equal(
      formatInboundPrompt({ isPrivate: false, singleAllowedUser: false, senderName: "@fcatuhe", text: "Azade ?" }),
      "@fcatuhe: Azade ?",
    );
    assert.equal(
      formatInboundPrompt({
        isPrivate: false,
        singleAllowedUser: false,
        senderName: "@fcatuhe",
        text: "On fait quoi ?",
        recentGroupMessages: ["@raph: J'ai un bug"],
      }),
      "@raph: J'ai un bug\n@fcatuhe: On fait quoi ?",
    );
  });

  it("detects GFM pipe tables outside fenced code blocks and converts Markdown into Telegram rich blocks", () => {
    assert.equal(hasMarkdownTable("Simple text | with a pipe"), false);
    assert.equal(hasMarkdownTable("```md\n| A | B |\n|---|---|\n| 1 | 2 |\n```"), false);
    assert.equal(hasMarkdownTable("| A | B |\n|---|\n| 1 | 2 |"), false);
    assert.equal(hasMarkdownTable("| A | B |\n|---|---|\n| 1 | 2 |"), true);

    const md = [
      "### Bilan météo",
      "",
      "Voir **LFBD** (*VFR*) `QNH 1018` ~~old~~ [doc](https://example.com) et [local](file:///tmp/x).",
      "",
      "| Terrain | Vent | QNH | Notes |",
      "| :--- | :---: | ---: | --- |",
      "| **LFBD** | `270/12\\|G18` | 1018 | a \\| b |",
      "| LFBP | | 1015 | *IFR* |",
      "",
      "- Point 1",
      "- Point **2**",
      "",
      "1. Étape un",
      "2. Étape deux",
      "",
      "> Note importante",
      "",
      "```ts",
      "const qnh = 1018;",
      "```",
    ].join("\n");

    const blocks = markdownToTelegramRichBlocks(md);
    assert.equal(blocks[0]?.type, "heading");
    if (blocks[0]?.type === "heading") {
      assert.equal(blocks[0].size, 3);
      assert.equal(blocks[0].text, "Bilan météo");
    }

    assert.equal(blocks[1]?.type, "paragraph");
    if (blocks[1]?.type === "paragraph") {
      assert.deepEqual(blocks[1].text, [
        "Voir ",
        { type: "bold", text: "LFBD" },
        " (",
        { type: "italic", text: "VFR" },
        ") ",
        { type: "code", text: "QNH 1018" },
        " ",
        { type: "strikethrough", text: "old" },
        " ",
        { type: "url", text: "doc", url: "https://example.com" },
        " et ",
        { type: "code", text: "local" },
        ".",
      ]);
    }

    assert.equal(blocks[2]?.type, "table");
    if (blocks[2]?.type === "table") {
      assert.equal(blocks[2].is_bordered, true);
      assert.equal(blocks[2].is_striped, true);
      assert.equal(blocks[2].cells.length, 3);
      assert.deepEqual(
        blocks[2].cells[0].map((c) => ({ is_header: c.is_header, align: c.align, text: c.text })),
        [
          { is_header: true, align: "left", text: "Terrain" },
          { is_header: true, align: "center", text: "Vent" },
          { is_header: true, align: "right", text: "QNH" },
          { is_header: true, align: "left", text: "Notes" },
        ],
      );
      assert.deepEqual(blocks[2].cells[1][0].text, { type: "bold", text: "LFBD" });
      assert.deepEqual(blocks[2].cells[1][1].text, { type: "code", text: "270/12\\|G18" });
      assert.equal(blocks[2].cells[1][3].text, "a | b");
      // Empty cell omits `text`
      assert.equal("text" in blocks[2].cells[2][1], false);
      assert.deepEqual(blocks[2].cells[2][3].text, { type: "italic", text: "IFR" });
    }

    assert.equal(blocks[3]?.type, "list");
    assert.equal(blocks[4]?.type, "list");
    if (blocks[4]?.type === "list") {
      assert.equal(blocks[4].items[0].value, 1);
      assert.equal(blocks[4].items[1].value, 2);
    }
    assert.equal(blocks[5]?.type, "blockquote");
    assert.equal(blocks[6]?.type, "pre");
    if (blocks[6]?.type === "pre") {
      assert.equal(blocks[6].language, "ts");
      assert.equal(blocks[6].text, "const qnh = 1018;");
    }

    // >20 columns degrades cleanly to a monospace pre block
    const wideCols = Array.from({ length: 21 }, (_, idx) => `C${idx + 1}`);
    const wideTable = [
      `| ${wideCols.join(" | ")} |`,
      `| ${wideCols.map(() => "---").join(" | ")} |`,
      `| ${wideCols.map((_, idx) => String(idx)).join(" | ")} |`,
    ].join("\n");
    const wideBlocks = markdownToTelegramRichBlocks(wideTable);
    assert.equal(wideBlocks.length, 1);
    assert.equal(wideBlocks[0]?.type, "pre");

    // Inline nesting parses cleanly
    assert.deepEqual(parseInlineRichText("[**gras**](https://azade.dev)"), {
      type: "url",
      url: "https://azade.dev",
      text: { type: "bold", text: "gras" },
    });

    // Oversized table splits across rich messages repeating the header row, and sets skip_entity_detection on emails
    const bigTableMd = [
      "| Col | Valeur |",
      "| --- | --- |",
      "| mail | test@example.com |",
      `| r1 | ${"x".repeat(60)} |`,
      `| r2 | ${"y".repeat(60)} |`,
    ].join("\n");
    const split = splitTelegramRichMessages(markdownToTelegramRichBlocks(bigTableMd), 100);
    assert.ok(split.length >= 2);
    assert.equal(split[0].skip_entity_detection, true);
    for (const msg of split) {
      assert.equal(msg.blocks[0]?.type, "table");
      if (msg.blocks[0]?.type === "table") {
        assert.equal(msg.blocks[0].cells[0][0].is_header, true);
      }
    }

    // Fallback table converter leaves fenced code untouched and aligns real tables
    const fallback = convertMarkdownTablesToCodeBlocks("```md\n| a | b |\n|---|---|\n```\n\n| A | BB |\n|---|---|\n| 1 | 22 |");
    assert.match(fallback, /```md\n\| a \| b \|\n\|---\|---\|\n```/);
    assert.match(fallback, /```\n\| A\s+\| BB\s+\|\n\| --- \| --- \|\n\| 1\s+\| 22\s+\|\n```/);
  });

  it("delivers replies with tables via sendRichMessage, cleans up streaming draft, and falls back to HTML on error", async () => {
    const makeMockClient = (opts: { failRich?: boolean } = {}) => {
      const calls: string[] = [];
      const richPayloads: TelegramRichMessage[] = [];
      const editedTexts: string[] = [];
      const client: TelegramReplyDeliveryClient = {
        async sendMessage(_chatId, text) {
          calls.push(`sendMessage:${text.slice(0, 12)}`);
          return { message_id: 200, date: 1, chat: { id: 1, type: "private" } };
        },
        async editMessageText(_chatId, messageId, text) {
          calls.push(`editMessageText:${messageId}`);
          editedTexts.push(text);
        },
        async sendRichMessage(_chatId, richMessage) {
          calls.push("sendRichMessage");
          if (opts.failRich) throw new Error("Telegram sendRichMessage failed (400): unsupported");
          richPayloads.push(richMessage);
          return { message_id: 300, date: 1, chat: { id: 1, type: "private" } };
        },
        async deleteMessage(_chatId, messageId) {
          calls.push(`deleteMessage:${messageId}`);
        },
      };
      return { client, calls, richPayloads, editedTexts };
    };

    // 1. Plain reply without table stays on standard editMessageText HTML path
    const plain = makeMockClient();
    await deliverTelegramReply({
      client: plain.client,
      chatId: "42",
      text: "Salut **François** !",
      draftMessageId: 10,
    });
    assert.deepEqual(plain.calls, ["editMessageText:10"]);

    // 2. Reply with Markdown table uses sendRichMessage and deletes the plain-text draft
    const tableMd = "Résumé :\n\n| A | B |\n| --- | --- |\n| 1 | 2 |";
    const rich = makeMockClient();
    await deliverTelegramReply({
      client: rich.client,
      chatId: "42",
      text: tableMd,
      draftMessageId: 11,
    });
    assert.deepEqual(rich.calls, ["sendRichMessage", "deleteMessage:11"]);
    assert.equal(rich.richPayloads.length, 1);
    assert.equal(rich.richPayloads[0].blocks[1]?.type, "table");

    // 3. When sendRichMessage fails, falls back cleanly to editing the draft with code-block table
    const fallback = makeMockClient({ failRich: true });
    await deliverTelegramReply({
      client: fallback.client,
      chatId: "42",
      text: tableMd,
      draftMessageId: 12,
    });
    assert.deepEqual(fallback.calls, ["sendRichMessage", "editMessageText:12"]);
    assert.match(fallback.editedTexts[0] ?? "", /```\n\| A/);

    // 4. allowRich: false bypasses sendRichMessage even if text contains a table
    const disabled = makeMockClient();
    await deliverTelegramReply({
      client: disabled.client,
      chatId: "42",
      text: tableMd,
      draftMessageId: 13,
      allowRich: false,
    });
    assert.deepEqual(disabled.calls, ["editMessageText:13"]);
  });

  it("triggers requireMentionInGroup on plain callsign and injects Telegram topic context at session startup", () => {
    assert.equal(matchesCallsign("Huttix, tu peux regarder ?", "Huttix"), true);
    assert.equal(matchesCallsign("salut huttix !", "Huttix"), true);
    assert.equal(matchesCallsign("@Huttix check", "Huttix"), true);
    assert.equal(matchesCallsign("subhuttix ou huttix2", "Huttix"), false);

    const route = telegramRouteSchema.parse({
      id: "huttix-forum",
      chatId: "-1003794126079",
      perTopicSessions: true,
      allowedUserIds: ["7721714219", "1032795608"],
      requireMentionInGroup: false,
      callsign: "Huttix",
      workspaceCwd: "/home/azade/airial/huttix",
      profileId: "huttix",
      topicOverrides: {
        "2": { topicName: "HutMail" },
        "1610": { topicName: "HutNews" },
        "9999": { topicName: "Carré", requireMentionInGroup: true },
      },
    });

    // Explicit topicName override must win over stale Telegram forum_topic_created.name after a rename
    const msgRenamedTopic: TelegramMessage = {
      message_id: 2,
      chat: { id: -1003794126079, type: "supergroup", is_forum: true },
      from: { id: 7721714219, username: "fcatuhe" },
      message_thread_id: 2,
      is_topic_message: true,
      reply_to_message: { message_id: 2, forum_topic_created: { name: "Huttix" } },
      text: "Quel est le topic ?",
    };
    const renamedRoute = resolveEffectiveRouteForTopic({ ...route, agentTitle: "Huttix 🦫" }, msgRenamedTopic);
    assert.equal(renamedRoute?.agentTitle, "Huttix 🦫 · HutMail");

    const msgQuietUnmentioned: TelegramMessage = {
      message_id: 1,
      chat: { id: -1003794126079, type: "supergroup", is_forum: true },
      from: { id: 1032795608, username: "BorisCastor" },
      message_thread_id: 9999,
      is_topic_message: true,
      text: "On part demain matin ?",
    };
    const quietRoute = resolveEffectiveRouteForTopic(route, msgQuietUnmentioned);
    assert.ok(quietRoute);
    assert.equal(quietRoute.requireMentionInGroup, true);
    assert.equal(shouldTriggerRoute(quietRoute, msgQuietUnmentioned, "huttix_bot", 999), false);

    const msgQuietCallsign: TelegramMessage = { ...msgQuietUnmentioned, text: "Huttix, tu peux vérifier la météo ?" };
    assert.equal(shouldTriggerRoute(quietRoute, msgQuietCallsign, "huttix_bot", 999), true);

    const cfg = resolveRouteAgentConfig(
      quietRoute,
      [
        {
          id: "huttix",
          name: "Huttix 🦫",
          provider: "antigravity",
          model: "gemini-4-neon",
          systemPrompt: "Tu es Huttix 🦫.",
        },
      ],
      "HutNews",
    );
    assert.equal(cfg.title, "Huttix 🦫 · HutNews");
    assert.match(cfg.systemPrompt ?? "", /Tu es Huttix 🦫\./);
    assert.match(cfg.systemPrompt ?? "", /topic Telegram « HutNews »/);
  });
});
