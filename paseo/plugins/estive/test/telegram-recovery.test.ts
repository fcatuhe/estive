import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import type { PaseoAgentSendOptions, PaseoApi } from "@getpaseo/client";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { type TelegramBridgeClient, TelegramBridgeManager } from "../server/telegram-bridge/bridge.ts";
import type { TelegramMessage, TelegramUpdate } from "../server/telegram-bridge/format.ts";
import {
  FilePendingReplyStore,
  PENDING_REPLY_TTL_MS,
  type PendingTurnReply,
  defaultPendingRepliesPath,
} from "../server/telegram-bridge/pending-store.ts";
import { telegramSettingsSchema } from "../shared/telegram-bridge/settings.ts";

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("telegram-bridge restart recovery", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "estive-tg-recovery-")));
  const managers: TelegramBridgeManager[] = [];

  afterEach(async () => {
    while (managers.length > 0) {
      const m = managers.pop();
      await m?.stop();
    }
  });

  after(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("resolves defaultPendingRepliesPath using XDG_STATE_HOME with ~/.local/state fallback", () => {
    assert.equal(
      defaultPendingRepliesPath({ XDG_STATE_HOME: "/custom/state" }, "/home/alice"),
      "/custom/state/estive/telegram-bridge-pending.json",
    );
    assert.equal(defaultPendingRepliesPath({}, "/home/alice"), "/home/alice/.local/state/estive/telegram-bridge-pending.json");
  });

  it("persists pending replies atomically, removes the file when empty, and prunes expired or corrupt entries", async () => {
    const stateFile = join(root, "unit-store", "telegram-bridge-pending.json");
    const store = new FilePendingReplyStore(stateFile, { ttlMs: 1_000 });

    // Clean start: missing file returns [] without creating anything on disk.
    assert.deepEqual(await store.load(10_000), []);
    assert.equal(existsSync(stateFile), false);
    assert.equal(existsSync(join(root, "unit-store")), false);

    const entry: PendingTurnReply = {
      routeId: "azade-dm",
      effectiveRouteId: "azade-dm",
      agentId: "agent-1",
      chatId: "42",
      isForum: false,
      topicLabel: null,
      replyToMessageId: 100,
      draftMessageId: 200,
      steerCount: 1,
      startedAt: 10_000,
    };
    await store.upsert(entry);
    assert.equal(existsSync(stateFile), true);
    if (process.platform !== "win32") {
      assert.equal(statSync(stateFile).mode & 0o777, 0o600);
      assert.equal(statSync(join(root, "unit-store")).mode & 0o777, 0o700);
    }

    // Fresh store instance reads persisted entry back.
    const reloaded = new FilePendingReplyStore(stateFile, { ttlMs: 1_000 });
    assert.deepEqual(await reloaded.load(10_500), [entry]);

    // Removing the last entry deletes the backing file completely.
    await reloaded.remove("azade-dm");
    assert.equal(existsSync(stateFile), false);

    // Expired entries are pruned on load and clean up the file.
    await reloaded.upsert({ ...entry, startedAt: 1_000 });
    assert.equal(existsSync(stateFile), true);
    const expiredCheck = new FilePendingReplyStore(stateFile, { ttlMs: 1_000 });
    assert.deepEqual(await expiredCheck.load(1_000 + 2_000), []);
    assert.equal(existsSync(stateFile), false);

    // Corrupt JSON is reset gracefully without throwing.
    const corruptFile = join(root, "corrupt-store", "pending.json");
    const corruptStore = new FilePendingReplyStore(corruptFile);
    await corruptStore.upsert(entry);
    writeFileSync(corruptFile, "{not valid json");
    const origError = console.error;
    console.error = () => {};
    try {
      assert.deepEqual(await new FilePendingReplyStore(corruptFile).load(10_500), []);
    } finally {
      console.error = origError;
    }
    assert.equal(existsSync(corruptFile), false);
    assert.equal(PENDING_REPLY_TTL_MS, 24 * 60 * 60 * 1000);
  });

  interface HarnessAgentState {
    status: "initializing" | "idle" | "running" | "error" | "closed";
    archivedAt: string | null;
    timeline: AgentTimelineItem[];
    refreshStatuses?: Array<"initializing" | "idle" | "running" | "error" | "closed">;
    notFound?: boolean;
  }

  function createHarness(name: string, routeOverrides: Record<string, unknown> = {}) {
    const dir = join(root, name);
    const stateFile = join(dir, "state", "telegram-bridge-pending.json");
    const agentState: HarnessAgentState = {
      status: "idle",
      archivedAt: null,
      timeline: [],
    };
    const sends: Array<{ text: string; options?: PaseoAgentSendOptions }> = [];
    const sentMessages: Array<{
      chatId: string;
      text: string;
      topicId?: number;
      replyToMessageId?: number;
      html?: boolean;
      messageId: number;
    }> = [];
    const editedMessages: Array<{ chatId: string; messageId: number; text: string; html?: boolean }> = [];
    let getPaseoCalls = 0;
    let nextMessageId = 500;
    let nextUpdateId = 1;
    let timelineHandler: ((event: { event: Record<string, unknown> }) => void) | null = null;
    let pendingUpdates: TelegramUpdate[][] = [];
    let wake: (() => void) | null = null;

    const makeClient = (): TelegramBridgeClient =>
      ({
        async getMe() {
          return { id: 777, is_bot: true, first_name: "Azade", username: "azade_bot" };
        },
        async syncBotCommands() {},
        async sendChatAction() {},
        async sendMessage(
          chatId: string,
          text: string,
          options?: { topicId?: number; replyToMessageId?: number; html?: boolean; rawHtml?: boolean },
        ) {
          const messageId = nextMessageId++;
          sentMessages.push({
            chatId,
            text,
            topicId: options?.topicId,
            replyToMessageId: options?.replyToMessageId,
            html: options?.html,
            messageId,
          });
          return { message_id: messageId, date: 1, chat: { id: Number(chatId), type: "private" as const } };
        },
        async editMessageText(chatId: string, messageId: number, text: string, options?: { html?: boolean }) {
          editedMessages.push({ chatId, messageId, text, html: options?.html });
        },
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
      }) as unknown as TelegramBridgeClient;

    const paseo = {
      agents: {
        list: async () => ({ entries: [], pageInfo: { nextCursor: null } }),
        ref: (id: string) => ({
          refresh: async () => {
            if (agentState.notFound) {
              throw new Error(`Agent not found: ${id}`);
            }
            const nextStatus = agentState.refreshStatuses?.shift() ?? agentState.status;
            agentState.status = nextStatus;
            return {
              agent: {
                id,
                status: nextStatus,
                archivedAt: agentState.archivedAt,
                metadata: {},
              },
            };
          },
          send: async (text: string, options?: PaseoAgentSendOptions) => {
            sends.push({ text, options });
            agentState.status = "running";
            agentState.timeline.push({ type: "user_message", text } as AgentTimelineItem);
          },
          archive: async () => {
            agentState.archivedAt = new Date().toISOString();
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
              entries: agentState.timeline.map((item) => ({ item })),
            }),
          },
        }),
      },
      workspaces: { open: async () => ({ agents: { create: async () => ({ id: "agent-1" }) } }) },
      config: { get: async () => ({ config: {} }) },
    } as unknown as PaseoApi;

    const settings = telegramSettingsSchema.parse({
      routes: [
        {
          id: "azade-dm",
          chatId: "42",
          allowedUserIds: ["42"],
          workspaceCwd: dir,
          provider: "antigravity/gemini-4-neon",
          botToken: "TEST",
          agentId: "agent-1",
          partialUpdates: false,
          ...routeOverrides,
        },
      ],
    });

    const spawnManager = async (nowMs = 1_700_000_000_000) => {
      const store = new FilePendingReplyStore(stateFile);
      const manager = new TelegramBridgeManager(
        async () => {
          getPaseoCalls += 1;
          return paseo;
        },
        async () => ({
          cancelAgent: async () => {
            agentState.status = "idle";
          },
          transcribeAudio: async () => "",
        }),
        {
          createClient: makeClient,
          pendingStore: store,
          now: () => new Date(nowMs),
        },
      );
      managers.push(manager);
      await manager.applySettings(settings);
      return { manager, store };
    };

    const push = (...messages: TelegramMessage[]) => {
      pendingUpdates.push(messages.map((message) => ({ update_id: nextUpdateId++, message })));
      wake?.();
    };

    const emitTimeline = (item: AgentTimelineItem) => {
      agentState.timeline.push(item);
      timelineHandler?.({ event: { type: "timeline", item } });
    };

    const completeTurn = (finalText?: string) => {
      if (finalText !== undefined) {
        agentState.timeline.push({ type: "assistant_message", text: finalText } as AgentTimelineItem);
      }
      agentState.status = "idle";
      timelineHandler?.({ event: { type: "turn_completed" } });
    };

    return {
      stateFile,
      agentState,
      sends,
      sentMessages,
      editedMessages,
      settings,
      getPaseoCalls: () => getPaseoCalls,
      hasActiveSubscription: () => timelineHandler !== null,
      spawnManager,
      push,
      emitTimeline,
      completeTurn,
    };
  }

  it("does not connect to Paseo at startup when no pending replies exist", async () => {
    const h = createHarness("clean-boot");
    const { manager } = await h.spawnManager();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h.getPaseoCalls(), 0);
    assert.equal(existsSync(h.stateFile), false);
    await manager.stop();
  });

  it("re-attaches to a still-running agent after plugin reload and edits the existing draft bubble on completion", async () => {
    const h = createHarness("reload-running", { partialUpdates: true, editThrottleMs: 400 });
    const { manager: m1 } = await h.spawnManager();

    h.push({ message_id: 10, date: 1, from: { id: 42 }, chat: { id: 42, type: "private" }, text: "Installe hey-cli" });
    await waitFor(() => h.sends.length === 1);

    // Agent sends a preview bubble before reloading the estive plugin mid-turn.
    h.emitTimeline({ type: "tool_call", name: "run_command", status: "running" } as AgentTimelineItem);
    await waitFor(() => h.sentMessages.length === 1);
    const draftId = h.sentMessages[0].messageId;
    await waitFor(() => existsSync(h.stateFile));

    // Simulate `paseo plugin reload estive`: stop manager 1 while agent stays running.
    await m1.stop();
    assert.equal(h.hasActiveSubscription(), false);
    assert.equal(existsSync(h.stateFile), true);

    // Start manager 2: should re-attach to the running agent without resending the prompt.
    const { manager: m2 } = await h.spawnManager();
    await waitFor(() => h.hasActiveSubscription());
    assert.equal(h.sends.length, 1);

    // Agent finishes after the reload: manager 2 edits the original draft bubble and deletes state file.
    h.completeTurn("C'est en place côté host et côté Airial.");
    await waitFor(() => h.editedMessages.length === 1);
    assert.equal(h.editedMessages[0].messageId, draftId);
    assert.equal(h.editedMessages[0].text, "C'est en place côté host et côté Airial.");
    assert.equal(h.sentMessages.length, 1);
    await waitFor(() => !existsSync(h.stateFile));
    await m2.stop();
  });

  it("delivers the authoritative reply on startup when the turn already completed during downtime", async () => {
    const h = createHarness("restart-after-idle", { replyToMessageInPrivate: true });
    const { manager: m1 } = await h.spawnManager();

    h.push({ message_id: 77, date: 1, from: { id: 42 }, chat: { id: 42, type: "private" }, text: "Fais le point" });
    await waitFor(() => h.sends.length === 1);
    await waitFor(() => existsSync(h.stateFile));

    // Stop bridge before the turn finishes.
    await m1.stop();
    assert.equal(existsSync(h.stateFile), true);

    // Agent finishes and even hibernates (`closed`) while the bridge is down.
    h.agentState.timeline.push({ type: "assistant_message", text: "Tout est prêt !" } as AgentTimelineItem);
    h.agentState.status = "closed";

    // Restart bridge: delivers the reply citing message 77 and deletes the pending file.
    const { manager: m2 } = await h.spawnManager();
    await waitFor(() => h.sentMessages.length === 1);
    assert.equal(h.sentMessages[0].text, "Tout est prêt !");
    assert.equal(h.sentMessages[0].replyToMessageId, 77);
    await waitFor(() => !existsSync(h.stateFile));
    await m2.stop();
  });

  it("handles the race where an agent transitions running -> idle during subscription attach", async () => {
    const h = createHarness("race-attach");
    const { manager: m1 } = await h.spawnManager();

    h.push({ message_id: 12, date: 1, from: { id: 42 }, chat: { id: 42, type: "private" }, text: "Ping" });
    await waitFor(() => h.sends.length === 1);
    await m1.stop();

    // First refresh sees `running`, second refresh right after subscribe sees `idle` with final text.
    h.agentState.timeline.push({ type: "assistant_message", text: "Pong !" } as AgentTimelineItem);
    h.agentState.refreshStatuses = ["running", "idle"];

    const { manager: m2 } = await h.spawnManager();
    await waitFor(() => h.sentMessages.length === 1);
    assert.equal(h.sentMessages[0].text, "Pong !");
    await waitFor(() => !existsSync(h.stateFile));
    await m2.stop();
  });

  it("recovers forum perTopicSessions replies into the original topic and preserves steerCount", async () => {
    const h = createHarness("forum-topic-steer", {
      id: "azade-forum",
      chatId: "-1003430407760",
      perTopicSessions: true,
      requireMentionInGroup: false,
      activeTurnBehavior: "steer",
      topicOverrides: {
        "879": { topicName: "Météo" },
      },
    });
    const { manager: m1 } = await h.spawnManager();

    const forumChat = { id: -1003430407760, type: "supergroup" as const, is_forum: true };
    h.push({
      message_id: 201,
      date: 1,
      from: { id: 42 },
      chat: forumChat,
      is_topic_message: true,
      message_thread_id: 879,
      text: "Première question",
    });
    await waitFor(() => h.sends.length === 1);

    // Agent emits first part, then user steers before reload.
    h.agentState.timeline.push({ type: "assistant_message", text: "Partie 1." } as AgentTimelineItem);
    h.push({
      message_id: 202,
      date: 2,
      from: { id: 42 },
      chat: forumChat,
      is_topic_message: true,
      message_thread_id: 879,
      text: "Ajoute aussi ceci",
    });
    await waitFor(() => h.sends.length === 2);
    await m1.stop();

    // Turn finishes offline after steer.
    h.agentState.timeline.push({ type: "assistant_message", text: "Partie 2." } as AgentTimelineItem);
    h.agentState.status = "idle";

    const { manager: m2 } = await h.spawnManager();
    await waitFor(() => h.sentMessages.length === 2);
    assert.equal(h.sentMessages[0].chatId, "-1003430407760");
    assert.equal(h.sentMessages[0].topicId, 879);
    assert.equal(h.sentMessages[0].text, "Partie 1.");
    assert.equal(h.sentMessages[1].chatId, "-1003430407760");
    assert.equal(h.sentMessages[1].topicId, 879);
    assert.equal(h.sentMessages[1].text, "Partie 2.");
    await waitFor(() => !existsSync(h.stateFile));
    await m2.stop();
  });

  it("clears pending state on /stop, /new, and archived or missing agents without ghost deliveries", async () => {
    const h = createHarness("cancel-and-cleanup");
    const { manager: m1 } = await h.spawnManager();

    h.push({ message_id: 1, date: 1, from: { id: 42 }, chat: { id: 42, type: "private" }, text: "Longue tâche" });
    await waitFor(() => h.sends.length === 1);
    await waitFor(() => existsSync(h.stateFile));

    // User cancels with /stop -> pending file disappears immediately.
    h.push({ message_id: 2, date: 2, from: { id: 42 }, chat: { id: 42, type: "private" }, text: "/stop" });
    await waitFor(() => h.sentMessages.some((m) => m.text.includes("Réponse arrêtée")));
    await waitFor(() => !existsSync(h.stateFile));
    await m1.stop();

    // Missing agent on restart cleans up its pending entry quietly.
    const h2 = createHarness("missing-agent");
    const { manager: m2 } = await h2.spawnManager();
    h2.push({ message_id: 3, date: 3, from: { id: 42 }, chat: { id: 42, type: "private" }, text: "Hello" });
    await waitFor(() => h2.sends.length === 1);
    await m2.stop();

    h2.agentState.notFound = true;
    const { manager: m3 } = await h2.spawnManager();
    await waitFor(() => !existsSync(h2.stateFile));
    assert.equal(h2.sentMessages.length, 0);
    await m3.stop();
  });

  it("survives an in-place applySettings() reload on the same manager instance", async () => {
    const h = createHarness("inplace-settings-reload");
    const { manager } = await h.spawnManager();

    h.push({ message_id: 50, date: 1, from: { id: 42 }, chat: { id: 42, type: "private" }, text: "Check" });
    await waitFor(() => h.sends.length === 1);
    await waitFor(() => existsSync(h.stateFile));

    // Simulate telegram.json edited mid-turn (applySettings calls stop() then restarts).
    await manager.applySettings(h.settings);
    await waitFor(() => h.hasActiveSubscription());

    h.completeTurn("Réponse livrée malgré le reload settings.");
    await waitFor(() => h.sentMessages.length === 1);
    assert.equal(h.sentMessages[0].text, "Réponse livrée malgré le reload settings.");
    await waitFor(() => !existsSync(h.stateFile));
    await manager.stop();
  });

  it("streams multi-message turns as separate Telegram bubbles across tool, reasoning, and messageId breaks without status spam", async () => {
    const h = createHarness("multi-bubble-live", {
      partialUpdates: true,
      editThrottleMs: 400,
      replyToMessageInPrivate: true,
    });
    const { manager } = await h.spawnManager();

    h.push({ message_id: 88, date: 1, from: { id: 42 }, chat: { id: 42, type: "private" }, text: "Dessine ton avatar" });
    await waitFor(() => h.sends.length === 1);

    // Bubble #1 streams in a draft citing message 88.
    h.emitTimeline({ type: "assistant_message", messageId: "step-12", text: "Je m'en occupe 🐐" } as AgentTimelineItem);
    await waitFor(() => h.sentMessages.length === 1);
    const bubble1Id = h.sentMessages[0].messageId;
    assert.equal(h.sentMessages[0].replyToMessageId, 88);

    // Tool call seals bubble #1 immediately into final HTML and does NOT spawn a status-only draft bubble.
    h.emitTimeline({ type: "tool_call", callId: "t1", name: "read_file", status: "running" } as AgentTimelineItem);
    await waitFor(() => h.editedMessages.some((m) => m.messageId === bubble1Id && m.html === true));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h.sentMessages.length, 1);

    // Bubble #2 arrives after tool completion in a brand-new bubble without repeating replyToMessageId.
    h.emitTimeline({ type: "tool_call", callId: "t1", name: "read_file", status: "completed", error: null } as AgentTimelineItem);
    h.emitTimeline({ type: "assistant_message", messageId: "step-15", text: "\n\nVoilà le premier jet !" } as AgentTimelineItem);
    await waitFor(() => h.sentMessages.length === 2);
    const bubble2Id = h.sentMessages[1].messageId;
    assert.notEqual(bubble2Id, bubble1Id);
    assert.equal(h.sentMessages[1].replyToMessageId, undefined);
    assert.equal(h.sentMessages[1].text, "Voilà le premier jet !");

    // Reasoning-only wakeup (no tool_call) seals bubble #2 and opens bubble #3 cleanly.
    h.emitTimeline({ type: "reasoning", text: "Subagent finished." } as AgentTimelineItem);
    await waitFor(() => h.editedMessages.some((m) => m.messageId === bubble2Id && m.html === true));

    h.emitTimeline({ type: "assistant_message", messageId: "step-18", text: "\n\nEt la confirmation finale." } as AgentTimelineItem);
    // Back-to-back assistant message with a new messageId seals bubble #3 and opens bubble #4.
    h.emitTimeline({ type: "assistant_message", messageId: "step-19", text: "\n\nDis-moi ce que tu en penses !" } as AgentTimelineItem);
    h.completeTurn();

    await waitFor(() => !existsSync(h.stateFile));
    assert.equal(h.sentMessages.length, 4);
    assert.equal(h.sentMessages[0].replyToMessageId, 88);
    assert.equal(h.sentMessages[1].replyToMessageId, undefined);
    assert.equal(h.sentMessages[2].replyToMessageId, undefined);
    assert.equal(h.sentMessages[3].replyToMessageId, undefined);
    assert.equal(h.sentMessages[2].text, "Et la confirmation finale.");
    assert.equal(h.sentMessages[3].text, "Dis-moi ce que tu en penses !");
    await manager.stop();
  });

  it("does not duplicate already-delivered intermediate bubbles across a plugin reload", async () => {
    const h = createHarness("multi-bubble-reload", {
      partialUpdates: true,
      editThrottleMs: 400,
      replyToMessageInPrivate: true,
    });
    const { manager: m1 } = await h.spawnManager();

    h.push({ message_id: 91, date: 1, from: { id: 42 }, chat: { id: 42, type: "private" }, text: "Lance le sous-agent" });
    await waitFor(() => h.sends.length === 1);

    // Bubble #1 is emitted and sealed by reasoning before plugin reload.
    h.emitTimeline({ type: "assistant_message", messageId: "step-1", text: "Sous-agent lancé." } as AgentTimelineItem);
    h.emitTimeline({ type: "reasoning", text: "Waiting for subagent." } as AgentTimelineItem);
    await waitFor(() => h.sentMessages.length === 1);
    assert.equal(h.sentMessages[0].text, "Sous-agent lancé.");
    assert.equal(h.sentMessages[0].replyToMessageId, 91);

    // Give persistPendingReply a tick to flush deliveredCount: 1 to disk, then reload.
    await new Promise((r) => setTimeout(r, 40));
    await m1.stop();
    assert.equal(existsSync(h.stateFile), true);

    // Bubble #2 finishes while bridge is down.
    h.agentState.timeline.push({
      type: "assistant_message",
      messageId: "step-3",
      text: "\n\nLe sous-agent a terminé.",
    } as AgentTimelineItem);
    h.agentState.status = "idle";

    // Restart bridge: must deliver ONLY bubble #2, without duplicating bubble #1 or repeating replyToMessageId.
    const { manager: m2 } = await h.spawnManager();
    await waitFor(() => h.sentMessages.length === 2);
    await waitFor(() => !existsSync(h.stateFile));
    assert.equal(h.sentMessages.length, 2);
    assert.equal(h.sentMessages[1].text, "Le sous-agent a terminé.");
    assert.equal(h.sentMessages[1].replyToMessageId, undefined);
    await m2.stop();
  });

  it("leaves no duplicate or orphan bubble when a turn finishes silently after a sealed bubble and tool call", async () => {
    const h = createHarness("multi-bubble-silent-tail", {
      partialUpdates: true,
      editThrottleMs: 400,
    });
    const { manager } = await h.spawnManager();

    h.push({ message_id: 95, date: 1, from: { id: 42 }, chat: { id: 42, type: "private" }, text: "Nettoie" });
    await waitFor(() => h.sends.length === 1);

    h.emitTimeline({ type: "assistant_message", messageId: "step-1", text: "Je nettoie ça." } as AgentTimelineItem);
    h.emitTimeline({ type: "tool_call", callId: "t1", name: "run_command", status: "running" } as AgentTimelineItem);
    await waitFor(() => h.sentMessages.length === 1);
    h.emitTimeline({ type: "tool_call", callId: "t1", name: "run_command", status: "completed", error: null } as AgentTimelineItem);
    h.completeTurn();

    await waitFor(() => !existsSync(h.stateFile));
    assert.equal(h.sentMessages.length, 1);
    assert.equal(h.sentMessages[0].text, "Je nettoie ça.");
    await manager.stop();
  });
});
