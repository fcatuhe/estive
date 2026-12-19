import type { PluginClientContext, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import contributeAgentChime from "./client/agent-chime/index.ts";
import contributeAgentAirial from "./client/agent-airial/index.ts";
import contributeAutoTabName from "./client/auto-tab-name/index.ts";
import {
  bindDeviceFeature,
  chimeDevice,
  omarchyThemeDevice,
  pageScrollDevice,
  sidebarShortcutsDevice,
} from "./client/device-settings.ts";
import contributeHostMonitor from "./client/host-monitor/index.tsx";
import contributeMcpServers from "./client/mcp-servers/index.ts";
import contributeModelFallback from "./client/model-fallback/index.ts";
import contributeOmarchyTheme from "./client/omarchy-theme/index.ts";
import contributePageScroll from "./client/page-scroll/index.ts";
import contributeRemoteScreen from "./client/remote-screen/index.tsx";
import { EstiveSettingsScreen } from "./client/settings.tsx";
import contributeSidebarShortcuts from "./client/sidebar-shortcuts/index.tsx";
import contributeTelegramBridge from "./client/telegram-bridge/index.ts";
import contributeTokenRate from "./client/token-rate/index.tsx";
import contributeUsagePace from "./client/usage-pace/index.tsx";
import {
  createFeatureController,
  DEFAULT_ESTIVE_FEATURES,
  type EstiveFeatures,
  estiveFeatureEvents,
} from "./shared/features.ts";

const RECONNECT_MS = 2_000;

export default function contribute(client: PluginClientContext) {
  const stopSettings = client.addSettingsScreen({
    id: "estive",
    title: "Estive",
    icon: "SlidersHorizontal",
    Component: EstiveSettingsScreen,
  });

  // Registration order matches ESTIVE_FEATURE_ITEMS for Settings tabs, and places sidebar
  // footer items in order: Host monitor, Usage pace, then Estive (started after first sync).
  const controller = createFeatureController({
    modelFallback: () => contributeModelFallback(client),
    mcpServers: () => contributeMcpServers(client),
    agentAirial: () => contributeAgentAirial(client),
    telegramBridge: () => contributeTelegramBridge(client),
    hostMonitor: () => contributeHostMonitor(client),
    usagePace: () => contributeUsagePace(client),
    tokenRate: () => contributeTokenRate(client),
    autoTabName: () => contributeAutoTabName(client),
    remoteScreen: () => contributeRemoteScreen(client),
  });

  let latestFeatures: EstiveFeatures = DEFAULT_ESTIVE_FEATURES;
  const featureListeners = new Set<(features: EstiveFeatures) => void>();
  const subscribeFeatures = (listener: (features: EstiveFeatures) => void) => {
    featureListeners.add(listener);
    return () => {
      featureListeners.delete(listener);
    };
  };

  const stopAgentChime = bindDeviceFeature(chimeDevice, () => contributeAgentChime(client));
  const stopPageScroll = bindDeviceFeature(pageScrollDevice, () => contributePageScroll(client));
  const stopOmarchyTheme = bindDeviceFeature(omarchyThemeDevice, () => contributeOmarchyTheme(client));
  let stopSidebarShortcuts: (() => void) | null = null;

  let stopped = false;
  let handle: PluginSubscriptionHandle | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  function connect() {
    timer = null;
    if (stopped) return;
    handle = client.subscribe(
      estiveFeatureEvents,
      {},
      (features) => {
        if (!stopped) {
          latestFeatures = features;
          controller.apply(features);
          if (!stopSidebarShortcuts) {
            stopSidebarShortcuts = bindDeviceFeature(sidebarShortcutsDevice, () =>
              contributeSidebarShortcuts(client, { getFeatures: () => latestFeatures, subscribeFeatures }),
            );
          }
          for (const listener of featureListeners) listener(features);
        }
      },
      {
        onClosed() {
          handle = null;
          if (stopped) return;
          timer = setTimeout(connect, RECONNECT_MS);
        },
      },
    );
  }

  connect();

  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    void handle?.release().catch(() => {});
    controller.dispose();
    stopAgentChime();
    stopPageScroll();
    stopOmarchyTheme();
    stopSidebarShortcuts?.();
    stopSidebarShortcuts = null;
    featureListeners.clear();
    stopSettings();
  };
}
