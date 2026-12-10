import { useHosts } from "@getpaseo/plugin/client";
import { useMemo } from "react";
import { isUsageHostPending, resolveUsageHostId, resolveUsageModalHostId, type UsageHost, type UsageHostChoice } from "./model.ts";
import { useSurface } from "./surface.tsx";

export type { UsageHost };

/** Every host configured in the app, with its current connection state. */
export function useUsageHosts(): UsageHost[] {
  const { host: currentHost } = useSurface();
  const appHosts = useHosts();
  return useMemo(() => {
    if (appHosts.length === 0) {
      return [{ serverId: currentHost.id, label: currentHost.label, isConnected: true, isConnecting: false }];
    }
    return appHosts.map((host) => ({
      serverId: host.serverId,
      label: host.label,
      isConnected: host.status === "online",
      isConnecting: host.status === "connecting" || host.status === "idle",
    }));
  }, [appHosts, currentHost.id, currentHost.label]);
}

function useUsageHostChoice(pickedServerId: string | null): UsageHostChoice {
  const { host: currentHost } = useSurface();
  const hosts = useUsageHosts();
  return useMemo(() => ({ pickedServerId, activeServerId: currentHost.id, hosts }), [currentHost.id, hosts, pickedServerId]);
}

/** The host the sidebar Usage row reads, or null while none is online. */
export function useSidebarUsageHost(pickedServerId: string | null): { serverId: string | null; pending: boolean } {
  const choice = useUsageHostChoice(pickedServerId);
  const serverId = resolveUsageHostId(choice);
  return { serverId, pending: isUsageHostPending(choice) };
}

/** The hosts to choose between, and which one is shown. */
export interface UsageHostSelection {
  hosts: UsageHost[];
  serverId: string;
  onSelect: (serverId: string) => void;
}

/** The host the Usage modal shows, and the connected hosts to pick from. */
export function useUsageHostSelection(
  pickedServerId: string | null,
  onSelect: (serverId: string) => void,
): {
  serverId: string | null;
  connectedHosts: UsageHost[];
  onSelect: (serverId: string) => void;
} {
  const choice = useUsageHostChoice(pickedServerId);
  const connectedHosts = useMemo(() => choice.hosts.filter((host) => host.isConnected), [choice.hosts]);
  return { serverId: resolveUsageModalHostId(choice), connectedHosts, onSelect };
}

/** Whether there is more than one host to show usage for. */
export function hasHostChoice(hostSelection: UsageHostSelection | undefined): hostSelection is UsageHostSelection {
  return (hostSelection?.hosts.length ?? 0) > 1;
}

export function hostLabelOf(hosts: readonly UsageHost[], serverId: string): string {
  return hosts.find((host) => host.serverId === serverId)?.label ?? serverId;
}
