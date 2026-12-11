import type { PluginClientContext } from "@getpaseo/plugin/client";
import { McpServersSettingsScreen } from "./settings.tsx";

export default function contributeMcpServers(client: PluginClientContext) {
  const stopSettings = client.addSettingsScreen({
    id: "mcp-servers",
    title: "MCP Servers",
    icon: "Plug",
    Component: McpServersSettingsScreen,
  });

  return () => {
    stopSettings();
  };
}
