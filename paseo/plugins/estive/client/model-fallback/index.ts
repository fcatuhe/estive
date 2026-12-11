import type { PluginClientContext } from "@getpaseo/plugin/client";
import { FallbackSettingsScreen } from "./settings.tsx";

export default function contributeModelFallback(client: PluginClientContext) {
  const stopSettings = client.addSettingsScreen({
    id: "fallback",
    title: "Fallback",
    icon: "RefreshCw",
    Component: FallbackSettingsScreen,
  });

  return () => {
    stopSettings();
  };
}
