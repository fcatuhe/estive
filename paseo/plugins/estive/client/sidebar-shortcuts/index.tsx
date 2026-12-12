import {
  type PluginClientContext,
  type PluginPopoverProps,
  type PluginSidebarItemProps,
  useSettings,
} from "@getpaseo/plugin/client";
import { Icon, SidebarRow } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import { DEFAULT_ESTIVE_FEATURES, type EstiveFeatureKey, estiveSettings } from "../../shared/features.ts";

interface EstiveSettingsShortcut {
  id: string;
  label: string;
  icon: string;
  feature?: EstiveFeatureKey;
}

const ESTIVE_SETTINGS_SHORTCUTS: readonly EstiveSettingsShortcut[] = [
  { id: "estive", label: "Estive", icon: "SlidersHorizontal" },
  { id: "airial", label: "Airial", icon: "Shield", feature: "agentAirial" },
  { id: "mcp", label: "MCP", icon: "Plug", feature: "mcpServers" },
  { id: "telegram", label: "Telegram", icon: "Send", feature: "telegramBridge" },
  { id: "fallback", label: "Model Lineup", icon: "ListOrdered", feature: "modelFallback" },
  { id: "chime", label: "Chime", icon: "Bell", feature: "agentChime" },
];

export default function contributeSidebarShortcuts(client: PluginClientContext) {
  function EstiveShortcutsPopover({ theme, close }: PluginPopoverProps) {
    const settings = useSettings(estiveSettings);
    const features = settings.status === "ready" ? settings.values : DEFAULT_ESTIVE_FEATURES;
    const entries = ESTIVE_SETTINGS_SHORTCUTS.filter((entry) => !entry.feature || features[entry.feature]);
    const fontSize = 13;

    return (
      <View style={{ minWidth: 190, paddingVertical: 4, gap: 2 }}>
        <View style={{ paddingHorizontal: 10, paddingVertical: 4 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize - 1, fontWeight: "600" }}>
            Estive settings
          </Text>
        </View>
        {entries.map((entry) => (
          <Pressable
            key={entry.id}
            onPress={() => {
              close();
              client.openSettings(entry.id);
            }}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              paddingHorizontal: 10,
              paddingVertical: 7,
              borderRadius: 6,
              backgroundColor: pressed ? theme.colors.surface2 : "transparent",
            })}
          >
            <Icon name={entry.icon} size={14} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foreground, fontSize }}>{entry.label}</Text>
          </Pressable>
        ))}
      </View>
    );
  }

  function EstiveSidebarItem({ openPopover }: PluginSidebarItemProps) {
    return (
      <SidebarRow
        icon="SlidersHorizontal"
        label="Estive"
        onPress={() => openPopover(EstiveShortcutsPopover)}
      />
    );
  }

  const stopSidebar = client.addSidebarFooterItem({
    id: "estive-shortcuts",
    title: "Estive",
    Component: EstiveSidebarItem,
  });

  return () => {
    stopSidebar();
  };
}
