import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { PaseoAgentSendOptions, PaseoApi } from "@getpaseo/client";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import {
  type TelegramBridgeClient,
  TelegramBridgeManager,
  type TelegramDaemonActions,
  resolveRouteAgentConfig,
} from "../server/telegram-bridge/bridge.ts";
import type { FallbackChainBridge } from "../server/model-fallback/index.ts";
import { resolveAliasOnChain } from "../server/model-fallback/fallback.ts";
import { fallbackSettingsSchema, resolveFallbackSettings } from "../shared/model-fallback/settings.ts";
import {
  type TelegramMessage,
  type TelegramUpdate,
  buildBotCommands,
  formatStatusMessage,
  parseModelShortcutCommand,
} from "../server/telegram-bridge/format.ts";
import {
  DEFAULT_TELEGRAM_MODEL_SHORTCUTS,
  resolveTelegramModelShortcut,
  resolveTelegramSettings,
  telegramRouteSchema,
  telegramSettingsSchema,
} from "../shared/telegram-bridge/settings.ts";

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("telegram-bridge model shortcuts", () => {
  const managers: TelegramBridgeManager[] = [];

  afterEach(async () => {
    while (managers.length > 0) {
      const m = managers.pop();
      await m?.stop();
    }
  });

  it("defaults to neon, opus, and sol while remaining configurable and strict in schema validation", () => {
    const rawEmpty = telegramSettingsSchema.parse({});
    assert.deepEqual(Object.keys(rawEmpty), ["routes"]);

    const resolvedDefaults = resolveTelegramSettings(rawEmpty);
    assert.deepEqual(resolvedDefaults.modelShortcuts, [
      { name: "neon", provider: "antigravity", model: "gemini-4-neon" },
      { name: "opus", provider: "claude", model: "claude-opus-5-5" },
      { name: "sol", provider: "codex", model: "gpt-6.2-sol" },
    ]);
    assert.deepEqual(Object.keys(DEFAULT_TELEGRAM_MODEL_SHORTCUTS), ["neon", "opus", "sol"]);

    // Custom shortcuts (string shorthands + full objects) override defaults cleanly.
    const custom = resolveTelegramSettings(
      telegramSettingsSchema.parse({
        modelShortcuts: {
          sonnet: "claude/claude-sonnet-5-5",
          fast_codex: {
            provider: "codex",
            model: "gpt-6.2-sol",
            thinkingOptionId: "low",
            modeId: "auto-review",
            description: "Codex rapide",
          },
          pi_opus: "pi/anthropic/claude-opus-5-5",
        },
      }),
    );
    assert.deepEqual(custom.modelShortcuts, [
      { name: "sonnet", provider: "claude", model: "claude-sonnet-5-5" },
      {
        name: "fast_codex",
        provider: "codex",
        model: "gpt-6.2-sol",
        thinkingOptionId: "low",
        modeId: "auto-review",
        description: "Codex rapide",
      },
      { name: "pi_opus", provider: "pi", model: "anthropic/claude-opus-5-5" },
    ]);

    // Explicitly empty object disables all model shortcuts.
    const disabled = resolveTelegramSettings(telegramSettingsSchema.parse({ modelShortcuts: {} }));
    assert.deepEqual(disabled.modelShortcuts, []);

    // Rejects reserved commands, invalid Telegram command names, and malformed target strings.
    assert.throws(() => telegramSettingsSchema.parse({ modelShortcuts: { status: "claude/claude-opus-5-5" } }));
    assert.throws(() => telegramSettingsSchema.parse({ modelShortcuts: { new: "claude/claude-opus-5-5" } }));
    assert.throws(() => telegramSettingsSchema.parse({ modelShortcuts: { stop: "claude/claude-opus-5-5" } }));
    assert.throws(() => telegramSettingsSchema.parse({ modelShortcuts: { "bad-name": "claude/claude-opus-5-5" } }));
    assert.throws(() => telegramSettingsSchema.parse({ modelShortcuts: { Upper: "claude/claude-opus-5-5" } }));
    assert.throws(() => telegramSettingsSchema.parse({ modelShortcuts: { opus: "claude/" } }));
    assert.throws(() => telegramSettingsSchema.parse({ modelShortcuts: { opus: "/claude-opus-5-5" } }));
  });

  it("parses bare, thinking-override, colon, and inline-prompt shortcut invocations without mangling prose", () => {
    const shortcuts = resolveTelegramSettings(telegramSettingsSchema.parse({})).modelShortcuts;

    assert.deepEqual(parseModelShortcutCommand("/opus", shortcuts, "azade_bot"), {
      shortcut: shortcuts[1],
      target: { provider: "claude", model: "claude-opus-5-5" },
      restText: "",
    });
    assert.deepEqual(parseModelShortcutCommand("/OPUS@azade_bot", shortcuts, "azade_bot"), {
      shortcut: shortcuts[1],
      target: { provider: "claude", model: "claude-opus-5-5" },
      restText: "",
    });
    assert.equal(parseModelShortcutCommand("/opus@other_bot", shortcuts, "azade_bot"), null);

    // Bare thinking level after space or colon.
    assert.deepEqual(parseModelShortcutCommand("/opus high", shortcuts, "azade_bot"), {
      shortcut: shortcuts[1],
      target: { provider: "claude", model: "claude-opus-5-5", thinkingOptionId: "high" },
      thinkingOverride: "high",
      restText: "",
    });
    assert.deepEqual(parseModelShortcutCommand("/sol:xhigh", shortcuts, "azade_bot"), {
      shortcut: shortcuts[2],
      target: { provider: "codex", model: "gpt-6.2-sol", thinkingOptionId: "xhigh" },
      thinkingOverride: "xhigh",
      restText: "",
    });

    // Colon thinking + inline prompt.
    assert.deepEqual(parseModelShortcutCommand("/opus:xhigh explique ce bug", shortcuts, "azade_bot"), {
      shortcut: shortcuts[1],
      target: { provider: "claude", model: "claude-opus-5-5", thinkingOptionId: "xhigh" },
      thinkingOverride: "xhigh",
      restText: "explique ce bug",
    });

    // Plain inline prompt (including a prompt starting with a word like "max") stays untouched.
    assert.deepEqual(parseModelShortcutCommand("/opus max 3 phrases stp", shortcuts, "azade_bot"), {
      shortcut: shortcuts[1],
      target: { provider: "claude", model: "claude-opus-5-5" },
      restText: "max 3 phrases stp",
    });
    assert.deepEqual(parseModelShortcutCommand("/neon\ncheck la météo", shortcuts, "azade_bot"), {
      shortcut: shortcuts[0],
      target: { provider: "antigravity", model: "gemini-4-neon" },
      restText: "check la météo",
    });

    // Unknown command or invalid colon level returns null.
    assert.equal(parseModelShortcutCommand("/unknown", shortcuts, "azade_bot"), null);
    assert.equal(parseModelShortcutCommand("/opus:bogus", shortcuts, "azade_bot"), null);
    assert.equal(parseModelShortcutCommand("pas une commande /opus", shortcuts, "azade_bot"), null);

    // Bot commands include built-ins + configured shortcuts.
    const cmds = buildBotCommands([
      ...shortcuts,
      resolveTelegramModelShortcut("deep", {
        provider: "claude",
        model: "claude-opus-5-5",
        thinkingOptionId: "max",
        description: "Opus max",
      }),
    ]);
    assert.deepEqual(
      cmds.map((c) => c.command),
      ["status", "new", "stop", "neon", "opus", "sol", "deep"],
    );
    assert.equal(cmds[3].description, "Modèle antigravity/gemini-4-neon");
    assert.equal(cmds[6].description, "Opus max");
  });

  it("drops stale provider-specific modeId/thinkingOptionId on cross-provider override in resolveRouteAgentConfig", () => {
    const route = telegramRouteSchema.parse({
      id: "azade-dm",
      chatId: "42",
      workspaceCwd: "/home/azade",
      profileId: "azade",
    });
    const profiles = [
      {
        id: "azade",
        name: "Azade 🐐",
        provider: "antigravity",
        model: "gemini-4-neon",
        modeId: "full-access",
        thinkingOptionId: "high",
        systemPrompt: "Tu es Azade 🐐.",
      },
    ];

    // Cross-provider override drops antigravity's full-access mode and high thinking unless explicitly set.
    const toOpus = resolveRouteAgentConfig(route, profiles, "HutMail", {
      provider: "claude",
      model: "claude-opus-5-5",
    });
    assert.equal(toOpus.provider, "claude/claude-opus-5-5");
    assert.equal(toOpus.modeId, undefined);
    assert.equal(toOpus.thinkingOptionId, undefined);
    assert.equal(toOpus.title, "Azade 🐐 · HutMail");
    assert.match(toOpus.systemPrompt ?? "", /Tu es Azade/);

    // Same-provider override preserves profile's modeId & thinkingOptionId unless overridden.
    const sameProvider = resolveRouteAgentConfig(route, profiles, null, {
      provider: "antigravity",
      model: "gemini-4-carbon",
    });
    assert.equal(sameProvider.provider, "antigravity/gemini-4-carbon");
    assert.equal(sameProvider.modeId, "full-access");
    assert.equal(sameProvider.thinkingOptionId, "high");

    // Status message displays queued provider switch when set.
    const statusHtml = formatStatusMessage({
      title: "Azade 🐐",
      status: "idle",
      provider: "antigravity",
      model: "gemini-4-neon",
      thinking: "high",
      pendingModelSwitch: { provider: "claude", model: "claude-opus-5-5", thinkingOptionId: "xhigh" },
      cwd: "/home/azade",
      contextUsedTokens: null,
      contextMaxTokens: null,
      pendingPermissions: 0,
      quotas: [],
    });
    assert.match(statusHtml, /🤖 <code>antigravity \/ gemini-4-neon<\/code> \(high\)/);
    assert.match(statusHtml, /↪️ Prochain message : <code>claude \/ claude-opus-5-5<\/code> \(xhigh\)/);
  });

  interface HarnessAgent {
    id: string;
    status: "initializing" | "idle" | "running" | "error" | "closed";
    provider: string;
    model: string | null;
    thinkingOptionId: string | null;
    modeId: string | null;
    archivedAt: string | null;
    timeline: AgentTimelineItem[];
  }

  function createHarness(
    options: {
      initialAgent?: HarnessAgent | null;
      modelShortcuts?: Record<string, string | { provider: string; model?: string; thinkingOptionId?: string; modeId?: string }>;
      failProviderSwitch?: boolean;
      fallbackBridge?: FallbackChainBridge;
    } = {},
  ) {
    let activeAgent: HarnessAgent | null = options.initialAgent ?? null;
    const syncedCommands: Array<ReadonlyArray<{ command: string; description: string }>> = [];
    const sentMessages: Array<{ text: string; rawHtml?: boolean }> = [];
    const createdAgents: Array<{ config: Record<string, unknown>; title?: string }> = [];
    const agentSends: Array<{ agentId: string; text: string; options?: PaseoAgentSendOptions }> = [];
    const modelChanges: Array<{ agentId: string; modelId: string | null; expectedProvider?: string }> = [];
    const thinkingChanges: Array<{ agentId: string; thinkingOptionId: string | null; expectedProvider?: string }> = [];
    const modeChanges: Array<{ agentId: string; modeId: string; expectedProvider?: string }> = [];
    const providerSwitches: Array<{
      agentId: string;
      provider: string;
      model?: string | null;
      modeId?: string | null;
      thinkingOptionId?: string | null;
      text: string;
    }> = [];

    let nextMessageId = 100;
    let nextUpdateId = 1;
    let timelineHandler: ((event: { event: Record<string, unknown> }) => void) | null = null;
    const pendingUpdates: TelegramUpdate[][] = [];
    let wake: (() => void) | null = null;

    const client = {
      async getMe() {
        return { id: 777, is_bot: true, first_name: "Azade", username: "azade_bot" };
      },
      async syncBotCommands(commands: ReadonlyArray<{ command: string; description: string }>) {
        syncedCommands.push(commands);
      },
      async sendChatAction() {},
      async sendMessage(
        chatId: string,
        text: string,
        opts?: { topicId?: number; replyToMessageId?: number; html?: boolean; rawHtml?: boolean },
      ) {
        sentMessages.push({ text, rawHtml: opts?.rawHtml });
        return { message_id: nextMessageId++, date: 1, chat: { id: Number(chatId), type: "private" as const } };
      },
      async editMessageText() {},
      async sendRichMessage(chatId: string) {
        return { message_id: nextMessageId++, date: 1, chat: { id: Number(chatId), type: "private" as const } };
      },
      async deleteMessage() {},
      async downloadFileStream(): Promise<ReadableStream<Uint8Array>> {
        throw new Error("unused");
      },
      async downloadFileWithMeta() {
        throw new Error("unused");
      },
      async getUpdates(_offset: number, _timeout: number, signal?: AbortSignal): Promise<TelegramUpdate[]> {
        const batch = pendingUpdates.shift();
        if (batch) return batch;
        await new Promise<void>((resolve) => {
          wake = resolve;
          if (signal?.aborted) resolve();
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        wake = null;
        return [];
      },
    } as unknown as TelegramBridgeClient;

    const paseo = {
      agents: {
        list: async () => ({
          entries: activeAgent
            ? [
                {
                  agent: {
                    id: activeAgent.id,
                    archivedAt: activeAgent.archivedAt,
                    metadata: { "telegram-bridge.route": "azade-dm" },
                  },
                },
              ]
            : [],
          pageInfo: { nextCursor: null },
        }),
        ref: (id: string) => ({
          refresh: async () => {
            if (!activeAgent || activeAgent.id !== id) return null;
            return {
              agent: {
                id: activeAgent.id,
                title: "Azade 🐐",
                status: activeAgent.status,
                provider: activeAgent.provider,
                model: activeAgent.model,
                currentModeId: activeAgent.modeId,
                thinkingOptionId: activeAgent.thinkingOptionId,
                runtimeInfo: {
                  provider: activeAgent.provider,
                  model: activeAgent.model,
                  thinkingOptionId: activeAgent.thinkingOptionId,
                },
                cwd: "/home/azade",
                archivedAt: activeAgent.archivedAt,
                metadata: { "telegram-bridge.route": "azade-dm" },
                pendingPermissions: [],
              },
            };
          },
          send: async (text: string, opts?: PaseoAgentSendOptions) => {
            agentSends.push({ agentId: id, text, options: opts });
            if (activeAgent) {
              activeAgent.status = "running";
              activeAgent.timeline.push({ type: "user_message", text } as AgentTimelineItem);
            }
          },
          archive: async () => {
            if (activeAgent && activeAgent.id === id) {
              activeAgent.archivedAt = new Date().toISOString();
              activeAgent = null;
            }
          },
          setMetadata: async () => {},
          timeline: {
            subscribe: (handler: (event: { event: Record<string, unknown> }) => void) => {
              timelineHandler = handler;
              return Object.assign(
                () => {
                  if (timelineHandler === handler) timelineHandler = null;
                },
                { ready: Promise.resolve() },
              );
            },
            refetch: async () => ({
              entries: (activeAgent?.timeline ?? []).map((item) => ({ item })),
            }),
          },
        }),
      },
      workspaces: {
        open: async () => ({
          agents: {
            create: async (req: { config: Record<string, unknown>; title?: string }) => {
              createdAgents.push(req);
              const providerSpec = String(req.config.provider ?? "");
              const slashIdx = providerSpec.indexOf("/");
              const provider = slashIdx === -1 ? providerSpec : providerSpec.slice(0, slashIdx);
              const model = slashIdx === -1 ? null : providerSpec.slice(slashIdx + 1);
              activeAgent = {
                id: `agent-${createdAgents.length}`,
                status: "idle",
                provider,
                model,
                thinkingOptionId: typeof req.config.thinkingOptionId === "string" ? req.config.thinkingOptionId : null,
                modeId: typeof req.config.modeId === "string" ? req.config.modeId : null,
                archivedAt: null,
                timeline: [],
              };
              return { id: activeAgent.id };
            },
          },
        }),
      },
      config: {
        get: async () => ({
          config: {
            agentProfiles: [
              {
                id: "azade",
                name: "Azade 🐐",
                provider: "antigravity",
                model: "gemini-4-neon",
                modeId: "full-access",
                thinkingOptionId: "high",
                systemPrompt: "Tu es Azade 🐐.",
              },
            ],
          },
        }),
      },
      providers: {
        listModels: async () => ({ models: [] }),
        listUsage: async () => ({ providers: [] }),
      },
    } as unknown as PaseoApi;

    const daemonActions: TelegramDaemonActions = {
      async cancelAgent() {},
      async startDictationStream() {},
      sendDictationStreamChunk() {},
      async finishDictationStream(id) {
        return { dictationId: id, text: "" };
      },
      async setAgentModel(agentId, modelId, opts) {
        modelChanges.push({ agentId, modelId, expectedProvider: opts?.expectedProvider });
        if (activeAgent && activeAgent.id === agentId) activeAgent.model = modelId;
      },
      async setAgentThinkingOption(agentId, thinkingOptionId, opts) {
        thinkingChanges.push({ agentId, thinkingOptionId, expectedProvider: opts?.expectedProvider });
        if (activeAgent && activeAgent.id === agentId) activeAgent.thinkingOptionId = thinkingOptionId;
      },
      async setAgentMode(agentId, modeId, opts) {
        modeChanges.push({ agentId, modeId, expectedProvider: opts?.expectedProvider });
        if (activeAgent && activeAgent.id === agentId) activeAgent.modeId = modeId;
      },
      async switchAgentProvider(agentId, opts) {
        providerSwitches.push({
          agentId,
          provider: opts.provider,
          model: opts.model,
          modeId: opts.modeId,
          thinkingOptionId: opts.thinkingOptionId,
          text: opts.text,
        });
        if (options.failProviderSwitch) {
          throw new Error("Provider codex unavailable");
        }
        if (activeAgent && activeAgent.id === agentId) {
          activeAgent.provider = opts.provider;
          activeAgent.model = opts.model ?? null;
          activeAgent.modeId = opts.modeId ?? null;
          activeAgent.thinkingOptionId = opts.thinkingOptionId ?? null;
          activeAgent.status = "running";
          activeAgent.timeline.push({ type: "user_message", text: opts.text } as AgentTimelineItem);
        }
      },
    };

    const manager = new TelegramBridgeManager(
      async () => paseo,
      async () => daemonActions,
      {
        createClient: () => client,
        ...(options.fallbackBridge ? { fallbackBridge: options.fallbackBridge } : {}),
      },
    );
    managers.push(manager);

    const settings = telegramSettingsSchema.parse({
      ...(options.modelShortcuts !== undefined ? { modelShortcuts: options.modelShortcuts } : {}),
      routes: [
        {
          id: "azade-dm",
          chatId: "42",
          allowedUserIds: ["42"],
          workspaceCwd: "/home/azade",
          profileId: "azade",
          botToken: "TEST",
          partialUpdates: false,
          ...(options.initialAgent ? { agentId: options.initialAgent.id } : {}),
        },
      ],
    });

    const pushText = (text: string) => {
      const msg: TelegramMessage = {
        message_id: nextUpdateId + 10,
        date: 1700000000,
        from: { id: 42, first_name: "François", username: "fcatuhe" },
        chat: { id: 42, type: "private" },
        text,
      };
      pendingUpdates.push([{ update_id: nextUpdateId++, message: msg }]);
      wake?.();
    };

    const finishTurn = (replyText: string) => {
      if (activeAgent) {
        activeAgent.status = "idle";
        activeAgent.timeline.push({ type: "assistant_message", text: replyText } as AgentTimelineItem);
      }
      timelineHandler?.({ event: { type: "timeline", item: { type: "assistant_message", text: replyText } } });
      timelineHandler?.({ event: { type: "turn_completed" } });
    };

    return {
      manager,
      settings,
      syncedCommands,
      sentMessages,
      createdAgents,
      agentSends,
      modelChanges,
      thinkingChanges,
      modeChanges,
      providerSwitches,
      pushText,
      finishTurn,
      getActiveAgent: () => activeAgent,
      hasTimelineSubscriber: () => timelineHandler !== null,
    };
  }

  it("syncs default neon/opus/sol bot commands, sets model before first message, and creates the agent with that override", async () => {
    const h = createHarness({ initialAgent: null });
    await h.manager.applySettings(h.settings);
    await waitFor(() => h.syncedCommands.length === 1);
    assert.deepEqual(
      h.syncedCommands[0].map((c) => c.command),
      ["status", "new", "stop", "neon", "opus", "sol"],
    );

    // Bare /opus before any agent exists stores pending override without creating an agent yet.
    h.pushText("/opus");
    await waitFor(() => h.sentMessages.length === 1);
    assert.match(h.sentMessages[0].text, /Modèle défini.*claude \/ claude-opus-5-5/);
    assert.equal(h.createdAgents.length, 0);

    // /status reflects the pending model override cleanly.
    h.pushText("/status");
    await waitFor(() => h.sentMessages.length === 2);
    assert.match(h.sentMessages[1].text, /🤖 <code>claude \/ claude-opus-5-5<\/code>/);

    // Next message creates the agent directly on claude/claude-opus-5-5 without antigravity's modeId.
    h.pushText("Salut Opus");
    await waitFor(() => h.createdAgents.length === 1 && h.agentSends.length === 1 && h.hasTimelineSubscriber());
    assert.equal(h.createdAgents[0].config.provider, "claude/claude-opus-5-5");
    assert.equal(h.createdAgents[0].config.modeId, undefined);
    assert.equal(h.createdAgents[0].config.thinkingOptionId, undefined);
    assert.equal(h.agentSends[0].text, "Salut Opus");

    h.finishTurn("Bonjour François !");
    await waitFor(() => h.sentMessages.length === 3);
    assert.equal(h.sentMessages[2].text, "Bonjour François !");
  });

  it("switches same-provider models/thinking immediately, stages cross-provider switches for the next message, and cancels cleanly", async () => {
    const h = createHarness({
      initialAgent: {
        id: "agent-1",
        status: "idle",
        provider: "antigravity",
        model: "gemini-4-neon",
        thinkingOptionId: "high",
        modeId: "full-access",
        archivedAt: null,
        timeline: [],
      },
    });
    await h.manager.applySettings(h.settings);
    await waitFor(() => h.syncedCommands.length === 1);

    // Same-provider thinking change applies immediately via setAgentThinkingOption.
    h.pushText("/neon xhigh");
    await waitFor(() => h.sentMessages.length === 1);
    assert.deepEqual(h.thinkingChanges, [{ agentId: "agent-1", thinkingOptionId: "xhigh", expectedProvider: "antigravity" }]);
    assert.equal(h.modelChanges.length, 0);
    assert.match(h.sentMessages[0].text, /Modèle actif.*antigravity \/ gemini-4-neon.*\(xhigh\)/);

    // Cross-provider bare /opus stages a pending provider switch and shows it in /status.
    h.pushText("/opus");
    await waitFor(() => h.sentMessages.length === 2);
    assert.match(h.sentMessages[1].text, /Bascule prête vers.*claude \/ claude-opus-5-5/);

    h.pushText("/status");
    await waitFor(() => h.sentMessages.length === 3);
    assert.match(h.sentMessages[2].text, /↪️ Prochain message : <code>claude \/ claude-opus-5-5<\/code>/);

    // Sending /neon cancels the pending switch since we are already on antigravity/gemini-4-neon.
    h.pushText("/neon");
    await waitFor(() => h.sentMessages.length === 4);
    assert.match(h.sentMessages[3].text, /Bascule annulée.*antigravity \/ gemini-4-neon/);

    // Stage /opus again, then send a message -> switches provider atomically via switchAgentProvider and streams reply.
    h.pushText("/opus");
    await waitFor(() => h.sentMessages.length === 5);

    h.pushText("Analyse ce diff");
    await waitFor(() => h.providerSwitches.length === 1 && h.hasTimelineSubscriber());
    assert.deepEqual(h.providerSwitches[0], {
      agentId: "agent-1",
      provider: "claude",
      model: "claude-opus-5-5",
      modeId: undefined,
      thinkingOptionId: undefined,
      text: "Analyse ce diff",
    });
    assert.equal(h.agentSends.length, 0);

    h.finishTurn("Voici l'analyse.");
    await waitFor(() => h.sentMessages.length === 6);
    assert.equal(h.sentMessages[5].text, "Voici l'analyse.");
  });

  it("supports inline /sol <prompt>, /opus:xhigh <prompt>, queuing during an active turn, /new reset, and error recovery", async () => {
    const h = createHarness({
      initialAgent: {
        id: "agent-1",
        status: "idle",
        provider: "antigravity",
        model: "gemini-4-neon",
        thinkingOptionId: "high",
        modeId: "full-access",
        archivedAt: null,
        timeline: [],
      },
    });
    await h.manager.applySettings(h.settings);
    await waitFor(() => h.syncedCommands.length === 1);

    // Inline /sol <prompt> switches provider immediately and strips the /sol prefix.
    h.pushText("/sol check le build");
    await waitFor(() => h.providerSwitches.length === 1 && h.hasTimelineSubscriber());
    assert.equal(h.providerSwitches[0].provider, "codex");
    assert.equal(h.providerSwitches[0].model, "gpt-6.2-sol");
    assert.equal(h.providerSwitches[0].text, "check le build");

    // While turn 1 is still active on codex, /opus:xhigh + prompt queues instead of steering the old provider.
    h.pushText("/opus:xhigh explique ensuite");
    // Give the serial dispatch loop a tick to enqueue the message.
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(h.providerSwitches.length, 1);
    assert.equal(h.agentSends.length, 0);

    // Finishing turn 1 drains the queued prompt and switches to claude/claude-opus-5-5 (xhigh).
    h.finishTurn("Build OK.");
    await waitFor(() => h.sentMessages.length === 1 && h.providerSwitches.length === 2 && h.hasTimelineSubscriber());
    assert.equal(h.sentMessages[0].text, "Build OK.");
    assert.deepEqual(h.providerSwitches[1], {
      agentId: "agent-1",
      provider: "claude",
      model: "claude-opus-5-5",
      modeId: undefined,
      thinkingOptionId: "xhigh",
      text: "explique ensuite",
    });
    h.finishTurn("Explication prête.");
    await waitFor(() => h.sentMessages.length === 2);

    // /new clears any staged pendingModelSwitch back to the route's default profile.
    h.pushText("/sol");
    await waitFor(() => h.sentMessages.length === 3);
    h.pushText("/new");
    await waitFor(() => h.sentMessages.length === 4);
    h.pushText("Nouveau départ");
    await waitFor(() => h.createdAgents.length === 1);
    assert.equal(h.createdAgents[0].config.provider, "antigravity/gemini-4-neon");
    assert.equal(h.createdAgents[0].config.modeId, "full-access");
  });

  it("clears pendingModelSwitch when switchAgentProvider fails so later messages are not wedged", async () => {
    const h = createHarness({
      initialAgent: {
        id: "agent-1",
        status: "idle",
        provider: "antigravity",
        model: "gemini-4-neon",
        thinkingOptionId: "high",
        modeId: "full-access",
        archivedAt: null,
        timeline: [],
      },
      failProviderSwitch: true,
    });
    await h.manager.applySettings(h.settings);
    await waitFor(() => h.syncedCommands.length === 1);

    h.pushText("/sol test erreur");
    await waitFor(() => h.sentMessages.length === 1);
    assert.match(h.sentMessages[0].text, /Provider codex unavailable/);

    // Subsequent normal message runs on the existing agent without retrying the failed switch.
    h.pushText("Message normal");
    await waitFor(() => h.agentSends.length === 1 && h.hasTimelineSubscriber());
    assert.equal(h.agentSends[0].text, "Message normal");
    assert.equal(h.providerSwitches.length, 1);
  });

  it("uses shared fallback chain aliases and notifies the user when a requested alias falls back to the next model", async () => {
    const chainSettings = resolveFallbackSettings(
      fallbackSettingsSchema.parse({
        rules: [
          {
            id: "default",
            chain: [
              { provider: "antigravity", model: "gemini-4-neon", alias: "neon" },
              { provider: "claude", model: "claude-opus-5-5", alias: "opus" },
              { provider: "codex", model: "gpt-6.2-sol", alias: "sol" },
            ],
          },
        ],
      }),
    );
    const exhausted = new Set<string>(["antigravity/gemini-4-neon"]);
    const reasons = new Map<string, string>([["antigravity/gemini-4-neon", "HTTP 429 rate limit"]]);
    const fallbackBridge: FallbackChainBridge = {
      async ensureLoaded() {},
      getShortcuts: () => [
        { name: "neon", provider: "antigravity", model: "gemini-4-neon" },
        { name: "opus", provider: "claude", model: "claude-opus-5-5" },
        { name: "sol", provider: "codex", model: "gpt-6.2-sol" },
      ],
      resolveAlias: (alias, extra) => {
        const combined = new Set(exhausted);
        if (extra) for (const k of extra) combined.add(k);
        return resolveAliasOnChain(chainSettings.rules[0], alias, combined, reasons);
      },
      markTargetUnavailable: (target, reason) => {
        const key = target.model ? `${target.provider}/${target.model}` : target.provider;
        exhausted.add(key);
        reasons.set(key, reason);
      },
      onChange: () => () => {},
    };

    const h = createHarness({
      fallbackBridge,
      initialAgent: {
        id: "agent-1",
        status: "idle",
        provider: "antigravity",
        model: "gemini-4-neon",
        thinkingOptionId: "high",
        modeId: "full-access",
        archivedAt: null,
        timeline: [],
      },
    });
    await h.manager.applySettings(h.settings);
    await waitFor(() => h.syncedCommands.length === 1);
    assert.deepEqual(
      h.syncedCommands[0].map((c) => c.command),
      ["status", "new", "stop", "neon", "opus", "sol"],
    );

    // Requesting /neon while neon is exhausted falls back to opus and informs the user.
    h.pushText("/neon explique ce bug");
    await waitFor(() => h.sentMessages.length >= 1 && h.providerSwitches.length === 1 && h.hasTimelineSubscriber());
    assert.match(h.sentMessages[0].text, /\/neon.*indisponible.*429.*opus.*claude \/ claude-opus-5-5/i);
    assert.equal(h.providerSwitches[0].provider, "claude");
    assert.equal(h.providerSwitches[0].model, "claude-opus-5-5");
    assert.equal(h.providerSwitches[0].text, "explique ce bug");
    h.finishTurn("Voici l'explication.");
    await waitFor(() => h.sentMessages.length === 2);
  });
});
