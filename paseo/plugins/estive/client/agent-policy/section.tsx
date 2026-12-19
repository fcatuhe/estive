import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import { Loading, SettingsAction, SettingsSwitch, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import {
  AGENT_POLICY_ITEMS,
  type AgentPolicyBylineConfig,
  type AgentPolicyItemMeta,
  agentPolicySettings,
  formatBylineFormats,
  validateBylineConfig,
} from "../../shared/agent-policy/settings.ts";
import { EstiveSaveBar, getEstiveInputStyle } from "../ui.tsx";

function bylineEquals(a: AgentPolicyBylineConfig, b: AgentPolicyBylineConfig): boolean {
  return a.agent === b.agent && a.human === b.human && a.emoji === b.emoji && a.url === b.url;
}

export function AgentPolicySettingsItem({
  label,
  hint,
  enabled,
  disabled,
  onToggle,
  theme,
}: {
  label: string;
  hint: string;
  enabled: boolean;
  disabled: boolean;
  onToggle: (value: boolean) => void;
  theme: PluginSurfaceProps["theme"];
}) {
  const settings = useSettings(agentPolicySettings);
  const [draft, setDraft] = useState<AgentPolicyBylineConfig>({
    agent: "",
    human: "",
    emoji: "",
    url: "",
  });
  const [syncedRevision, setSyncedRevision] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    if (settings.status === "ready" && settings.revision !== syncedRevision) {
      setDraft(settings.values.bylineConfig);
      setSyncedRevision(settings.revision);
      setValidationError(null);
    }
  }, [settings, syncedRevision]);

  const inputStyle = getEstiveInputStyle(theme);
  const labelStyle = {
    color: theme.colors.foregroundMuted,
    fontSize: 12,
  };

  const togglePolicy = (key: AgentPolicyItemMeta["key"], value: boolean) => {
    if (settings.status !== "ready") return;
    void settings.save({ ...settings.values, [key]: value }, settings.revision);
  };

  const saveByline = () => {
    if (settings.status !== "ready") return;
    const error = validateBylineConfig(draft);
    if (error) {
      setValidationError(error);
      return;
    }
    setValidationError(null);
    const cleaned: AgentPolicyBylineConfig = {
      agent: draft.agent.trim(),
      human: draft.human.trim(),
      emoji: draft.emoji.trim(),
      url: draft.url.trim(),
    };
    void settings.save({ ...settings.values, bylineConfig: cleaned }, settings.revision);
  };

  const resetByline = () => {
    if (settings.status !== "ready") return;
    setDraft(settings.values.bylineConfig);
    setValidationError(null);
  };

  const dirty = settings.status === "ready" && !bylineEquals(draft, settings.values.bylineConfig);
  const preview = formatBylineFormats(draft);
  const savedBylineError =
    settings.status === "ready" && settings.values.byline ? validateBylineConfig(settings.values.bylineConfig) : null;

  return (
    <View>
      <SettingsSwitch
        label={label}
        hint={hint}
        value={enabled}
        disabled={disabled}
        onValueChange={onToggle}
        testID="estive-feature-agentPolicy"
      />
      {enabled ? (
        <View style={{ paddingLeft: 16 }}>
          {settings.status === "loading" ? (
            <View style={{ paddingVertical: 8 }}>
              <Loading />
            </View>
          ) : settings.status === "error" ? (
            <SettingsAction
              label="Could not load policy settings"
              hint={settings.error}
              actionLabel="Retry"
              onPress={() => void settings.reload()}
            />
          ) : settings.status === "invalid" ? (
            <SettingsAction
              label="Policy settings are invalid"
              hint={settings.error}
              actionLabel="Reset defaults"
              onPress={() => void settings.reset()}
            />
          ) : (
            <>
              {AGENT_POLICY_ITEMS.map((item) => (
                <View key={item.key}>
                  <SettingsSwitch
                    label={item.label}
                    hint={item.hint}
                    value={settings.values[item.key]}
                    disabled={settings.saving}
                    onValueChange={(value) => togglePolicy(item.key, value)}
                    testID={`estive-policy-${item.key}`}
                  />
                  {item.key === "byline" && settings.values.byline ? (
                    <View style={{ paddingLeft: 16, paddingRight: 14, paddingBottom: 12, gap: 8 }}>
                      <View style={{ gap: 4 }}>
                        <Text style={labelStyle}>Agent name</Text>
                        <TextInput
                          value={draft.agent}
                          onChangeText={(agent) => {
                            setDraft((prev) => ({ ...prev, agent }));
                            setValidationError(null);
                          }}
                          placeholder="Azade"
                          autoCorrect={false}
                          style={inputStyle}
                        />
                      </View>
                      <View style={{ gap: 4 }}>
                        <Text style={labelStyle}>Session owner</Text>
                        <TextInput
                          value={draft.human}
                          onChangeText={(human) => {
                            setDraft((prev) => ({ ...prev, human }));
                            setValidationError(null);
                          }}
                          placeholder="Francois"
                          autoCorrect={false}
                          style={inputStyle}
                        />
                      </View>
                      <View style={{ flexDirection: "row", gap: 8 }}>
                        <View style={{ flex: 1, gap: 4 }}>
                          <Text style={labelStyle}>Emoji (optional)</Text>
                          <TextInput
                            value={draft.emoji}
                            onChangeText={(emoji) => {
                              setDraft((prev) => ({ ...prev, emoji }));
                              setValidationError(null);
                            }}
                            placeholder="🐐"
                            autoCorrect={false}
                            style={inputStyle}
                          />
                        </View>
                        <View style={{ flex: 2, gap: 4 }}>
                          <Text style={labelStyle}>URL (optional, https://)</Text>
                          <TextInput
                            value={draft.url}
                            onChangeText={(url) => {
                              setDraft((prev) => ({ ...prev, url }));
                              setValidationError(null);
                            }}
                            placeholder="https://azade.dev"
                            autoCapitalize="none"
                            autoCorrect={false}
                            style={inputStyle}
                          />
                        </View>
                      </View>
                      {savedBylineError ? (
                        <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
                          Agents get no byline until this is saved. {savedBylineError}
                        </Text>
                      ) : null}
                      {preview ? (
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                          Preview: {preview.Markdown}
                        </Text>
                      ) : (
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                          Set Agent name and Session owner to enable byline injection.
                        </Text>
                      )}
                      <EstiveSaveBar
                        dirty={dirty}
                        saving={settings.saving}
                        validationError={validationError}
                        saveError={settings.saveError}
                        onSave={saveByline}
                        onReset={resetByline}
                        theme={theme}
                      />
                    </View>
                  ) : null}
                </View>
              ))}
              {settings.saveError && !settings.values.byline ? (
                <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{settings.saveError}</Text>
              ) : null}
            </>
          )}
        </View>
      ) : null}
    </View>
  );
}
