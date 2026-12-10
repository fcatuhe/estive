import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  type TelegramSettings,
  telegramSettings,
  telegramSettingsSchema,
  telegramStatusRpc,
} from "../../shared/telegram-bridge/settings.ts";
import { TelegramBridgeManager } from "./bridge.ts";
import { type LocalDaemonConnection, connectLocalPaseo } from "./local-paseo.ts";

export interface TelegramBridgeServerHandle {
  start: () => () => void;
  shutdown: () => Promise<void>;
}

export function registerTelegramBridgeServer(server: PluginServerContext): TelegramBridgeServerHandle {
  const settingsHandle = server.registerSettings(telegramSettings);
  let cachedSettings: TelegramSettings = telegramSettingsSchema.parse({});
  let hostPaseo: PaseoApi | null = null;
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
      connectingLocal = connectLocalPaseo().then((conn) => {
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
    if (hostPaseo) return hostPaseo;
    const conn = await ensureLocalConnection();
    return conn.paseo;
  };

  const getDictationClient = async () => {
    const conn = await ensureLocalConnection();
    return conn.daemonClient;
  };

  const manager = new TelegramBridgeManager(getPaseo, getDictationClient);

  server.handle(telegramStatusRpc, async (_input, { paseo }) => {
    hostPaseo = paseo;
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

      const applyIfCurrent = (nextSettings: TelegramSettings) =>
        enqueue(async () => {
          if (!featureEnabled || startGen !== generation) return;
          cachedSettings = nextSettings;
          await manager.applySettings(cachedSettings);
        });

      void enqueue(async () => {
        if (!featureEnabled || startGen !== generation) return;
        const state = await settingsHandle.read();
        if (!featureEnabled || startGen !== generation) return;
        if (state.status === "ready") {
          cachedSettings = state.values;
          await manager.applySettings(cachedSettings);
        }
      }).catch((error) => console.error("[telegram-bridge] startup failed:", error));

      const stopSettings = settingsHandle.subscribe((state) => {
        if (!featureEnabled || startGen !== generation) return;
        if (state.status === "ready") {
          void applyIfCurrent(state.values).catch((error) => console.error("[telegram-bridge] reload failed:", error));
        }
      });

      // Capture the host-managed PaseoApi whenever any hook executes.
      const stopTurnBefore = server.addHook("agent.turn.before", async (_payload, { paseo }) => {
        hostPaseo = paseo;
      });

      return () => {
        featureEnabled = false;
        generation += 1;
        stopSettings();
        stopTurnBefore();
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
