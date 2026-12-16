import type { PluginClientContext, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import contributeAgentChime from "./client/agent-chime/index.ts";
import contributeAgentAirial from "./client/agent-airial/index.ts";
import contributeAutoTabName from "./client/auto-tab-name/index.ts";
import { bindDeviceFeature, chimeDevice, omarchyThemeDevice, pageScrollDevice } from "./client/device-settings.ts";
import contributeHostMonitor from "./client/host-monitor/index.tsx";
import contributeMcpServers from "./client/mcp-servers/index.ts";
import contributeModelFallback from "./client/model-fallback/index.ts";
import contributeOmarchyTheme from "./client/omarchy-theme/index.ts";
import contributePageScroll from "./client/page-scroll/index.ts";
import { EstiveSettingsScreen } from "./client/settings.tsx";
import contributeSidebarShortcuts from "./client/sidebar-shortcuts/index.tsx";
import contributeTelegramBridge from "./client/telegram-bridge/index.ts";
import contributeTokenRate from "./client/token-rate/index.tsx";
import contributeUsagePace from "./client/usage-pace/index.tsx";
import { createFeatureController, estiveFeatureEvents } from "./shared/features.ts";

const RECONNECT_MS = 2_000;

export default function contribute(client: PluginClientContext) {
  const stopSettings = client.addSettingsScreen({
    id: "estive",
    title: "Estive",
    icon: "SlidersHorizontal",
    Component: EstiveSettingsScreen,
  });

  // Registration order matches ESTIVE_FEATURE_ITEMS so Settings tabs follow the exact same order.
  const controller = createFeatureController({
    modelFallback: () => contributeModelFallback(client),
    mcpServers: () => contributeMcpServers(client),
    agentAirial: () => contributeAgentAirial(client),
    telegramBridge: () => contributeTelegramBridge(client),
    usagePace: () => contributeUsagePace(client),
    tokenRate: () => contributeTokenRate(client),
    hostMonitor: () => contributeHostMonitor(client),
    sidebarShortcuts: () => contributeSidebarShortcuts(client),
    autoTabName: () => contributeAutoTabName(client),
  });

  const stopAgentChime = bindDeviceFeature(chimeDevice, () => contributeAgentChime(client));
  const stopPageScroll = bindDeviceFeature(pageScrollDevice, () => contributePageScroll(client));
  const stopOmarchyTheme = bindDeviceFeature(omarchyThemeDevice, () => contributeOmarchyTheme(client));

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
        if (!stopped) controller.apply(features);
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
    stopSettings();
  };
}
