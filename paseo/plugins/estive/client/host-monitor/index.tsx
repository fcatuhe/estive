import type { PluginClientContext } from "@getpaseo/plugin/client";
import { hostMonitorStatsRpc } from "../../shared/host-monitor/stats.ts";
import { getSharedHostMonitorRegistry } from "./registry.ts";
import { HostMonitorItem } from "./sidebar.tsx";

export default function contribute(client: PluginClientContext) {
  const stopSidebar = client.addSidebarFooterItem({ id: "host-monitor", title: "Host monitor", Component: HostMonitorItem });
  const registry = getSharedHostMonitorRegistry();
  let stopped = false;
  let unregister: (() => void) | null = null;

  const fetchStats = () => client.rpc(hostMonitorStatsRpc, {});

  void client.paseo.hosts
    .list()
    .then((directory) => {
      if (stopped) return;
      const { serverId, label } = directory.self;
      unregister = registry.register({ serverId, label, role: null, fetchStats });
      void fetchStats()
        .then((stats) => {
          if (!stopped && stats?.role) registry.setRole(serverId, stats.role);
        })
        .catch(() => {});
    })
    .catch(() => {});

  return () => {
    stopped = true;
    unregister?.();
    unregister = null;
    stopSidebar();
  };
}
