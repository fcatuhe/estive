import type { PluginClientContext } from "@getpaseo/plugin/client";
import { TelegramSettingsScreen } from "./settings.tsx";

export default function contributeTelegramBridge(client: PluginClientContext) {
  const stopSettings = client.addSettingsScreen({
    id: "telegram",
    title: "Telegram",
    icon: "Send",
    Component: TelegramSettingsScreen,
  });

  return () => {
    stopSettings();
  };
}
