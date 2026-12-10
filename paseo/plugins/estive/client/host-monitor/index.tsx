import type { PluginClientContext } from "@getpaseo/plugin/client";
import { HostMonitorItem } from "./sidebar.tsx";

export default function contribute(client: PluginClientContext) {
  return client.addSidebarFooterItem({ id: "host-monitor", title: "Host monitor", Component: HostMonitorItem });
}
