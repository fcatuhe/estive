import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SandboxSettingsScreen } from "./settings.tsx";

export default function contributeAgentSandbox(client: PluginClientContext) {
  const stopSettings = client.addSettingsScreen({
    id: "sandbox",
    title: "Sandbox",
    icon: "Shield",
    Component: SandboxSettingsScreen,
  });

  return () => {
    stopSettings();
  };
}
