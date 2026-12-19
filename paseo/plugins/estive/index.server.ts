import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerAgentAirialServer } from "./server/agent-airial/index.ts";
import { registerAgentPolicyServer } from "./server/agent-policy/index.ts";
import { registerAutoTabNameServer } from "./server/auto-tab-name/index.ts";
import { registerHostMonitorServer } from "./server/host-monitor/index.ts";
import { registerMcpServersServer } from "./server/mcp-servers/index.ts";
import { registerModelFallbackServer } from "./server/model-fallback/index.ts";
import { registerOmarchyThemeServer } from "./server/omarchy-theme/index.ts";
import { registerRemoteScreenServer } from "./server/remote-screen/index.ts";
import { registerTelegramBridgeServer } from "./server/telegram-bridge/index.ts";
import { registerTokenRateServer } from "./server/token-rate/index.ts";
import { registerUsagePaceServer } from "./server/usage-pace/index.ts";
import { BitwardenVaultManager } from "./server/vault/bitwarden.ts";
import {
  createFeatureController,
  DEFAULT_ESTIVE_FEATURES,
  type EstiveFeatures,
  estiveFeatureEvents,
  estiveSettings,
} from "./shared/features.ts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(estiveSettings);

  const subscribers = new Set<(features: EstiveFeatures) => void>();
  let current: EstiveFeatures = DEFAULT_ESTIVE_FEATURES;
  let stopped = false;

  const applyFeatures = (next: EstiveFeatures) => {
    if (stopped) return;
    current = next;
    controller.apply(next);
    for (const send of subscribers) {
      send(next);
    }
  };

  const featuresReady: Promise<boolean> = settings
    .read()
    .then((state) => {
      if (state.status === "ready") {
        applyFeatures(state.values);
        return true;
      }
      applyFeatures(DEFAULT_ESTIVE_FEATURES);
      return false;
    })
    .catch(() => {
      applyFeatures(DEFAULT_ESTIVE_FEATURES);
      return false;
    });

  const ready = featuresReady.then(() => undefined);

  const bitwarden = new BitwardenVaultManager();
  const mcpServers = registerMcpServersServer(server, featuresReady, { bitwarden });
  const agentAirial = registerAgentAirialServer(server, featuresReady, {
    getMcpProxyPort: () => mcpServers.getProxyPort(),
    bitwarden,
  });
  const stopOmarchyTheme = registerOmarchyThemeServer(server);
  const modelFallback = registerModelFallbackServer(server, featuresReady);
  const telegramBridge = registerTelegramBridgeServer(server, {
    fallbackBridge: modelFallback.bridge,
    bitwarden,
  });
  const usagePace = registerUsagePaceServer(server);
  const agentPolicy = registerAgentPolicyServer(server, featuresReady);
  const autoTabName = registerAutoTabNameServer(server);
  const remoteScreen = registerRemoteScreenServer(server, featuresReady);

  const controller = createFeatureController({
    tokenRate: registerTokenRateServer(server),
    usagePace: usagePace.start,
    modelFallback: modelFallback.start,
    mcpServers: mcpServers.start,
    hostMonitor: registerHostMonitorServer(server),
    agentAirial: agentAirial.start,
    telegramBridge: telegramBridge.start,
    agentPolicy: agentPolicy.start,
    autoTabName: autoTabName.start,
    remoteScreen: remoteScreen.start,
  });

  const stopSettings = settings.subscribe((state) => {
    if (state.status === "ready") {
      applyFeatures(state.values);
    }
  });

  server.handle(estiveFeatureEvents, (_input, { push, signal }) => {
    const send = (features: EstiveFeatures) => {
      if (signal.aborted) return;
      void push(features).catch(() => {});
    };
    subscribers.add(send);
    void ready.then(() => send(current));
    signal.addEventListener(
      "abort",
      () => {
        subscribers.delete(send);
      },
      { once: true },
    );
  });

  return async () => {
    stopped = true;
    stopSettings();
    controller.dispose();
    stopOmarchyTheme();
    agentAirial.dispose();
    bitwarden.dispose();
    remoteScreen.shutdown();
    await Promise.all([
      mcpServers.shutdown(),
      modelFallback.shutdown(),
      telegramBridge.shutdown(),
      usagePace.shutdown(),
      agentPolicy.shutdown(),
      autoTabName.shutdown(),
    ]);
    subscribers.clear();
  };
}
