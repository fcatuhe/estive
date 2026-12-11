import type { PluginSurfaceProps, SettingsState } from "@getpaseo/plugin/client";
import { Loading, SettingsAction, SettingsCard, SettingsSection, TextInput } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useEffect, useState } from "react";
import { Text, View } from "react-native";
import type { ZodType, z } from "zod";

export interface JsonSettingsScreenProps<Schema extends ZodType> {
  surface: PluginSurfaceProps;
  settings: SettingsState<Schema>;
  schema: Schema;
  statusSectionTitle: string;
  statusContent: ReactNode;
  statusActions?: ReactNode;
  warningMessage?: string | null;
  jsonHint: string;
  onSaved?: () => void;
}

export function JsonSettingsScreen<Schema extends ZodType>({
  surface: { theme, layout },
  settings,
  schema,
  statusSectionTitle,
  statusContent,
  statusActions,
  warningMessage,
  jsonHint,
  onSaved,
}: JsonSettingsScreenProps<Schema>) {
  const [draft, setDraft] = useState("");
  const [draftRevision, setDraftRevision] = useState<string | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  useEffect(() => {
    if (settings.status === "ready" && settings.revision !== draftRevision) {
      setDraft(JSON.stringify(settings.values, null, 2));
      setDraftRevision(settings.revision);
      setParseError(null);
      setConfirmReset(false);
    }
  }, [settings, draftRevision]);

  const pad = layout.compact ? 14 : 20;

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

  const canSave = (settings.status === "ready" || settings.status === "invalid") && !settings.saving;

  const handleSave = async () => {
    if (!canSave) return;
    try {
      const parsed = schema.parse(JSON.parse(draft)) as z.output<Schema>;
      setParseError(null);
      const ok = await settings.save(parsed, settings.revision);
      if (ok) {
        setConfirmReset(false);
        onSaved?.();
      }
    } catch (error) {
      setParseError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleReset = async () => {
    if (settings.saving) return;
    const ok = await settings.reset();
    if (ok) {
      setConfirmReset(false);
      setParseError(null);
      onSaved?.();
    }
  };

  return (
    <View style={{ padding: pad, gap: 16 }}>
      <SettingsSection title={statusSectionTitle}>
        <SettingsCard>
          <View style={{ padding: 14, gap: 6 }}>{statusContent}</View>
          {statusActions}
        </SettingsCard>
      </SettingsSection>

      {settings.status === "invalid" ? (
        <SettingsSection title="Invalid configuration">
          <SettingsCard>
            <View style={{ padding: 14, gap: 6 }}>
              <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>
                Stored settings failed validation: {settings.error}
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                Paste valid JSON below to repair without losing rules, or confirm a reset to defaults.
              </Text>
            </View>
          </SettingsCard>
        </SettingsSection>
      ) : null}

      {warningMessage ? (
        <SettingsCard>
          <View style={{ padding: 14 }}>
            <Text style={{ color: theme.colors.statusWarning ?? theme.colors.statusDanger, fontSize: 12 }}>{warningMessage}</Text>
          </View>
        </SettingsCard>
      ) : null}

      <SettingsSection title="Configuration (JSON)">
        <SettingsCard>
          <View style={{ padding: 14, gap: 10 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{jsonHint}</Text>
            <TextInput
              multiline
              value={draft}
              onChangeText={setDraft}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder={settings.status === "invalid" ? "Paste valid JSON configuration to repair…" : undefined}
              style={{
                minHeight: 260,
                padding: 12,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface2,
                color: theme.colors.foreground,
                fontFamily: "monospace",
                fontSize: 12,
                textAlignVertical: "top",
              }}
            />
            {parseError ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{parseError}</Text> : null}
            {settings.saveError ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{settings.saveError}</Text> : null}
          </View>
          <SettingsAction
            label="Save configuration"
            hint="Validates against the schema and reloads live"
            actionLabel={settings.saving ? "Saving…" : "Save"}
            disabled={!canSave || draft.trim().length === 0}
            onPress={() => void handleSave()}
          />
          {confirmReset ? (
            <>
              <SettingsAction
                label="Confirm reset to defaults"
                hint="This replaces all stored rules or routes with empty defaults"
                actionLabel="Confirm reset"
                disabled={settings.saving}
                onPress={() => void handleReset()}
              />
              <SettingsAction
                label="Keep existing settings"
                actionLabel="Cancel"
                disabled={settings.saving}
                onPress={() => setConfirmReset(false)}
              />
            </>
          ) : (
            <SettingsAction
              label="Reset defaults"
              hint="Requires confirmation before overwriting stored settings"
              actionLabel="Reset…"
              disabled={settings.saving}
              onPress={() => setConfirmReset(true)}
            />
          )}
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
