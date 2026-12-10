import { type PluginChatFooterItemProps, useAgent, useSubscription } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { Platform, Text, View } from "react-native";
import { formatDuration, formatLiveStatus, formatTimelineDetails } from "../../shared/token-rate/format.ts";
import { type TurnRate, tokenRateSubscription } from "../../shared/token-rate/rate.ts";
import { clearInlineLiveStatus, syncInlineLiveStatus } from "./web.ts";

const PREFILL_TICK_MS = 500;
const useIsomorphicLayoutEffect = Platform.OS === "web" ? useLayoutEffect : useEffect;

/** The turn's tool time now: the server's figure, plus the time since it arrived while a tool still runs. */
export function liveToolMs(rate: Pick<TurnRate, "toolWaitMs" | "tooling">, receivedAt: number, now: number): number {
  return rate.toolWaitMs + (rate.tooling ? Math.max(0, now - receivedAt) : 0);
}

function quantizePrefillMs(elapsedMs: number): number {
  return Math.floor(Math.max(0, elapsedMs) / PREFILL_TICK_MS) * PREFILL_TICK_MS;
}

export function TokenRateChatFooter({ agentId, theme }: PluginChatFooterItemProps) {
  const agentStatus = useAgent(agentId, (agent) => agent.status);
  const [rate, setRate] = useState<TurnRate | null>(null);
  const [receivedAt, setReceivedAt] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  const [localStartAt, setLocalStartAt] = useState<number | null>(null);
  const [completedDuringRun, setCompletedDuringRun] = useState(false);

  const receive = useCallback((next: TurnRate) => {
    setRate(next);
    setReceivedAt(Date.now());
  }, []);
  useSubscription(tokenRateSubscription, { agentId }, receive);

  useEffect(() => {
    setRate(null);
    setLocalStartAt(null);
    setCompletedDuringRun(false);
  }, [agentId]);

  const serverRunning = rate?.phase === "running";
  const serverEnded = rate !== null && rate.phase !== "idle" && rate.phase !== "running";

  useEffect(() => {
    if (agentStatus === "running") {
      setLocalStartAt((prev) => prev ?? Date.now());
      if (serverRunning) setCompletedDuringRun(false);
    } else if (!serverRunning) {
      setLocalStartAt(null);
      setCompletedDuringRun(false);
    }
  }, [agentStatus, serverRunning]);

  useEffect(() => {
    if (agentStatus === "running" && serverEnded && localStartAt !== null && rate.startedAt !== null && rate.startedAt >= localStartAt - 2_000) {
      setCompletedDuringRun(true);
    }
  }, [agentStatus, serverEnded, localStartAt, rate?.startedAt]);

  const awaitingServer = agentStatus === "running" && !serverRunning && !completedDuringRun;
  const waitingForFirstToken = awaitingServer || (serverRunning && rate.ttftMs === null);
  const ticking = agentStatus === "running" && (waitingForFirstToken || (serverRunning && rate.tooling));

  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), PREFILL_TICK_MS);
    return () => clearInterval(timer);
  }, [ticking]);

  const anchorId = `token-rate-anchor-${agentId}`;
  const effectiveStart =
    serverRunning && rate.startedAt !== null && localStartAt !== null
      ? Math.min(rate.startedAt, localStartAt)
      : (serverRunning ? rate.startedAt : null) ?? localStartAt;

  let liveText: string | null = null;
  // The server can lag an idle agent by a stray event; trust Paseo's own status for what shows.
  if (serverRunning && rate && agentStatus === "running") {
    const quantizedNow = effectiveStart !== null ? effectiveStart + quantizePrefillMs(now - effectiveStart) : now;
    const toolWaitMs = rate.tooling ? quantizePrefillMs(liveToolMs(rate, receivedAt, now)) : rate.toolWaitMs;
    liveText = formatLiveStatus({ ...rate, startedAt: effectiveStart, toolWaitMs }, quantizedNow);
  } else if (awaitingServer && effectiveStart !== null) {
    liveText = `TTFT ${formatDuration(quantizePrefillMs(now - effectiveStart))}`;
  }

  const tooltip = serverRunning && rate ? formatTimelineDetails(rate) : "";

  useIsomorphicLayoutEffect(() => {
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
