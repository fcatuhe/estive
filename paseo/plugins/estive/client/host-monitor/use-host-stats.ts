import { useHosts, useRpc, useSettings } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import {
  HISTORY_LENGTH,
  type HostStats,
  hostMonitorPreferences,
  hostMonitorStatsRpc,
  SAMPLE_INTERVAL_MS,
} from "../../shared/host-monitor/stats.ts";
import { getSharedHostMonitorRegistry, type HostMonitorPeer, resolveMonitorPeer } from "./registry.ts";

export interface HostMonitorSnapshot {
  stats: HostStats | null;
  rttMs: number;
  measuredAt: number;
  rttHistory: readonly number[];
}

export interface HostMonitorPeerOption {
  serverId: string;
  label: string;
}

const rttHistoryByHost = new Map<string, number[]>();

function recordRtt(hostKey: string, rttMs: number): number[] {
  const existing = rttHistoryByHost.get(hostKey) ?? [];
  const next = [...existing, rttMs];
  if (next.length > HISTORY_LENGTH) next.splice(0, next.length - HISTORY_LENGTH);
  rttHistoryByHost.set(hostKey, next);
  return next;
}

export function useHostMonitorStats() {
  const registry = getSharedHostMonitorRegistry();
  const peers = useSyncExternalStore(registry.subscribe, registry.snapshot, registry.snapshot);
  const appHosts = useHosts();
  const preferences = useSettings(hostMonitorPreferences);
  const ownGetStats = useRpc(hostMonitorStatsRpc);

  const pickedServerId = preferences.status === "ready" ? preferences.values.serverId : null;
  const activePeer: HostMonitorPeer | null = useMemo(() => resolveMonitorPeer(peers, pickedServerId), [peers, pickedServerId]);

  const peerOptions: readonly HostMonitorPeerOption[] = useMemo(() => {
    const labelById = new Map(appHosts.map((host) => [host.serverId, host.label]));
    return peers.map((peer) => ({
      serverId: peer.serverId,
      label: labelById.get(peer.serverId) ?? peer.label,
    }));
  }, [appHosts, peers]);

  const selectServerId = useCallback(
    (serverId: string) => {
      if (preferences.status !== "ready") return;
      void preferences.save({ ...preferences.values, serverId }, preferences.revision);
    },
    [preferences],
  );

  const query = useQuery<HostMonitorSnapshot>({
    queryKey: ["estive", "host-monitor", activePeer?.serverId ?? "own"],
    queryFn: async () => {
      const started = typeof performance !== "undefined" ? performance.now() : Date.now();
      const stats = await (activePeer ? activePeer.fetchStats() : ownGetStats({}));
      const ended = typeof performance !== "undefined" ? performance.now() : Date.now();
      const rttMs = Math.max(0, ended - started);
      const measuredAt = Date.now();
      if (activePeer && stats?.role) {
        registry.setRole(activePeer.serverId, stats.role);
      }
      const historyKey = activePeer?.serverId ?? stats?.hostname ?? "own";
      const rttHistory = stats ? recordRtt(historyKey, rttMs) : [];
      return { stats, rttMs, measuredAt, rttHistory };
    },
    refetchInterval: SAMPLE_INTERVAL_MS,
    retry: false,
  });

  return {
    ...query,
    peers: peerOptions,
    activeServerId: activePeer?.serverId ?? null,
    selectServerId,
  };
}
