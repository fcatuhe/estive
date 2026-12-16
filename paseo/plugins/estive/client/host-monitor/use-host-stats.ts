import { useQuery } from "@tanstack/react-query";
import { useMemo, useSyncExternalStore } from "react";
import { HISTORY_LENGTH, type HostStats, SAMPLE_INTERVAL_MS } from "../../shared/host-monitor/stats.ts";
import { parseActiveServerId } from "../sidebar-shortcuts/registry.ts";
import { getSharedHostMonitorRegistry, type HostMonitorPeer, resolveMonitorPeer } from "./registry.ts";
import { readWebPathname, subscribeWebPathname } from "./web.ts";

export interface HostMonitorSnapshot {
  stats: HostStats | null;
  rttMs: number;
  measuredAt: number;
  rttHistory: readonly number[];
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
  const pathname = useSyncExternalStore(subscribeWebPathname, readWebPathname, () => null);

  const activeServerId = useMemo(() => (pathname ? parseActiveServerId(pathname) : null), [pathname]);
  const activePeer: HostMonitorPeer | null = useMemo(() => resolveMonitorPeer(peers, activeServerId), [peers, activeServerId]);

  const query = useQuery<HostMonitorSnapshot>({
    queryKey: ["estive", "host-monitor", activePeer?.serverId ?? "none"],
    enabled: activePeer !== null,
    queryFn: async () => {
      if (!activePeer) return { stats: null, rttMs: 0, measuredAt: Date.now(), rttHistory: [] };
      const started = typeof performance !== "undefined" ? performance.now() : Date.now();
      const stats = await activePeer.fetchStats();
      const ended = typeof performance !== "undefined" ? performance.now() : Date.now();
      const rttMs = Math.max(0, ended - started);
      const measuredAt = Date.now();
      const rttHistory = stats ? recordRtt(activePeer.serverId, rttMs) : [];
      return { stats, rttMs, measuredAt, rttHistory };
    },
    refetchInterval: SAMPLE_INTERVAL_MS,
    retry: false,
  });

  return {
    ...query,
    hasPeer: activePeer !== null,
  };
}
