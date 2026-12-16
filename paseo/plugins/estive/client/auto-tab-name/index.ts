import type { PluginClientContext } from "@getpaseo/plugin/client";
import { autoTabNameRenameRpc } from "../../shared/auto-tab-name/index.ts";

export default function contribute(client: PluginClientContext) {
  const stopCommand = client.addCommandCenterItem({
    id: "auto-tab-name-rename",
    title: "Auto-rename tab",
    icon: "Sparkles",
    keywords: ["rename", "tab", "title", "auto", "estive"],
    context: "agent",
    async onSelect({ agent, rpc }) {
      await rpc(autoTabNameRenameRpc, { agentId: agent.id });
    },
  });

  return () => {
    stopCommand();
  };
}
