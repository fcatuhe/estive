import type { PluginClientContext } from "@getpaseo/plugin/client";
import { AirialSettingsScreen } from "./settings.tsx";

export default function contributeAgentAirial(client: PluginClientContext) {
  const stopSettings = client.addSettingsScreen({
    id: "airial",
    title: "Airial",
    icon: "Shield",
    Component: AirialSettingsScreen,
  });

  return () => {
    stopSettings();
  };
}
