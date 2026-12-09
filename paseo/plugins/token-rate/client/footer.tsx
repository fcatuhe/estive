import { type PluginChatFooterItemProps, useAgent, useSubscription } from "@getpaseo/plugin/client";
import { useEffect, useRef, useState } from "react";
import { Platform, Text, View } from "react-native";
import { formatDuration, formatLiveStatus, formatTimelineDetails } from "../shared/format.ts";
import { type TurnRate, tokenRateSubscription } from "../shared/rate.ts";
import { clearInlineLiveStatus, syncInlineLiveStatus } from "./web.ts";

const PREFILL_TICK_MS = 500;

function quantizePrefillMs(elapsedMs: number): number {
  return Math.floor(Math.max(0, elapsedMs) / PREFILL_TICK_MS) * PREFILL_TICK_MS;
}

export function TokenRateChatFooter({ agentId, theme }: PluginChatFooterItemProps) {
  const agentStatus = useAgent(agentId, (agent) => agent.status);
  const [rate, setRate] = useState<TurnRate | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const localStartRef = useRef<number | null>(null);
  const sawServerRunningRef = useRef(false);

  useSubscription(tokenRateSubscription, { agentId }, setRate);

  const serverRunning = rate?.phase === "running";
  if (agentStatus === "running") {
    if (localStartRef.current === null) localStartRef.current = Date.now();
    if (serverRunning) sawServerRunningRef.current = true;
  } else if (!serverRunning) {
    localStartRef.current = null;
    sawServerRunningRef.current = false;
  }

  const awaitingServer = agentStatus === "running" && !serverRunning && !sawServerRunningRef.current;
  const waitingForFirstToken = awaitingServer || (serverRunning && rate.ttftMs === null);

  useEffect(() => {
    if (!waitingForFirstToken) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), PREFILL_TICK_MS);
    return () => clearInterval(timer);
  }, [waitingForFirstToken]);

  const anchorId = `token-rate-anchor-${agentId}`;
  const effectiveStart =
    serverRunning && rate.startedAt !== null && localStartRef.current !== null
      ? Math.min(rate.startedAt, localStartRef.current)
      : (serverRunning ? rate.startedAt : null) ?? localStartRef.current;

  let liveText: string | null = null;
  if (serverRunning && rate) {
    const quantizedNow = effectiveStart !== null ? effectiveStart + quantizePrefillMs(now - effectiveStart) : now;
    liveText = formatLiveStatus({ ...rate, startedAt: effectiveStart }, quantizedNow);
  } else if (awaitingServer && effectiveStart !== null) {
    liveText = `TTFT ${formatDuration(quantizePrefillMs(now - effectiveStart))}`;
  }

  const tooltip = serverRunning && rate ? formatTimelineDetails(rate) : "";

  useEffect(() => {
    if (Platform.OS !== "web") return;
    syncInlineLiveStatus(anchorId, liveText, tooltip);
  }, [anchorId, liveText, tooltip]);

  useEffect(() => {
    if (Platform.OS !== "web") return;
    return () => {
      clearInlineLiveStatus(anchorId);
    };
  }, [anchorId]);

  if (Platform.OS === "web") {
    return <View nativeID={anchorId} style={{ height: 0, overflow: "hidden" }} />;
  }

  if (!liveText) return null;

  return (
    <View style={{ paddingHorizontal: 8, paddingTop: 4 }}>
      <Text
        accessibilityLabel={`Token rate: ${liveText}`}
        style={{
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          fontVariant: ["tabular-nums"],
        }}
      >
        {liveText}
      </Text>
    </View>
  );
}
