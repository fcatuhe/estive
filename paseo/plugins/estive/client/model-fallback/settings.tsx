import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import { SettingsAction } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import {
  fallbackClearExhaustedRpc,
  fallbackSettings,
  fallbackSettingsSchema,
  fallbackStatusRpc,
} from "../../shared/model-fallback/settings.ts";
import { JsonSettingsScreen } from "../json-settings.tsx";

export function FallbackSettingsScreen(surface: PluginSurfaceProps) {
  const settings = useSettings(fallbackSettings);
  const fetchStatus = useRpc(fallbackStatusRpc);
  const clearExhaustedRpc = useRpc(fallbackClearExhaustedRpc);

  const statusQuery = useQuery({
    queryKey: ["estive", "model-fallback", "status"],
    queryFn: () => fetchStatus({}),
  });

  const clearExhausted = useMutation({
    mutationFn: () => clearExhaustedRpc({}),
    onSuccess: () => void statusQuery.refetch(),
  });

  const status = statusQuery.data;
  const { theme } = surface;

  return (
    <JsonSettingsScreen
      surface={surface}
      settings={settings}
      schema={fallbackSettingsSchema}
      statusSectionTitle="Fallback activity"
      jsonHint='Enable or disable the feature under Settings → Estive. Chain entries accept either "<provider>/<model>" strings or { provider, model, modeId, thinkingOptionId } objects.'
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
          <>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
              Active rules: {status.activeRuleCount} · Exhausted targets: {status.exhaustedTargets.length} · Recent switches:{" "}
              {status.recentSwitches.length}
            </Text>
            {status.exhaustedTargets.length > 0 ? (
              <View style={{ marginTop: 4, gap: 2 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                  Exhausted targets (preempted on create)
                </Text>
                {status.exhaustedTargets.map((item) => (
                  <Text key={item.target} style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    {item.target} (until {item.expiresAt})
                  </Text>
                ))}
              </View>
            ) : null}
            {status.recentSwitches.length > 0 ? (
              <View style={{ marginTop: 4, gap: 2 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>Recent switches</Text>
                {status.recentSwitches.slice(0, 6).map((sw, idx) => (
                  <Text key={`${sw.timestamp}-${sw.agentId}-${idx}`} style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    [{sw.kind}] {sw.from} → {sw.to} ({sw.ruleId})
                  </Text>
                ))}
              </View>
            ) : null}
          </>
        )
      }
    />
  );
}
