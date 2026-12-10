import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { Text } from "react-native";
import { sandboxSettings, sandboxSettingsSchema, sandboxStatusRpc } from "../../shared/agent-sandbox/settings.ts";
import { JsonSettingsScreen } from "../json-settings.tsx";

export function SandboxSettingsScreen(surface: PluginSurfaceProps) {
  const settings = useSettings(sandboxSettings);
  const fetchStatus = useRpc(sandboxStatusRpc);
  const statusQuery = useQuery({
    queryKey: ["estive", "agent-sandbox", "status"],
    queryFn: () => fetchStatus({}),
  });

  const statusData = statusQuery.data;
  const { theme } = surface;

  return (
    <JsonSettingsScreen
      surface={surface}
      settings={settings}
      schema={sandboxSettingsSchema}
      statusSectionTitle="Host sandbox status"
      jsonHint="Enable or disable the feature under Settings → Estive. Configure matching workspace/path rules, pasta loopback isolation, and D-Bus Secret Service allowlists below."
      onSaved={() => void statusQuery.refetch()}
      statusContent={
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
          {statusData
            ? `Platform: ${statusData.platform} · bwrap: ${statusData.bwrapAvailable ? statusData.bwrapPath : "not found"} · pasta: ${statusData.pastaAvailable ? statusData.pastaPath : "not found"} · Active rules: ${statusData.activeRuleCount} · Secret proxies: ${statusData.secretProxyCount}`
            : "Checking host bwrap…"}
        </Text>
      }
    />
  );
}
