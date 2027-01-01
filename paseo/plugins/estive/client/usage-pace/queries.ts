import type { PaseoApi } from "@getpaseo/client";
import { getPaseoClient, usePaseo, useRpc } from "@getpaseo/plugin/client";
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect } from "react";
import { listUsage, readReport, type UsageEntry, usageEntries, usageEntry } from "../../shared/usage-pace/usage.ts";
import { useUsageHosts } from "./hosts.ts";
import {
  acknowledgeDeferredRefresh,
  applyPushedReport,
  isHostRouteError,
  markUsageRefreshFailure,
  nextUsagePollDelayMs,
  replaceReport,
  resolveUsageRefresh,
  resolveUsageSetting,
  resolveUsageView,
  settleReports,
  type UsageRefresh,
  type UsageView,
} from "./model.ts";
import { useSurface } from "./surface.tsx";

const REPORTS_STALE_TIME_MS = 60_000;
const REPORTS_REFETCH_INTERVAL_MS = 5 * 60_000;
const FAILED_REPORTS_REFETCH_INTERVAL_MS = 60_000;
const NO_REPORTS: UsageEntry[] = [];

function reportsKey(serverId: string) {
  return ["usage-pace", serverId, "reports"] as const;
}

function settingKey(serverId: string) {
  return ["usage-pace", serverId, "setting"] as const;
}

/** Reads a peer host's reports directly over the app's Paseo 0.23+ SDK connection. */
async function listClientUsage(serverId: string, options: { forceRefresh?: boolean; reportIds?: string[] } = {}): Promise<UsageEntry[]> {
  const { reports } = await getPaseoClient(serverId).usage.list(options);
  return usageEntries.parse(reports);
}

function useTargetHost(serverId: string | null) {
  const { host: ownHost } = useSurface();
  const hosts = useUsageHosts();
  const target = serverId ? hosts.find((host) => host.serverId === serverId) : undefined;
  const isOwnHost = serverId === ownHost.id;
  const isConnected = serverId === null ? false : isOwnHost ? true : (target?.isConnected ?? false);
  const label = target?.label ?? (isOwnHost ? ownHost.label : (serverId ?? ownHost.label));
  return { isOwnHost, isConnected, label };
}

function resolveApi(serverId: string | null, ownHostId: string, ownPaseo: PaseoApi, isConnected: boolean): PaseoApi | null {
  if (!serverId) return null;
  if (serverId === ownHostId) return ownPaseo;
  if (!isConnected) return null;
  try {
    return getPaseoClient(serverId);
  } catch {
    return null;
  }
}

/** Whether the host checks usage at all: the daemon's `usage.enabled`, shared by every device. */
export function useUsageSetting(serverId: string | null) {
  const { host: ownHost } = useSurface();
  const ownPaseo = usePaseo();
  const { isConnected } = useTargetHost(serverId);
  const queryClient = useQueryClient();
  const api = resolveApi(serverId, ownHost.id, ownPaseo, isConnected);

  const query = useQuery({
    queryKey: settingKey(serverId ?? ""),
    queryFn: api ? async () => (await api.config.get()).config.usage?.enabled !== false : skipToken,
    enabled: serverId !== null && api !== null,
  });
  const mutation = useMutation({
    mutationFn: async (enabled: boolean) => {
      const currentApi = resolveApi(serverId, ownHost.id, ownPaseo, isConnected);
      if (!currentApi) throw new Error("Host connection is not ready");
      return (await currentApi.config.patch({ usage: { enabled } })).config.usage?.enabled !== false;
    },
    onSuccess: (enabled) => {
      if (serverId) queryClient.setQueryData(settingKey(serverId), enabled);
    },
  });
  const { mutate } = mutation;
  const turnOn = useCallback(() => mutate(true), [mutate]);
  const { enabled, ready } = resolveUsageSetting(query);
  return {
    enabled,
    ready,
    error: query.error ?? mutation.error,
    setEnabled: mutate,
    turnOn,
  };
}

/** Applies live Claude/Codex rate-limit usage pushes from the host without waiting for the next poll. */
function useLiveUsageReports(serverId: string | null, enabled: boolean): void {
  const { host: ownHost } = useSurface();
  const ownPaseo = usePaseo();
  const { isConnected } = useTargetHost(serverId);
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!serverId || !enabled || !isConnected) return;
    const api = resolveApi(serverId, ownHost.id, ownPaseo, isConnected);
    if (!api) return;
    let active = true;
    let observation: ReturnType<PaseoApi["observeEvents"]> | null = null;
    try {
      observation = api.observeEvents(["status.usage_report_changed"]);
      observation.subscribe({
        snapshot() {},
        update(message) {
          if (!active || message.type !== "status") return;
          const payload = message.payload;
          if (typeof payload !== "object" || payload === null) return;
          if (Reflect.get(payload, "status") !== "usage_report_changed") return;
          const parsed = usageEntry.safeParse(Reflect.get(payload, "report"));
          if (!parsed.success) return;
          const key = reportsKey(serverId);
          const state = queryClient.getQueryState<UsageEntry[]>(key);
          const next = applyPushedReport(state?.data, parsed.data);
          if (!next || next === state?.data) return;
          queryClient.setQueryData<UsageEntry[]>(key, next, { updatedAt: state?.dataUpdatedAt });
        },
      });
    } catch {
      return;
    }
    return () => {
      active = false;
      void observation?.release().catch(() => undefined);
    };
  }, [enabled, isConnected, ownHost.id, ownPaseo, queryClient, serverId]);
}

function pollDelay(query: { state: { data: UsageEntry[] | undefined; dataUpdatedAt: number; errorUpdatedAt: number } }): number {
  return nextUsagePollDelayMs({
    reports: query.state.data,
    updatedAt: Math.max(query.state.dataUpdatedAt, query.state.errorUpdatedAt),
    now: Date.now(),
    intervalMs: REPORTS_REFETCH_INTERVAL_MS,
    errorIntervalMs: FAILED_REPORTS_REFETCH_INTERVAL_MS,
  });
}

function useListHostReports() {
  const { host: ownHost } = useSurface();
  const list = useRpc(listUsage);
  const queryClient = useQueryClient();
  return useCallback(
    async (serverId: string, refresh: boolean): Promise<UsageEntry[]> => {
      const key = reportsKey(serverId);
      const attempted = queryClient.getQueryData<UsageEntry[]>(key) ?? [];
      const isOwnHost = serverId === ownHost.id;
      try {
        let entries: UsageEntry[];
        try {
          entries = (await list(isOwnHost ? { refresh } : { refresh, serverId })).entries;
        } catch (error) {
          if (isOwnHost || !isHostRouteError(error)) throw error;
          entries = await listClientUsage(serverId, { forceRefresh: refresh });
        }
        const normalized = refresh ? entries.map(acknowledgeDeferredRefresh) : entries;
        return settleReports(queryClient.getQueryData<UsageEntry[]>(key), normalized);
      } catch (error) {
        const { dataUpdatedAt } = queryClient.getQueryState(key) ?? {};
        queryClient.setQueryData<UsageEntry[]>(key, (current) => markUsageRefreshFailure(current, attempted), {
          updatedAt: dataUpdatedAt,
        });
        throw error;
      }
    },
    [list, ownHost.id, queryClient],
  );
}

function useReportsQuery({ serverId, enabled, poll }: { serverId: string | null; enabled: boolean; poll: boolean }) {
  const fetchReports = useListHostReports();
  return useQuery({
    queryKey: reportsKey(serverId ?? ""),
    queryFn: serverId ? () => fetchReports(serverId, false) : skipToken,
    enabled: serverId !== null && enabled,
    staleTime: REPORTS_STALE_TIME_MS,
    refetchInterval: poll ? pollDelay : false,
  });
}

/** The reports the sidebar summary shows, polled while it is mounted; settled once loaded or failed. */
export function useUsageHostReports({ serverId, shouldPoll = false }: { serverId: string | null; shouldPoll?: boolean }): {
  reports: UsageEntry[];
  settled: boolean;
} {
  const setting = useUsageSetting(serverId);
  const usageOn = setting.ready && setting.enabled;
  const query = useReportsQuery({ serverId, enabled: usageOn, poll: shouldPoll });
  useLiveUsageReports(serverId, usageOn);
  if (serverId === null || !setting.ready) {
    return { reports: NO_REPORTS, settled: serverId === null };
  }
  if (!setting.enabled) return { reports: NO_REPORTS, settled: true };
  return {
    reports: query.data ?? NO_REPORTS,
    settled: query.dataUpdatedAt > 0 || query.errorUpdatedAt > 0,
  };
}

/** The host's usage as the Usage modal shows it, with Refresh all. */
export function useHostUsage(serverId: string): { view: UsageView; refresh: () => void; isConnected: boolean } {
  const { isConnected, label: hostLabel } = useTargetHost(serverId);
  const setting = useUsageSetting(serverId);
  const usageOn = isConnected && setting.ready && setting.enabled;
  const query = useReportsQuery({ serverId, enabled: usageOn, poll: false });
  useLiveUsageReports(serverId, usageOn);
  const fetchReports = useListHostReports();
  const queryClient = useQueryClient();
  const refreshAll = useMutation({
    mutationFn: (hostId: string) => fetchReports(hostId, true),
    onSuccess: (entries, hostId) => queryClient.setQueryData(reportsKey(hostId), entries),
  });
  const { mutate, variables } = refreshAll;
  const refresh = useCallback(() => mutate(serverId), [mutate, serverId]);
  const view = resolveUsageView({
    hostLabel,
    isConnected,
    enabled: setting.ready ? setting.enabled : undefined,
    query: { data: query.data, error: query.error, isFetching: query.isFetching },
    refreshState: variables === serverId ? resolveUsageRefresh(refreshAll) : "idle",
  });
  return { view, refresh, isConnected };
}

/** Refreshes one report. The result replaces its card in place. */
export function useReportRefresh(serverId: string, entry: UsageEntry): { refresh: () => void; refreshState: UsageRefresh } {
  const { host: ownHost } = useSurface();
  const read = useRpc(readReport);
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: async (attempted: UsageEntry) => {
      const rpcInput = serverId === ownHost.id ? { id: attempted.id } : { id: attempted.id, serverId };
      try {
        return (await read(rpcInput)).entry;
      } catch (error) {
        if (serverId !== ownHost.id && isHostRouteError(error)) {
          const refreshed = await listClientUsage(serverId, { forceRefresh: true, reportIds: [attempted.id] });
          return refreshed.find((item) => item.id === attempted.id) ?? null;
        }
        throw error;
      }
    },
    onSuccess: (refreshed, attempted) => {
      const key = reportsKey(serverId);
      if (!refreshed && serverId !== ownHost.id) {
        // A peer's CLI and SDK paths name reports differently, so a miss there may only mean the
        // card came from the other path: re-read the list rather than drop the card.
        void queryClient.invalidateQueries({ queryKey: key });
        return;
      }
      const next = refreshed ? acknowledgeDeferredRefresh(refreshed) : null;
      queryClient.setQueryData<UsageEntry[]>(key, (reports) => (reports ? replaceReport(reports, attempted.id, next) : reports));
    },
    onError: (_error, attempted) => {
      const key = reportsKey(serverId);
      const { dataUpdatedAt } = queryClient.getQueryState(key) ?? {};
      queryClient.setQueryData<UsageEntry[]>(key, (current) => markUsageRefreshFailure(current, [attempted]), {
        updatedAt: dataUpdatedAt,
      });
    },
  });
  const { mutate } = mutation;
  const refresh = useCallback(() => mutate(entry), [entry, mutate]);
  return { refresh, refreshState: resolveUsageRefresh(mutation) };
}
