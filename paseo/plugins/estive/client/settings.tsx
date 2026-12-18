import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import { Loading, SettingsAction, SettingsCard, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import {
  ESTIVE_FEATURE_GROUPS,
  ESTIVE_FEATURE_ITEMS,
  type EstiveFeatureKey,
  estiveSettings,
} from "../shared/features.ts";
import { AgentPolicySettingsItem } from "./agent-policy/section.tsx";
import {
  chimeDevice,
  chimePinnedOnlyDevice,
  type DeviceSwitch,
  omarchyThemeDevice,
  pageScrollDevice,
  sidebarShortcutsDevice,
} from "./device-settings.ts";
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
  const [chimeOnDevice, setChimeOnDevice] = useDeviceSwitch(chimeDevice);
  const [pinnedOnlyOnDevice, setPinnedOnlyOnDevice] = useDeviceSwitch(chimePinnedOnlyDevice);
  const [pageScrollOnDevice, setPageScrollOnDevice] = useDeviceSwitch(pageScrollDevice);
  const [omarchyThemeOnDevice, setOmarchyThemeOnDevice] = useDeviceSwitch(omarchyThemeDevice);
  const [sidebarShortcutsOnDevice, setSidebarShortcutsOnDevice] = useDeviceSwitch(sidebarShortcutsDevice);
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
            {ESTIVE_FEATURE_ITEMS.filter((item) => item.group === group.id).map((item) =>
              item.key === "agentPolicy" ? (
                <AgentPolicySettingsItem
                  key={item.key}
                  label={item.label}
                  hint={item.hint}
                  enabled={settings.values.agentPolicy}
                  disabled={settings.saving}
                  onToggle={(value) => toggle("agentPolicy", value)}
                  theme={theme}
                />
              ) : (
                <SettingsSwitch
                  key={item.key}
                  label={item.label}
                  hint={item.hint}
                  value={settings.values[item.key]}
                  disabled={settings.saving}
                  onValueChange={(value) => toggle(item.key, value)}
                  testID={`estive-feature-${item.key}`}
                />
              ),
            )}
          </SettingsCard>
        </SettingsSection>
      ))}

      <SettingsSection title="This device" testID="estive-group-device">
        <SettingsCard>
          <View>
            <SettingsSwitch
              label="Chime"
              hint="Short chimes when a foreground agent finishes a turn or requests permission (saved in this app only)"
              value={chimeOnDevice}
              onValueChange={setChimeOnDevice}
              testID="estive-chime-deviceEnabled"
            />
            {chimeOnDevice ? (
              <View style={{ paddingLeft: 16 }}>
                <SettingsSwitch
                  label="Pinned workspaces only"
                  hint="Only chime for agents in pinned workspaces"
                  value={pinnedOnlyOnDevice}
                  onValueChange={setPinnedOnlyOnDevice}
                  testID="estive-chime-pinnedWorkspacesOnly"
                />
              </View>
            ) : null}
          </View>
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
          <SettingsSwitch
            label="Sidebar shortcut"
            hint="Shows an Estive footer menu targeting the current workspace's host"
            value={sidebarShortcutsOnDevice}
            onValueChange={setSidebarShortcutsOnDevice}
            testID="estive-device-sidebarShortcuts"
          />
        </SettingsCard>
      </SettingsSection>

      {settings.saveError ? <Text style={{ color: theme.colors.statusDanger }}>{settings.saveError}</Text> : null}
    </View>
  );
}
