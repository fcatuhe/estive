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
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Linking, Pressable, Text, View } from "react-native";
import {
  type McpRemoteServerEntry,
  type McpSecretValue,
  type McpServerAuthState,
  type McpServerEntry,
  type McpServerRuntimeStatus,
  type McpServersSettings,
  mcpServersCompleteAuthRpc,
  mcpServersDisconnectRpc,
  mcpServersSettings,
  mcpServersSettingsSchema,
  mcpServersStartAuthRpc,
  mcpServersStatusRpc,
} from "../../shared/mcp-servers/settings.ts";
import { JsonSettingsScreen } from "../json-settings.tsx";
import { EstiveButton, EstiveSaveBar, getEstiveInputStyle, useBitwardenVault } from "../ui.tsx";

type NewServerType = "http" | "sse" | "stdio";
type RemoteAuthKind = "oauth" | "bitwarden" | "none";

function formatAuthState(state: McpServerAuthState): string {
  switch (state) {
    case "connected":
      return "connected";
    case "needs_auth":
      return "needs login";
    case "pending":
      return "waiting for callback";
    case "expired":
      return "expired";
    case "error":
      return "error";
    case "static":
      return "secret token";
    case "open":
      return "no auth";
  }
}

function formatExpiry(expiresAt: number | null, hasRefreshToken: boolean): string {
  if (expiresAt === null) {
    return hasRefreshToken ? "auto-refresh enabled" : "no expiry";
  }
  const diffMin = Math.round((expiresAt - Date.now()) / 60_000);
  if (diffMin <= 0) {
    return hasRefreshToken ? "token expired (auto-refresh ready)" : "expired";
  }
  const label = diffMin >= 120 ? `${Math.round(diffMin / 60)}h` : `${diffMin}m`;
  return hasRefreshToken ? `auto-refresh (${label})` : `expires in ${label}`;
}

function formatSecretSummary(value: McpSecretValue): string {
  if (typeof value === "string") return "inline string";
  if ("bitwarden" in value) return `Bitwarden (${value.bitwarden})`;
  if ("env" in value) return `$${value.env}`;
  return value.file;
}

export function McpServersSettingsScreen(surface: PluginSurfaceProps) {
  const settings = useSettings(mcpServersSettings);
  const fetchStatus = useRpc(mcpServersStatusRpc);
  const startAuth = useRpc(mcpServersStartAuthRpc);
  const completeAuth = useRpc(mcpServersCompleteAuthRpc);
  const disconnect = useRpc(mcpServersDisconnectRpc);
  const { query: bwQuery } = useBitwardenVault();
  const toast = useToast();

  const [mode, setMode] = useState<"form" | "json">("form");
  const [draft, setDraft] = useState<McpServersSettings>(() => mcpServersSettingsSchema.parse({}));
  const [draftRevision, setDraftRevision] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [callbackDrafts, setCallbackDrafts] = useState<Record<string, string>>({});
  const [actionErrors, setActionErrors] = useState<Record<string, string>>({});

  // Add-server form state
  const [showAddForm, setShowAddForm] = useState(false);
  const [newName, setNewName] = useState("");
  const [newType, setNewType] = useState<NewServerType>("http");
  const [newUrl, setNewUrl] = useState("");
  const [newAuthKind, setNewAuthKind] = useState<RemoteAuthKind>("oauth");
  const [newHeaderName, setNewHeaderName] = useState("Authorization");
  const [newHeaderPrefix, setNewHeaderPrefix] = useState("Bearer ");
  const [newBwItemId, setNewBwItemId] = useState("");
  const [newCommand, setNewCommand] = useState("");
  const [newArgs, setNewArgs] = useState("");

  useEffect(() => {
    if (settings.status === "ready" && settings.revision !== draftRevision) {
      setDraft(structuredClone(settings.values));
      setDraftRevision(settings.revision);
      setDirty(false);
      setValidationError(null);
    }
  }, [settings, draftRevision]);

  const statusQuery = useQuery({
    queryKey: ["estive", "mcp-servers", "status"],
    queryFn: () => fetchStatus({}),
  });

  const startAuthMutation = useMutation({
    mutationFn: (name: string) => startAuth({ name }),
    onSuccess: (result) => {
      setActionErrors((prev) => {
        const next = { ...prev };
        delete next[result.name];
        return next;
      });
      void statusQuery.refetch();
      void Linking.openURL(result.authorizationUrl).catch(() => {});
      toast.show(`Login started (${result.registrationUsed.toUpperCase()}). Paste the callback URL below once approved.`, {
        variant: "info",
      });
    },
    onError: (error, name) => {
      const message = error instanceof Error ? error.message : String(error);
      setActionErrors((prev) => ({ ...prev, [name]: message }));
      toast.error(message);
    },
  });

  const completeAuthMutation = useMutation({
    mutationFn: ({ name, callbackUrl }: { name: string; callbackUrl: string }) => completeAuth({ name, callbackUrl }),
    onSuccess: (result) => {
      setCallbackDrafts((prev) => {
        const next = { ...prev };
        delete next[result.name];
        return next;
      });
      setActionErrors((prev) => {
        const next = { ...prev };
        delete next[result.name];
        return next;
      });
      void statusQuery.refetch();
      toast.show(`Connected ${result.name}.`, { variant: "success" });
    },
    onError: (error, vars) => {
      const message = error instanceof Error ? error.message : String(error);
      setActionErrors((prev) => ({ ...prev, [vars.name]: message }));
      toast.error(message);
    },
  });

  const disconnectMutation = useMutation({
    mutationFn: (name: string) => disconnect({ name }),
    onSuccess: (result) => {
      setActionErrors((prev) => {
        const next = { ...prev };
        delete next[result.name];
        return next;
      });
      void statusQuery.refetch();
      toast.show(`Disconnected ${result.name}.`, { variant: "info" });
    },
    onError: (error, name) => {
      const message = error instanceof Error ? error.message : String(error);
      setActionErrors((prev) => ({ ...prev, [name]: message }));
      toast.error(message);
    },
  });

  const { theme, layout } = surface;
  const pad = layout.compact ? 14 : 20;
  const status = statusQuery.data;
  const statusByName = new Map((status?.servers ?? []).map((s) => [s.name, s]));
  const bwItems = (bwQuery.data?.items ?? []).filter((item) => item.mode !== "ssh");

  if (mode === "json" || settings.status === "invalid") {
    return (
      <View style={{ gap: 8 }}>
        {settings.status === "ready" ? (
          <View style={{ paddingHorizontal: pad, paddingTop: pad }}>
            <SettingsCard>
              <SettingsAction
                label="Editor mode"
                hint="Switch back to the visual MCP servers editor"
                actionLabel="Visual editor"
                onPress={() => setMode("form")}
              />
            </SettingsCard>
          </View>
        ) : null}
        <JsonSettingsScreen
          surface={surface}
          settings={settings}
          schema={mcpServersSettingsSchema}
          statusSectionTitle="MCP servers"
          jsonHint='Prefer { "bitwarden": "<itemIdOrName>", "prefix": "Bearer " } or { "env": "TOKEN" } for static secrets, or { "type": "oauth" } for OAuth servers.'
          onSaved={() => void statusQuery.refetch()}
          statusContent={
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              Blind proxy: {status?.proxyUrl ?? "idle"} · {status?.servers.length ?? 0} server(s)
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
            label="Could not load MCP settings"
            hint={settings.error}
            actionLabel="Retry"
            onPress={() => void settings.reload()}
          />
        </SettingsCard>
      </View>
    );
  }

  const inputStyle = getEstiveInputStyle(theme);
  const busy = startAuthMutation.isPending || completeAuthMutation.isPending || disconnectMutation.isPending;

  const updateDraft = (updater: (prev: McpServersSettings) => McpServersSettings) => {
    setDraft((prev) => updater(prev));
    setDirty(true);
    setValidationError(null);
  };

  const handleSave = async () => {
    try {
      const parsed = mcpServersSettingsSchema.parse(draft);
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

  const handleAddServer = () => {
    const cleanName = newName.trim().replace(/[^A-Za-z0-9_-]/g, "-");
    if (!cleanName || cleanName === "paseo") {
      setValidationError('Enter a valid server name (letters, digits, "_", "-"; "paseo" is reserved).');
      return;
    }
    if (Object.hasOwn(draft.servers, cleanName)) {
      setValidationError(`Server "${cleanName}" already exists.`);
      return;
    }

    let entry: McpServerEntry;
    if (newType === "stdio") {
      if (!newCommand.trim()) {
        setValidationError("Enter a command for stdio MCP server.");
        return;
      }
      entry = {
        type: "stdio",
        enabled: true,
        includeBackground: false,
        command: newCommand.trim(),
        args: newArgs.trim() ? newArgs.trim().split(/\s+/) : [],
        env: {},
      };
    } else {
      if (!newUrl.trim()) {
        setValidationError("Enter a valid https:// URL for this MCP server.");
        return;
      }
      const headers: Record<string, McpSecretValue> = {};
      if (newAuthKind === "bitwarden") {
        if (!newBwItemId.trim()) {
          setValidationError("Select a Bitwarden secret item (or enter its ID/name).");
          return;
        }
        headers[newHeaderName.trim() || "Authorization"] = {
          bitwarden: newBwItemId.trim(),
          ...(newHeaderPrefix ? { prefix: newHeaderPrefix } : {}),
        };
      }
      const remote: McpRemoteServerEntry = {
        type: newType,
        enabled: true,
        includeBackground: false,
        url: newUrl.trim(),
        headers,
        ...(newAuthKind === "oauth" ? { auth: { type: "oauth", registration: "auto" } } : {}),
      };
      entry = remote;
    }

    updateDraft((prev) => ({
      ...prev,
      servers: { ...prev.servers, [cleanName]: entry },
    }));
    setNewName("");
    setNewUrl("");
    setNewCommand("");
    setNewArgs("");
    setNewBwItemId("");
    setShowAddForm(false);
  };

  const stateColor = (state: McpServerAuthState): string => {
    if (state === "expired" || state === "error") return theme.colors.statusDanger;
    if (state === "needs_auth" || state === "pending") return theme.colors.statusWarning ?? theme.colors.foreground;
    return theme.colors.foreground;
  };

  const serverNames = Object.keys(draft.servers).sort();

  return (
    <View style={{ padding: pad, gap: 16 }}>
      <EstiveSaveBar
        dirty={dirty}
        saving={settings.saving}
        saveLabel="Save MCP servers"
        validationError={validationError}
        saveError={settings.saveError}
        onSave={() => void handleSave()}
        onReset={handleReset}
        theme={theme}
      />

      <SettingsSection title="MCP">
        <SettingsCard>
          <SettingsSwitch
            label="MCP injection active"
            hint={`Blind proxy: ${status?.proxyUrl ?? "idle"} · ${serverNames.length} server${serverNames.length === 1 ? "" : "s"}`}
            value={draft.enabled}
            disabled={settings.saving}
            onValueChange={(value) => updateDraft((prev) => ({ ...prev, enabled: value }))}
          />
          <SettingsAction
            label="Advanced JSON"
            hint="Direct access to mcp-servers.json (scopes, custom OAuth, stdio env)"
            actionLabel="JSON"
            onPress={() => setMode("json")}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={`Servers (${serverNames.length})`}>
        <SettingsCard>
          {serverNames.length === 0 ? (
            <View style={{ padding: 14 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                No shared MCP servers yet. Add one below — then choose which Airials can use it in Settings → Airial.
              </Text>
            </View>
          ) : (
            serverNames.map((name, idx) => {
              const entry = draft.servers[name];
              const runtime: McpServerRuntimeStatus | undefined = statusByName.get(name);
              const localError = actionErrors[name] ?? runtime?.lastError;
              const callbackVal = callbackDrafts[name] ?? "";
              const targetSummary =
                entry.type === "stdio" ? [entry.command, ...entry.args].join(" ") : entry.url;
              const secretHints =
                entry.type === "stdio"
                  ? Object.entries(entry.env).map(([k, v]) => `${k}=${formatSecretSummary(v)}`)
                  : Object.entries(entry.headers).map(([k, v]) => `${k}: ${formatSecretSummary(v)}`);

              return (
                <View
                  key={name}
                  style={{
                    padding: 14,
                    gap: 8,
                    borderBottomWidth: idx < serverNames.length - 1 ? 1 : 0,
                    borderBottomColor: theme.colors.border,
                  }}
                >
                  <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
                        {name} · {entry.type}
                        {!entry.enabled ? " (disabled)" : ""}
                      </Text>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{targetSummary}</Text>
                      {secretHints.length > 0 ? (
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{secretHints.join(" · ")}</Text>
                      ) : null}
                      {runtime?.authMode === "oauth" && runtime.authState === "connected" ? (
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                          {formatExpiry(runtime.expiresAt, runtime.hasRefreshToken)}
                          {runtime.scope ? ` · scope: ${runtime.scope}` : ""}
                        </Text>
                      ) : null}
                    </View>
                    {runtime ? (
                      <Text style={{ color: stateColor(runtime.authState), fontSize: 12, fontWeight: "600" }}>
                        {formatAuthState(runtime.authState)}
                      </Text>
                    ) : null}
                  </View>

                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                    <EstiveButton
                      label={entry.enabled ? "Disable" : "Enable"}
                      theme={theme}
                      onPress={() =>
                        updateDraft((prev) => ({
                          ...prev,
                          servers: { ...prev.servers, [name]: { ...entry, enabled: !entry.enabled } },
                        }))
                      }
                    />
                    {runtime?.authMode === "oauth" && entry.enabled ? (
                      <>
                        <EstiveButton
                          label={runtime.authState === "connected" ? "Reconnect OAuth" : "Connect OAuth"}
                          variant="primary"
                          disabled={busy}
                          theme={theme}
                          onPress={() => startAuthMutation.mutate(name)}
                        />
                        {runtime.authState === "connected" || runtime.authState === "expired" || runtime.authState === "pending" ? (
                          <EstiveButton
                            label="Disconnect"
                            variant="danger"
                            disabled={busy}
                            theme={theme}
                            onPress={() => disconnectMutation.mutate(name)}
                          />
                        ) : null}
                      </>
                    ) : null}
                    <EstiveButton
                      label="Remove"
                      variant="danger"
                      theme={theme}
                      onPress={() =>
                        updateDraft((prev) => {
                          const next = { ...prev.servers };
                          delete next[name];
                          return { ...prev, servers: next };
                        })
                      }
                    />
                  </View>

                  {runtime?.pendingAuthUrl ? (
                    <View style={{ gap: 6, padding: 10, borderRadius: 8, backgroundColor: theme.colors.surface1 }}>
                      <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>Finish OAuth login</Text>
                      <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
                        <EstiveButton
                          label="Open auth URL"
                          theme={theme}
                          onPress={() => void Linking.openURL(runtime.pendingAuthUrl!).catch(() => {})}
                        />
                        <EstiveButton
                          label="Copy URL"
                          theme={theme}
                          onPress={() =>
                            void copyText(runtime.pendingAuthUrl!)
                              .then(() => toast.show("Copied authorization URL.", { variant: "success" }))
                              .catch(() => toast.error("Could not copy URL."))
                          }
                        />
                      </View>
                      <TextInput
                        value={callbackVal}
                        onChangeText={(text) => setCallbackDrafts((prev) => ({ ...prev, [name]: text }))}
                        placeholder="Paste callback URL (https://.../callback.html?code=...)"
                        autoCapitalize="none"
                        autoCorrect={false}
                        style={inputStyle}
                      />
                      <View style={{ flexDirection: "row" }}>
                        <EstiveButton
                          label={completeAuthMutation.isPending ? "Completing…" : "Complete login"}
                          variant="primary"
                          disabled={busy || callbackVal.trim().length === 0}
                          theme={theme}
                          onPress={() => completeAuthMutation.mutate({ name, callbackUrl: callbackVal })}
                        />
                      </View>
                    </View>
                  ) : null}

                  {localError ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>Error: {localError}</Text> : null}
                </View>
              );
            })
          )}

          {/* Add server */}
          <SettingsAction
            label="Add MCP server"
            hint="Connect a remote HTTP/SSE MCP server (OAuth or Bitwarden secret) or local stdio command"
            actionLabel={showAddForm ? "Cancel" : "+ Add server"}
            onPress={() => setShowAddForm((prev) => !prev)}
          />
          {showAddForm ? (
            <View style={{ paddingHorizontal: 14, paddingBottom: 14, gap: 8 }}>
              <TextInput
                value={newName}
                onChangeText={setNewName}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="Server name (e.g. linear, notion, github)"
                style={inputStyle}
              />
              <SettingsSelect<NewServerType>
                label="Transport"
                value={newType}
                options={[
                  { label: "Remote HTTP (Streamable)", value: "http" },
                  { label: "Remote SSE", value: "sse" },
                  { label: "Local command (stdio)", value: "stdio" },
                ]}
                onValueChange={setNewType}
              />
              {newType === "stdio" ? (
                <>
                  <TextInput
                    value={newCommand}
                    onChangeText={setNewCommand}
                    autoCapitalize="none"
                    autoCorrect={false}
                    placeholder="Command (e.g. npx)"
                    style={inputStyle}
                  />
                  <TextInput
                    value={newArgs}
                    onChangeText={setNewArgs}
                    autoCapitalize="none"
                    autoCorrect={false}
                    placeholder="Arguments (space-separated, e.g. -y @modelcontextprotocol/server-filesystem)"
                    style={inputStyle}
                  />
                </>
              ) : (
                <>
                  <TextInput
                    value={newUrl}
                    onChangeText={setNewUrl}
                    autoCapitalize="none"
                    autoCorrect={false}
                    placeholder="Server URL (e.g. https://mcp.linear.app/mcp)"
                    style={inputStyle}
                  />
                  <SettingsSelect<RemoteAuthKind>
                    label="Authentication"
                    value={newAuthKind}
                    options={[
                      { label: "OAuth (recommended)", value: "oauth" },
                      { label: "Bitwarden secret header", value: "bitwarden" },
                      { label: "None (open)", value: "none" },
                    ]}
                    onValueChange={setNewAuthKind}
                  />
                  {newAuthKind === "bitwarden" ? (
                    <>
                      {bwItems.length > 0 ? (
                        <SettingsSelect<string>
                          label="Bitwarden secret"
                          value={newBwItemId || bwItems[0].id}
                          options={bwItems.map((item) => ({
                            label: item.folderName ? `${item.folderName} / ${item.name}` : item.name,
                            value: item.id,
                          }))}
                          onValueChange={setNewBwItemId}
                        />
                      ) : (
                        <TextInput
                          value={newBwItemId}
                          onChangeText={setNewBwItemId}
                          autoCapitalize="none"
                          autoCorrect={false}
                          placeholder="Bitwarden item ID or name"
                          style={inputStyle}
                        />
                      )}
                      <View style={{ flexDirection: "row", gap: 8 }}>
                        <View style={{ flex: 1 }}>
                          <TextInput
                            value={newHeaderName}
                            onChangeText={setNewHeaderName}
                            autoCapitalize="none"
                            autoCorrect={false}
                            placeholder="Header (Authorization)"
                            style={inputStyle}
                          />
                        </View>
                        <View style={{ flex: 1 }}>
                          <TextInput
                            value={newHeaderPrefix}
                            onChangeText={setNewHeaderPrefix}
                            autoCapitalize="none"
                            autoCorrect={false}
                            placeholder="Prefix (Bearer )"
                            style={inputStyle}
                          />
                        </View>
                      </View>
                    </>
                  ) : null}
                </>
              )}
              <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
                <EstiveButton label="Add to list" variant="primary" theme={theme} onPress={handleAddServer} />
              </View>
            </View>
          ) : null}
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
