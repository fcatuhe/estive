import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useEffect, useId } from "react";
import { Platform, Text, View } from "react-native";
import { formatTimelineDetails, formatTimelineSummary } from "../../shared/token-rate/format.ts";
import type { TimelineRow } from "../../shared/token-rate/rate.ts";
import { clearInlineCompletedStatus, syncInlineCompletedStatus } from "./web.ts";

export function TokenRateTimelineRow({ item, theme }: PluginTimelineItemProps<TimelineRow>) {
  const rawId = useId();
  const anchorId = `token-rate-done-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const summary = formatTimelineSummary(item.data);
  const details = formatTimelineDetails(item.data);

  useEffect(() => {
    if (Platform.OS !== "web" || !summary) return;
    syncInlineCompletedStatus(anchorId, summary, details);
  }, [anchorId, summary, details]);

  useEffect(() => {
    if (Platform.OS !== "web") return;
    return () => {
      clearInlineCompletedStatus(anchorId);
    };
  }, [anchorId]);

  if (!summary) return null;

  if (Platform.OS === "web") {
    return <View nativeID={anchorId} style={{ height: 0, overflow: "hidden" }} />;
  }

  return (
    <View style={{ paddingVertical: 2 }}>
      <Text
        accessibilityLabel={`Token rate: ${summary}`}
        style={{
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          fontVariant: ["tabular-nums"],
        }}
      >
        {summary}
      </Text>
    </View>
  );
}
