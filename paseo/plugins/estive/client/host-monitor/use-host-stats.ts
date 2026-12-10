import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { HISTORY_LENGTH, type HostStats, hostMonitorStatsRpc, SAMPLE_INTERVAL_MS } from "../../shared/host-monitor/stats.ts";

export interface HostMonitorSnapshot {
  stats: HostStats | null;
  rttMs: number;
  measuredAt: number;
  rttHistory: readonly number[];
}

// Keyed by hostname (or fallback slot) so sidebar and popover share RTT history across mounts.
const rttHistoryByHost = new Map<string, number[]>();

function recordRtt(hostKey: string, rttMs: number): number[] {
  const existing = rttHistoryByHost.get(hostKey) ?? [];
  const next = [...existing, rttMs];
  if (next.length > HISTORY_LENGTH) next.splice(0, next.length - HISTORY_LENGTH);
  rttHistoryByHost.set(hostKey, next);
  return next;
}

export function useHostMonitorStats() {
  const getStats = useRpc(hostMonitorStatsRpc);
  return useQuery<HostMonitorSnapshot>({
    queryKey: ["estive", "host-monitor"],
    queryFn: async () => {
      const started = typeof performance !== "undefined" ? performance.now() : Date.now();
      const stats = await getStats({});
      const ended = typeof performance !== "undefined" ? performance.now() : Date.now();
      const rttMs = Math.max(0, ended - started);
      const measuredAt = Date.now();
      const rttHistory = stats ? recordRtt(stats.hostname, rttMs) : [];
      return { stats, rttMs, measuredAt, rttHistory };
    },
    refetchInterval: SAMPLE_INTERVAL_MS,
    retry: false,
  });
}
