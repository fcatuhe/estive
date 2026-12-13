import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import {
  type TelegramBridgeClient,
  TelegramBridgeManager,
  type TelegramDaemonActions,
} from "../server/telegram-bridge/bridge.ts";
import {
  type TelegramMessage,
  type TelegramUpdate,
  extractCreatedTopicName,
  extractEditedTopicName,
  extractTopicName,
  resolveTopicLabel,
} from "../server/telegram-bridge/format.ts";
import { FileTopicNameStore } from "../server/telegram-bridge/topic-store.ts";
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

interface FakeAgent {
  id: string;
  title: string;
  routeId: string;
  archivedAt: string | null;
  status: "idle" | "running";
}

describe("telegram-bridge forum topic lifecycle", () => {
  const managers: TelegramBridgeManager[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (managers.length > 0) {
      await managers.pop()?.stop();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  it("prefers renamed and cached topic names over stale Telegram forum_topic_created labels", () => {
    const renamedMsg: TelegramMessage = {
      message_id: 20,
      chat: { id: -1001234, type: "supergroup", is_forum: true },
      from: { id: 42 },
      message_thread_id: 879,
      is_topic_message: true,
      forum_topic_edited: { name: "MétéHutte" },
      reply_to_message: {
        message_id: 879,
        chat: { id: -1001234, type: "supergroup", is_forum: true },
        forum_topic_created: { name: "AncienNom" },
      },
    };
    assert.equal(extractEditedTopicName(renamedMsg), "MétéHutte");
    assert.equal(extractCreatedTopicName(renamedMsg), "AncienNom");
    assert.equal(extractTopicName(renamedMsg), "MétéHutte");
    assert.equal(resolveTopicLabel(renamedMsg, "AutreNom"), "MétéHutte");

    // Subsequent normal messages still carry the stale original creation name in reply_to_message;
    // the cached renamed name must win.
    const followUpMsg: TelegramMessage = {
      message_id: 21,
      chat: { id: -1001234, type: "supergroup", is_forum: true },
      from: { id: 42 },
      message_thread_id: 879,
      is_topic_message: true,
      text: "Quel temps demain ?",
      reply_to_message: {
        message_id: 879,
        chat: { id: -1001234, type: "supergroup", is_forum: true },
        forum_topic_created: { name: "AncienNom" },
      },
    };
    assert.equal(extractEditedTopicName(followUpMsg), null);
    assert.equal(extractCreatedTopicName(followUpMsg), "AncienNom");
    assert.equal(resolveTopicLabel(followUpMsg, "MétéHutte"), "MétéHutte");
    assert.equal(resolveTopicLabel(followUpMsg, null), "AncienNom");

    // Direct forum_topic_created event extracts the initial name.
    const createdMsg: TelegramMessage = {
      message_id: 879,
      chat: { id: -1001234, type: "supergroup", is_forum: true },
      from: { id: 42 },
      message_thread_id: 879,
      is_topic_message: true,
      forum_topic_created: { name: "NouveauSujet" },
    };
    assert.equal(extractCreatedTopicName(createdMsg), "NouveauSujet");
    assert.equal(resolveTopicLabel(createdMsg, null), "NouveauSujet");
  });

  it("persists topic names across reloads with FileTopicNameStore", async () => {
    const dir = await mkdtemp(join(tmpdir(), "estive-topic-store-"));
    tempDirs.push(dir);
    const filePath = join(dir, "topics.json");

    const store1 = new FileTopicNameStore(filePath, 2);
    assert.deepEqual(await store1.load(), {});
    await store1.set("route:10", "Premier");
    await store1.set("route:20", "Deuxième");
    await store1.set("route:30", "Troisième");
    await store1.flush();

    const store2 = new FileTopicNameStore(filePath, 2);
    assert.deepEqual(await store2.load(), {
      "route:20": "Deuxième",
      "route:30": "Troisième",
    });
  });

  it("archives on forum_topic_closed, renames live on forum_topic_edited, and persists topic names across restarts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "estive-topic-bridge-"));
    tempDirs.push(dir);
    const topicFile = join(dir, "telegram-bridge-topics.json");

    const agents = new Map<string, FakeAgent>();
    let nextAgentSeq = 1;
    const archivedIds: string[] = [];
    const cancelledIds: string[] = [];
    const renamedCalls: Array<{ agentId: string; name?: string }> = [];
    const createdTitles: string[] = [];

    const createFakeStack = () => {
      let nextMessageId = 100;
      let nextUpdateId = 1;
      const pendingUpdates: TelegramUpdate[][] = [];
      let wake: (() => void) | null = null;

      const client = {
        async getMe() {
          return { id: 777, is_bot: true, first_name: "Huttix", username: "huttix_bot" };
        },
        async syncBotCommands() {},
        async sendChatAction() {},
        async sendMessage(chatId: string) {
          return { message_id: nextMessageId++, date: 1, chat: { id: Number(chatId), type: "supergroup" as const } };
        },
        async editMessageText() {},
        async sendRichMessage(chatId: string) {
          return { message_id: nextMessageId++, date: 1, chat: { id: Number(chatId), type: "supergroup" as const } };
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
        config: {
          get: async () => ({
            config: {
              agentProfiles: [
                {
                  id: "huttix",
                  name: "Huttix 🦫",
                  provider: "antigravity",
                  model: "gemini-4-neon",
                },
              ],
            },
          }),
        },
        workspaces: {
          open: async () => ({
            agents: {
              create: async (opts: { title?: string; metadata?: Record<string, unknown> }) => {
                const id = `agent-${nextAgentSeq++}`;
                const title = opts.title ?? "Huttix";
                createdTitles.push(title);
                agents.set(id, {
                  id,
                  title,
                  routeId: String(opts.metadata?.["telegram-bridge.route"] ?? ""),
                  archivedAt: null,
                  status: "idle",
                });
                return { id };
              },
            },
          }),
        },
        agents: {
          list: async () => ({
            entries: [...agents.values()].map((a) => ({
              agent: {
                id: a.id,
                title: a.title,
                archivedAt: a.archivedAt,
                metadata: { "telegram-bridge.route": a.routeId },
              },
            })),
            pageInfo: { nextCursor: null },
          }),
          ref: (id: string) => ({
            refresh: async () => {
              const a = agents.get(id);
              if (!a) return null;
              return {
                agent: {
                  id: a.id,
                  title: a.title,
                  status: a.status,
                  provider: "antigravity",
                  model: "gemini-4-neon",
                  archivedAt: a.archivedAt,
                  metadata: { "telegram-bridge.route": a.routeId },
                  pendingPermissions: [],
                },
              };
            },
            send: async () => {
              const a = agents.get(id);
              if (a) a.status = "running";
            },
            archive: async () => {
              const a = agents.get(id);
              if (a) {
                a.archivedAt = new Date().toISOString();
                a.status = "idle";
              }
              archivedIds.push(id);
            },
            setMetadata: async () => {},
            timeline: {
              subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
              refetch: async () => ({ entries: [] }),
            },
          }),
        },
        providers: {
          listModels: async () => ({ models: [] }),
          listUsage: async () => ({ providers: [] }),
        },
      } as unknown as PaseoApi;

      const daemonActions: TelegramDaemonActions = {
        async startDictationStream() {},
        sendDictationStreamChunk() {},
        async finishDictationStream(id: string) {
          return { dictationId: id, text: "" };
        },
        async cancelAgent(agentId: string) {
          cancelledIds.push(agentId);
        },
        async updateAgent(agentId: string, updates: { name?: string }) {
          renamedCalls.push({ agentId, ...updates });
          const a = agents.get(agentId);
          if (a && updates.name) a.title = updates.name;
        },
      };

      const manager = new TelegramBridgeManager(
        async () => paseo,
        async () => daemonActions,
        {
          createClient: () => client,
          topicStore: new FileTopicNameStore(topicFile),
        },
      );
      managers.push(manager);

      const pushMsg = (msg: TelegramMessage) => {
        pendingUpdates.push([{ update_id: nextUpdateId++, message: msg }]);
        wake?.();
      };

      return { manager, pushMsg };
    };

    const settings = telegramSettingsSchema.parse({
      enabled: true,
      routes: [
        {
          id: "huttix-forum",
          chatId: "-1003794126079",
          botToken: "123:test",
          perTopicSessions: true,
          allowedUserIds: ["7721714219"],
          requireMentionInGroup: false,
          workspaceCwd: "/home/azade/airial/huttix",
          profileId: "huttix",
          partialUpdates: false,
        },
      ],
    });

    const first = createFakeStack();
    await first.manager.applySettings(settings);

    // 1. First message in topic 879 spawns agent-1 titled with original topic name "AncienNom".
    first.pushMsg({
      message_id: 1,
      chat: { id: -1003794126079, type: "supergroup", is_forum: true },
      from: { id: 7721714219, username: "fcatuhe" },
      message_thread_id: 879,
      is_topic_message: true,
      reply_to_message: {
        message_id: 879,
        chat: { id: -1003794126079, type: "supergroup", is_forum: true },
        forum_topic_created: { name: "AncienNom" },
      },
      text: "Salut !",
    });
    await waitFor(() => createdTitles.length === 1);
    assert.equal(createdTitles[0], "Huttix 🦫 · AncienNom");

    // 2. Unauthorized user renaming or closing the topic is ignored.
    first.pushMsg({
      message_id: 2,
      chat: { id: -1003794126079, type: "supergroup", is_forum: true },
      from: { id: 999999, username: "intruder" },
      message_thread_id: 879,
      is_topic_message: true,
      forum_topic_edited: { name: "Piraté" },
    });
    first.pushMsg({
      message_id: 3,
      chat: { id: -1003794126079, type: "supergroup", is_forum: true },
      from: { id: 999999, username: "intruder" },
      message_thread_id: 879,
      is_topic_message: true,
      forum_topic_closed: {},
    });

    // 3. Allowed user renames topic 879 → "MétéHutte": live-renames agent-1 and persists to disk.
    first.pushMsg({
      message_id: 4,
      chat: { id: -1003794126079, type: "supergroup", is_forum: true },
      from: { id: 7721714219, username: "fcatuhe" },
      message_thread_id: 879,
      is_topic_message: true,
      forum_topic_edited: { name: "MétéHutte" },
    });
    await waitFor(() => renamedCalls.length === 1);
    assert.deepEqual(renamedCalls, [{ agentId: "agent-1", name: "Huttix 🦫 · MétéHutte" }]);
    assert.deepEqual(archivedIds, []);

    // 4. Allowed user closes topic 879: cancels active turn and archives agent-1.
    first.pushMsg({
      message_id: 5,
      chat: { id: -1003794126079, type: "supergroup", is_forum: true },
      from: { id: 7721714219, username: "fcatuhe" },
      message_thread_id: 879,
      is_topic_message: true,
      forum_topic_closed: {},
    });
    await waitFor(() => archivedIds.length === 1);
    assert.deepEqual(archivedIds, ["agent-1"]);
    assert.deepEqual(cancelledIds, ["agent-1"]);

    // 5. Simulate plugin reload/restart (new manager loading the same persisted topic file).
    await first.manager.stop();
    const second = createFakeStack();
    await second.manager.applySettings(settings);

    // 6. Topic 879 is reopened and receives a message still carrying Telegram's stale original
    // `reply_to_message.forum_topic_created.name: "AncienNom"`. The new agent must inherit the
    // persisted renamed label "MétéHutte" without needing topicOverrides in telegram.json.
    second.pushMsg({
      message_id: 6,
      chat: { id: -1003794126079, type: "supergroup", is_forum: true },
      from: { id: 7721714219, username: "fcatuhe" },
      message_thread_id: 879,
      is_topic_message: true,
      forum_topic_reopened: {},
    });
    second.pushMsg({
      message_id: 7,
      chat: { id: -1003794126079, type: "supergroup", is_forum: true },
      from: { id: 7721714219, username: "fcatuhe" },
      message_thread_id: 879,
      is_topic_message: true,
      reply_to_message: {
        message_id: 879,
        chat: { id: -1003794126079, type: "supergroup", is_forum: true },
        forum_topic_created: { name: "AncienNom" },
      },
      text: "On repart !",
    });
    await waitFor(() => createdTitles.length === 2);
    assert.equal(createdTitles[1], "Huttix 🦫 · MétéHutte");
  });
});
