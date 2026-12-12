import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import { Loading, SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSwitch, TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  type AirialBitwardenSshKey,
  type AirialRule,
  type AirialSettings,
  type BindMountInput,
  KNOWN_AIRIAL_PROVIDERS,
  airialSettings,
  airialSettingsSchema,
  airialStatusRpc,
} from "../../shared/agent-airial/settings.ts";
import { mcpServersSettings, mcpServersStatusRpc } from "../../shared/mcp-servers/settings.ts";
import { JsonSettingsScreen } from "../json-settings.tsx";
import { EstiveButton, EstiveSaveBar, getEstiveInputStyle, useBitwardenVault } from "../ui.tsx";

const KNOWN_PROVIDER_BIND_SET = new Set<string>(KNOWN_AIRIAL_PROVIDERS.map((p) => p.authBind));

function bindHostPath(entry: BindMountInput): string {
  return typeof entry === "string" ? entry.trim() : entry.host.trim();
}

function hasKnownProviderBind(binds: readonly BindMountInput[] | undefined, authBind: string): boolean {
  return (binds ?? []).some((entry) => bindHostPath(entry) === authBind);
}

function toggleKnownProviderBind(binds: readonly BindMountInput[] | undefined, authBind: string, enabled: boolean): BindMountInput[] {
  const filtered = (binds ?? []).filter((entry) => bindHostPath(entry) !== authBind);
  if (!enabled) return filtered;
  return [authBind, ...filtered];
}

function getExtraNonProviderBinds(binds: readonly BindMountInput[] | undefined): BindMountInput[] {
  return (binds ?? []).filter((entry) => !KNOWN_PROVIDER_BIND_SET.has(bindHostPath(entry)));
}

function replaceExtraNonProviderBinds(binds: readonly BindMountInput[] | undefined, nextExtra: BindMountInput[]): BindMountInput[] {
  const providerBinds = (binds ?? []).filter((entry) => KNOWN_PROVIDER_BIND_SET.has(bindHostPath(entry)));
  return [...providerBinds, ...nextExtra];
}

function splitList(raw: string): string[] {
  return raw
    .split(/[,\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function slugifyName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function cleanRuleForSave(rule: AirialRule): AirialRule {
  const out: AirialRule = {
    id: rule.id.trim(),
    match: {
      ...(rule.match.cwdPrefixes && rule.match.cwdPrefixes.length > 0 ? { cwdPrefixes: rule.match.cwdPrefixes } : {}),
      ...(rule.match.workspaceIds && rule.match.workspaceIds.length > 0 ? { workspaceIds: rule.match.workspaceIds } : {}),
    },
  };
  if (rule.label?.trim()) out.label = rule.label.trim();
  if (rule.enabled === false) out.enabled = false;
  if (rule.providerAuthBinds && rule.providerAuthBinds.length > 0) out.providerAuthBinds = rule.providerAuthBinds;

  const bwSshKeys: AirialBitwardenSshKey[] = [];
  const seenSshIds = new Set<string>();
  for (const entry of rule.bitwarden?.sshKeys ?? []) {
    const itemId = entry.itemId.trim();
    if (!itemId || seenSshIds.has(itemId)) continue;
    seenSshIds.add(itemId);
    bwSshKeys.push({
      itemId,
      ...(entry.host?.trim() ? { host: entry.host.trim() } : {}),
      ...(entry.hostName?.trim() ? { hostName: entry.hostName.trim() } : {}),
      ...(entry.user?.trim() ? { user: entry.user.trim() } : {}),
      ...(entry.port ? { port: entry.port } : {}),
    });
  }
  const bwFolders = [...new Set((rule.bitwarden?.folderIds ?? []).map((id) => id.trim()).filter(Boolean))];
  const bwItems = [...new Set((rule.bitwarden?.itemIds ?? []).map((id) => id.trim()).filter(Boolean))];
  if (bwSshKeys.length > 0 || bwFolders.length > 0 || bwItems.length > 0) {
    out.bitwarden = {
      ...(bwSshKeys.length > 0 ? { sshKeys: bwSshKeys } : {}),
      ...(bwFolders.length > 0 ? { folderIds: bwFolders } : {}),
      ...(bwItems.length > 0 ? { itemIds: bwItems } : {}),
    };
  }
  if (rule.ssh && rule.ssh.length > 0) out.ssh = rule.ssh;
  if (rule.http && rule.http.length > 0) out.http = rule.http;
  if (rule.extraRoBinds && rule.extraRoBinds.length > 0) out.extraRoBinds = rule.extraRoBinds;
  if (rule.extraRwBinds && rule.extraRwBinds.length > 0) out.extraRwBinds = rule.extraRwBinds;
  if (rule.extraEnv && Object.keys(rule.extraEnv).length > 0) out.extraEnv = rule.extraEnv;
  if (rule.unshareNet === true) out.unshareNet = true;
  if (rule.isolateLoopback === false) out.isolateLoopback = false;
  if (rule.allowPaseoMcp === true) out.allowPaseoMcp = true;
  if (rule.allowedMcpServers && rule.allowedMcpServers.length > 0) {
    out.allowedMcpServers = [...new Set(rule.allowedMcpServers.map((s) => s.trim()).filter(Boolean))];
  }
  if (rule.wrapTerminals === false) out.wrapTerminals = false;
  return out;
}

function cleanSettingsForSave(draft: AirialSettings): AirialSettings {
  const out: AirialSettings = {
    rules: draft.rules.map(cleanRuleForSave),
  };
  if (draft.enabled === false) out.enabled = false;
  if (draft.bwrapPath?.trim()) out.bwrapPath = draft.bwrapPath.trim();
  if (draft.pastaPath?.trim()) out.pastaPath = draft.pastaPath.trim();
  const bwPasswordCmd =
    typeof draft.bitwarden?.passwordCommand === "string"
      ? draft.bitwarden.passwordCommand.trim()
      : Array.isArray(draft.bitwarden?.passwordCommand)
        ? draft.bitwarden.passwordCommand.map((arg) => arg.trim()).filter(Boolean)
        : undefined;
  const hasBwPasswordCmd = typeof bwPasswordCmd === "string" ? bwPasswordCmd.length > 0 : Boolean(bwPasswordCmd && bwPasswordCmd.length > 0);
  if (
    draft.bitwarden &&
    (draft.bitwarden.bwPath?.trim() || draft.bitwarden.sessionFile?.trim() || draft.bitwarden.passwordFile?.trim() || hasBwPasswordCmd)
  ) {
    out.bitwarden = {
      ...(draft.bitwarden.bwPath?.trim() ? { bwPath: draft.bitwarden.bwPath.trim() } : {}),
      ...(draft.bitwarden.sessionFile?.trim() ? { sessionFile: draft.bitwarden.sessionFile.trim() } : {}),
      ...(draft.bitwarden.passwordFile?.trim() ? { passwordFile: draft.bitwarden.passwordFile.trim() } : {}),
      ...(hasBwPasswordCmd ? { passwordCommand: bwPasswordCmd } : {}),
    };
  }
  return out;
}

export function AirialSettingsScreen(surface: PluginSurfaceProps) {
  const settings = useSettings(airialSettings);
  const mcpSettings = useSettings(mcpServersSettings);
  const fetchStatus = useRpc(airialStatusRpc);
  const fetchMcpStatus = useRpc(mcpServersStatusRpc);
  const { query: bwQuery, syncMutation: syncBwMutation } = useBitwardenVault();

  const statusQuery = useQuery({
    queryKey: ["estive", "agent-airial", "status"],
    queryFn: () => fetchStatus({}),
  });
  const mcpStatusQuery = useQuery({
    queryKey: ["estive", "mcp-servers", "status"],
    queryFn: () => fetchMcpStatus({}),
  });

  const [mode, setMode] = useState<"form" | "json">("form");
  const [draft, setDraft] = useState<AirialSettings>({ rules: [] });
  const [draftRevision, setDraftRevision] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [newAirialName, setNewAirialName] = useState("");
  const [expandedRuleId, setExpandedRuleId] = useState<string | null>(null);
  const [expandedSshEditByKey, setExpandedSshEditByKey] = useState<Record<string, boolean>>({});
  const [expandedFoldersByKey, setExpandedFoldersByKey] = useState<Record<string, boolean>>({});
  const [expandedAdvancedByRule, setExpandedAdvancedByRule] = useState<Record<string, boolean>>({});
  const [bwSearchByRule, setBwSearchByRule] = useState<Record<string, string>>({});

  useEffect(() => {
    if (settings.status === "ready" && settings.revision !== draftRevision) {
      setDraft(structuredClone(settings.values));
      setDraftRevision(settings.revision);
      setDirty(false);
      setValidationError(null);
    }
  }, [settings, draftRevision]);

  const statusData = statusQuery.data;
  const bwData = bwQuery.data;
  const mcpServersMap = mcpSettings.status === "ready" ? mcpSettings.values.servers : {};
  const mcpStatusByName = new Map((mcpStatusQuery.data?.servers ?? []).map((entry) => [entry.name, entry]));
  const configuredMcpNames = Object.keys(mcpServersMap).sort();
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
                hint="Switch back to the visual Airial editor"
                actionLabel="Visual editor"
                onPress={() => setMode("form")}
              />
            </SettingsCard>
          </View>
        ) : null}
        <JsonSettingsScreen
          surface={surface}
          settings={settings}
          schema={airialSettingsSchema}
          statusSectionTitle="Airial status"
          jsonHint="Advanced JSON view for airial.json."
          onSaved={() => {
            void statusQuery.refetch();
            void bwQuery.refetch();
          }}
          statusContent={
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
              {statusData
                ? `${statusData.activeRuleCount} active · bwrap ${statusData.bwrapAvailable ? "ok" : "missing"} · pasta ${statusData.pastaAvailable ? "ok" : "missing"}`
                : "Checking host airial…"}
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
            label="Could not load Airial settings"
            hint={settings.error}
            actionLabel="Retry"
            onPress={() => void settings.reload()}
          />
        </SettingsCard>
      </View>
    );
  }

  const inputStyle = getEstiveInputStyle(theme);

  const updateDraft = (updater: (prev: AirialSettings) => AirialSettings) => {
    setDraft((prev) => updater(prev));
    setDirty(true);
    setValidationError(null);
  };

  const updateRule = (idx: number, updater: (rule: AirialRule) => AirialRule) => {
    updateDraft((prev) => ({
      ...prev,
      rules: prev.rules.map((r, i) => (i === idx ? updater(r) : r)),
    }));
  };

  const handleSave = async () => {
    try {
      const cleaned = cleanSettingsForSave(draft);
      const parsed = airialSettingsSchema.parse(cleaned);
      setValidationError(null);
      const ok = await settings.save(parsed, settings.revision);
      if (ok) {
        setDirty(false);
        void statusQuery.refetch();
        void bwQuery.refetch();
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

  const handleCreateAirial = () => {
    const raw = newAirialName.trim();
    const slug = slugifyName(raw) || `agent-${draft.rules.length + 1}`;
    const id = slug.startsWith("airial-") ? slug : `airial-${slug}`;
    const label = raw || slug;
    updateDraft((prev) => ({
      ...prev,
      rules: [
        ...prev.rules,
        {
          id,
          label,
          match: { cwdPrefixes: [`~/airial/${slug}`] },
          providerAuthBinds: KNOWN_AIRIAL_PROVIDERS.map((p) => p.authBind),
        },
      ],
    }));
    setExpandedRuleId(id);
    setNewAirialName("");
  };

  const bwFolders = bwData?.folders ?? [];
  const bwItems = bwData?.items ?? [];
  const bwSshItems = bwItems.filter((item) => item.mode === "ssh");
  const bwSecretItems = bwItems.filter((item) => item.mode !== "ssh");
  const bwFolderById = new Map(bwFolders.map((f) => [f.id, f]));
  const bwSshItemById = new Map(bwSshItems.map((i) => [i.id, i]));
  const bwSecretItemById = new Map(bwSecretItems.map((i) => [i.id, i]));

  return (
    <View style={{ padding: pad, gap: 16 }}>
      <EstiveSaveBar
        dirty={dirty}
        saving={settings.saving}
        saveLabel="Save airials"
        validationError={validationError}
        saveError={settings.saveError}
        onSave={() => void handleSave()}
        onReset={handleReset}
        theme={theme}
      />

      {/* Compact Host + Vault bar */}
      <SettingsSection title="Airial">
        <SettingsCard>
          <SettingsSwitch
            label="Isolation active"
            hint={
              statusData
                ? `${statusData.activeRuleCount} active airial${statusData.activeRuleCount === 1 ? "" : "s"} · Bitwarden: ${
                    !bwData
                      ? "checking…"
                      : bwData.unlocked
                        ? `unlocked (${bwSshItems.length} SSH · ${bwSecretItems.length} secrets)`
                        : "locked (unlock in Settings → Estive)"
                  }`
                : "Checking host airial…"
            }
            value={draft.enabled !== false}
            disabled={settings.saving}
            onValueChange={(value) => updateDraft((prev) => ({ ...prev, enabled: value }))}
          />
          {bwData?.bwAvailable && bwData.unlocked ? (
            <SettingsAction
              label="Bitwarden vault"
              hint={`Synced${bwData.syncedAt ? ` at ${bwData.syncedAt.slice(11, 19)}Z` : ""} · manage lock/unlock in Settings → Estive`}
              actionLabel={syncBwMutation.isPending ? "Syncing…" : "Sync"}
              disabled={syncBwMutation.isPending}
              onPress={() => syncBwMutation.mutate()}
            />
          ) : null}
          <SettingsAction
            label="Advanced JSON"
            hint="Direct access to airial.json"
            actionLabel="JSON"
            onPress={() => setMode("json")}
          />
        </SettingsCard>
      </SettingsSection>

      {/* Airials list (compact collapsible cards) */}
      <SettingsSection title={`Airials (${draft.rules.length})`}>
        <SettingsCard>
          {draft.rules.length === 0 ? (
            <View style={{ padding: 14 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                No airial yet. Create one below to isolate an agent workspace.
              </Text>
            </View>
          ) : (
            draft.rules.map((rule, ruleIdx) => {
              const ruleKey = rule.id || `rule-${ruleIdx}`;
              const isOpen = expandedRuleId === ruleKey;
              const isEnabled = rule.enabled !== false;
              const extraMounts = getExtraNonProviderBinds(rule.providerAuthBinds);
              const allowedMcpSet = new Set(rule.allowedMcpServers ?? []);
              const visibleMcpNames = [...new Set([...configuredMcpNames, ...allowedMcpSet])];
              const selectedSshKeys = rule.bitwarden?.sshKeys ?? [];
              const selectedSshById = new Map(selectedSshKeys.map((e) => [e.itemId, e]));
              const selectedFolderSet = new Set(rule.bitwarden?.folderIds ?? []);
              const selectedItemSet = new Set(rule.bitwarden?.itemIds ?? []);
              const effectiveBwSecretCount = bwData?.unlocked
                ? bwSecretItems.filter((item) => (item.folderId && selectedFolderSet.has(item.folderId)) || selectedItemSet.has(item.id)).length
                : selectedFolderSet.size + selectedItemSet.size;
              const enabledModelCount = KNOWN_AIRIAL_PROVIDERS.filter((p) => hasKnownProviderBind(rule.providerAuthBinds, p.authBind)).length;
              const folderDisplay = (rule.match.cwdPrefixes ?? [])[0] ?? "no folder";
              const displayTitle = rule.label?.trim() || rule.id.replace(/^airial-/, "") || `Airial #${ruleIdx + 1}`;
              const summaryParts = [
                folderDisplay,
                `${enabledModelCount} AI`,
                ...(allowedMcpSet.size > 0 ? [`${allowedMcpSet.size} MCP`] : []),
                `${selectedSshKeys.length} SSH`,
                ...(effectiveBwSecretCount > 0 ? [`${effectiveBwSecretCount} secret${effectiveBwSecretCount === 1 ? "" : "s"}`] : []),
                ...(rule.unshareNet ? ["offline"] : []),
              ];

              const searchQuery = (bwSearchByRule[ruleKey] ?? "").trim().toLowerCase();
              const itemMatchesQuery = (item: (typeof bwSecretItems)[number]) =>
                !searchQuery ||
                item.name.toLowerCase().includes(searchQuery) ||
                (item.folderName ?? "").toLowerCase().includes(searchQuery) ||
                item.summary.toLowerCase().includes(searchQuery);

              const folderGroups = bwFolders
                .map((folder) => {
                  const allItems = bwSecretItems.filter((item) => item.folderId === folder.id);
                  const folderMatches = !searchQuery || folder.name.toLowerCase().includes(searchQuery);
                  const matchingItems = folderMatches ? allItems : allItems.filter(itemMatchesQuery);
                  return {
                    id: folder.id,
                    name: folder.name,
                    allItems,
                    matchingItems,
                    visible: !searchQuery || folderMatches || matchingItems.length > 0,
                  };
                })
                .filter((g) => g.visible);
              const unfolderedAll = bwSecretItems.filter((item) => !item.folderId);
              const unfolderedMatching = unfolderedAll.filter(itemMatchesQuery);
              const staleSshKeys = selectedSshKeys.filter((e) => !bwSshItemById.has(e.itemId));
              const staleFolderIds = [...selectedFolderSet].filter((id) => !bwFolderById.has(id));
              const staleItemIds = [...selectedItemSet].filter((id) => !bwSecretItemById.has(id) && !bwSshItemById.has(id));
              const showAdvanced = Boolean(expandedAdvancedByRule[ruleKey]);

              const updateBwSshKey = (itemId: string, patch: Partial<Omit<AirialBitwardenSshKey, "itemId">>) => {
                updateRule(ruleIdx, (r) => ({
                  ...r,
                  bitwarden: {
                    ...r.bitwarden,
                    sshKeys: (r.bitwarden?.sshKeys ?? []).map((entry) =>
                      entry.itemId === itemId ? { ...entry, ...patch } : entry,
                    ),
                  },
                }));
              };

              return (
                <View
                  key={ruleKey}
                  style={{
                    borderBottomWidth: ruleIdx < draft.rules.length - 1 ? 1 : 0,
                    borderBottomColor: theme.colors.border,
                  }}
                >
                  {/* Compact summary row */}
                  <Pressable
                    onPress={() => setExpandedRuleId(isOpen ? null : ruleKey)}
                    style={{
                      paddingHorizontal: 14,
                      paddingVertical: 12,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 10,
                    }}
                  >
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
                        {isOpen ? "▾" : "▸"} 🛡️ {displayTitle}
                        {!isEnabled ? " (paused)" : ""}
                      </Text>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{summaryParts.join(" · ")}</Text>
                    </View>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{isOpen ? "Done" : "Edit"}</Text>
                  </Pressable>

                  {/* Expanded Airial detail — 4 clean blocks + collapsed Advanced */}
                  {isOpen ? (
                    <View style={{ paddingBottom: 10, backgroundColor: theme.colors.surface1 }}>
                      <SettingsSwitch
                        label="Active"
                        hint="Isolate agents and terminals inside this folder"
                        value={isEnabled}
                        onValueChange={(value) => updateRule(ruleIdx, (r) => ({ ...r, enabled: value }))}
                      />

                      {/* 1. AI Models */}
                      <SettingsRow label="AI models" hint="Choose which AI providers this airial can use" />
                      {KNOWN_AIRIAL_PROVIDERS.map((provider) => (
                        <SettingsSwitch
                          key={provider.id}
                          label={provider.label}
                          value={hasKnownProviderBind(rule.providerAuthBinds, provider.authBind)}
                          onValueChange={(checked) =>
                            updateRule(ruleIdx, (r) => ({
                              ...r,
                              providerAuthBinds: toggleKnownProviderBind(r.providerAuthBinds, provider.authBind, checked),
                            }))
                          }
                        />
                      ))}

                      {/* 2. MCP servers */}
                      <SettingsRow
                        label="MCP servers"
                        hint={
                          visibleMcpNames.length === 0
                            ? "None configured yet (add them in Settings → MCP)"
                            : "Choose which shared MCP servers this airial can call"
                        }
                      />
                      {visibleMcpNames.map((serverName) => {
                        const entry = mcpServersMap[serverName];
                        const runtime = mcpStatusByName.get(serverName);
                        const hint = entry
                          ? entry.type === "stdio"
                            ? entry.command
                            : `${entry.url}${runtime ? ` · ${runtime.authState}` : ""}`
                          : "Removed from Settings → MCP (turn off to clean up)";
                        return (
                          <SettingsSwitch
                            key={`mcp-${serverName}`}
                            label={serverName}
                            hint={hint}
                            value={allowedMcpSet.has(serverName)}
                            onValueChange={(checked) =>
                              updateRule(ruleIdx, (r) => {
                                const next = new Set(r.allowedMcpServers ?? []);
                                if (checked) next.add(serverName);
                                else next.delete(serverName);
                                return { ...r, allowedMcpServers: [...next] };
                              })
                            }
                          />
                        );
                      })}

                      {/* 3. SSH keys (Bitwarden) */}
                      <SettingsRow
                        label="SSH keys (Bitwarden)"
                        hint={
                          !bwData?.unlocked
                            ? "Unlock Bitwarden in Settings → Estive to choose SSH keys"
                            : "Private keys stay on the host in RAM"
                        }
                      />
                      {bwData?.unlocked ? (
                        <>
                          {bwSshItems.map((item) => {
                            const selectedEntry = selectedSshById.get(item.id);
                            const isChecked = Boolean(selectedEntry);
                            const sshEditKey = `${ruleKey}:ssh:${item.id}`;
                            const editingHost = Boolean(expandedSshEditByKey[sshEditKey]);
                            const host = selectedEntry?.host || item.sshHost || item.name;
                            const hostName = selectedEntry?.hostName || item.sshHostName;
                            const user = selectedEntry?.user || item.sshUser;
                            const port = selectedEntry?.port || item.sshPort;
                            const targetLabel = `${user ? `${user}@` : ""}${host}${hostName && hostName !== host ? ` → ${hostName}` : ""}${port ? `:${port}` : ""}`;

                            return (
                              <View key={`ssh-${item.id}`}>
                                <SettingsSwitch
                                  label={item.name}
                                  hint={`🔑 ${targetLabel}${item.folderName ? ` · 📁 ${item.folderName}` : ""}`}
                                  value={isChecked}
                                  onValueChange={(checked) =>
                                    updateRule(ruleIdx, (r) => {
                                      const current = r.bitwarden?.sshKeys ?? [];
                                      const nextSshKeys = checked
                                        ? current.some((e) => e.itemId === item.id)
                                          ? current
                                          : [...current, { itemId: item.id }]
                                        : current.filter((e) => e.itemId !== item.id);
                                      return {
                                        ...r,
                                        bitwarden: {
                                          ...r.bitwarden,
                                          sshKeys: nextSshKeys,
                                          itemIds: (r.bitwarden?.itemIds ?? []).filter((id) => id !== item.id),
                                        },
                                      };
                                    })
                                  }
                                />
                                {selectedEntry ? (
                                  <View style={{ paddingHorizontal: 14, paddingBottom: 8, gap: 6 }}>
                                    <Pressable
                                      onPress={() =>
                                        setExpandedSshEditByKey((prev) => ({ ...prev, [sshEditKey]: !editingHost }))
                                      }
                                    >
                                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                                        {editingHost ? "▾ Hide host settings" : "▸ Edit host / user"}
                                      </Text>
                                    </Pressable>
                                    {editingHost ? (
                                      <View
                                        style={{
                                          padding: 10,
                                          gap: 8,
                                          borderRadius: 8,
                                          borderWidth: 1,
                                          borderColor: theme.colors.border,
                                          backgroundColor: theme.colors.surface2,
                                        }}
                                      >
                                        <TextInput
                                          value={selectedEntry.host ?? ""}
                                          onChangeText={(text) => updateBwSshKey(item.id, { host: text || undefined })}
                                          autoCapitalize="none"
                                          autoCorrect={false}
                                          placeholder={`Host alias or IP (default: ${item.sshHost || item.name})`}
                                          style={inputStyle}
                                        />
                                        <TextInput
                                          value={selectedEntry.hostName ?? ""}
                                          onChangeText={(text) => updateBwSshKey(item.id, { hostName: text || undefined })}
                                          autoCapitalize="none"
                                          autoCorrect={false}
                                          placeholder="HostName (optional, e.g. github.com)"
                                          style={inputStyle}
                                        />
                                        <TextInput
                                          value={selectedEntry.user ?? ""}
                                          onChangeText={(text) => updateBwSshKey(item.id, { user: text || undefined })}
                                          autoCapitalize="none"
                                          autoCorrect={false}
                                          placeholder="User (optional, e.g. git or debian)"
                                          style={inputStyle}
                                        />
                                        <TextInput
                                          value={selectedEntry.port ? String(selectedEntry.port) : ""}
                                          onChangeText={(text) => {
                                            const p = Number.parseInt(text.trim(), 10);
                                            updateBwSshKey(item.id, {
                                              port: Number.isInteger(p) && p >= 1 && p <= 65535 ? p : undefined,
                                            });
                                          }}
                                          autoCapitalize="none"
                                          autoCorrect={false}
                                          placeholder="Port (optional, default: 22)"
                                          style={inputStyle}
                                        />
                                      </View>
                                    ) : null}
                                  </View>
                                ) : null}
                              </View>
                            );
                          })}
                          {staleSshKeys.map((entry) => (
                            <SettingsSwitch
                              key={`stale-ssh-${entry.itemId}`}
                              label={`🔑 ${entry.host || entry.itemId}`}
                              hint="Key not found in Bitwarden (turn off to remove)"
                              value={true}
                              onValueChange={() =>
                                updateRule(ruleIdx, (r) => ({
                                  ...r,
                                  bitwarden: {
                                    ...r.bitwarden,
                                    sshKeys: (r.bitwarden?.sshKeys ?? []).filter((e) => e.itemId !== entry.itemId),
                                  },
                                }))
                              }
                            />
                          ))}
                        </>
                      ) : null}

                      {/* 4. Secrets (Bitwarden by folder) */}
                      <SettingsRow
                        label="Secrets (Bitwarden)"
                        hint={
                          !bwData?.unlocked
                            ? "Unlock Bitwarden in Settings → Estive to share folders or secrets"
                            : "Share an entire Bitwarden folder or pick individual secrets"
                        }
                      />
                      {bwData?.unlocked ? (
                        <View style={{ paddingBottom: 6 }}>
                          {bwSecretItems.length > 5 ? (
                            <View style={{ paddingHorizontal: 14, paddingBottom: 8 }}>
                              <TextInput
                                value={bwSearchByRule[ruleKey] ?? ""}
                                onChangeText={(text) => setBwSearchByRule((prev) => ({ ...prev, [ruleKey]: text }))}
                                autoCapitalize="none"
                                autoCorrect={false}
                                placeholder="Filter folders and secrets…"
                                style={inputStyle}
                              />
                            </View>
                          ) : null}

                          {folderGroups.map((group) => {
                            const folderSelected = selectedFolderSet.has(group.id);
                            const individualCount = group.allItems.filter((item) => selectedItemSet.has(item.id)).length;
                            const expandKey = `${ruleKey}:folder:${group.id}`;
                            const isExpanded =
                              expandedFoldersByKey[expandKey] ??
                              (searchQuery.length > 0 || (!folderSelected && individualCount > 0));
                            return (
                              <View
                                key={`folder-${group.id}`}
                                style={{
                                  marginHorizontal: 14,
                                  marginBottom: 8,
                                  borderRadius: 8,
                                  borderWidth: 1,
                                  borderColor: theme.colors.border,
                                  backgroundColor: theme.colors.surface2,
                                }}
                              >
                                <SettingsSwitch
                                  label={`📁 ${group.name}`}
                                  hint={
                                    folderSelected
                                      ? `Entire folder shared (${group.allItems.length})`
                                      : individualCount > 0
                                        ? `${individualCount}/${group.allItems.length} selected`
                                        : `${group.allItems.length} secret${group.allItems.length === 1 ? "" : "s"}`
                                  }
                                  value={folderSelected}
                                  onValueChange={(checked) =>
                                    updateRule(ruleIdx, (r) => {
                                      const next = new Set(r.bitwarden?.folderIds ?? []);
                                      if (checked) next.add(group.id);
                                      else next.delete(group.id);
                                      return { ...r, bitwarden: { ...r.bitwarden, folderIds: [...next] } };
                                    })
                                  }
                                />
                                {group.allItems.length > 0 ? (
                                  <Pressable
                                    onPress={() => setExpandedFoldersByKey((prev) => ({ ...prev, [expandKey]: !isExpanded }))}
                                    style={{ paddingHorizontal: 14, paddingBottom: 8 }}
                                  >
                                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                                      {isExpanded ? `▾ Hide ${group.matchingItems.length}` : `▸ Pick individual (${group.matchingItems.length})`}
                                    </Text>
                                  </Pressable>
                                ) : null}
                                {isExpanded ? (
                                  <View style={{ paddingLeft: 10, paddingBottom: 4 }}>
                                    {group.matchingItems.map((item) => (
                                      <SettingsSwitch
                                        key={`item-${item.id}`}
                                        label={item.name}
                                        hint={folderSelected ? `${item.summary} · via folder` : item.summary}
                                        value={folderSelected || selectedItemSet.has(item.id)}
                                        disabled={folderSelected}
                                        onValueChange={(checked) =>
                                          updateRule(ruleIdx, (r) => {
                                            const next = new Set(r.bitwarden?.itemIds ?? []);
                                            if (checked) next.add(item.id);
                                            else next.delete(item.id);
                                            return { ...r, bitwarden: { ...r.bitwarden, itemIds: [...next] } };
                                          })
                                        }
                                      />
                                    ))}
                                  </View>
                                ) : null}
                              </View>
                            );
                          })}

                          {staleFolderIds.map((folderId) => (
                            <SettingsSwitch
                              key={`stale-folder-${folderId}`}
                              label={`📁 ${folderId}`}
                              hint="Folder not found in Bitwarden (turn off to remove)"
                              value={true}
                              onValueChange={() =>
                                updateRule(ruleIdx, (r) => ({
                                  ...r,
                                  bitwarden: {
                                    ...r.bitwarden,
                                    folderIds: (r.bitwarden?.folderIds ?? []).filter((id) => id !== folderId),
                                  },
                                }))
                              }
                            />
                          ))}

                          {unfolderedMatching.length > 0
                            ? (() => {
                                const expandKey = `${ruleKey}:folder:__none__`;
                                const selectedCount = unfolderedAll.filter((item) => selectedItemSet.has(item.id)).length;
                                const isExpanded = expandedFoldersByKey[expandKey] ?? (searchQuery.length > 0 || selectedCount > 0);
                                return (
                                  <View
                                    style={{
                                      marginHorizontal: 14,
                                      marginBottom: 8,
                                      borderRadius: 8,
                                      borderWidth: 1,
                                      borderColor: theme.colors.border,
                                      backgroundColor: theme.colors.surface2,
                                    }}
                                  >
                                    <Pressable
                                      onPress={() => setExpandedFoldersByKey((prev) => ({ ...prev, [expandKey]: !isExpanded }))}
                                      style={{ paddingHorizontal: 14, paddingVertical: 10 }}
                                    >
                                      <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                                        {isExpanded ? "▾" : "▸"} 📂 Unfiled ({unfolderedMatching.length})
                                        {selectedCount > 0 ? ` · ${selectedCount} selected` : ""}
                                      </Text>
                                    </Pressable>
                                    {isExpanded ? (
                                      <View style={{ paddingLeft: 10, paddingBottom: 4 }}>
                                        {unfolderedMatching.map((item) => (
                                          <SettingsSwitch
                                            key={`item-${item.id}`}
                                            label={item.name}
                                            hint={item.summary}
                                            value={selectedItemSet.has(item.id)}
                                            onValueChange={(checked) =>
                                              updateRule(ruleIdx, (r) => {
                                                const next = new Set(r.bitwarden?.itemIds ?? []);
                                                if (checked) next.add(item.id);
                                                else next.delete(item.id);
                                                return { ...r, bitwarden: { ...r.bitwarden, itemIds: [...next] } };
                                              })
                                            }
                                          />
                                        ))}
                                      </View>
                                    ) : null}
                                  </View>
                                );
                              })()
                            : null}

                          {staleItemIds.map((itemId) => (
                            <SettingsSwitch
                              key={`stale-item-${itemId}`}
                              label={itemId}
                              hint="Item not found in Bitwarden (turn off to remove)"
                              value={true}
                              onValueChange={() =>
                                updateRule(ruleIdx, (r) => ({
                                  ...r,
                                  bitwarden: {
                                    ...r.bitwarden,
                                    itemIds: (r.bitwarden?.itemIds ?? []).filter((id) => id !== itemId),
                                  },
                                }))
                              }
                            />
                          ))}
                        </View>
                      ) : null}

                      {/* Collapsed Advanced section */}
                      <SettingsAction
                        label="Advanced"
                        hint={`${folderDisplay}${rule.unshareNet ? " · offline" : ""}${extraMounts.length > 0 ? ` · ${extraMounts.length} extra mount(s)` : ""}`}
                        actionLabel={showAdvanced ? "Hide" : "Show"}
                        onPress={() => setExpandedAdvancedByRule((prev) => ({ ...prev, [ruleKey]: !showAdvanced }))}
                      />
                      {showAdvanced ? (
                        <View style={{ paddingHorizontal: 14, paddingBottom: 10, gap: 10 }}>
                          <View style={{ gap: 4 }}>
                            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Display name</Text>
                            <TextInput
                              value={rule.label ?? ""}
                              onChangeText={(text) => updateRule(ruleIdx, (r) => ({ ...r, label: text || undefined }))}
                              placeholder={displayTitle}
                              style={inputStyle}
                            />
                          </View>
                          <View style={{ gap: 4 }}>
                            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Workspace folder(s)</Text>
                            <TextInput
                              value={(rule.match.cwdPrefixes ?? []).join(", ")}
                              onChangeText={(text) =>
                                updateRule(ruleIdx, (r) => ({
                                  ...r,
                                  match: { ...r.match, cwdPrefixes: splitList(text) },
                                }))
                              }
                              autoCapitalize="none"
                              autoCorrect={false}
                              placeholder="~/airial/huttix"
                              style={inputStyle}
                            />
                          </View>
                          <SettingsSwitch
                            label="Offline mode"
                            hint="Block all outbound network access for this airial"
                            value={rule.unshareNet === true}
                            onValueChange={(value) => updateRule(ruleIdx, (r) => ({ ...r, unshareNet: value }))}
                          />
                          <View style={{ gap: 4 }}>
                            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                              Extra mounted files / folders (one per line, e.g. ~/.config/hey-cli)
                            </Text>
                            <TextInput
                              multiline
                              value={extraMounts
                                .map((b) => {
                                  if (typeof b === "string") return b;
                                  const dest = b.target ?? b.sandbox ?? b.host;
                                  return `${b.host}${dest !== b.host ? ` -> ${dest}` : ""}${b.readOnly ? " (ro)" : ""}`;
                                })
                                .join("\n")}
                              onChangeText={(text) => {
                                const nextExtra: BindMountInput[] = text
                                  .split(/\r?\n/)
                                  .map((line) => line.trim())
                                  .filter(Boolean)
                                  .map((line) => {
                                    const readOnly = line.endsWith(" (ro)");
                                    const clean = readOnly ? line.slice(0, -5).trim() : line;
                                    const arrow = clean.indexOf(" -> ");
                                    if (arrow < 0 && !readOnly) return clean;
                                    if (arrow < 0) return { host: clean, target: clean, readOnly };
                                    return {
                                      host: clean.slice(0, arrow).trim(),
                                      target: clean.slice(arrow + 4).trim(),
                                      ...(readOnly ? { readOnly: true } : {}),
                                    };
                                  });
                                updateRule(ruleIdx, (r) => ({
                                  ...r,
                                  providerAuthBinds: replaceExtraNonProviderBinds(r.providerAuthBinds, nextExtra),
                                }));
                              }}
                              autoCapitalize="none"
                              autoCorrect={false}
                              placeholder="~/.config/hey-cli"
                              style={{ ...inputStyle, minHeight: 50, textAlignVertical: "top" }}
                            />
                          </View>
                          <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
                            <EstiveButton
                              label="Remove airial"
                              variant="danger"
                              theme={theme}
                              onPress={() => {
                                setExpandedRuleId(null);
                                updateDraft((prev) => ({
                                  ...prev,
                                  rules: prev.rules.filter((_, i) => i !== ruleIdx),
                                }));
                              }}
                            />
                          </View>
                        </View>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              );
            })
          )}

          {/* Simple 1-field "+ New Airial" creator */}
          <View style={{ padding: 14, flexDirection: "row", gap: 8, alignItems: "center" }}>
            <View style={{ flex: 1 }}>
              <TextInput
                value={newAirialName}
                onChangeText={setNewAirialName}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="New airial name (e.g. huttix)"
                style={inputStyle}
              />
            </View>
            <EstiveButton label="+ Add airial" variant="primary" theme={theme} onPress={handleCreateAirial} />
          </View>
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
