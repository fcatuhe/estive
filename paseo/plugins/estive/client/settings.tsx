import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import { Loading, SettingsAction, SettingsCard, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import {
  ESTIVE_FEATURE_GROUPS,
  ESTIVE_FEATURE_ITEMS,
  type EstiveFeatureKey,
  estiveSettings,
} from "../shared/features.ts";

export function EstiveSettingsScreen({ theme, host, layout }: PluginSurfaceProps) {
  const settings = useSettings(estiveSettings);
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
            label="Could not load Estive settings"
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
            label="Estive settings are invalid"
            hint={settings.error}
            actionLabel="Reset defaults"
            onPress={() => void settings.reset()}
          />
        </SettingsCard>
      </View>
    );
  }

  const toggle = (key: EstiveFeatureKey, nextValue: boolean) => {
    void settings.save({ ...settings.values, [key]: nextValue }, settings.revision);
  };

  return (
    <View style={{ padding: pad, gap: 16 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Host: {host.label}</Text>
      {ESTIVE_FEATURE_GROUPS.map((group) => (
        <SettingsSection key={group.id} title={group.title} testID={`estive-group-${group.id}`}>
          <SettingsCard>
            {ESTIVE_FEATURE_ITEMS.filter((item) => item.group === group.id).map((item) => (
              <SettingsSwitch
                key={item.key}
                label={item.label}
                hint={item.hint}
                value={settings.values[item.key]}
                disabled={settings.saving}
                onValueChange={(value) => toggle(item.key, value)}
                testID={`estive-feature-${item.key}`}
              />
            ))}
          </SettingsCard>
        </SettingsSection>
      ))}
      {settings.saveError ? <Text style={{ color: theme.colors.statusDanger }}>{settings.saveError}</Text> : null}
    </View>
  );
}
