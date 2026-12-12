import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsRow, SettingsSection, TextInput } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  airialBitwardenCatalogRpc,
  airialBitwardenLockRpc,
  airialBitwardenSyncRpc,
  airialBitwardenUnlockRpc,
} from "../shared/agent-airial/settings.ts";

export function getEstiveInputStyle(theme: PluginSurfaceProps["theme"], surface: "surface1" | "surface2" = "surface2") {
  return {
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors[surface],
    color: theme.colors.foreground,
    fontFamily: "monospace",
    fontSize: 12,
  } as const;
}

export function EstiveButton({
  label,
  onPress,
  disabled,
  variant = "secondary",
  theme,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  variant?: "primary" | "secondary" | "danger";
  theme: PluginSurfaceProps["theme"];
}) {
  const isPrimary = variant === "primary";
  const isDanger = variant === "danger";
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={{
        paddingHorizontal: 12,
        paddingVertical: 7,
        borderRadius: 6,
        borderWidth: isPrimary ? 0 : 1,
        borderColor: isDanger ? theme.colors.statusDanger : theme.colors.border,
        backgroundColor: isPrimary ? theme.colors.accent : theme.colors.surface2,
        opacity: disabled ? 0.5 : 1,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Text
        style={{
          color: isPrimary
            ? (theme.colors.accentForeground ?? "#ffffff")
            : isDanger
              ? theme.colors.statusDanger
              : theme.colors.foreground,
          fontSize: 12,
          fontWeight: "600",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

export function EstiveSaveBar({
  dirty,
  saving,
  saveLabel = "Save",
  validationError,
  saveError,
  onSave,
  onReset,
  theme,
}: {
  dirty: boolean;
  saving: boolean;
  saveLabel?: string;
  validationError?: string | null;
  saveError?: string | null;
  onSave: () => void;
  onReset: () => void;
  theme: PluginSurfaceProps["theme"];
}) {
  if (!dirty && !validationError && !saveError) return null;
  return (
    <View
      style={{
        padding: 12,
        gap: 8,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: validationError || saveError ? theme.colors.statusDanger : theme.colors.accent,
        backgroundColor: theme.colors.surface2,
      }}
    >
      {validationError ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{validationError}</Text>
      ) : null}
      {saveError ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{saveError}</Text> : null}
      {dirty ? (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600", flex: 1 }}>
            Unsaved changes
          </Text>
          <View style={{ flexDirection: "row", gap: 8 }}>
            <EstiveButton label="Reset" disabled={saving} onPress={onReset} theme={theme} />
            <EstiveButton
              label={saving ? "Saving…" : saveLabel}
              disabled={saving}
              variant="primary"
              onPress={onSave}
              theme={theme}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}

export function useBitwardenVault() {
  const fetchCatalog = useRpc(airialBitwardenCatalogRpc);
  const syncBw = useRpc(airialBitwardenSyncRpc);
  const unlockBw = useRpc(airialBitwardenUnlockRpc);
  const lockBw = useRpc(airialBitwardenLockRpc);

  const query = useQuery({
    queryKey: ["estive", "vault", "bitwarden-catalog"],
    queryFn: () => fetchCatalog({}),
  });

  const syncMutation = useMutation({
    mutationFn: () => syncBw({}),
    onSuccess: () => void query.refetch(),
  });
  const unlockMutation = useMutation({
    mutationFn: (password: string) => unlockBw({ password }),
    onSuccess: () => void query.refetch(),
  });
  const lockMutation = useMutation({
    mutationFn: () => lockBw({}),
    onSuccess: () => void query.refetch(),
  });

  return { query, syncMutation, unlockMutation, lockMutation };
}

export function BitwardenVaultSection({
  theme,
  title = "Bitwarden vault (shared)",
}: {
  theme: PluginSurfaceProps["theme"];
  title?: string;
}) {
  const { query, syncMutation, unlockMutation, lockMutation } = useBitwardenVault();
  const [password, setPassword] = useState("");
  const bwData = query.data;
  const inputStyle = getEstiveInputStyle(theme);
  const sshCount = (bwData?.items ?? []).filter((item) => item.mode === "ssh").length;
  const secretCount = (bwData?.items ?? []).length - sshCount;

  return (
    <SettingsSection title={title}>
      <SettingsCard>
        <SettingsRow
          label="Bitwarden (bw)"
          hint={
            !bwData
              ? "Checking Bitwarden CLI…"
              : !bwData.bwAvailable
                ? `CLI not found (${bwData.bwPath}). Install bw on the host to share secrets with Airial, Telegram, and MCP.`
                : bwData.unlocked
                  ? `Unlocked (${bwData.sessionSource}) · ${sshCount} SSH key${sshCount === 1 ? "" : "s"} · ${secretCount} secret${secretCount === 1 ? "" : "s"} · ${bwData.folders.length} folder${bwData.folders.length === 1 ? "" : "s"}${bwData.syncedAt ? ` · synced ${bwData.syncedAt.slice(11, 19)}Z` : ""}`
                  : "Locked — unlock below (RAM only) or configure BW_PASSWORD_CMD / systemd-creds on host"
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
              label="Sync vault"
              hint="Runs bw sync and refreshes folders, SSH keys, and secrets across Estive"
              actionLabel={syncMutation.isPending ? "Syncing…" : "Sync"}
              disabled={syncMutation.isPending}
              onPress={() => syncMutation.mutate()}
            />
            {bwData.sessionSource === "memory" || bwData.sessionSource === "credential" || bwData.sessionSource === "command" ? (
              <SettingsAction
                label="Lock vault"
                hint="Clears the in-memory BW_SESSION from the daemon"
                actionLabel={lockMutation.isPending ? "Locking…" : "Lock"}
                disabled={lockMutation.isPending}
                onPress={() => lockMutation.mutate()}
              />
            ) : null}
          </>
        ) : bwData?.bwAvailable ? (
          <View style={{ paddingHorizontal: 14, paddingBottom: 12, gap: 8 }}>
            <TextInput
              secureTextEntry
              value={password}
              onChangeText={setPassword}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="Bitwarden master password (never saved to disk)"
              style={inputStyle}
            />
            <SettingsAction
              label="Unlock vault"
              hint="Holds BW_SESSION in RAM on the host for Airial, Telegram, and MCP"
              actionLabel={unlockMutation.isPending ? "Unlocking…" : "Unlock"}
              disabled={unlockMutation.isPending || password.length === 0}
              onPress={() =>
                unlockMutation.mutate(password, {
                  onSuccess: (res) => {
                    if (res.unlocked) setPassword("");
                  },
                })
              }
            />
          </View>
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}
