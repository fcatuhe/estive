import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import { TextInput, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Linking, Pressable, Text, View } from "react-native";
import {
  type McpServerAuthState,
  type McpServerRuntimeStatus,
  mcpServersCompleteAuthRpc,
  mcpServersDisconnectRpc,
  mcpServersSettings,
  mcpServersSettingsSchema,
  mcpServersStartAuthRpc,
  mcpServersStatusRpc,
} from "../../shared/mcp-servers/settings.ts";
import { JsonSettingsScreen } from "../json-settings.tsx";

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
      return "static credentials";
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
    return hasRefreshToken ? "access token expired (auto-refresh ready)" : "expired";
  }
  const label = diffMin >= 120 ? `${Math.round(diffMin / 60)}h` : `${diffMin}m`;
  return hasRefreshToken ? `refreshes automatically (token ${label})` : `expires in ${label}`;
}

function ActionButton({
  label,
  onPress,
  disabled,
  danger,
  theme,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  danger?: boolean;
  theme: PluginSurfaceProps["theme"];
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={{
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: danger ? theme.colors.statusDanger : theme.colors.border,
        backgroundColor: theme.colors.surface2,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <Text style={{ color: danger ? theme.colors.statusDanger : theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
        {label}
      </Text>
    </Pressable>
  );
}

export function McpServersSettingsScreen(surface: PluginSurfaceProps) {
  const settings = useSettings(mcpServersSettings);
  const fetchStatus = useRpc(mcpServersStatusRpc);
  const startAuth = useRpc(mcpServersStartAuthRpc);
  const completeAuth = useRpc(mcpServersCompleteAuthRpc);
  const disconnect = useRpc(mcpServersDisconnectRpc);
  const toast = useToast();

  const [callbackDrafts, setCallbackDrafts] = useState<Record<string, string>>({});
  const [actionErrors, setActionErrors] = useState<Record<string, string>>({});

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
      toast.show(`Connected ${result.name}. New or reloaded agents will receive it automatically.`, { variant: "success" });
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
      toast.show(`Disconnected ${result.name}.`, { variant: "info" });
    },
    onError: (error, name) => {
      const message = error instanceof Error ? error.message : String(error);
      setActionErrors((prev) => ({ ...prev, [name]: message }));
      toast.error(message);
    },
  });

  const { theme } = surface;
  const status = statusQuery.data;

  const hasPlaintextHeaderSecret =
    settings.status === "ready" &&
    Object.values(settings.values.servers).some((server) => {
      if (server.type === "stdio") {
        return Object.values(server.env).some((v) => typeof v === "string" && v.length > 0);
      }
      return (
        Object.values(server.headers).some((v) => typeof v === "string" && v.length > 0) ||
        typeof server.auth?.clientSecret === "string"
      );
    });

  const stateColor = (state: McpServerAuthState): string => {
    switch (state) {
      case "connected":
      case "static":
      case "open":
        return theme.colors.foreground;
      case "needs_auth":
      case "pending":
        return theme.colors.statusWarning ?? theme.colors.foreground;
      case "expired":
      case "error":
        return theme.colors.statusDanger;
    }
  };

  const renderServer = (server: McpServerRuntimeStatus) => {
    const busy = startAuthMutation.isPending || completeAuthMutation.isPending || disconnectMutation.isPending;
    const draft = callbackDrafts[server.name] ?? "";
    const localError = actionErrors[server.name] ?? server.lastError;

    return (
      <View
        key={server.name}
        style={{
          gap: 6,
          paddingVertical: 8,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
        }}
      >
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
            {server.name} · {server.type}
            {!server.enabled ? " (disabled)" : ""}
          </Text>
          <Text style={{ color: stateColor(server.authState), fontSize: 12, fontWeight: "600" }}>
            {formatAuthState(server.authState)}
            {server.registrationUsed ? ` (${server.registrationUsed.toUpperCase()})` : ""}
          </Text>
        </View>

        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{server.target}</Text>

        {server.authMode === "oauth" && server.authState === "connected" ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {formatExpiry(server.expiresAt, server.hasRefreshToken)}
            {server.scope ? ` · scope: ${server.scope}` : ""}
          </Text>
        ) : null}

        {server.authMode === "oauth" && server.enabled ? (
          <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap", marginTop: 2 }}>
            <ActionButton
              label={server.authState === "connected" ? "Reconnect" : "Connect"}
              disabled={busy}
              theme={theme}
              onPress={() => startAuthMutation.mutate(server.name)}
            />
            {server.authState === "connected" || server.authState === "expired" || server.authState === "pending" ? (
              <ActionButton
                label="Disconnect"
                disabled={busy}
                danger
                theme={theme}
                onPress={() => disconnectMutation.mutate(server.name)}
              />
            ) : null}
          </View>
        ) : null}

        {server.pendingAuthUrl ? (
          <View style={{ gap: 6, marginTop: 4, padding: 10, borderRadius: 8, backgroundColor: theme.colors.surface1 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>Finish OAuth login</Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {server.loopbackListening
                ? "Approve in your browser. Loopback auto-capture is active, or paste the callback URL below."
                : "Approve in your browser, click Copy callback URL on the callback page, and paste it below."}
            </Text>
            <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
              <ActionButton
                label="Open auth URL"
                theme={theme}
                onPress={() => void Linking.openURL(server.pendingAuthUrl!).catch(() => {})}
              />
              <ActionButton
                label="Copy auth URL"
                theme={theme}
                onPress={() =>
                  void copyText(server.pendingAuthUrl!)
                    .then(() => toast.show("Copied authorization URL.", { variant: "success" }))
                    .catch(() => toast.error("Could not copy authorization URL."))
                }
              />
            </View>
            <TextInput
              value={draft}
              onChangeText={(text) => setCallbackDrafts((prev) => ({ ...prev, [server.name]: text }))}
              placeholder="Paste callback URL (https://.../callback.html?code=...&state=...)"
              placeholderTextColor={theme.colors.foregroundMuted}
              autoCapitalize="none"
              autoCorrect={false}
              style={{
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface0,
                borderColor: theme.colors.border,
                borderWidth: 1,
                borderRadius: 6,
                paddingHorizontal: 10,
                paddingVertical: 8,
                fontSize: 12,
              }}
            />
            <View style={{ flexDirection: "row", gap: 8 }}>
              <ActionButton
                label={completeAuthMutation.isPending ? "Completing…" : "Complete login"}
                disabled={busy || draft.trim().length === 0}
                theme={theme}
                onPress={() => completeAuthMutation.mutate({ name: server.name, callbackUrl: draft })}
              />
            </View>
          </View>
        ) : null}

        {localError ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>Error: {localError}</Text> : null}
      </View>
    );
  };

  return (
    <JsonSettingsScreen
      surface={surface}
      settings={settings}
      schema={mcpServersSettingsSchema}
      statusSectionTitle="Shared MCP servers"
      jsonHint={
        'Enable or disable under Settings → Estive. Add remote OAuth servers with { "type": "http", "url": "https://...", "auth": { "type": "oauth" } } (defaults to CIMD via fcatuhe.github.io/estive), or static secret refs like { "env": "TOKEN", "prefix": "Bearer " } / { "secretService": { "service": "...", "type": "..." } }.'
      }
      warningMessage={
        hasPlaintextHeaderSecret
          ? "One or more servers contain inline string values in headers/env/clientSecret. Prefer { env }, { file }, or { secretService } references."
          : null
      }
      onSaved={() => void statusQuery.refetch()}
      statusContent={
        <>
          {!status ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>Loading MCP server status…</Text>
          ) : (
            <>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                Blind proxy: {status.proxyUrl ?? "idle"} · {status.servers.length} server
                {status.servers.length === 1 ? "" : "s"}
              </Text>
              {status.servers.length === 0 ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
                  No shared MCP servers configured yet. Add entries under "servers" below.
                </Text>
              ) : (
                status.servers.map(renderServer)
              )}
            </>
          )}
        </>
      }
    />
  );
}
