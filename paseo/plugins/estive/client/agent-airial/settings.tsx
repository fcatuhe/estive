import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import { Loading, SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch, TextInput } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  type AirialBitwardenSshKey,
  type AirialRule,
  type AirialSettings,
  type BindMountInput,
  type HttpAuthRule,
  type HttpCustomAuth,
  type HttpGitHubPreset,
  KNOWN_AIRIAL_PROVIDERS,
  type SecretSource,
  airialBitwardenCatalogRpc,
  airialBitwardenLockRpc,
  airialBitwardenSyncRpc,
  airialBitwardenUnlockRpc,
  airialSettings,
  airialSettingsSchema,
  airialStatusRpc,
} from "../../shared/agent-airial/settings.ts";
import { mcpServersSettings, mcpServersStatusRpc } from "../../shared/mcp-servers/settings.ts";
import { JsonSettingsScreen } from "../json-settings.tsx";

type SecretKind = "file" | "env" | "secretService";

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

function getSecretKind(source: SecretSource): SecretKind {
  if ("file" in source) return "file";
  if ("env" in source) return "env";
  return "secretService";
}

function getSecretDisplayValue(source: SecretSource): string {
  if ("file" in source) return source.file;
  if ("env" in source) return source.env;
  return Object.entries(source.secretService)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");
}

function parseSecretSource(kind: SecretKind, raw: string): SecretSource {
  const trimmed = raw.trim();
  if (kind === "file") return { file: trimmed };
  if (kind === "env") return { env: trimmed };
  const attrs: Record<string, string> = {};
  for (const part of trimmed.split(",")) {
    const eq = part.indexOf("=");
    if (eq > 0) {
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      if (k && v) attrs[k] = v;
    }
  }
  return { secretService: attrs };
}

function splitList(raw: string): string[] {
  return raw
    .split(/[,\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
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
  if (rule.ssh && rule.ssh.length > 0) {
    out.ssh = rule.ssh.map((h) => ({
      host: h.host.trim(),
      ...(h.hostName?.trim() ? { hostName: h.hostName.trim() } : {}),
      ...(h.user?.trim() ? { user: h.user.trim() } : {}),
      ...(h.port ? { port: h.port } : {}),
      key: h.key.trim(),
    }));
  }
  if (rule.http && rule.http.length > 0) out.http = rule.http;
  if (rule.extraRoBinds && rule.extraRoBinds.length > 0) out.extraRoBinds = rule.extraRoBinds;
  if (rule.extraRwBinds && rule.extraRwBinds.length > 0) out.extraRwBinds = rule.extraRwBinds;
  if (rule.extraEnv && Object.keys(rule.extraEnv).length > 0) out.extraEnv = rule.extraEnv;
  if (rule.secretServiceAllowlist && rule.secretServiceAllowlist.length > 0) {
    out.secretServiceAllowlist = rule.secretServiceAllowlist;
  }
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
  const fetchBwCatalog = useRpc(airialBitwardenCatalogRpc);
  const syncBw = useRpc(airialBitwardenSyncRpc);
  const unlockBw = useRpc(airialBitwardenUnlockRpc);
  const lockBw = useRpc(airialBitwardenLockRpc);

  const statusQuery = useQuery({
    queryKey: ["estive", "agent-airial", "status"],
    queryFn: () => fetchStatus({}),
  });
  const mcpStatusQuery = useQuery({
    queryKey: ["estive", "mcp-servers", "status"],
    queryFn: () => fetchMcpStatus({}),
  });
  const bwQuery = useQuery({
    queryKey: ["estive", "agent-airial", "bitwarden-catalog"],
    queryFn: () => fetchBwCatalog({}),
  });

  const [mode, setMode] = useState<"form" | "json">("form");
  const [draft, setDraft] = useState<AirialSettings>({ rules: [] });
  const [draftRevision, setDraftRevision] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [bwPassword, setBwPassword] = useState("");
  const [bwSearchByRule, setBwSearchByRule] = useState<Record<string, string>>({});
  const [expandedLocalByRule, setExpandedLocalByRule] = useState<Record<string, boolean>>({});
  const [expandedFoldersByKey, setExpandedFoldersByKey] = useState<Record<string, boolean>>({});

  const syncBwMutation = useMutation({
    mutationFn: () => syncBw({}),
    onSuccess: () => void bwQuery.refetch(),
  });
  const unlockBwMutation = useMutation({
    mutationFn: (password: string) => unlockBw({ password }),
    onSuccess: (res) => {
      if (res.unlocked) setBwPassword("");
      void bwQuery.refetch();
    },
  });
  const lockBwMutation = useMutation({
    mutationFn: () => lockBw({}),
    onSuccess: () => void bwQuery.refetch(),
  });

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

  const statusText = statusData
    ? `Platform: ${statusData.platform} · bwrap: ${statusData.bwrapAvailable ? statusData.bwrapPath : "not found"} · pasta: ${statusData.pastaAvailable ? statusData.pastaPath : "not found"} · openssl: ${statusData.opensslAvailable ? "ok" : "missing"} · Active rules: ${statusData.activeRuleCount} · SSH agents: ${statusData.sshAgentCount} · HTTP proxies: ${statusData.httpProxyCount}`
    : "Checking host airial…";

  if (mode === "json" || settings.status === "invalid") {
    return (
      <View style={{ gap: 8 }}>
        {settings.status === "ready" ? (
          <View style={{ paddingHorizontal: pad, paddingTop: pad }}>
            <SettingsCard>
              <SettingsAction
                label="Editor mode"
                hint="Switch back to the structured form editor"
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
          statusSectionTitle="Host airial status"
          jsonHint="Configure airial rules, Bitwarden folder/item selections, MCP allowlists, blind SSH/HTTP auth, and provider auth binds."
          onSaved={() => {
            void statusQuery.refetch();
            void bwQuery.refetch();
          }}
          statusContent={<Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{statusText}</Text>}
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
            label="Could not load settings"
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
    paddingVertical: 8,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface2,
    color: theme.colors.foreground,
    fontFamily: "monospace",
    fontSize: 12,
  } as const;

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

  const bwFolders = bwData?.folders ?? [];
  const bwItems = bwData?.items ?? [];
  const bwSshItems = bwItems.filter((item) => item.mode === "ssh");
  const bwSecretItems = bwItems.filter((item) => item.mode !== "ssh");
  const bwFolderById = new Map(bwFolders.map((f) => [f.id, f]));
  const bwSshItemById = new Map(bwSshItems.map((i) => [i.id, i]));
  const bwSecretItemById = new Map(bwSecretItems.map((i) => [i.id, i]));

  return (
    <View style={{ padding: pad, gap: 16 }}>
      {/* Host status + Bitwarden vault */}
      <SettingsSection title="Host airial & Bitwarden vault">
        <SettingsCard>
          <View style={{ padding: 14, gap: 6 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{statusText}</Text>
          </View>
          <SettingsSwitch
            label="Airial rules active"
            hint="Master switch for all airial rules on this host"
            value={draft.enabled !== false}
            disabled={settings.saving}
            onValueChange={(value) => updateDraft((prev) => ({ ...prev, enabled: value }))}
          />

          {/* Bitwarden Vault status */}
          <SettingsRow
            label="Bitwarden (bw)"
            hint={
              !bwData
                ? "Checking Bitwarden CLI…"
                : !bwData.bwAvailable
                  ? `CLI not found (${bwData.bwPath}). Install bw on the host to pick folders and secrets per airial.`
                  : bwData.unlocked
                    ? `Unlocked (${bwData.sessionSource}) · ${bwSshItems.length} SSH key${bwSshItems.length === 1 ? "" : "s"} · ${bwSecretItems.length} secret${bwSecretItems.length === 1 ? "" : "s"} · ${bwFolders.length} folder${bwFolders.length === 1 ? "" : "s"}${bwData.syncedAt ? ` · synced ${bwData.syncedAt.slice(11, 19)}Z` : ""}`
                    : "Locked — unlock below (RAM only), mount $CREDENTIALS_DIRECTORY/bw-master, or configure passwordFile / passwordCommand"
            }
          />
          {bwData?.error ? (
            <View style={{ paddingHorizontal: 14, paddingBottom: 8 }}>
              <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{bwData.error}</Text>
            </View>
          ) : null}
          {bwData?.bwAvailable && bwData.unlocked ? (
            <>
              <SettingsAction
                label="Sync Bitwarden vault"
                hint="Runs bw sync and refreshes folders and items in Settings → Airial"
                actionLabel={syncBwMutation.isPending ? "Syncing…" : "Sync"}
                disabled={syncBwMutation.isPending}
                onPress={() => syncBwMutation.mutate()}
              />
              {bwData.sessionSource === "memory" || bwData.sessionSource === "command" ? (
                <SettingsAction
                  label="Lock Bitwarden"
                  hint="Clears the in-memory BW_SESSION from the daemon"
                  actionLabel={lockBwMutation.isPending ? "Locking…" : "Lock"}
                  disabled={lockBwMutation.isPending}
                  onPress={() => lockBwMutation.mutate()}
                />
              ) : null}
            </>
          ) : bwData?.bwAvailable ? (
            <View style={{ paddingHorizontal: 14, paddingBottom: 12, gap: 8 }}>
              <TextInput
                secureTextEntry
                value={bwPassword}
                onChangeText={setBwPassword}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="Bitwarden master password (never saved to disk)"
                style={inputStyle}
              />
              <SettingsAction
                label="Unlock Bitwarden"
                hint="Runs bw unlock --raw on the host and holds BW_SESSION in memory"
                actionLabel={unlockBwMutation.isPending ? "Unlocking…" : "Unlock"}
                disabled={unlockBwMutation.isPending || bwPassword.length === 0}
                onPress={() => unlockBwMutation.mutate(bwPassword)}
              />
            </View>
          ) : null}

          <SettingsAction
            label="Advanced JSON"
            hint="Edit airial.json directly (bitwarden.bwPath, sessionFile, extraEnv, extraRoBinds)"
            actionLabel="JSON editor"
            onPress={() => setMode("json")}
          />
        </SettingsCard>
      </SettingsSection>

      {/* Per-Airial rules */}
      {draft.rules.map((rule, ruleIdx) => {
        const ruleKey = `${rule.id}-${ruleIdx}`;
        const legacyLocalSshCount = (rule.ssh ?? []).length;
        const httpRules = rule.http ?? [];
        const extraMounts = getExtraNonProviderBinds(rule.providerAuthBinds);
        const allowedMcpSet = new Set(rule.allowedMcpServers ?? []);
        const visibleMcpNames = [...new Set([...configuredMcpNames, ...allowedMcpSet])];

        const selectedSshKeys = rule.bitwarden?.sshKeys ?? [];
        const selectedSshById = new Map(selectedSshKeys.map((entry) => [entry.itemId, entry]));
        const selectedFolderSet = new Set(rule.bitwarden?.folderIds ?? []);
        const selectedItemSet = new Set(rule.bitwarden?.itemIds ?? []);
        const effectiveBwSecretCount = bwData?.unlocked
          ? bwSecretItems.filter((item) => (item.folderId && selectedFolderSet.has(item.folderId)) || selectedItemSet.has(item.id)).length
          : selectedFolderSet.size + selectedItemSet.size;
        const totalSshCount = selectedSshKeys.length + legacyLocalSshCount;

        const enabledModelCount = KNOWN_AIRIAL_PROVIDERS.filter((p) => hasKnownProviderBind(rule.providerAuthBinds, p.authBind)).length;
        const summaryParts: string[] = [
          `${enabledModelCount} model${enabledModelCount === 1 ? "" : "s"}`,
          `${allowedMcpSet.size} MCP`,
          `${totalSshCount} SSH`,
          bwData?.unlocked
            ? `${effectiveBwSecretCount} Bitwarden secret${effectiveBwSecretCount === 1 ? "" : "s"}`
            : `${selectedFolderSet.size} BW folder${selectedFolderSet.size === 1 ? "" : "s"} · ${selectedItemSet.size} item${selectedItemSet.size === 1 ? "" : "s"}`,
          ...(httpRules.length > 0 ? [`${httpRules.length} local HTTP`] : []),
          ...(extraMounts.length > 0 ? [`${extraMounts.length} mount${extraMounts.length === 1 ? "" : "s"}`] : []),
          rule.unshareNet ? "offline" : rule.isolateLoopback === false ? "loopback open" : "loopback isolated",
        ];

        const searchQuery = (bwSearchByRule[ruleKey] ?? "").trim().toLowerCase();
        const itemMatchesQuery = (item: (typeof bwSecretItems)[number]) => {
          if (!searchQuery) return true;
          return (
            item.name.toLowerCase().includes(searchQuery) ||
            (item.folderName ?? "").toLowerCase().includes(searchQuery) ||
            item.summary.toLowerCase().includes(searchQuery)
          );
        };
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
          .filter((group) => group.visible);
        const unfolderedAllItems = bwSecretItems.filter((item) => !item.folderId);
        const unfolderedMatchingItems = unfolderedAllItems.filter(itemMatchesQuery);

        const staleSshKeys = selectedSshKeys.filter((entry) => !bwSshItemById.has(entry.itemId));
        const staleFolderIds = [...selectedFolderSet].filter((id) => !bwFolderById.has(id));
        const staleItemIds = [...selectedItemSet].filter((id) => !bwSecretItemById.has(id) && !bwSshItemById.has(id));
        const localCount = httpRules.length + extraMounts.length;
        const showLocalSection = Boolean(expandedLocalByRule[ruleKey]);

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
          <SettingsSection key={ruleKey} title={rule.label?.trim() || rule.id || `Rule #${ruleIdx + 1}`}>
            <SettingsCard>
              {/* 1-line audit summary */}
              <View style={{ paddingHorizontal: 14, paddingTop: 12, paddingBottom: 4 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                  Shared: {summaryParts.join(" · ")}
                </Text>
              </View>

              <SettingsSwitch
                label="Enabled"
                hint="Isolate agents and terminals matching this airial"
                value={rule.enabled !== false}
                onValueChange={(value) => updateRule(ruleIdx, (r) => ({ ...r, enabled: value }))}
              />

              <View style={{ paddingHorizontal: 14, paddingVertical: 8, gap: 8 }}>
                <View style={{ gap: 4 }}>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Rule ID</Text>
                  <TextInput
                    value={rule.id}
                    onChangeText={(text) => updateRule(ruleIdx, (r) => ({ ...r, id: text }))}
                    autoCapitalize="none"
                    autoCorrect={false}
                    placeholder="airial-huttix"
                    style={inputStyle}
                  />
                </View>

                <View style={{ gap: 4 }}>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    Workspace folders (cwdPrefixes, comma-separated)
                  </Text>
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
              </View>

              {/* 1. AI Models */}
              <SettingsRow
                label="AI models"
                hint="OAuth credentials mounted for the providers this airial is allowed to run"
              />
              {KNOWN_AIRIAL_PROVIDERS.map((provider) => (
                <SettingsSwitch
                  key={provider.id}
                  label={provider.label}
                  hint={provider.authBind}
                  value={hasKnownProviderBind(rule.providerAuthBinds, provider.authBind)}
                  onValueChange={(checked) =>
                    updateRule(ruleIdx, (r) => ({
                      ...r,
                      providerAuthBinds: toggleKnownProviderBind(r.providerAuthBinds, provider.authBind, checked),
                    }))
                  }
                />
              ))}

              {/* 2. Shared MCP servers */}
              <SettingsRow
                label="MCP servers (blind proxy)"
                hint="Only checked servers from Settings → MCP Servers are injected into this airial"
              />
              {visibleMcpNames.length === 0 ? (
                <View style={{ paddingHorizontal: 14, paddingBottom: 10 }}>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    No shared MCP servers configured yet (add them in Settings → MCP Servers).
                  </Text>
                </View>
              ) : (
                visibleMcpNames.map((serverName) => {
                  const entry = mcpServersMap[serverName];
                  const runtime = mcpStatusByName.get(serverName);
                  const hint = entry
                    ? entry.type === "stdio"
                      ? `stdio · ${[entry.command, ...entry.args].join(" ")}${entry.enabled ? "" : " (disabled)"}`
                      : `${entry.type} · ${entry.url}${runtime ? ` · ${runtime.authState}` : ""}${entry.enabled ? "" : " (disabled)"}`
                    : "Not found in Settings → MCP Servers (turn off to remove)";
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
                })
              )}

              {/* 3. SSH keys (exclusively from Bitwarden) */}
              <SettingsRow
                label="SSH keys (Bitwarden — blind ssh-agent)"
                hint="Private keys stay in Bitwarden and are loaded into an isolated read-only ssh-agent in RAM"
              />
              {!bwData?.unlocked ? (
                <View style={{ paddingHorizontal: 14, paddingBottom: 10, gap: 4 }}>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    {bwData?.bwAvailable
                      ? "Unlock Bitwarden above to pick SSH keys."
                      : "Install bw CLI on the host to pick SSH keys from Bitwarden."}
                  </Text>
                  {selectedSshKeys.length > 0 ? (
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                      Saved SSH keys: {selectedSshKeys.length}.
                    </Text>
                  ) : null}
                </View>
              ) : bwSshItems.length === 0 && staleSshKeys.length === 0 ? (
                <View style={{ paddingHorizontal: 14, paddingBottom: 10 }}>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    No SSH Key items found in Bitwarden.
                  </Text>
                </View>
              ) : (
                <>
                  {bwSshItems.map((item) => {
                    const selectedEntry = selectedSshById.get(item.id);
                    const isChecked = Boolean(selectedEntry);
                    const effectiveHost = selectedEntry?.host || item.sshHost || item.name;
                    const effectiveHostName = selectedEntry?.hostName || item.sshHostName;
                    const effectiveUser = selectedEntry?.user || item.sshUser;
                    const effectivePort = selectedEntry?.port || item.sshPort;
                    const targetDesc = `${effectiveUser ? `${effectiveUser}@` : ""}${effectiveHost}${effectiveHostName && effectiveHostName !== effectiveHost ? ` → ${effectiveHostName}` : ""}${effectivePort ? `:${effectivePort}` : ""}`;
                    const hintParts = [
                      `🔑 ${targetDesc}`,
                      ...(item.folderName ? [`📁 ${item.folderName}`] : []),
                    ];
                    return (
                      <View key={`bw-ssh-${item.id}`}>
                        <SettingsSwitch
                          label={item.name}
                          hint={hintParts.join(" · ")}
                          value={isChecked}
                          onValueChange={(checked) =>
                            updateRule(ruleIdx, (r) => {
                              const current = r.bitwarden?.sshKeys ?? [];
                              const nextSshKeys = checked
                                ? current.some((e) => e.itemId === item.id)
                                  ? current
                                  : [...current, { itemId: item.id }]
                                : current.filter((e) => e.itemId !== item.id);
                              const nextItemIds = (r.bitwarden?.itemIds ?? []).filter((id) => id !== item.id);
                              return {
                                ...r,
                                bitwarden: {
                                  ...r.bitwarden,
                                  sshKeys: nextSshKeys,
                                  itemIds: nextItemIds,
                                },
                              };
                            })
                          }
                        />
                        {selectedEntry ? (
                          <View
                            style={{
                              marginHorizontal: 14,
                              marginBottom: 10,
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
                              placeholder={`HostName (optional${item.sshHostName ? `, default: ${item.sshHostName}` : ", e.g. github.com"})`}
                              style={inputStyle}
                            />
                            <TextInput
                              value={selectedEntry.user ?? ""}
                              onChangeText={(text) => updateBwSshKey(item.id, { user: text || undefined })}
                              autoCapitalize="none"
                              autoCorrect={false}
                              placeholder={`User (optional${item.sshUser ? `, default: ${item.sshUser}` : ", e.g. git or debian"})`}
                              style={inputStyle}
                            />
                            <TextInput
                              value={selectedEntry.port ? String(selectedEntry.port) : ""}
                              onChangeText={(text) => {
                                const parsedPort = Number.parseInt(text.trim(), 10);
                                updateBwSshKey(item.id, {
                                  port: Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : undefined,
                                });
                              }}
                              autoCapitalize="none"
                              autoCorrect={false}
                              placeholder={`Port (optional${item.sshPort ? `, default: ${item.sshPort}` : ", default: 22"})`}
                              style={inputStyle}
                            />
                          </View>
                        ) : null}
                      </View>
                    );
                  })}
                  {staleSshKeys.map((entry) => (
                    <SettingsSwitch
                      key={`bw-ssh-stale-${entry.itemId}`}
                      label={`🔑 ${entry.host || entry.itemId}`}
                      hint="SSH key not found in Bitwarden (turn off to remove)"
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
              )}

              {/* 4. Bitwarden secrets grouped by folder */}
              <SettingsRow
                label="Bitwarden secrets (by folder — blind proxy)"
                hint="Toggle an entire folder or expand a folder to pick individual secrets (SSH keys are managed separately above)"
              />
              {!bwData?.unlocked ? (
                <View style={{ paddingHorizontal: 14, paddingBottom: 10, gap: 4 }}>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    {bwData?.bwAvailable
                      ? "Unlock Bitwarden above to browse folders and secrets."
                      : "Install bw CLI on the host to pick Bitwarden folders and secrets."}
                  </Text>
                  {selectedFolderSet.size > 0 || selectedItemSet.size > 0 ? (
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                      Saved selection: {selectedFolderSet.size} folder(s), {selectedItemSet.size} individual item(s).
                    </Text>
                  ) : null}
                </View>
              ) : (
                <View style={{ paddingBottom: 6 }}>
                  {bwSecretItems.length > 5 ? (
                    <View style={{ paddingHorizontal: 14, paddingBottom: 8 }}>
                      <TextInput
                        value={bwSearchByRule[ruleKey] ?? ""}
                        onChangeText={(text) => setBwSearchByRule((prev) => ({ ...prev, [ruleKey]: text }))}
                        autoCapitalize="none"
                        autoCorrect={false}
                        placeholder="Filter Bitwarden folders and secrets…"
                        style={inputStyle}
                      />
                    </View>
                  ) : null}

                  {/* Named Bitwarden folders (whole-folder switch + expandable item list) */}
                  {folderGroups.map((group) => {
                    const folderSelected = selectedFolderSet.has(group.id);
                    const individuallySelectedCount = group.allItems.filter((item) => selectedItemSet.has(item.id)).length;
                    const expandKey = `${ruleKey}:folder:${group.id}`;
                    const isExpanded =
                      expandedFoldersByKey[expandKey] ??
                      (searchQuery.length > 0 || (!folderSelected && individuallySelectedCount > 0));
                    const folderHint = folderSelected
                      ? `Entire folder shared · ${group.allItems.length} secret${group.allItems.length === 1 ? "" : "s"}`
                      : individuallySelectedCount > 0
                        ? `${individuallySelectedCount}/${group.allItems.length} selected individually`
                        : `${group.allItems.length} secret${group.allItems.length === 1 ? "" : "s"}`;

                    return (
                      <View
                        key={`bw-folder-group-${group.id}`}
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
                          hint={folderHint}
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
                            onPress={() =>
                              setExpandedFoldersByKey((prev) => ({ ...prev, [expandKey]: !isExpanded }))
                            }
                            style={{ paddingHorizontal: 14, paddingBottom: 8 }}
                          >
                            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                              {isExpanded
                                ? `▾ Hide ${group.matchingItems.length} secret${group.matchingItems.length === 1 ? "" : "s"}`
                                : `▸ Show ${group.matchingItems.length} secret${group.matchingItems.length === 1 ? "" : "s"}`}
                            </Text>
                          </Pressable>
                        ) : null}
                        {isExpanded ? (
                          <View style={{ paddingLeft: 10, paddingBottom: 4 }}>
                            {group.matchingItems.map((item) => {
                              const isChecked = folderSelected || selectedItemSet.has(item.id);
                              const badge = item.mode === "unmapped" ? "—" : item.blind ? "🕶️" : "⚠️";
                              const hint = folderSelected
                                ? `${badge} ${item.summary} · included via 📁 ${group.name}`
                                : `${badge} ${item.summary}`;
                              return (
                                <SettingsSwitch
                                  key={`bw-item-${item.id}`}
                                  label={item.name}
                                  hint={hint}
                                  value={isChecked}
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
                              );
                            })}
                          </View>
                        ) : null}
                      </View>
                    );
                  })}

                  {/* Stale folders */}
                  {staleFolderIds.map((folderId) => (
                    <SettingsSwitch
                      key={`bw-folder-stale-${folderId}`}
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

                  {/* Unfoldered items (No Folder) */}
                  {unfolderedMatchingItems.length > 0 ? (
                    (() => {
                      const expandKey = `${ruleKey}:folder:__none__`;
                      const selectedInNone = unfolderedAllItems.filter((item) => selectedItemSet.has(item.id)).length;
                      const isExpanded =
                        expandedFoldersByKey[expandKey] ??
                        (bwFolders.length === 0 || searchQuery.length > 0 || selectedInNone > 0);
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
                            onPress={() =>
                              setExpandedFoldersByKey((prev) => ({ ...prev, [expandKey]: !isExpanded }))
                            }
                            style={{ paddingHorizontal: 14, paddingVertical: 10 }}
                          >
                            <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                              {isExpanded ? "▾" : "▸"} 📂 No Folder ({unfolderedMatchingItems.length})
                            </Text>
                            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                              {selectedInNone > 0
                                ? `${selectedInNone}/${unfolderedAllItems.length} selected · move items into Bitwarden folders to share whole folders`
                                : "Move items into Bitwarden folders to share whole folders at once"}
                            </Text>
                          </Pressable>
                          {isExpanded ? (
                            <View style={{ paddingLeft: 10, paddingBottom: 4 }}>
                              {unfolderedMatchingItems.map((item) => {
                                const isChecked = selectedItemSet.has(item.id);
                                const badge = item.mode === "unmapped" ? "—" : item.blind ? "🕶️" : "⚠️";
                                return (
                                  <SettingsSwitch
                                    key={`bw-item-${item.id}`}
                                    label={item.name}
                                    hint={`${badge} ${item.summary}`}
                                    value={isChecked}
                                    onValueChange={(checked) =>
                                      updateRule(ruleIdx, (r) => {
                                        const next = new Set(r.bitwarden?.itemIds ?? []);
                                        if (checked) next.add(item.id);
                                        else next.delete(item.id);
                                        return { ...r, bitwarden: { ...r.bitwarden, itemIds: [...next] } };
                                      })
                                    }
                                  />
                                );
                              })}
                            </View>
                          ) : null}
                        </View>
                      );
                    })()
                  ) : null}

                  {folderGroups.length === 0 && unfolderedMatchingItems.length === 0 ? (
                    <View style={{ paddingHorizontal: 14, paddingBottom: 8 }}>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                        {searchQuery
                          ? `No Bitwarden folders or secrets match "${bwSearchByRule[ruleKey] ?? ""}".`
                          : "No non-SSH secrets in Bitwarden."}
                      </Text>
                    </View>
                  ) : null}

                  {staleItemIds.map((itemId) => (
                    <SettingsSwitch
                      key={`bw-item-stale-${itemId}`}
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
              )}

              {/* 5. Network isolation */}
              <SettingsSwitch
                label="Isolate host loopback (pasta)"
                hint="Blocks host 127.0.0.1 listeners; tunnels only this rule's HTTP/MCP blind proxies"
                value={rule.isolateLoopback !== false}
                onValueChange={(value) => updateRule(ruleIdx, (r) => ({ ...r, isolateLoopback: value }))}
              />
              <SettingsSwitch
                label="Offline mode (unshareNet)"
                hint="Blocks all outbound network access (disables HTTP/MCP proxies)"
                value={rule.unshareNet === true}
                onValueChange={(value) => updateRule(ruleIdx, (r) => ({ ...r, unshareNet: value }))}
              />

              {/* 6. Collapsible local HTTP & file mounts (non-Bitwarden) */}
              <SettingsAction
                label="Local HTTP & mounted files (non-Bitwarden)"
                hint={
                  localCount === 0
                    ? "None configured — SSH & secrets are managed via Bitwarden above"
                    : `${httpRules.length} local HTTP · ${extraMounts.length} extra mount(s)`
                }
                actionLabel={showLocalSection ? "Hide" : "Manage"}
                onPress={() =>
                  setExpandedLocalByRule((prev) => ({ ...prev, [ruleKey]: !showLocalSection }))
                }
              />

              {showLocalSection ? (
                <>
                  {/* Blind HTTP / GitHub auth */}
                  <SettingsRow
                    label="Local blind HTTP / GitHub auth"
                    hint="Host proxy injects headers only for matched domains"
                  />
                  {httpRules.map((httpEntry, httpIdx) => {
                    const isGitHub = "preset" in httpEntry && httpEntry.preset === "github";
                    const secretKind = getSecretKind(httpEntry.secret);
                    const secretVal = getSecretDisplayValue(httpEntry.secret);

                    const replaceHttp = (next: HttpAuthRule) => {
                      updateRule(ruleIdx, (r) => ({
                        ...r,
                        http: (r.http ?? []).map((item, i) => (i === httpIdx ? next : item)),
                      }));
                    };

                    return (
                      <View
                        key={`http-${httpIdx}`}
                        style={{
                          marginHorizontal: 14,
                          marginBottom: 10,
                          padding: 10,
                          gap: 8,
                          borderRadius: 8,
                          borderWidth: 1,
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface2,
                        }}
                      >
                        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                          <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                            {isGitHub ? "GitHub PAT preset (gh + git HTTPS)" : `Custom HTTP Auth #${httpIdx + 1}`}
                          </Text>
                          <Pressable
                            onPress={() =>
                              updateRule(ruleIdx, (r) => ({
                                ...r,
                                http: (r.http ?? []).filter((_, i) => i !== httpIdx),
                              }))
                            }
                          >
                            <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>Remove</Text>
                          </Pressable>
                        </View>

                        {isGitHub ? (
                          <TextInput
                            value={((httpEntry as HttpGitHubPreset).allowedRepos ?? []).join(", ")}
                            onChangeText={(text) => {
                              const repos = splitList(text);
                              replaceHttp({
                                ...(httpEntry as HttpGitHubPreset),
                                allowedRepos: repos.length > 0 ? repos : undefined,
                              });
                            }}
                            autoCapitalize="none"
                            autoCorrect={false}
                            placeholder="Allowed repos (optional, e.g. boris-en-mer/hutmail, boris-en-mer/hutnews)"
                            style={inputStyle}
                          />
                        ) : (
                          <>
                            <TextInput
                              value={(httpEntry as HttpCustomAuth).hosts.join(", ")}
                              onChangeText={(text) =>
                                replaceHttp({
                                  ...(httpEntry as HttpCustomAuth),
                                  hosts: splitList(text),
                                })
                              }
                              autoCapitalize="none"
                              autoCorrect={false}
                              placeholder="Target hosts (e.g. api.example.com)"
                              style={inputStyle}
                            />
                            <TextInput
                              value={(httpEntry as HttpCustomAuth).header ?? "Authorization"}
                              onChangeText={(text) =>
                                replaceHttp({
                                  ...(httpEntry as HttpCustomAuth),
                                  header: text || undefined,
                                })
                              }
                              autoCapitalize="none"
                              autoCorrect={false}
                              placeholder="Header name (default: Authorization)"
                              style={inputStyle}
                            />
                            <TextInput
                              value={(httpEntry as HttpCustomAuth).placeholderEnv ?? ""}
                              onChangeText={(text) =>
                                replaceHttp({
                                  ...(httpEntry as HttpCustomAuth),
                                  placeholderEnv: text || undefined,
                                })
                              }
                              autoCapitalize="none"
                              autoCorrect={false}
                              placeholder="Placeholder env var inside airial (optional, e.g. EXAMPLE_API_KEY)"
                              style={inputStyle}
                            />
                          </>
                        )}

                        <SettingsSelect<SecretKind>
                          label="Host secret source"
                          value={secretKind}
                          options={[
                            { label: "Host file (0600)", value: "file" },
                            { label: "Host env var", value: "env" },
                            { label: "Keyring (secret-tool)", value: "secretService" },
                          ]}
                          onValueChange={(nextKind) => {
                            const defaultVal =
                              nextKind === "file"
                                ? "~/.paseo/secrets/"
                                : nextKind === "env"
                                  ? "GITHUB_PAT"
                                  : "service=github, account=huttix";
                            replaceHttp({
                              ...httpEntry,
                              secret: parseSecretSource(nextKind, defaultVal),
                            });
                          }}
                        />
                        <TextInput
                          value={secretVal}
                          onChangeText={(text) =>
                            replaceHttp({
                              ...httpEntry,
                              secret: parseSecretSource(secretKind, text),
                            })
                          }
                          autoCapitalize="none"
                          autoCorrect={false}
                          placeholder={
                            secretKind === "file"
                              ? "~/.paseo/secrets/huttix-github-pat"
                              : secretKind === "env"
                                ? "HUTTIX_GITHUB_PAT"
                                : "service=github, account=huttix"
                          }
                          style={inputStyle}
                        />
                      </View>
                    );
                  })}

                  <SettingsAction
                    label="Add local GitHub PAT (blind)"
                    hint="Injects the PAT on the host without exposing it to the airial"
                    actionLabel="+ GitHub"
                    onPress={() =>
                      updateRule(ruleIdx, (r) => ({
                        ...r,
                        http: [
                          ...(r.http ?? []),
                          {
                            preset: "github",
                            secret: { file: `~/.paseo/secrets/${r.id || "agent"}-github-pat` },
                          } satisfies HttpGitHubPreset,
                        ],
                      }))
                    }
                  />
                  <SettingsAction
                    label="Add local custom HTTP auth"
                    hint="Selectively injects an HTTP header on specific domains via the host proxy"
                    actionLabel="+ HTTP auth"
                    onPress={() =>
                      updateRule(ruleIdx, (r) => ({
                        ...r,
                        http: [
                          ...(r.http ?? []),
                          {
                            hosts: ["api.example.com"],
                            header: "Authorization",
                            prefix: "Bearer ",
                            secret: { file: "~/.paseo/secrets/api-key" },
                          } satisfies HttpCustomAuth,
                        ],
                      }))
                    }
                  />

                  {/* Extra non-provider mounted files */}
                  <SettingsRow
                    label="Extra mounted files / folders (direct, non-blind)"
                    hint="Files/dirs remapped from host ~ to airial ~ (e.g. ~/.config/hey-cli)"
                  />
                  <View style={{ paddingHorizontal: 14, paddingBottom: 10, gap: 6 }}>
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
                      style={{ ...inputStyle, minHeight: 54, textAlignVertical: "top" }}
                    />
                  </View>
                </>
              ) : null}

              <SettingsAction
                label="Delete this rule"
                actionLabel="Remove rule"
                onPress={() =>
                  updateDraft((prev) => ({
                    ...prev,
                    rules: prev.rules.filter((_, i) => i !== ruleIdx),
                  }))
                }
              />
            </SettingsCard>
          </SettingsSection>
        );
      })}

      <SettingsSection title="Actions">
        <SettingsCard>
          <SettingsAction
            label="Add airial rule"
            hint="Create a new isolated workspace airial"
            actionLabel="+ Add rule"
            onPress={() =>
              updateDraft((prev) => ({
                ...prev,
                rules: [
                  ...prev.rules,
                  {
                    id: `airial-agent-${prev.rules.length + 1}`,
                    match: { cwdPrefixes: [`~/airial/agent-${prev.rules.length + 1}`] },
                    providerAuthBinds: KNOWN_AIRIAL_PROVIDERS.map((p) => p.authBind),
                  },
                ],
              }))
            }
          />
          {validationError ? (
            <View style={{ paddingHorizontal: 14, paddingVertical: 8 }}>
              <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{validationError}</Text>
            </View>
          ) : null}
          {settings.saveError ? (
            <View style={{ paddingHorizontal: 14, paddingVertical: 8 }}>
              <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{settings.saveError}</Text>
            </View>
          ) : null}
          <SettingsAction
            label="Save airial settings"
            hint={dirty ? "Unsaved changes — validates and reloads live" : "All changes saved"}
            actionLabel={settings.saving ? "Saving…" : "Save"}
            disabled={settings.saving || !dirty}
            onPress={() => void handleSave()}
          />
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
