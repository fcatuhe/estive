import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { type listUsage, type readReport, type UsageEntry, usageEntries, usageEntry } from "../shared/usage.ts";

const run = promisify(execFile);

export const ANTIGRAVITY_REFRESH_TTL_MS = 15 * 60_000;

const inFlightAntigravity = new Map<string, Promise<UsageEntry | null>>();
const antigravityCooldown = new Map<string, number>();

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

// INFO: fc 30oct26 the plugin SDK only exposes the legacy provider usage list, so we read the current reports through the documented `paseo usage --json` CLI
export async function listReports(
  { refresh, serverId }: RpcInput<typeof listUsage>,
  { paseo: api }: PluginHandlerContext,
): Promise<RpcOutput<typeof listUsage>> {
  const hostArgs = await hostCliArgs(serverId, api);
  const hostKey = serverId ?? "local";
  if (refresh) clearHostCooldowns(hostKey);
  const stdout = await paseo([...hostArgs, "usage", "--json", ...(refresh ? ["--refresh"] : [])]);
  const entries = usageEntries.parse(JSON.parse(stdout));
  if (refresh) return { entries };
  const refreshed = await refreshStaleAntigravity(entries, hostArgs, hostKey);
  return { entries: refreshed };
}

export async function refreshReport(
  { id, serverId }: RpcInput<typeof readReport>,
  { paseo: api }: PluginHandlerContext,
): Promise<RpcOutput<typeof readReport>> {
  const hostArgs = await hostCliArgs(serverId, api);
  const hostKey = serverId ?? "local";
  antigravityCooldown.delete(`${hostKey}:${id}`);
  try {
    const stdout = await paseo([...hostArgs, "usage", "inspect", id, "--refresh", "--json"]);
    return { entry: usageEntry.parse(JSON.parse(stdout)) };
  } catch (error) {
    if (error instanceof CliError && error.code === "REPORT_NOT_FOUND") return { entry: null };
    throw error;
  }
}

async function refreshStaleAntigravity(entries: UsageEntry[], hostArgs: string[], hostKey: string): Promise<UsageEntry[]> {
  const now = Date.now();
  return Promise.all(
    entries.map(async (entry) => {
      const key = `${hostKey}:${entry.id}`;
      if (!shouldAutoRefreshAntigravity(entry, now, antigravityCooldown.get(key) ?? 0)) return entry;
      const updated = await deduplicatedInspect(key, hostArgs, entry.id);
      return updated ?? entry;
    }),
  );
}

function deduplicatedInspect(key: string, hostArgs: string[], id: string): Promise<UsageEntry | null> {
  const existing = inFlightAntigravity.get(key);
  if (existing) return existing;
  const pending = (async () => {
    try {
      const stdout = await paseo([...hostArgs, "usage", "inspect", id, "--refresh", "--json"]);
      const updated = usageEntry.parse(JSON.parse(stdout));
      if (updated.report.status === "available") {
        antigravityCooldown.delete(key);
      } else {
        const retryAt = updated.report.status === "error" && updated.report.retryAt ? Date.parse(updated.report.retryAt) : Number.NaN;
        const floor = Date.now() + ANTIGRAVITY_REFRESH_TTL_MS;
        antigravityCooldown.set(key, Number.isFinite(retryAt) ? Math.max(floor, retryAt) : floor);
      }
      return updated;
    } catch {
      antigravityCooldown.set(key, Date.now() + ANTIGRAVITY_REFRESH_TTL_MS);
      return null;
    } finally {
      inFlightAntigravity.delete(key);
    }
  })();
  inFlightAntigravity.set(key, pending);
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
  const directory = await api.hosts.list();
  if (directory.self.serverId === serverId) return [];
  const remote = directory.hosts.find((host) => host.serverId === serverId);
  if (!remote) throw new CliError("HOST_NOT_LINKED: Host is not linked to this daemon.", "HOST_NOT_LINKED");
  if (remote.status !== "online" || !remote.targetDescription) {
    throw new CliError(`Host ${remote.label ?? serverId} is offline.`, "HOST_OFFLINE");
  }
  return ["--host", remote.targetDescription];
}

class CliError extends Error {
  readonly code: string | undefined;

  constructor(message: string, code: string | undefined) {
    super(message);
    this.code = code;
  }
}

async function paseo(args: string[]): Promise<string> {
  const cli = process.env.PASEO_CLI ?? "paseo";
  try {
    const { stdout } = await run(cli, args, { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    const reported = cliError(error);
    if (reported) throw new CliError(reported.message, reported.code);
    throw error;
  }
}

function cliError(error: unknown): { message: string; code?: string } | null {
  const stdout = error instanceof Error && "stdout" in error ? error.stdout : null;
  if (typeof stdout !== "string" || !stdout.trim().startsWith("{")) return null;
  const parsed: unknown = JSON.parse(stdout);
  const body = typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "error") : null;
  const message = typeof body === "object" && body !== null ? Reflect.get(body, "message") : null;
  if (typeof message !== "string") return null;
  const code = Reflect.get(body, "code");
  return { message, code: typeof code === "string" ? code : undefined };
}
