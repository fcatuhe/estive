import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  type ResolvedTelegramSettings,
  type TelegramSettings,
  resolveTelegramSettings,
  telegramSettings,
  telegramSettingsSchema,
  telegramStatusRpc,
} from "../../shared/telegram-bridge/settings.ts";
import type { BitwardenVaultManager } from "../vault/bitwarden.ts";
import type { FallbackChainBridge } from "../model-fallback/index.ts";
import { TelegramBridgeManager, type TelegramDaemonActions } from "./bridge.ts";
import { FilePendingReplyStore, defaultPendingRepliesPath } from "./pending-store.ts";
import { FileTopicNameStore, defaultTopicNamesPath } from "./topic-store.ts";
import { type LocalDaemonConnection, connectLocalPaseo } from "../local-paseo.ts";

export interface TelegramBridgeServerHandle {
  start: () => () => void;
  shutdown: () => Promise<void>;
}

export function registerTelegramBridgeServer(
  server: PluginServerContext,
  options: { fallbackBridge?: FallbackChainBridge; bitwarden?: BitwardenVaultManager } = {},
): TelegramBridgeServerHandle {
  const settingsHandle = server.registerSettings(telegramSettings);
  let cachedSettings: ResolvedTelegramSettings = resolveTelegramSettings(telegramSettingsSchema.parse({}));
  let localConn: LocalDaemonConnection | null = null;
  let connectingLocal: Promise<LocalDaemonConnection> | null = null;
  let featureEnabled = false;
  let generation = 0;
  let lifecycleQueue: Promise<void> = Promise.resolve();

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    const next = lifecycleQueue.then(task, task);
    lifecycleQueue = next.catch(() => {});
    return next;
  };

  const closeLocalConnection = async (): Promise<void> => {
    const inflight = connectingLocal;
    connectingLocal = null;
    if (inflight) {
      const conn = await inflight.catch(() => null);
      if (conn && conn !== localConn) {
        await conn.close().catch(() => {});
      }
    }
    if (localConn) {
      const current = localConn;
      localConn = null;
      await current.close().catch(() => {});
    }
  };

  const ensureLocalConnection = async (): Promise<LocalDaemonConnection> => {
    if (localConn) return localConn;
    if (!connectingLocal) {
      connectingLocal = connectLocalPaseo({ clientId: "paseo-plugin-estive-telegram" }).then((conn) => {
        if (!featureEnabled) {
          void conn.close().catch(() => {});
          throw new Error("telegram-bridge disabled while connecting");
        }
        localConn = conn;
        return conn;
      });
    }
    try {
      return await connectingLocal;
    } catch (error) {
      connectingLocal = null;
      throw error;
    }
  };

  const getPaseo = async (): Promise<PaseoApi> => {
    const conn = await ensureLocalConnection();
    return conn.paseo;
  };

  const getDaemonActions = async (): Promise<TelegramDaemonActions> => {
    const conn = await ensureLocalConnection();
    return {
      startDictationStream: (dictationId, format) => conn.daemonClient.startDictationStream(dictationId, format),
      sendDictationStreamChunk: (dictationId, seq, audio, format) =>
        conn.daemonClient.sendDictationStreamChunk(dictationId, seq, audio, format),
      finishDictationStream: (dictationId, finalSeq) => conn.daemonClient.finishDictationStream(dictationId, finalSeq),
      cancelDictationStream: (dictationId) => conn.daemonClient.cancelDictationStream(dictationId),
      cancelAgent: (agentId) => conn.paseo.agents.ref(agentId).cancel(),
      closeItems: (input) => conn.daemonClient.closeItems(input),
      setAgentModel: (agentId, modelId, opts) =>
        conn.paseo.agents
          .ref(agentId)
          .applyConfig({ model: modelId }, opts)
          .then(() => undefined),
      setAgentThinkingOption: (agentId, thinkingOptionId, opts) => conn.paseo.agents.ref(agentId).applyConfig({ thinkingOptionId }, opts),
      setAgentMode: (agentId, modeId, opts) => conn.paseo.agents.ref(agentId).applyConfig({ modeId }, opts),
      switchAgentProvider: (agentId, opts) =>
        conn.paseo.agents.ref(agentId).send(opts.text, {
          providerSwitch: {
            provider: opts.provider,
            model: opts.model ?? null,
            ...(opts.modeId ? { modeId: opts.modeId } : {}),
            ...(opts.thinkingOptionId ? { thinkingOptionId: opts.thinkingOptionId } : {}),
          },
          ...(opts.images && opts.images.length > 0 ? { images: opts.images } : {}),
          ...(opts.attachments && opts.attachments.length > 0 ? { attachments: opts.attachments } : {}),
          activeTurnBehavior: opts.activeTurnBehavior ?? "queue",
        }),
      updateAgent: (agentId, updates) =>
        updates.name ? conn.paseo.agents.ref(agentId).update({ title: updates.name }) : Promise.resolve(),
    };
  };

  const manager = new TelegramBridgeManager(getPaseo, getDaemonActions, {
    pendingStore: new FilePendingReplyStore(defaultPendingRepliesPath()),
    topicStore: new FileTopicNameStore(defaultTopicNamesPath()),
    ...(options.fallbackBridge ? { fallbackBridge: options.fallbackBridge } : {}),
    ...(options.bitwarden ? { resolveBitwardenSecret: (ref) => options.bitwarden!.resolveSecretValue(ref) } : {}),
  });

  server.handle(telegramStatusRpc, async () => {
    return manager.getStatus(featureEnabled && cachedSettings.enabled);
  });

  const stopRuntime = async () => {
    await manager.stop();
    await closeLocalConnection();
  };

  return {
    start() {
      featureEnabled = true;
      const startGen = ++generation;

      const applyIfCurrent = (rawValues: TelegramSettings) =>
        enqueue(async () => {
          if (!featureEnabled || startGen !== generation) return;
          cachedSettings = resolveTelegramSettings(rawValues);
          await manager.applySettings(rawValues);
          if (!cachedSettings.enabled) {
            await closeLocalConnection();
          }
        });

      void enqueue(async () => {
        if (!featureEnabled || startGen !== generation) return;
        const state = await settingsHandle.read();
        if (!featureEnabled || startGen !== generation) return;
        if (state.status === "ready") {
          cachedSettings = resolveTelegramSettings(state.values);
          await manager.applySettings(state.values);
          if (!cachedSettings.enabled) {
            await closeLocalConnection();
          }
        }
      }).catch((error) => console.error("[telegram-bridge] startup failed:", error));

      const stopSettings = settingsHandle.subscribe((state) => {
        if (!featureEnabled || startGen !== generation) return;
        if (state.status === "ready") {
          void applyIfCurrent(state.values).catch((error) => console.error("[telegram-bridge] reload failed:", error));
        }
      });

      return () => {
        featureEnabled = false;
        generation += 1;
        stopSettings();
        void enqueue(stopRuntime);
      };
    },

    async shutdown() {
      featureEnabled = false;
      generation += 1;
      await enqueue(stopRuntime);
    },
  };
}
