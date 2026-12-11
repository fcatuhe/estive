import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import { Loading, SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch, TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  type AirialRule,
  type AirialSettings,
  type BindMountInput,
  type HttpAuthRule,
  type HttpCustomAuth,
  type HttpGitHubPreset,
  type SecretSource,
  type SshHostInput,
  airialSettings,
  airialSettingsSchema,
  airialStatusRpc,
} from "../../shared/agent-airial/settings.ts";
import { mcpServersSettings, mcpServersStatusRpc } from "../../shared/mcp-servers/settings.ts";
import { JsonSettingsScreen } from "../json-settings.tsx";

type SecretKind = "file" | "env" | "secretService";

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
  return out;
}

export function AirialSettingsScreen(surface: PluginSurfaceProps) {
  const settings = useSettings(airialSettings);
  const mcpSettings = useSettings(mcpServersSettings);
  const fetchStatus = useRpc(airialStatusRpc);
  const fetchMcpStatus = useRpc(mcpServersStatusRpc);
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

  useEffect(() => {
    if (settings.status === "ready" && settings.revision !== draftRevision) {
      setDraft(structuredClone(settings.values));
      setDraftRevision(settings.revision);
      setDirty(false);
      setValidationError(null);
    }
  }, [settings, draftRevision]);

  const statusData = statusQuery.data;
  const mcpServersMap = mcpSettings.status === "ready" ? mcpSettings.values.servers : {};
  const mcpStatusByName = new Map((mcpStatusQuery.data?.servers ?? []).map((entry) => [entry.name, entry]));
  const configuredMcpNames = Object.keys(mcpServersMap).sort();
  const { theme, layout } = surface;
  const pad = layout.compact ? 14 : 20;

  const statusText = statusData
    ? `Platform: ${statusData.platform} · bwrap: ${statusData.bwrapAvailable ? statusData.bwrapPath : "not found"} · pasta: ${statusData.pastaAvailable ? statusData.pastaPath : "not found"} · openssl: ${statusData.opensslAvailable ? "ok" : "missing"} · Active rules: ${statusData.activeRuleCount} · SSH agents: ${statusData.sshAgentCount} · HTTP proxies: ${statusData.httpProxyCount} · Secret proxies: ${statusData.secretProxyCount}`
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
          jsonHint="Configure airial rules, blind SSH hosts (`ssh`), blind HTTP/GitHub auth (`http`), provider auth binds, and D-Bus Secret Service allowlists."
          onSaved={() => void statusQuery.refetch()}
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
      }
    } catch (error) {
      setValidationError(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <View style={{ padding: pad, gap: 16 }}>
      <SettingsSection title="Host airial status">
        <SettingsCard>
          <View style={{ padding: 14, gap: 6 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{statusText}</Text>
          </View>
          <SettingsSwitch
            label="Airial rules active"
            hint="Master switch for all airial rules on this host"
            value={draft.enabled !== false}
            disabled={settings.saving}
            onValueChange={(value) => updateDraft((prev) => ({ ...prev, enabled: value }))}
          />
          <SettingsAction
            label="Advanced JSON"
            hint="Edit the raw airial.json directly (extraEnv, extraRoBinds, secretServiceAllowlist)"
            actionLabel="JSON editor"
            onPress={() => setMode("json")}
          />
        </SettingsCard>
      </SettingsSection>

      {draft.rules.map((rule, ruleIdx) => {
        const sshHosts = rule.ssh ?? [];
        const httpRules = rule.http ?? [];
        const authBinds = rule.providerAuthBinds ?? [];
        const allowedMcpSet = new Set(rule.allowedMcpServers ?? []);
        const visibleMcpNames = [...new Set([...configuredMcpNames, ...allowedMcpSet])];

        return (
          <SettingsSection key={`${rule.id}-${ruleIdx}`} title={rule.label?.trim() || rule.id || `Rule #${ruleIdx + 1}`}>
            <SettingsCard>
              <SettingsSwitch
                label="Enabled"
                hint="Isolate agents and terminals matching this airial"
                value={rule.enabled !== false}
                onValueChange={(value) => updateRule(ruleIdx, (r) => ({ ...r, enabled: value }))}
              />

              <View style={{ padding: 14, gap: 10 }}>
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

              <SettingsSwitch
                label="Isolate host loopback (pasta)"
                hint="Blocks host 127.0.0.1 listeners; tunnels only this rule's HTTP auth proxy and any checked MCP servers"
                value={rule.isolateLoopback !== false}
                onValueChange={(value) => updateRule(ruleIdx, (r) => ({ ...r, isolateLoopback: value }))}
              />
              <SettingsSwitch
                label="Offline mode (unshareNet)"
                hint="Blocks all outbound network access (disables HTTP auth proxy)"
                value={rule.unshareNet === true}
                onValueChange={(value) => updateRule(ruleIdx, (r) => ({ ...r, unshareNet: value }))}
              />

              {/* Blind SSH hosts */}
              <SettingsRow
                label="Blind SSH hosts"
                hint="Private keys stay on the host inside a read-only ssh-agent; ssh & scp work transparently"
              />
              {sshHosts.map((hostEntry, sshIdx) => (
                <View
                  key={`ssh-${sshIdx}`}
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
                      SSH Host #{sshIdx + 1}
                    </Text>
                    <Pressable
                      onPress={() =>
                        updateRule(ruleIdx, (r) => ({
                          ...r,
                          ssh: (r.ssh ?? []).filter((_, i) => i !== sshIdx),
                        }))
                      }
                    >
                      <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>Remove</Text>
                    </Pressable>
                  </View>
                  <TextInput
                    value={hostEntry.host}
                    onChangeText={(text) =>
                      updateRule(ruleIdx, (r) => ({
                        ...r,
                        ssh: (r.ssh ?? []).map((item, i) => (i === sshIdx ? { ...item, host: text } : item)),
                      }))
                    }
                    autoCapitalize="none"
                    autoCorrect={false}
                    placeholder="Host alias or IP (e.g. github-hutnews or 141.94.246.168)"
                    style={inputStyle}
                  />
                  <TextInput
                    value={hostEntry.hostName ?? ""}
                    onChangeText={(text) =>
                      updateRule(ruleIdx, (r) => ({
                        ...r,
                        ssh: (r.ssh ?? []).map((item, i) =>
                          i === sshIdx ? { ...item, hostName: text || undefined } : item,
                        ),
                      }))
                    }
                    autoCapitalize="none"
                    autoCorrect={false}
                    placeholder="HostName (optional, e.g. github.com)"
                    style={inputStyle}
                  />
                  <TextInput
                    value={hostEntry.user ?? ""}
                    onChangeText={(text) =>
                      updateRule(ruleIdx, (r) => ({
                        ...r,
                        ssh: (r.ssh ?? []).map((item, i) =>
                          i === sshIdx ? { ...item, user: text || undefined } : item,
                        ),
                      }))
                    }
                    autoCapitalize="none"
                    autoCorrect={false}
                    placeholder="User (optional, e.g. git or debian)"
                    style={inputStyle}
                  />
                  <TextInput
                    value={hostEntry.key}
                    onChangeText={(text) =>
                      updateRule(ruleIdx, (r) => ({
                        ...r,
                        ssh: (r.ssh ?? []).map((item, i) => (i === sshIdx ? { ...item, key: text } : item)),
                      }))
                    }
                    autoCapitalize="none"
                    autoCorrect={false}
                    placeholder="Host private key path (e.g. ~/.ssh/hutnews_deploy_ed25519)"
                    style={inputStyle}
                  />
                </View>
              ))}
              <SettingsAction
                label="Add SSH host"
                hint="Loads the key into an isolated host ssh-agent without exposing the private key file"
                actionLabel="+ SSH host"
                onPress={() =>
                  updateRule(ruleIdx, (r) => ({
                    ...r,
                    ssh: [...(r.ssh ?? []), { host: "", user: "git", key: "~/.ssh/" } satisfies SshHostInput],
                  }))
                }
              />

              {/* Blind HTTP / GitHub auth */}
              <SettingsRow
                label="Blind HTTP / GitHub auth"
                hint="Host proxy injects headers only for matched hosts; tokens never enter the airial"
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
                label="Add GitHub PAT (blind)"
                hint="Enables gh CLI and git HTTPS with a placeholder GH_TOKEN while injecting the real PAT on the host"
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
                label="Add custom HTTP auth"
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

              {/* Exposed shared MCP servers */}
              <SettingsRow
                label="Exposed MCP servers"
                hint="Only checked servers from Settings → MCP Servers are injected into this airial (fail-closed by default)"
              />
              {visibleMcpNames.length === 0 ? (
                <View style={{ paddingHorizontal: 14, paddingBottom: 10 }}>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    No shared MCP servers configured yet. Add them under Settings → MCP Servers, then enable the ones this airial may access.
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
                          if (checked) {
                            next.add(serverName);
                          } else {
                            next.delete(serverName);
                          }
                          return { ...r, allowedMcpServers: [...next] };
                        })
                      }
                    />
                  );
                })
              )}

              {/* Provider auth binds */}
              <SettingsRow
                label="Provider auth binds"
                hint="Files/dirs remapped from host ~ to airial ~ (e.g. OAuth tokens)"
              />
              <View style={{ paddingHorizontal: 14, paddingBottom: 10, gap: 6 }}>
                <TextInput
                  multiline
                  value={authBinds
                    .map((b) => {
                      if (typeof b === "string") return b;
                      const dest = b.target ?? b.sandbox ?? b.host;
                      return `${b.host}${dest !== b.host ? ` -> ${dest}` : ""}${b.readOnly ? " (ro)" : ""}`;
                    })
                    .join("\n")}
                  onChangeText={(text) => {
                    const nextBinds: BindMountInput[] = text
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
                    updateRule(ruleIdx, (r) => ({ ...r, providerAuthBinds: nextBinds }));
                  }}
                  autoCapitalize="none"
                  autoCorrect={false}
                  placeholder="~/.gemini/antigravity-cli/antigravity-oauth-token"
                  style={{ ...inputStyle, minHeight: 54, textAlignVertical: "top" }}
                />
              </View>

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
                    providerAuthBinds: ["~/.gemini/antigravity-cli/antigravity-oauth-token"],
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
