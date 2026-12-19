import type {
  PluginClientContext,
  PluginScreenProps,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { useCallback } from "react";
import { RemoteScreenViewer } from "./viewer.tsx";

function RemoteScreenPanel({ theme, host, layout, tab, openScreen }: PluginWorkspacePanelProps) {
  const { setTitle } = tab;
  const handleTitleChange = useCallback(
    (title: string | null) => {
      setTitle(title);
    },
    [setTitle],
  );

  return (
    <RemoteScreenViewer
      theme={theme}
      host={host}
      layout={layout}
      onTitleChange={handleTitleChange}
      onOpenFullScreen={typeof openScreen === "function" ? () => openScreen({ screenId: "remote-screen" }) : undefined}
    />
  );
}

function RemoteScreenScreen({ theme, host, layout }: PluginScreenProps) {
  return <RemoteScreenViewer theme={theme} host={host} layout={layout} />;
}

export default function contribute(client: PluginClientContext) {
  const stopPanel = client.addWorkspacePanel({
    id: "remote-screen",
    title: "Screen",
    icon: "Monitor",
    Component: RemoteScreenPanel,
  });

  const stopScreen = client.addScreen({
    id: "remote-screen",
    title: "Remote screen",
    Component: RemoteScreenScreen,
  });

  const stopWorkspaceCmd = client.addCommandCenterItem({
    id: "open-remote-screen",
    title: "Open remote screen",
    icon: "Monitor",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "remote-screen" });
    },
  });

  const stopGlobalCmd = client.addCommandCenterItem({
    id: "open-remote-screen-full",
    title: "Remote screen",
    icon: "Monitor",
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "remote-screen" });
    },
  });

  return () => {
    stopGlobalCmd();
    stopWorkspaceCmd();
    stopScreen();
    stopPanel();
  };
}
