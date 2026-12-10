import type { PluginClientContext } from "@getpaseo/plugin/client";
import { UsageSidebarItem } from "./sidebar-item.tsx";

export default function contribute(client: PluginClientContext) {
  return client.addSidebarFooterItem({ id: "usage", title: "Usage with pace", Component: UsageSidebarItem });
}
