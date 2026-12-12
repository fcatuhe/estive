import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  Loading,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  extractFallbackChainAliases,
  fallbackSettings,
  resolveFallbackSettings,
} from "../../shared/model-fallback/settings.ts";
import {
  type TelegramRoute,
  type TelegramSettings,
  resolveTelegramSettings,
  telegramSettings,
  telegramSettingsSchema,
  telegramStatusRpc,
} from "../../shared/telegram-bridge/settings.ts";
import { JsonSettingsScreen } from "../json-settings.tsx";
import { EstiveButton, EstiveSaveBar, getEstiveInputStyle, useBitwardenVault } from "../ui.tsx";

function splitList(raw: string): string[] {
  return raw
    .split(/[,\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function TelegramSettingsScreen(surface: PluginSurfaceProps) {
  const settings = useSettings(telegramSettings);
  const fallbackCfg = useSettings(fallbackSettings);
  const fetchStatus = useRpc(telegramStatusRpc);
  const { query: bwQuery } = useBitwardenVault();

  const statusQuery = useQuery({
    queryKey: ["estive", "telegram-bridge", "status"],
    queryFn: () => fetchStatus({}),
  });

  const [mode, setMode] = useState<"form" | "json">("form");
  const [draft, setDraft] = useState<TelegramSettings>({ routes: [] });
  const [draftRevision, setDraftRevision] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [expandedRouteId, setExpandedRouteId] = useState<string | null>(null);

  useEffect(() => {
    if (settings.status === "ready" && settings.revision !== draftRevision) {
      setDraft(structuredClone(settings.values));
      setDraftRevision(settings.revision);
      setDirty(false);
      setValidationError(null);
    }
  }, [settings, draftRevision]);

  const status = statusQuery.data;
  const { theme, layout } = surface;
  const pad = layout.compact ? 14 : 20;

  const fallbackShortcuts =
    fallbackCfg.status === "ready"
      ? extractFallbackChainAliases(resolveFallbackSettings(fallbackCfg.values)).map((entry) => ({
          name: entry.alias,
          provider: entry.provider,
          model: entry.model,
          modeId: entry.modeId,
          thinkingOptionId: entry.thinkingOptionId,
        }))
      : [];
  const hasExplicitTelegramShortcuts = settings.status === "ready" && settings.values.modelShortcuts !== undefined;
  const resolvedShortcuts =
    settings.status !== "ready"
      ? []
      : hasExplicitTelegramShortcuts
        ? resolveTelegramSettings(settings.values).modelShortcuts
        : fallbackShortcuts.length > 0
          ? fallbackShortcuts
          : resolveTelegramSettings(settings.values).modelShortcuts;

  const bwItems = (bwQuery.data?.items ?? []).filter((item) => item.mode !== "ssh");
  const bwItemNameById = new Map(bwItems.map((item) => [item.id, item.name]));

  if (mode === "json" || settings.status === "invalid") {
    return (
      <View style={{ gap: 8 }}>
        {settings.status === "ready" ? (
          <View style={{ paddingHorizontal: pad, paddingTop: pad }}>
            <SettingsCard>
              <SettingsAction
                label="Editor mode"
                hint="Switch back to the visual Telegram editor"
                actionLabel="Visual editor"
                onPress={() => setMode("form")}
              />
            </SettingsCard>
          </View>
        ) : null}
        <JsonSettingsScreen
          surface={surface}
          settings={settings}
          schema={telegramSettingsSchema}
          statusSectionTitle="Live routes"
          jsonHint="Advanced JSON editor for telegram.json (topicOverrides, editThrottleMs, activeTurnBehavior)."
          onSaved={() => void statusQuery.refetch()}
          statusContent={
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {status ? `${status.routes.length} active route(s)` : "Loading bridge status…"}
            </Text>
          }
        />
      </View>
    );
  }

  if (settings.status === "loading") {
    return (
      <View style={{ padding: pad }}>
        <Loading />
      </View>
    );
  }

  if (settings.status === "error") {
    return (
      <View style={{ padding: pad }}>
        <SettingsCard>
          <SettingsAction
            label="Could not load Telegram settings"
            hint={settings.error}
            actionLabel="Retry"
            onPress={() => void settings.reload()}
          />
        </SettingsCard>
      </View>
    );
  }

  const inputStyle = getEstiveInputStyle(theme);
  const runtimeByRouteId = new Map((status?.routes ?? []).map((r) => [r.routeId, r]));

  const updateDraft = (updater: (prev: TelegramSettings) => TelegramSettings) => {
    setDraft((prev) => updater(prev));
    setDirty(true);
    setValidationError(null);
  };

  const updateRoute = (idx: number, updater: (route: TelegramRoute) => TelegramRoute) => {
    updateDraft((prev) => ({
      ...prev,
      routes: prev.routes.map((r, i) => (i === idx ? updater(r) : r)),
    }));
  };

  const handleSave = async () => {
    try {
      const parsed = telegramSettingsSchema.parse(draft);
      setValidationError(null);
      const ok = await settings.save(parsed, settings.revision);
      if (ok) {
        setDirty(false);
        void statusQuery.refetch();
      }
    } catch (error) {
      setValidationError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleReset = () => {
    setDraft(structuredClone(settings.values));
    setDirty(false);
    setValidationError(null);
  };

  return (
    <View style={{ padding: pad, gap: 16 }}>
      <EstiveSaveBar
        dirty={dirty}
        saving={settings.saving}
        saveLabel="Save Telegram"
        validationError={validationError}
        saveError={settings.saveError}
        onSave={() => void handleSave()}
        onReset={handleReset}
        theme={theme}
      />

      {/* Master switch + shared Lineup shortcuts summary */}
      <SettingsSection title="Telegram">
        <SettingsCard>
          <SettingsSwitch
            label="Telegram bridge active"
            hint={
              status
                ? `${status.routes.filter((r) => r.polling).length}/${status.routes.length} route(s) polling`
                : "Checking bridge status…"
            }
            value={draft.enabled !== false}
            disabled={settings.saving}
            onValueChange={(value) => updateDraft((prev) => ({ ...prev, enabled: value }))}
          />
          <SettingsRow
            label="Slash model shortcuts"
            hint={
              resolvedShortcuts.length === 0
                ? "None configured (add aliases in Settings → Lineup)"
                : resolvedShortcuts.map((s) => `/${s.name}`).join(" · ") +
                  (hasExplicitTelegramShortcuts ? " (telegram override)" : " (from Settings → Lineup)")
            }
          />
          <SettingsAction
            label="Advanced JSON"
            hint="Edit topicOverrides, throttling, and advanced route flags"
            actionLabel="JSON"
            onPress={() => setMode("json")}
          />
        </SettingsCard>
      </SettingsSection>

      {/* Collapsible routes list */}
      <SettingsSection title={`Routes (${draft.routes.length})`}>
        <SettingsCard>
          {draft.routes.length === 0 ? (
            <View style={{ padding: 14 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                No Telegram routes configured yet. Add one below.
              </Text>
            </View>
          ) : (
            draft.routes.map((route, idx) => {
              const routeKey = route.id || `route-${idx}`;
              const isOpen = expandedRouteId === routeKey;
              const runtime = runtimeByRouteId.get(route.id);
              const tokenLabel = route.botTokenBitwardenItem
                ? `Bitwarden: ${bwItemNameById.get(route.botTokenBitwardenItem) ?? route.botTokenBitwardenItem}`
                : route.botTokenEnv
                  ? `env: $${route.botTokenEnv}`
                  : route.botToken
                    ? "plaintext token"
                    : "no token";
              const topicCount = Object.keys(route.topicOverrides ?? {}).length;

              return (
                <View
                  key={routeKey}
                  style={{
                    borderBottomWidth: idx < draft.routes.length - 1 ? 1 : 0,
                    borderBottomColor: theme.colors.border,
                  }}
                >
                  <Pressable
                    onPress={() => setExpandedRouteId(isOpen ? null : routeKey)}
                    style={{
                      paddingHorizontal: 14,
                      paddingVertical: 12,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
                        {isOpen ? "▾" : "▸"} {route.id}
                        {runtime?.botUsername ? ` (@${runtime.botUsername})` : ""}
                        {route.enabled === false ? " (paused)" : ""}
                      </Text>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                        {route.workspaceCwd} · {tokenLabel}
                        {route.perTopicSessions ? ` · forum (${topicCount} topic${topicCount === 1 ? "" : "s"})` : ""}
                        {runtime ? ` · ${runtime.polling ? "polling" : "stopped"}` : ""}
                      </Text>
                      {runtime?.lastError ? (
                        <Text style={{ color: theme.colors.statusDanger, fontSize: 11 }}>{runtime.lastError}</Text>
                      ) : null}
                    </View>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{isOpen ? "Done" : "Edit"}</Text>
                  </Pressable>

                  {isOpen ? (
                    <View style={{ paddingHorizontal: 14, paddingBottom: 14, gap: 10, backgroundColor: theme.colors.surface1 }}>
                      <SettingsSwitch
                        label="Active"
                        value={route.enabled !== false}
                        onValueChange={(value) => updateRoute(idx, (r) => ({ ...r, enabled: value }))}
                      />
                      <View style={{ gap: 4 }}>
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Route ID</Text>
                        <TextInput
                          value={route.id}
                          onChangeText={(text) => updateRoute(idx, (r) => ({ ...r, id: text }))}
                          autoCapitalize="none"
                          autoCorrect={false}
                          placeholder="azade-dm"
                          style={inputStyle}
                        />
                      </View>
                      <View style={{ gap: 4 }}>
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Bot token (Bitwarden item)</Text>
                        {bwItems.length > 0 ? (
                          <SettingsSelect<string>
                            label="Bitwarden item"
                            value={route.botTokenBitwardenItem ?? ""}
                            options={[
                              { label: "— Keep env / manual —", value: "" },
                              ...bwItems.map((item) => ({
                                label: item.folderName ? `${item.folderName} / ${item.name}` : item.name,
                                value: item.id,
                              })),
                            ]}
                            onValueChange={(val) =>
                              updateRoute(idx, (r) => ({
                                ...r,
                                botTokenBitwardenItem: val || undefined,
                                ...(val ? { botToken: undefined, botTokenEnv: undefined } : {}),
                              }))
                            }
                          />
                        ) : (
                          <TextInput
                            value={route.botTokenBitwardenItem ?? ""}
                            onChangeText={(text) =>
                              updateRoute(idx, (r) => ({ ...r, botTokenBitwardenItem: text.trim() || undefined }))
                            }
                            autoCapitalize="none"
                            autoCorrect={false}
                            placeholder="Bitwarden item ID or name"
                            style={inputStyle}
                          />
                        )}
                      </View>
                      <View style={{ gap: 4 }}>
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Chat ID</Text>
                        <TextInput
                          value={route.chatId}
                          onChangeText={(text) => updateRoute(idx, (r) => ({ ...r, chatId: text.trim() }))}
                          autoCapitalize="none"
                          autoCorrect={false}
                          placeholder="7721714219 or -100..."
                          style={inputStyle}
                        />
                      </View>
                      <View style={{ gap: 4 }}>
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Allowed user IDs (comma-separated)</Text>
                        <TextInput
                          value={(route.allowedUserIds ?? []).join(", ")}
                          onChangeText={(text) => updateRoute(idx, (r) => ({ ...r, allowedUserIds: splitList(text) }))}
                          autoCapitalize="none"
                          autoCorrect={false}
                          placeholder="7721714219"
                          style={inputStyle}
                        />
                      </View>
                      <View style={{ gap: 4 }}>
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Workspace folder</Text>
                        <TextInput
                          value={route.workspaceCwd}
                          onChangeText={(text) => updateRoute(idx, (r) => ({ ...r, workspaceCwd: text }))}
                          autoCapitalize="none"
                          autoCorrect={false}
                          placeholder="/home/azade/airial/azade"
                          style={inputStyle}
                        />
                      </View>
                      <View style={{ gap: 4 }}>
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Agent profile ID (or provider)</Text>
                        <TextInput
                          value={route.profileId ?? route.provider ?? ""}
                          onChangeText={(text) => {
                            const clean = text.trim();
                            updateRoute(idx, (r) => ({
                              ...r,
                              ...(clean.includes("/") ? { provider: clean, profileId: undefined } : { profileId: clean || undefined }),
                            }));
                          }}
                          autoCapitalize="none"
                          autoCorrect={false}
                          placeholder="azade (or antigravity/gemini-4-neon)"
                          style={inputStyle}
                        />
                      </View>
                      <SettingsSwitch
                        label="Forum topics (one session per topic)"
                        value={route.perTopicSessions === true}
                        onValueChange={(value) => updateRoute(idx, (r) => ({ ...r, perTopicSessions: value }))}
                      />
                      <SettingsSwitch
                        label="Require @mention in group"
                        value={route.requireMentionInGroup !== false}
                        onValueChange={(value) => updateRoute(idx, (r) => ({ ...r, requireMentionInGroup: value }))}
                      />
                      <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
                        <EstiveButton
                          label="Remove route"
                          variant="danger"
                          theme={theme}
                          onPress={() => {
                            setExpandedRouteId(null);
                            updateDraft((prev) => ({
                              ...prev,
                              routes: prev.routes.filter((_, i) => i !== idx),
                            }));
                          }}
                        />
                      </View>
                    </View>
                  ) : null}
                </View>
              );
            })
          )}

          <SettingsAction
            label="Add Telegram route"
            hint="Connect a Telegram DM, group, or Forum to a Paseo workspace"
            actionLabel="+ Add route"
            onPress={() => {
              const id = `route-${draft.routes.length + 1}`;
              updateDraft((prev) => ({
                ...prev,
                routes: [
                  ...prev.routes,
                  {
                    id,
                    chatId: "",
                    workspaceCwd: "/home/azade",
                    profileId: "azade",
                  },
                ],
              }));
              setExpandedRouteId(id);
            }}
          />
        </SettingsCard>
      </SettingsSection>

      {/* Unmatched chats helper (for discovering chatId / topicId) */}
      {status && status.recentUnmatchedChats.length > 0 ? (
        <SettingsSection title="Recent unconfigured chats">
          <SettingsCard>
            <View style={{ padding: 14, gap: 4 }}>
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
          </SettingsCard>
        </SettingsSection>
      ) : null}
    </View>
  );
}
