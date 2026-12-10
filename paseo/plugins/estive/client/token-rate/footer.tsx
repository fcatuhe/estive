import { type PluginChatFooterItemProps, useAgent, useSubscription } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { Platform, Text, View } from "react-native";
import {
  displayToolMs,
  formatDuration,
  formatLiveStatus,
  formatTimelineDetails,
  LIVE_STEP_MS,
  quantizeLiveMs,
} from "../../shared/token-rate/format.ts";
import { type TurnRate, tokenRateSubscription } from "../../shared/token-rate/rate.ts";
import { clearInlineLiveStatus, syncInlineLiveStatus } from "./web.ts";

const useIsomorphicLayoutEffect = Platform.OS === "web" ? useLayoutEffect : useEffect;

type RateState = {
  rate: TurnRate | null;
  receivedAt: number;
  toolFloorMs: number;
};

const EMPTY_RATE_STATE: RateState = { rate: null, receivedAt: 0, toolFloorMs: 0 };

export function TokenRateChatFooter({ agentId, theme }: PluginChatFooterItemProps) {
  const agentStatus = useAgent(agentId, (agent) => agent.status);
  const [{ rate, receivedAt, toolFloorMs }, setRateState] = useState<RateState>(EMPTY_RATE_STATE);
  const [now, setNow] = useState(() => Date.now());
  const [localStartAt, setLocalStartAt] = useState<number | null>(null);
  const [completedDuringRun, setCompletedDuringRun] = useState(false);

  const receive = useCallback((next: TurnRate) => {
    const receivedAtNow = Date.now();
    setRateState((prev) => {
      const sameTurn = prev.rate?.turnId === next.turnId;
      let nextFloor = sameTurn ? prev.toolFloorMs : 0;
      if (next.phase !== "running") {
        nextFloor = 0;
      } else if (!next.tooling || !sameTurn) {
        nextFloor = next.toolWaitMs;
      }
      return { rate: next, receivedAt: receivedAtNow, toolFloorMs: nextFloor };
    });
  }, []);
  useSubscription(tokenRateSubscription, { agentId }, receive);

  useEffect(() => {
    setRateState(EMPTY_RATE_STATE);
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
    const timer = setInterval(() => setNow(Date.now()), LIVE_STEP_MS);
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
    const quantizedNow = effectiveStart !== null ? effectiveStart + quantizeLiveMs(now - effectiveStart) : now;
    const toolWaitMs = displayToolMs(rate, receivedAt, now, toolFloorMs);
    liveText = formatLiveStatus({ ...rate, startedAt: effectiveStart, toolWaitMs }, quantizedNow);
  } else if (awaitingServer && effectiveStart !== null) {
    liveText = `TTFT ${formatDuration(quantizeLiveMs(now - effectiveStart))}`;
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
