import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { telegramSettings, telegramSettingsSchema, telegramStatusRpc } from "../../shared/telegram-bridge/settings.ts";

export function TelegramSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(telegramSettings);
  const fetchStatus = useRpc(telegramStatusRpc);
  const statusQuery = useQuery({
    queryKey: ["telegram-bridge", "status"],
    queryFn: () => fetchStatus({}),
  });

  const [draft, setDraft] = useState("");
  const [draftRevision, setDraftRevision] = useState<string | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);

  useEffect(() => {
    if (settings.status === "ready" && settings.revision !== draftRevision) {
      setDraft(JSON.stringify(settings.values, null, 2));
      setDraftRevision(settings.revision);
      setParseError(null);
    }
  }, [settings, draftRevision]);

  const pad = layout.compact ? 14 : 20;

  if (settings.status === "loading") {
    return (
      <View style={{ padding: pad }}>
        <Text style={{ color: theme.colors.foregroundMuted }}>Loading Telegram bridge settings…</Text>
      </View>
    );
  }

  if (settings.status === "error") {
    return (
      <View style={{ padding: pad, gap: 8 }}>
        <Text style={{ color: theme.colors.statusDanger }}>Failed to load settings: {settings.error}</Text>
        <Pressable
          onPress={() => void settings.reload()}
          style={{
            alignSelf: "flex-start",
            paddingHorizontal: 12,
            paddingVertical: 8,
            borderRadius: 6,
            backgroundColor: theme.colors.surface2,
          }}
        >
          <Text style={{ color: theme.colors.foreground }}>Retry</Text>
        </Pressable>
      </View>
    );
  }

  const handleSave = async () => {
    if (settings.status !== "ready") return;
    try {
      const parsed = telegramSettingsSchema.parse(JSON.parse(draft));
      setParseError(null);
      const ok = await settings.save(parsed, settings.revision);
      if (ok) void statusQuery.refetch();
    } catch (error) {
      setParseError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleToggleEnabled = async () => {
    if (settings.status !== "ready") return;
    const ok = await settings.save({ ...settings.values, enabled: !settings.values.enabled }, settings.revision);
    if (ok) void statusQuery.refetch();
  };

  const status = statusQuery.data;

  return (
    <View style={{ padding: pad, gap: 16 }}>
      <View
        style={{
          padding: 14,
          borderRadius: 10,
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: theme.colors.border,
          gap: 6,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>Live routes</Text>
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
      </View>

      {settings.status === "ready" ? (
        <Pressable
          accessibilityRole="switch"
          onPress={() => void handleToggleEnabled()}
          style={{
            flexDirection: "row",
            justifyContent: "space-between",
            alignItems: "center",
            padding: 14,
            borderRadius: 10,
            backgroundColor: theme.colors.surface1,
            borderWidth: 1,
            borderColor: theme.colors.border,
          }}
        >
          <View style={{ gap: 2, flex: 1 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>Bridge enabled</Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
              Poll configured Telegram bots and route messages to Paseo agents
            </Text>
          </View>
          <Text
            style={{
              color: settings.values.enabled ? theme.colors.statusSuccess : theme.colors.foregroundMuted,
              fontWeight: "600",
            }}
          >
            {settings.values.enabled ? "ON" : "OFF"}
          </Text>
        </Pressable>
      ) : (
        <Text style={{ color: theme.colors.statusDanger }}>Stored settings are invalid: {settings.error}</Text>
      )}

      <View style={{ gap: 8 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>Configuration (JSON)</Text>
        <TextInput
          multiline
          value={draft}
          onChangeText={setDraft}
          autoCapitalize="none"
          autoCorrect={false}
          style={{
            minHeight: 280,
            padding: 12,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            color: theme.colors.foreground,
            fontFamily: "monospace",
            fontSize: 12,
            textAlignVertical: "top",
          }}
        />
        {parseError ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{parseError}</Text> : null}
        {settings.saveError ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{settings.saveError}</Text>
        ) : null}

        <View style={{ flexDirection: "row", gap: 10 }}>
          <Pressable
            onPress={() => void handleSave()}
            disabled={settings.saving || settings.status !== "ready"}
            style={{
              paddingHorizontal: 14,
              paddingVertical: 10,
              borderRadius: 8,
              backgroundColor: theme.colors.accent,
              opacity: settings.saving ? 0.6 : 1,
            }}
          >
            <Text style={{ color: theme.colors.accentForeground, fontWeight: "600" }}>
              {settings.saving ? "Saving…" : "Save"}
            </Text>
          </Pressable>
          <Pressable
            onPress={() => void settings.reset()}
            disabled={settings.saving}
            style={{
              paddingHorizontal: 14,
              paddingVertical: 10,
              borderRadius: 8,
              backgroundColor: theme.colors.surface2,
            }}
          >
            <Text style={{ color: theme.colors.foreground }}>Reset defaults</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}
