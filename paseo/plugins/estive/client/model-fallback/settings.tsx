import { type PluginSurfaceProps, usePaseo, useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  Loading,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { PanResponder, Pressable, Text, View } from "react-native";
import {
  type FallbackRule,
  type FallbackSettings,
  type FallbackTargetInput,
  type ResolvedFallbackTarget,
  fallbackClearExhaustedRpc,
  fallbackSettings,
  fallbackSettingsSchema,
  fallbackStatusRpc,
  resolveFallbackTarget,
} from "../../shared/model-fallback/settings.ts";
import { JsonSettingsScreen } from "../json-settings.tsx";

interface ProviderModelOption {
  provider: string;
  model: string;
  label: string;
  description?: string;
  legacy: boolean;
}

interface ProviderGroup {
  provider: string;
  label: string;
  status: string;
  enabled: boolean;
  models: ProviderModelOption[];
}

interface ChainRowDraft {
  key: string;
  provider: string;
  model?: string;
  alias: string;
  description?: string;
  modeId?: string;
  thinkingOptionId?: string;
}

function chainTargetId(provider: string, model?: string): string {
  return model ? `${provider}/${model}` : provider;
}

function toChainRowDraft(entry: FallbackTargetInput, fallbackKey: string): ChainRowDraft {
  const resolved = resolveFallbackTarget(entry);
  return {
    key: `${chainTargetId(resolved.provider, resolved.model)}::${fallbackKey}`,
    provider: resolved.provider,
    ...(resolved.model ? { model: resolved.model } : {}),
    alias: resolved.alias ?? "",
    ...(resolved.description ? { description: resolved.description } : {}),
    ...(resolved.modeId ? { modeId: resolved.modeId } : {}),
    ...(resolved.thinkingOptionId ? { thinkingOptionId: resolved.thinkingOptionId } : {}),
  };
}

function toFallbackTargetInput(row: ChainRowDraft): FallbackTargetInput {
  const cleanAlias = row.alias.trim().toLowerCase();
  const hasExtras = Boolean(cleanAlias || row.description || row.modeId || row.thinkingOptionId);
  if (!hasExtras) {
    return row.model ? `${row.provider}/${row.model}` : row.provider;
  }
  return {
    provider: row.provider.trim(),
    ...(row.model?.trim() ? { model: row.model.trim() } : {}),
    ...(cleanAlias ? { alias: cleanAlias } : {}),
    ...(row.description?.trim() ? { description: row.description.trim() } : {}),
    ...(row.modeId?.trim() ? { modeId: row.modeId.trim() } : {}),
    ...(row.thinkingOptionId?.trim() ? { thinkingOptionId: row.thinkingOptionId.trim() } : {}),
  };
}

function findPrimaryRuleIndex(rules: readonly FallbackRule[]): number {
  const catchAllIdx = rules.findIndex(
    (r) =>
      r.enabled !== false &&
      (r.match?.providers?.length ?? 0) === 0 &&
      (r.match?.workspaceIds?.length ?? 0) === 0 &&
      !r.match?.metadataKey,
  );
  if (catchAllIdx >= 0) return catchAllIdx;
  const enabledIdx = rules.findIndex((r) => r.enabled !== false);
  if (enabledIdx >= 0) return enabledIdx;
  return rules.length > 0 ? 0 : -1;
}

function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= items.length || to >= items.length) {
    return [...items];
  }
  const next = [...items];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

interface DraggableHandleProps {
  index: number;
  count: number;
  rowHeight: number;
  onDragStart: () => void;
  onStepMove: (delta: -1 | 1) => void;
  onDragEnd: () => void;
  color: string;
}

function DragHandle({ index, count, rowHeight, onDragStart, onStepMove, onDragEnd, color }: DraggableHandleProps) {
  const stateRef = useRef({ index, count, rowHeight, onDragStart, onStepMove, onDragEnd });
  stateRef.current = { index, count, rowHeight, onDragStart, onStepMove, onDragEnd };
  const accumulatedStepsRef = useRef(0);

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: (_, gesture) => Math.abs(gesture.dy) > 4,
        onPanResponderGrant: () => {
          accumulatedStepsRef.current = 0;
          stateRef.current.onDragStart();
        },
        onPanResponderMove: (_, gesture) => {
          const stepPx = Math.max(44, stateRef.current.rowHeight);
          const targetSteps = Math.trunc(gesture.dy / stepPx);
          while (accumulatedStepsRef.current < targetSteps) {
            if (stateRef.current.index < stateRef.current.count - 1) {
              stateRef.current.onStepMove(1);
            }
            accumulatedStepsRef.current += 1;
          }
          while (accumulatedStepsRef.current > targetSteps) {
            if (stateRef.current.index > 0) {
              stateRef.current.onStepMove(-1);
            }
            accumulatedStepsRef.current -= 1;
          }
        },
        onPanResponderRelease: () => {
          accumulatedStepsRef.current = 0;
          stateRef.current.onDragEnd();
        },
        onPanResponderTerminate: () => {
          accumulatedStepsRef.current = 0;
          stateRef.current.onDragEnd();
        },
      }),
    [],
  );

  return (
    <View
      {...panResponder.panHandlers}
      style={{
        paddingHorizontal: 6,
        paddingVertical: 6,
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      <Text style={{ color, fontSize: 15, fontWeight: "700" }}>⋮⋮</Text>
    </View>
  );
}

export function FallbackSettingsScreen(surface: PluginSurfaceProps) {
  const paseo = usePaseo();
  const settings = useSettings(fallbackSettings);
  const fetchStatus = useRpc(fallbackStatusRpc);
  const clearExhaustedRpc = useRpc(fallbackClearExhaustedRpc);

  const statusQuery = useQuery({
    queryKey: ["estive", "model-fallback", "status"],
    queryFn: () => fetchStatus({}),
  });

  const providersQuery = useQuery({
    queryKey: ["estive", "model-fallback", "providers"],
    queryFn: async (): Promise<ProviderGroup[]> => {
      const snap = await paseo.providers.snapshot();
      const entries = (snap.entries ?? []) as Array<{
        provider: string;
        label?: string;
        status?: string;
        enabled?: boolean;
        models?: Array<{
          id: string;
          label?: string;
          description?: string;
          legacy?: boolean;
        }>;
      }>;
      return entries
        .filter((entry) => (entry.models?.length ?? 0) > 0)
        .map((entry) => ({
          provider: entry.provider,
          label: entry.label ?? entry.provider,
          status: entry.status ?? "unknown",
          enabled: entry.enabled !== false,
          models: (entry.models ?? []).map((model) => ({
            provider: entry.provider,
            model: model.id,
            label: model.label ?? model.id,
            ...(model.description ? { description: model.description } : {}),
            legacy: Boolean(model.legacy),
          })),
        }))
        .sort((a, b) => {
          if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
          return a.label.localeCompare(b.label);
        });
    },
  });

  const clearExhausted = useMutation({
    mutationFn: () => clearExhaustedRpc({}),
    onSuccess: () => void statusQuery.refetch(),
  });

  const [mode, setMode] = useState<"form" | "json">("form");
  const [draft, setDraft] = useState<FallbackSettings>({ rules: [] });
  const [chainRows, setChainRows] = useState<ChainRowDraft[]>([]);
  const [draftRevision, setDraftRevision] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [showLegacy, setShowLegacy] = useState(false);
  const [customTargetText, setCustomTargetText] = useState("");
  const [customAliasText, setCustomAliasText] = useState("");
  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const [rowHeights, setRowHeights] = useState<Record<string, number>>({});
  const nextRowNonce = useRef(0);

  useEffect(() => {
    if (settings.status === "ready" && settings.revision !== draftRevision) {
      const cloned = structuredClone(settings.values);
      setDraft(cloned);
      const primaryIdx = findPrimaryRuleIndex(cloned.rules);
      const initialChain = primaryIdx >= 0 ? cloned.rules[primaryIdx].chain : [];
      setChainRows(initialChain.map((entry, idx) => toChainRowDraft(entry, `${idx}`)));
      setDraftRevision(settings.revision);
      setDirty(false);
      setValidationError(null);
    }
  }, [settings, draftRevision]);

  const status = statusQuery.data;
  const providerGroups = providersQuery.data ?? [];
  const { theme, layout } = surface;
  const pad = layout.compact ? 14 : 20;

  if (mode === "json" || settings.status === "invalid") {
    return (
      <View style={{ gap: 8 }}>
        {settings.status === "ready" ? (
          <View style={{ paddingHorizontal: pad, paddingTop: pad }}>
            <SettingsCard>
              <SettingsAction
                label="Editor mode"
                hint="Switch back to the visual chain & alias editor"
                actionLabel="Visual editor"
                onPress={() => setMode("form")}
              />
            </SettingsCard>
          </View>
        ) : null}
        <JsonSettingsScreen
          surface={surface}
          settings={settings}
          schema={fallbackSettingsSchema}
          statusSectionTitle="Fallback activity"
          jsonHint='Chain entries accept "<provider>/<model>" strings or { provider, model, alias, modeId, thinkingOptionId } objects. Entries with an alias become Telegram /<alias> shortcuts.'
          onSaved={() => void statusQuery.refetch()}
          statusActions={
            status && status.exhaustedTargets.length > 0 ? (
              <SettingsAction
                label="Clear exhausted targets"
                hint="Re-allow targets currently marked quota-exhausted on this host"
                actionLabel={clearExhausted.isPending ? "Clearing…" : "Clear"}
                disabled={clearExhausted.isPending}
                onPress={() => clearExhausted.mutate()}
              />
            ) : null
          }
          statusContent={
            !status ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>Loading fallback status…</Text>
            ) : (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
                Active rules: {status.activeRuleCount} · Exhausted targets: {status.exhaustedTargets.length} · Recent switches:{" "}
                {status.recentSwitches.length}
              </Text>
            )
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
            label="Could not load fallback settings"
            hint={settings.error}
            actionLabel="Retry"
            onPress={() => void settings.reload()}
          />
        </SettingsCard>
      </View>
    );
  }

  const inputStyle = {
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
    color: theme.colors.foreground,
    fontFamily: "monospace",
    fontSize: 12,
  } as const;

  const modelLabelById = new Map<string, string>();
  for (const group of providerGroups) {
    for (const m of group.models) {
      modelLabelById.set(chainTargetId(m.provider, m.model), `${group.label} · ${m.label}`);
    }
  }

  const exhaustedByTarget = new Map((status?.exhaustedTargets ?? []).map((item) => [item.target, item]));

  const updateChain = (updater: (prev: ChainRowDraft[]) => ChainRowDraft[]) => {
    setChainRows((prev) => updater(prev));
    setDirty(true);
    setValidationError(null);
  };

  const updateSettingsFlag = (patch: Partial<Pick<FallbackSettings, "enabled" | "notifyOnSwitch">>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
    setDirty(true);
    setValidationError(null);
  };

  const toggleProviderModel = (provider: string, model: string, enabled: boolean) => {
    const id = chainTargetId(provider, model);
    updateChain((prev) => {
      if (!enabled) {
        return prev.filter((row) => chainTargetId(row.provider, row.model) !== id);
      }
      if (prev.some((row) => chainTargetId(row.provider, row.model) === id)) {
        return prev;
      }
      nextRowNonce.current += 1;
      return [
        ...prev,
        {
          key: `${id}::new-${nextRowNonce.current}`,
          provider,
          model,
          alias: "",
        },
      ];
    });
  };

  const addCustomTarget = () => {
    const raw = customTargetText.trim();
    if (!raw) return;
    let resolved: ResolvedFallbackTarget;
    try {
      resolved = resolveFallbackTarget(raw);
    } catch {
      setValidationError('Target must be "<provider>" or "<provider>/<model>"');
      return;
    }
    const id = chainTargetId(resolved.provider, resolved.model);
    if (chainRows.some((row) => chainTargetId(row.provider, row.model) === id)) {
      setValidationError(`Target "${id}" is already in the chain.`);
      return;
    }
    const aliasClean = customAliasText.trim().toLowerCase().replace(/[^a-z0-9_]/g, "");
    nextRowNonce.current += 1;
    updateChain((prev) => [
      ...prev,
      {
        key: `${id}::custom-${nextRowNonce.current}`,
        provider: resolved.provider,
        ...(resolved.model ? { model: resolved.model } : {}),
        alias: aliasClean,
      },
    ]);
    setCustomTargetText("");
    setCustomAliasText("");
  };

  const handleSave = async () => {
    try {
      const seenAliases = new Set<string>();
      for (const row of chainRows) {
        const alias = row.alias.trim().toLowerCase();
        if (!alias) continue;
        if (seenAliases.has(alias)) {
          setValidationError(`Duplicate alias "/${alias}" in chain.`);
          return;
        }
        seenAliases.add(alias);
      }

      const nextChain = chainRows.map(toFallbackTargetInput);
      const nextRules = structuredClone(draft.rules);
      const primaryIdx = findPrimaryRuleIndex(nextRules);

      if (nextChain.length === 0) {
        if (primaryIdx >= 0) {
          nextRules.splice(primaryIdx, 1);
        }
      } else if (primaryIdx >= 0) {
        nextRules[primaryIdx] = { ...nextRules[primaryIdx], chain: nextChain };
      } else {
        nextRules.unshift({ id: "default", chain: nextChain });
      }

      const candidate: FallbackSettings = {
        ...(draft.enabled === false ? { enabled: false } : {}),
        ...(draft.notifyOnSwitch === false ? { notifyOnSwitch: false } : {}),
        rules: nextRules,
      };
      const parsed = fallbackSettingsSchema.parse(candidate);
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
    const cloned = structuredClone(settings.values);
    setDraft(cloned);
    const primaryIdx = findPrimaryRuleIndex(cloned.rules);
    const initialChain = primaryIdx >= 0 ? cloned.rules[primaryIdx].chain : [];
    setChainRows(initialChain.map((entry, idx) => toChainRowDraft(entry, `${idx}`)));
    setDirty(false);
    setValidationError(null);
  };

  const chainIndexById = new Map(chainRows.map((row, idx) => [chainTargetId(row.provider, row.model), idx]));

  return (
    <View style={{ padding: pad, gap: 16 }}>
      {/* 1. Status & master switches */}
      <SettingsSection title="Models & Fallback">
        <SettingsCard>
          <View style={{ padding: 14, gap: 6 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {!status
                ? "Loading fallback status…"
                : `Active rules: ${status.activeRuleCount} · Exhausted: ${status.exhaustedTargets.length} · Recent switches: ${status.recentSwitches.length}`}
            </Text>
            {status && status.exhaustedTargets.length > 0 ? (
              <View style={{ gap: 2 }}>
                {status.exhaustedTargets.map((item) => (
                  <Text key={item.target} style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
                    ⏳ {item.target} exhausted until {item.expiresAt.slice(11, 19)}Z ({item.reason})
                  </Text>
                ))}
              </View>
            ) : null}
          </View>
          {status && status.exhaustedTargets.length > 0 ? (
            <SettingsAction
              label="Clear exhausted targets"
              hint="Re-allow targets currently marked quota-exhausted on this host"
              actionLabel={clearExhausted.isPending ? "Clearing…" : "Clear"}
              disabled={clearExhausted.isPending}
              onPress={() => clearExhausted.mutate()}
            />
          ) : null}
          <SettingsSwitch
            label="Automatic fallback active"
            hint="Switches to the next model on the chain on quota / rate-limit errors"
            value={draft.enabled !== false}
            disabled={settings.saving}
            onValueChange={(value) => updateSettingsFlag({ enabled: value })}
          />
          <SettingsSwitch
            label="Notify on switch"
            hint="Send a notification when an agent automatically switches model or provider"
            value={draft.notifyOnSwitch !== false}
            disabled={settings.saving}
            onValueChange={(value) => updateSettingsFlag({ notifyOnSwitch: value })}
          />
          <SettingsAction
            label="Advanced JSON"
            hint="Edit fallback.json directly (errorPatterns, TTLs, extra rules)"
            actionLabel="JSON editor"
            onPress={() => setMode("json")}
          />
        </SettingsCard>
      </SettingsSection>

      {/* 2. Single ordered chain with inline aliases & drag/up/down */}
      <SettingsSection title="Fallback chain & Telegram aliases">
        <SettingsCard>
          <SettingsRow
            label={`Chain order (${chainRows.length} model${chainRows.length === 1 ? "" : "s"})`}
            hint="Drag ⋮⋮ or use ↑/↓ to reorder. Any entry with an alias becomes /<alias> in Telegram and falls back to the next available model on this chain."
          />
          {chainRows.length === 0 ? (
            <View style={{ paddingHorizontal: 14, paddingBottom: 12 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                No models selected yet. Check models under Providers below to build your chain.
              </Text>
            </View>
          ) : (
            <View style={{ paddingHorizontal: 12, paddingBottom: 10, gap: 8 }}>
              {chainRows.map((row, idx) => {
                const targetId = chainTargetId(row.provider, row.model);
                const friendlyLabel = modelLabelById.get(targetId);
                const exhaustedInfo = exhaustedByTarget.get(targetId) ?? exhaustedByTarget.get(row.provider);
                const isDragging = draggingKey === row.key;
                const cleanAlias = row.alias.trim().toLowerCase();

                return (
                  <View
                    key={row.key}
                    onLayout={(event) => {
                      const height = event.nativeEvent.layout.height;
                      if (height > 0 && rowHeights[row.key] !== height) {
                        setRowHeights((prev) => ({ ...prev, [row.key]: height }));
                      }
                    }}
                    style={{
                      padding: 10,
                      gap: 8,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: isDragging ? theme.colors.accent : theme.colors.border,
                      backgroundColor: theme.colors.surface2,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                      <DragHandle
                        index={idx}
                        count={chainRows.length}
                        rowHeight={rowHeights[row.key] ?? 84}
                        onDragStart={() => setDraggingKey(row.key)}
                        onStepMove={(delta) =>
                          updateChain((prev) => {
                            const currentIdx = prev.findIndex((item) => item.key === row.key);
                            if (currentIdx < 0) return prev;
                            return moveItem(prev, currentIdx, currentIdx + delta);
                          })
                        }
                        onDragEnd={() => setDraggingKey(null)}
                        color={theme.colors.foregroundMuted}
                      />
                      <View style={{ flex: 1, gap: 2 }}>
                        <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                          #{idx + 1} · {friendlyLabel ?? targetId}
                        </Text>
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontFamily: "monospace" }}>
                          {targetId}
                          {cleanAlias ? `  ·  /${cleanAlias}` : ""}
                        </Text>
                        {exhaustedInfo ? (
                          <Text style={{ color: theme.colors.statusDanger, fontSize: 11 }}>
                            ⏳ Exhausted until {exhaustedInfo.expiresAt.slice(11, 19)}Z
                          </Text>
                        ) : null}
                      </View>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                        <Pressable
                          disabled={idx === 0}
                          onPress={() => updateChain((prev) => moveItem(prev, idx, idx - 1))}
                          style={{
                            paddingHorizontal: 8,
                            paddingVertical: 5,
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: theme.colors.border,
                            opacity: idx === 0 ? 0.35 : 1,
                          }}
                        >
                          <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>↑</Text>
                        </Pressable>
                        <Pressable
                          disabled={idx === chainRows.length - 1}
                          onPress={() => updateChain((prev) => moveItem(prev, idx, idx + 1))}
                          style={{
                            paddingHorizontal: 8,
                            paddingVertical: 5,
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: theme.colors.border,
                            opacity: idx === chainRows.length - 1 ? 0.35 : 1,
                          }}
                        >
                          <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>↓</Text>
                        </Pressable>
                        <Pressable
                          onPress={() => updateChain((prev) => prev.filter((item) => item.key !== row.key))}
                          style={{
                            paddingHorizontal: 8,
                            paddingVertical: 5,
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: theme.colors.border,
                          }}
                        >
                          <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>✕</Text>
                        </Pressable>
                      </View>
                    </View>

                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 28 }}>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Alias /</Text>
                      <View style={{ flex: 1 }}>
                        <TextInput
                          value={row.alias}
                          onChangeText={(text) => {
                            const sanitized = text.toLowerCase().replace(/[^a-z0-9_]/g, "");
                            updateChain((prev) =>
                              prev.map((item) => (item.key === row.key ? { ...item, alias: sanitized } : item)),
                            );
                          }}
                          autoCapitalize="none"
                          autoCorrect={false}
                          placeholder="optional (e.g. neon, opus, sol)"
                          style={inputStyle}
                        />
                      </View>
                    </View>
                  </View>
                );
              })}
            </View>
          )}

          {/* Save / Reset bar */}
          {validationError ? (
            <View style={{ paddingHorizontal: 14, paddingBottom: 8 }}>
              <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{validationError}</Text>
            </View>
          ) : null}
          {dirty ? (
            <View style={{ flexDirection: "row", gap: 8, paddingHorizontal: 14, paddingBottom: 12 }}>
              <Pressable
                disabled={settings.saving}
                onPress={() => void handleSave()}
                style={{
                  flex: 1,
                  paddingVertical: 9,
                  borderRadius: 8,
                  alignItems: "center",
                  backgroundColor: theme.colors.accent,
                  opacity: settings.saving ? 0.6 : 1,
                }}
              >
                <Text style={{ color: theme.colors.accentForeground ?? "#ffffff", fontSize: 13, fontWeight: "600" }}>
                  {settings.saving ? "Saving…" : "Save chain"}
                </Text>
              </Pressable>
              <Pressable
                disabled={settings.saving}
                onPress={handleReset}
                style={{
                  paddingHorizontal: 14,
                  paddingVertical: 9,
                  borderRadius: 8,
                  alignItems: "center",
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>Reset</Text>
              </Pressable>
            </View>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      {/* 3. Checkable models grouped by provider */}
      <SettingsSection title="Models by provider">
        <SettingsCard>
          <SettingsRow
            label="Pick models for the chain"
            hint="Check models below to include them in the fallback chain above"
          />
          {providersQuery.isLoading ? (
            <View style={{ padding: 14 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Loading host providers & models…</Text>
            </View>
          ) : providerGroups.length === 0 ? (
            <View style={{ padding: 14 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                No provider models discovered on this host yet.
              </Text>
            </View>
          ) : (
            providerGroups.map((group) => {
              const visibleModels = group.models.filter((m) => showLegacy || !m.legacy);
              const hiddenLegacyCount = group.models.length - visibleModels.length;
              return (
                <View key={group.provider} style={{ paddingBottom: 6 }}>
                  <View style={{ paddingHorizontal: 14, paddingTop: 10, paddingBottom: 4 }}>
                    <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                      {group.label} ({group.provider})
                      {!group.enabled ? " · disabled" : ""}
                      {hiddenLegacyCount > 0 ? ` · ${hiddenLegacyCount} legacy hidden` : ""}
                    </Text>
                  </View>
                  {visibleModels.map((model) => {
                    const id = chainTargetId(model.provider, model.model);
                    const pos = chainIndexById.get(id);
                    const inChain = pos !== undefined;
                    const alias = inChain ? chainRows[pos]?.alias.trim().toLowerCase() : "";
                    const hintParts = [
                      model.model,
                      ...(inChain ? [`#${pos + 1} in chain`] : []),
                      ...(alias ? [`/${alias}`] : []),
                      ...(model.legacy ? ["legacy"] : []),
                    ];
                    return (
                      <SettingsSwitch
                        key={id}
                        label={model.label}
                        hint={hintParts.join(" · ")}
                        value={inChain}
                        onValueChange={(checked) => toggleProviderModel(model.provider, model.model, checked)}
                      />
                    );
                  })}
                </View>
              );
            })
          )}
          <SettingsSwitch
            label="Show legacy models"
            hint="Include older/deprecated provider models in the picker above"
            value={showLegacy}
            onValueChange={setShowLegacy}
          />
          <View style={{ paddingHorizontal: 14, paddingBottom: 12, gap: 8 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Add custom target manually</Text>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <View style={{ flex: 2 }}>
                <TextInput
                  value={customTargetText}
                  onChangeText={setCustomTargetText}
                  autoCapitalize="none"
                  autoCorrect={false}
                  placeholder="provider/model"
                  style={inputStyle}
                />
              </View>
              <View style={{ flex: 1 }}>
                <TextInput
                  value={customAliasText}
                  onChangeText={setCustomAliasText}
                  autoCapitalize="none"
                  autoCorrect={false}
                  placeholder="alias"
                  style={inputStyle}
                />
              </View>
              <Pressable
                onPress={addCustomTarget}
                style={{
                  paddingHorizontal: 12,
                  justifyContent: "center",
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>+ Add</Text>
              </Pressable>
            </View>
          </View>
        </SettingsCard>
      </SettingsSection>

      {/* 4. Recent switches */}
      {status && status.recentSwitches.length > 0 ? (
        <SettingsSection title="Recent fallback switches">
          <SettingsCard>
            <View style={{ padding: 14, gap: 4 }}>
              {status.recentSwitches.slice(0, 8).map((sw, idx) => (
                <Text key={`${sw.timestamp}-${sw.agentId}-${idx}`} style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  [{sw.kind}] {sw.from} → {sw.to} ({sw.ruleId})
                </Text>
              ))}
            </View>
          </SettingsCard>
        </SettingsSection>
      ) : null}
    </View>
  );
}
