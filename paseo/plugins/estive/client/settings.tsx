import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import { Loading, SettingsAction, SettingsCard, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { chimeSettings } from "../shared/agent-chime/settings.ts";
import {
  ESTIVE_FEATURE_GROUPS,
  ESTIVE_FEATURE_ITEMS,
  type EstiveFeatureKey,
  estiveSettings,
} from "../shared/features.ts";
import { chimeDevice, type DeviceSwitch, omarchyThemeDevice, pageScrollDevice } from "./device-settings.ts";
import { BitwardenVaultSection } from "./ui.tsx";

function useDeviceSwitch(sw: DeviceSwitch): [boolean, (value: boolean) => void] {
  const [value, setValue] = useState(sw.enabled);
  useEffect(() => {
    setValue(sw.enabled());
    return sw.subscribe(setValue);
  }, [sw]);
  return [value, (next) => sw.setEnabled(next)];
}

export function EstiveSettingsScreen({ theme, host, layout }: PluginSurfaceProps) {
  const settings = useSettings(estiveSettings);
  const chime = useSettings(chimeSettings);
  const [chimeOnDevice, setChimeOnDevice] = useDeviceSwitch(chimeDevice);
  const [pageScrollOnDevice, setPageScrollOnDevice] = useDeviceSwitch(pageScrollDevice);
  const [omarchyThemeOnDevice, setOmarchyThemeOnDevice] = useDeviceSwitch(omarchyThemeDevice);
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

      <BitwardenVaultSection theme={theme} />

      {ESTIVE_FEATURE_GROUPS.map((group) => (
        <SettingsSection key={group.id} title={group.title} testID={`estive-group-${group.id}`}>
          <SettingsCard>
            {ESTIVE_FEATURE_ITEMS.filter((item) => item.group === group.id).map((item) => (
              <View key={item.key}>
                <SettingsSwitch
                  label={item.label}
                  hint={item.hint}
                  value={settings.values[item.key]}
                  disabled={settings.saving}
                  onValueChange={(value) => toggle(item.key, value)}
                  testID={`estive-feature-${item.key}`}
                />
                {item.key === "agentChime" && settings.values.agentChime && chime.status === "ready" ? (
                  <View style={{ paddingLeft: 16 }}>
                    <SettingsSwitch
                      label="Pinned workspaces only"
                      hint="Only chime for agents in pinned workspaces on this host"
                      value={chime.values.pinnedWorkspacesOnly}
                      disabled={chime.saving}
                      onValueChange={(value) => {
                        void chime.save({ ...chime.values, pinnedWorkspacesOnly: value }, chime.revision);
                      }}
                      testID="estive-chime-pinnedWorkspacesOnly"
                    />
                  </View>
                ) : null}
              </View>
            ))}
          </SettingsCard>
        </SettingsSection>
      ))}

      <SettingsSection title="This device" testID="estive-group-device">
        <SettingsCard>
          <SettingsSwitch
            label="Play chimes on this device"
            hint="Applies across all hosts; saved in this app only"
            value={chimeOnDevice}
            onValueChange={setChimeOnDevice}
            testID="estive-chime-deviceEnabled"
          />
          <SettingsSwitch
            label="Page scroll"
            hint="Page Up and Page Down scroll the agent chat even while the message box has focus"
            value={pageScrollOnDevice}
            onValueChange={setPageScrollOnDevice}
            testID="estive-device-pageScroll"
          />
          <SettingsSwitch
            label="Omarchy theme"
            hint="Follows the active Omarchy desktop theme live with readable contrast (needs a connected Omarchy host)"
            value={omarchyThemeOnDevice}
            onValueChange={setOmarchyThemeOnDevice}
            testID="estive-device-omarchyTheme"
          />
        </SettingsCard>
      </SettingsSection>

      {settings.saveError ? <Text style={{ color: theme.colors.statusDanger }}>{settings.saveError}</Text> : null}
      {chime.status === "ready" && chime.saveError ? (
        <Text style={{ color: theme.colors.statusDanger }}>{chime.saveError}</Text>
      ) : null}
    </View>
  );
}
