import {
  type PluginClientContext,
  type PluginPopoverProps,
  type PluginSidebarItemProps,
  useSettings,
} from "@getpaseo/plugin/client";
import { Icon, SidebarFooterIcon } from "@getpaseo/plugin/client/ui";
import { useMemo, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import {
  DEFAULT_ESTIVE_FEATURES,
  ESTIVE_SETTINGS_SCREENS,
  type EstiveFeatures,
  estiveSettings,
} from "../../shared/features.ts";
import { getSharedSidebarShortcutRegistry, parseActiveServerId, resolveShortcutPeer } from "./registry.ts";
import { readWebPathname } from "./web.ts";

export interface SidebarShortcutsSource {
  getFeatures: () => EstiveFeatures;
  subscribeFeatures: (listener: (features: EstiveFeatures) => void) => () => void;
}

export default function contributeSidebarShortcuts(client: PluginClientContext, source?: SidebarShortcutsSource) {
  const registry = getSharedSidebarShortcutRegistry();
  let stopped = false;
  let selfServerId: string | null = null;
  let unregisterPeer: (() => void) | null = null;

  const stopFeatures = source
    ? source.subscribeFeatures((features) => {
        if (!stopped && selfServerId) {
          registry.updateFeatures(selfServerId, features);
        }
      })
    : () => {};

  void client.paseo.hosts
    .list()
    .then((directory) => {
      if (stopped) return;
      const { serverId, label } = directory.self;
      selfServerId = serverId;
      unregisterPeer = registry.register({
        serverId,
        label,
        features: source ? source.getFeatures() : DEFAULT_ESTIVE_FEATURES,
        openSettings: (id) => client.openSettings(id),
      });
    })
    .catch(() => {});

  function EstiveShortcutsPopover({ theme, host, close }: PluginPopoverProps) {
    const settings = useSettings(estiveSettings);
    const peers = useSyncExternalStore(registry.subscribe, registry.snapshot, registry.snapshot);
    const activeServerId = useMemo(() => {
      const pathname = readWebPathname();
      return pathname ? parseActiveServerId(pathname) : null;
    }, []);
    const [pickedServerId, setPickedServerId] = useState<string | null>(null);

    const targetPeer = resolveShortcutPeer({
      peers,
      pickedServerId,
      activeServerId,
      fallbackServerId: selfServerId ?? host.id,
    });
    const fallbackFeatures = settings.status === "ready" ? settings.values : DEFAULT_ESTIVE_FEATURES;
    const targetFeatures = targetPeer ? targetPeer.features : fallbackFeatures;
    const targetLabel = targetPeer ? targetPeer.label : host.label;
    const targetOpenSettings = targetPeer ? targetPeer.openSettings : (id: string) => client.openSettings(id);
    const entries = ESTIVE_SETTINGS_SCREENS.filter((entry) => !entry.feature || targetFeatures[entry.feature]);
    const fontSize = 13;

    return (
      <View style={{ minWidth: 200, paddingVertical: 4, gap: 4 }}>
        <View style={{ paddingHorizontal: 10, paddingVertical: 4 }}>
          <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: fontSize - 1, fontWeight: "600" }}>
            {peers.length > 1 ? "Estive settings" : `Estive · ${targetLabel}`}
          </Text>
        </View>
        {peers.length > 1 ? (
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              gap: 4,
              marginHorizontal: 8,
              padding: 3,
              borderRadius: 6,
              backgroundColor: theme.colors.surface2,
            }}
          >
            {peers.map((peer) => {
              const active = peer.serverId === targetPeer?.serverId;
              return (
                <Pressable
                  key={peer.serverId}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => setPickedServerId(peer.serverId)}
                  style={{
                    flexGrow: 1,
                    paddingHorizontal: 8,
                    paddingVertical: 4,
                    borderRadius: 4,
                    alignItems: "center",
                    backgroundColor: active ? theme.colors.surface1 : "transparent",
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: fontSize - 2,
                      fontWeight: active ? "600" : "400",
                      color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                    }}
                  >
                    {peer.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}
        <View style={{ gap: 2 }}>
          {entries.map((entry) => (
            <Pressable
              key={entry.id}
              onPress={() => {
                close();
                targetOpenSettings(entry.id);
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
              <Text style={{ color: theme.colors.foreground, fontSize }}>{entry.title}</Text>
            </Pressable>
          ))}
        </View>
      </View>
    );
  }

  function EstiveSidebarItem({ openPopover }: PluginSidebarItemProps) {
    return (
      <SidebarFooterIcon
        icon="SlidersHorizontal"
        label="Estive"
        onPress={() => openPopover(EstiveShortcutsPopover)}
      />
    );
  }

  const stopSidebar = client.addSidebarFooterIcon({
    id: "estive-shortcuts",
    title: "Estive",
    Component: EstiveSidebarItem,
  });

  return () => {
    stopped = true;
    stopFeatures();
    unregisterPeer?.();
    unregisterPeer = null;
    stopSidebar();
  };
}
