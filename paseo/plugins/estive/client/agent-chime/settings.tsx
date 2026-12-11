import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import { Loading, SettingsAction, SettingsCard, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { chimeSettings } from "../../shared/agent-chime/settings.ts";

export function ChimeSettingsScreen({ theme, host, layout }: PluginSurfaceProps) {
  const settings = useSettings(chimeSettings);
  const pad = layout.compact ? 14 : 20;

  if (settings.status === "loading") {
    return (
      <View style={{ padding: pad }}>
        <Loading />
      </View>
    );
  }

  if (settings.status === "error") {
    return (
      <View style={{ padding: pad }}>
        <SettingsCard>
          <SettingsAction
            label="Could not load Chime settings"
            hint={settings.error}
            actionLabel="Retry"
            onPress={() => void settings.reload()}
          />
        </SettingsCard>
      </View>
    );
  }

  if (settings.status === "invalid") {
    return (
      <View style={{ padding: pad }}>
        <SettingsCard>
          <SettingsAction
            label="Chime settings are invalid"
            hint={settings.error}
            actionLabel="Reset defaults"
            onPress={() => void settings.reset()}
          />
        </SettingsCard>
      </View>
    );
  }

  return (
    <View style={{ padding: pad, gap: 16 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Host: {host.label}</Text>
      <SettingsSection title="Agent chime" testID="estive-chime-section">
        <SettingsCard>
          <SettingsSwitch
            label="Pinned workspaces only"
            hint="Only chime for agents in pinned workspaces on this host"
            value={settings.values.pinnedWorkspacesOnly}
            disabled={settings.saving}
            onValueChange={(value) => {
              void settings.save({ ...settings.values, pinnedWorkspacesOnly: value }, settings.revision);
            }}
            testID="estive-chime-pinnedWorkspacesOnly"
          />
        </SettingsCard>
      </SettingsSection>
      {settings.saveError ? <Text style={{ color: theme.colors.statusDanger }}>{settings.saveError}</Text> : null}
    </View>
  );
}
