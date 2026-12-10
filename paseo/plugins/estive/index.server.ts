import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerAgentSandboxServer } from "./server/agent-sandbox/index.ts";
import { registerOmarchyThemeServer } from "./server/omarchy-theme/index.ts";
import { registerTelegramBridgeServer } from "./server/telegram-bridge/index.ts";
import { registerTokenRateServer } from "./server/token-rate/index.ts";
import registerUsagePaceServer from "./server/usage-pace/index.ts";
import {
  createFeatureController,
  DEFAULT_ESTIVE_FEATURES,
  type EstiveFeatures,
  estiveFeatureEvents,
  estiveSettings,
} from "./shared/features.ts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(estiveSettings);
  const stopUsage = registerUsagePaceServer(server);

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

  const ready = settings
    .read()
    .then((state) => {
      applyFeatures(state.status === "ready" ? state.values : DEFAULT_ESTIVE_FEATURES);
    })
    .catch(() => {
      applyFeatures(DEFAULT_ESTIVE_FEATURES);
    });

  const telegramBridge = registerTelegramBridgeServer(server);

  const controller = createFeatureController({
    omarchyTheme: registerOmarchyThemeServer(server, ready),
    tokenRate: registerTokenRateServer(server),
    agentSandbox: registerAgentSandboxServer(server),
    telegramBridge: telegramBridge.start,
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
    await telegramBridge.shutdown();
    stopUsage();
    subscribers.clear();
  };
}
