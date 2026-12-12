import type { PluginClientContext } from "@getpaseo/plugin/client";
import { FallbackSettingsScreen } from "./settings.tsx";

export default function contributeModelFallback(client: PluginClientContext) {
  const stopSettings = client.addSettingsScreen({
    id: "fallback",
    title: "Model Lineup",
    icon: "ListOrdered",
    Component: FallbackSettingsScreen,
  });

  return () => {
    stopSettings();
  };
}
