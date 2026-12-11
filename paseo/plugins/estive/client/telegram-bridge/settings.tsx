import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import {
  resolveTelegramSettings,
  telegramSettings,
  telegramSettingsSchema,
  telegramStatusRpc,
} from "../../shared/telegram-bridge/settings.ts";
import { JsonSettingsScreen } from "../json-settings.tsx";

export function TelegramSettingsScreen(surface: PluginSurfaceProps) {
  const settings = useSettings(telegramSettings);
  const fetchStatus = useRpc(telegramStatusRpc);
  const statusQuery = useQuery({
    queryKey: ["estive", "telegram-bridge", "status"],
    queryFn: () => fetchStatus({}),
  });

  const status = statusQuery.data;
  const { theme } = surface;
  const hasPlaintextToken =
    settings.status === "ready" && settings.values.routes.some((route) => Boolean(route.botToken && route.botToken.trim().length > 0));
  const resolvedShortcuts = settings.status === "ready" ? resolveTelegramSettings(settings.values).modelShortcuts : [];
  const hasCustomShortcuts = settings.status === "ready" && settings.values.modelShortcuts !== undefined;

  return (
    <JsonSettingsScreen
      surface={surface}
      settings={settings}
      schema={telegramSettingsSchema}
      statusSectionTitle="Live routes"
      jsonHint='Enable or disable the feature under Settings → Estive. Prefer botTokenSecretTool or botTokenEnv over plaintext botToken. Group routes require a non-empty allowedUserIds list. Customize slash model shortcuts via "modelShortcuts" (defaults: neon, opus, sol; set {} to disable).'
      warningMessage={
        hasPlaintextToken
          ? "One or more routes store a plaintext botToken in host settings. Prefer botTokenSecretTool (gnome-keyring) or botTokenEnv."
          : null
      }
      onSaved={() => void statusQuery.refetch()}
      statusContent={
        <>
          {!status ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>Loading bridge status…</Text>
          ) : status.routes.length === 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>No active routes configured.</Text>
          ) : (
            status.routes.map((route) => (
              <View key={route.routeId} style={{ gap: 2 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                  {route.routeId} ({route.botUsername ? `@${route.botUsername}` : "unconnected"}) ·{" "}
                  {route.polling ? "polling" : "stopped"}
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  chat {route.chatId} · agent {route.agentId ?? "pending"}
                  {route.lastError ? ` · error: ${route.lastError}` : ""}
                </Text>
              </View>
            ))
          )}
          {settings.status === "ready" ? (
            <View style={{ marginTop: 8, gap: 4 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                Model shortcuts ({hasCustomShortcuts ? "custom" : "defaults"})
              </Text>
              {resolvedShortcuts.length === 0 ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Disabled (modelShortcuts: {"{}"})</Text>
              ) : (
                resolvedShortcuts.map((shortcut) => {
                  const target = shortcut.model ? `${shortcut.provider}/${shortcut.model}` : shortcut.provider;
                  const extras = [shortcut.thinkingOptionId, shortcut.modeId].filter(Boolean).join(", ");
                  return (
                    <Text key={shortcut.name} style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                      /{shortcut.name} → {target}
                      {extras ? ` (${extras})` : ""}
                    </Text>
                  );
                })
              )}
            </View>
          ) : null}
          {status && status.recentUnmatchedChats.length > 0 ? (
            <View style={{ marginTop: 8, gap: 4 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                Recent unconfigured chats (for setup)
              </Text>
              {status.recentUnmatchedChats.map((chat) => (
                <Text
                  key={`${chat.chatId}:${chat.topicId ?? ""}`}
                  style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
                >
                  {chat.title ?? chat.chatType} · chatId: {chat.chatId}
                  {chat.topicId !== null ? ` · topicId: ${chat.topicId}` : ""}
                  {chat.fromId ? ` · from: ${chat.fromName} (${chat.fromId})` : ""}
                </Text>
              ))}
            </View>
          ) : null}
        </>
      }
    />
  );
}
