import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { type listUsage, type readReport, type UsageEntry, usageEntries, usageEntry } from "../../shared/usage-pace/usage.ts";
import { CliError, cliHostArgs, inspectArgs, parseCliError, remoteCliError } from "./host-target.ts";

const run = promisify(execFile);

export const ANTIGRAVITY_REFRESH_TTL_MS = 15 * 60_000;
export const USAGE_LIST_CACHE_TTL_MS = 30_000;

const inFlightInspect = new Map<string, Promise<UsageEntry>>();
const antigravityCooldown = new Map<string, number>();
const listCache = new Map<string, { entries: UsageEntry[]; expiresAt: number }>();
const inFlightList = new Map<string, Promise<UsageEntry[]>>();

/**
 * How long one RPC may spend in the CLI. Paseo gives a plugin RPC 30 s; stopping before that lets
 * a slow peer surface as a routing error the app can fall back from, not an RPC timeout.
 */
const RPC_BUDGET_MS = 25_000;
/** Too little time left for an automatic Antigravity refresh to finish. */
const MIN_REFRESH_MS = 3_000;

export function clearUsageCaches(): void {
  listCache.clear();
  inFlightList.clear();
}

/**
 * Antigravity registers as `refresh: "manual"` in Paseo, so it never auto-updates on its own.
 * Refresh it at most once per 15 minutes (matching Claude's cache TTL), skipping disabled reports,
 * active rate-limit backoffs, and recent failures.
 */
export function shouldAutoRefreshAntigravity(
  entry: Pick<UsageEntry, "sourceId" | "refresh" | "defaultEnabled" | "fetchedAt" | "report" | "refreshDeferred">,
  now: number,
  cooldownUntil = 0,
): boolean {
  if (entry.sourceId !== "antigravity" || entry.refresh !== "manual") return false;
  if (entry.defaultEnabled === false) return false;
  if (cooldownUntil > now) return false;
  if (entry.report.status === "error" && entry.report.retryAt && Date.parse(entry.report.retryAt) > now) return false;
  if (entry.refreshDeferred && Date.parse(entry.refreshDeferred.retryAt) > now) return false;
  if (entry.report.status === "not_fetched") return true;
  const fetchedAt = Date.parse(entry.fetchedAt);
  if (!Number.isFinite(fetchedAt)) return true;
  return now - fetchedAt >= ANTIGRAVITY_REFRESH_TTL_MS;
}

async function fetchLocalUsageViaSdk(
  api: PluginHandlerContext["paseo"],
  options: { forceRefresh?: boolean; reportIds?: string[]; timeoutMs?: number },
): Promise<UsageEntry[]> {
  const res = await api.usage.list(options);
  return usageEntries.parse(res.reports);
}

export async function listReports(
  { refresh, serverId }: RpcInput<typeof listUsage>,
  { paseo: api }: PluginHandlerContext,
): Promise<RpcOutput<typeof listUsage>> {
  const deadline = Date.now() + RPC_BUDGET_MS;
  const hostArgs = await hostCliArgs(serverId, api);
  const hostKey = serverId ?? "local";
  const isLocal = hostArgs.length === 0;

  if (refresh) {
    clearHostCooldowns(hostKey);
    listCache.delete(hostKey);
  } else {
    const cached = listCache.get(hostKey);
    if (cached && cached.expiresAt > Date.now()) {
      return { entries: cached.entries };
    }
    const inflight = inFlightList.get(hostKey);
    if (inflight) {
      return { entries: await inflight };
    }
  }

  const runFetch = async (): Promise<UsageEntry[]> => {
    let entries: UsageEntry[];
    if (isLocal) {
      entries = await fetchLocalUsageViaSdk(api, { forceRefresh: refresh, timeoutMs: Math.max(1_000, deadline - Date.now()) });
    } else {
      let stdout: string;
      try {
        stdout = await paseo([...hostArgs, "usage", "--json", ...(refresh ? ["--refresh"] : [])], deadline - Date.now());
      } catch (error) {
        throw remoteCliError(error, hostArgs);
      }
      entries = usageEntries.parse(JSON.parse(stdout));
    }

    if (!refresh) {
      const remaining = deadline - Date.now();
      if (remaining >= MIN_REFRESH_MS) {
        entries = await refreshStaleAntigravity(api, entries, hostArgs, hostKey, remaining);
      }
    }

    listCache.set(hostKey, { entries, expiresAt: Date.now() + USAGE_LIST_CACHE_TTL_MS });
    return entries;
  };

  if (refresh) {
    return { entries: await runFetch() };
  }

  const pending = runFetch().finally(() => {
    inFlightList.delete(hostKey);
  });
  inFlightList.set(hostKey, pending);
  return { entries: await pending };
}

export async function refreshReport(
  { id, serverId }: RpcInput<typeof readReport>,
  { paseo: api }: PluginHandlerContext,
): Promise<RpcOutput<typeof readReport>> {
  const hostArgs = await hostCliArgs(serverId, api);
  const hostKey = serverId ?? "local";
  const key = `${hostKey}:${id}`;
  antigravityCooldown.delete(key);
  listCache.delete(hostKey);
  try {
    return { entry: await deduplicatedInspect(api, key, hostArgs, id, RPC_BUDGET_MS) };
  } catch (error) {
    if (error instanceof CliError && error.code === "REPORT_NOT_FOUND") return { entry: null };
    throw remoteCliError(error, hostArgs);
  }
}

async function refreshStaleAntigravity(
  api: PluginHandlerContext["paseo"],
  entries: UsageEntry[],
  hostArgs: string[],
  hostKey: string,
  timeoutMs: number,
): Promise<UsageEntry[]> {
  const now = Date.now();
  return Promise.all(
    entries.map(async (entry) => {
      const key = `${hostKey}:${entry.id}`;
      if (!shouldAutoRefreshAntigravity(entry, now, antigravityCooldown.get(key) ?? 0)) return entry;
      const updated = await deduplicatedInspect(api, key, hostArgs, entry.id, timeoutMs).catch(() => null);
      return updated ?? entry;
    }),
  );
}

/**
 * Refreshes one report, joining a refresh of the same report already in flight (an automatic
 * Antigravity refresh and a manual card refresh share one call). Records the Antigravity
 * backoff and rejects on failure.
 */
function deduplicatedInspect(
  api: PluginHandlerContext["paseo"],
  key: string,
  hostArgs: string[],
  id: string,
  timeoutMs: number,
): Promise<UsageEntry> {
  const existing = inFlightInspect.get(key);
  if (existing) return existing;
  const isLocal = hostArgs.length === 0;
  const pending = (async () => {
    try {
      let updated: UsageEntry;
      if (isLocal) {
        const reports = await fetchLocalUsageViaSdk(api, { forceRefresh: true, reportIds: [id], timeoutMs: Math.max(1_000, timeoutMs) });
        const match = reports.find((entry) => entry.id === id);
        if (!match) throw new CliError(`Unknown usage report: ${id}`, "REPORT_NOT_FOUND");
        updated = match;
      } else {
        const stdout = await paseo(inspectArgs(hostArgs, id), timeoutMs);
        updated = usageEntry.parse(JSON.parse(stdout));
      }

      if (updated.report.status === "available") {
        antigravityCooldown.delete(key);
      } else {
        const retryAt = updated.report.status === "error" && updated.report.retryAt ? Date.parse(updated.report.retryAt) : Number.NaN;
        const floor = Date.now() + ANTIGRAVITY_REFRESH_TTL_MS;
        antigravityCooldown.set(key, Number.isFinite(retryAt) ? Math.max(floor, retryAt) : floor);
      }
      return updated;
    } catch (error) {
      antigravityCooldown.set(key, Date.now() + ANTIGRAVITY_REFRESH_TTL_MS);
      throw error;
    } finally {
      inFlightInspect.delete(key);
    }
  })();
  inFlightInspect.set(key, pending);
  return pending;
}

function clearHostCooldowns(hostKey: string): void {
  const prefix = `${hostKey}:`;
  for (const key of antigravityCooldown.keys()) {
    if (key.startsWith(prefix)) antigravityCooldown.delete(key);
  }
}

async function hostCliArgs(serverId: string | undefined, api: PluginHandlerContext["paseo"]): Promise<string[]> {
  if (!serverId) return [];
  return cliHostArgs(await api.hosts.list(), serverId);
}

async function paseo(args: string[], timeoutMs: number): Promise<string> {
  const cli = process.env.PASEO_CLI ?? "paseo";
  try {
    const { stdout } = await run(cli, args, { timeout: Math.max(1_000, timeoutMs), maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    // `--json` errors go to stderr with a non-zero exit; older CLIs printed them on stdout.
    const output = (stream: "stdout" | "stderr") => (error instanceof Error && stream in error ? Reflect.get(error, stream) : null);
    const reported = parseCliError(output("stderr")) ?? parseCliError(output("stdout"));
    if (reported) throw new CliError(reported.message, reported.code);
    throw error;
  }
}
