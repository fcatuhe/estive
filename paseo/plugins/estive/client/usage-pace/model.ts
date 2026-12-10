import type { PaseoProviderUsageResult } from "@getpaseo/client";
import type { UsageDisplayAs } from "../../shared/usage-pace/preferences.ts";
import type {
  AvailableUsageReport,
  UsageBalance,
  UsageEntry,
  UsageProblem,
  UsageReport,
  UsageWindow,
} from "../../shared/usage-pace/usage.ts";
import { formatAgo, formatAmount, formatDeferredRetryLabel, formatRetryLabel } from "./format.ts";

export function usedPercent(window: UsageWindow): number | null {
  if (window.usedPct != null) return window.usedPct;
  if (window.remainingPct != null) return 100 - window.remainingPct;
  return null;
}

/** The percent a window shows under the user's used/remaining preference. */
export function displayPercent(window: UsageWindow, displayAs: UsageDisplayAs): number | null {
  if (displayAs === "used") return usedPercent(window);
  if (window.remainingPct != null) return window.remainingPct;
  const used = usedPercent(window);
  return used == null ? null : 100 - used;
}

/**
 * A pinnable row's accessible label: what pinning it pins, then what the row shows. The row is a
 * checkbox, so its checked state says whether it is pinned: "Pin Claude Session, 31% · resets in 2h".
 */
export function usagePinRowLabel(input: { pinLabel: string; value: string; trailing: string | null | undefined }): string {
  const summary = input.trailing ? `${input.value} · ${input.trailing}` : input.value;
  return `${input.pinLabel}, ${summary}`;
}

export interface ResolvedBalance {
  /** What the balance card row shows: "$14.00 / $50.00", "420 left", "$3.20". */
  amountText: string;
  /** The share of the limit used, when the balance has a limit. */
  usedPct: number | null;
}

export type BalanceAmount =
  | { kind: "ofLimit"; used: number | null; limit: number }
  | { kind: "remaining"; remaining: number }
  | { kind: "used"; used: number };

export function resolveBalanceAmount(balance: UsageBalance): BalanceAmount | null {
  const { used, remaining, limit } = balance;
  if (limit != null && limit > 0) {
    const usedAmount = used ?? (remaining != null ? limit - remaining : null);
    return { kind: "ofLimit", used: usedAmount, limit };
  }
  if (remaining != null) return { kind: "remaining", remaining };
  if (used != null) return { kind: "used", used };
  return null;
}

export function resolveBalance(balance: UsageBalance, locale?: string): ResolvedBalance {
  const amount = resolveBalanceAmount(balance);
  const format = (value: number) => formatAmount(value, balance.unit, locale);
  switch (amount?.kind) {
    case "ofLimit": {
      const usedText = amount.used != null ? format(amount.used) : "—";
      return {
        amountText: `${usedText} / ${format(amount.limit)}`,
        usedPct: amount.used != null ? (amount.used / amount.limit) * 100 : null,
      };
    }
    case "remaining":
      return { amountText: `${format(amount.remaining)} left`, usedPct: null };
    case "used":
      return { amountText: format(amount.used), usedPct: null };
    case undefined:
      return { amountText: "—", usedPct: null };
  }
}

/** A user-requested refresh of one report. The previous report stays on screen throughout. */
export type UsageRefresh = "idle" | "pending" | "failed";

export function resolveUsageRefresh(mutation: { isPending: boolean; isError?: boolean; error?: unknown }): UsageRefresh {
  if (mutation.isPending) return "pending";
  if (mutation.isError || mutation.error) return "failed";
  return "idle";
}

/** Keep quota readings after a failed refresh and attach the outcome to the readings it targeted. */
export function markUsageRefreshFailure(current: UsageEntry[] | undefined, attempted: readonly UsageEntry[]): UsageEntry[] | undefined {
  const attemptedAt = new Map(attempted.map((entry) => [entry.id, entry.fetchedAt]));
  return current?.map((entry) =>
    attemptedAt.get(entry.id) === entry.fetchedAt && !entry.forecastStale ? { ...entry, forecastStale: true } : entry,
  );
}

/** Marks a deferred report as explicitly refreshed by the user so the card acknowledges it. */
export function acknowledgeDeferredRefresh(entry: UsageEntry): UsageEntry {
  if (entry.report.status === "available" && entry.refreshDeferred) {
    return { ...entry, deferredRefreshAcknowledged: true };
  }
  return entry;
}

function laterFetched(shown: UsageEntry, arriving: UsageEntry): UsageEntry {
  const shownAt = Date.parse(shown.fetchedAt);
  const arrivingAt = Date.parse(arriving.fetchedAt);
  if (shownAt > arrivingAt || (shownAt === arrivingAt && shown.forecastStale)) return shown;
  if (
    shown.deferredRefreshAcknowledged &&
    !arriving.deferredRefreshAcknowledged &&
    arriving.report.status === "available" &&
    arriving.refreshDeferred
  ) {
    return { ...arriving, deferredRefreshAcknowledged: true };
  }
  return arriving;
}

/**
 * A host's report list with one report swapped for its refreshed copy, in place.
 * `null` means the daemon no longer knows the ID, so the report leaves the list.
 */
export function replaceReport(reports: readonly UsageEntry[], reportId: string, refreshed: UsageEntry | null): UsageEntry[] {
  if (!refreshed) return reports.filter((report) => report.id !== reportId);
  return reports.map((report) => (report.id === reportId ? laterFetched(report, refreshed) : report));
}

/**
 * A report list with a report the host pushed in place of its copy. A list without that report
 * stays as it is. The push carries usage only, so the listed copy's `defaultEnabled` hint stays.
 */
export function applyPushedReport(reports: UsageEntry[] | undefined, pushed: UsageEntry): UsageEntry[] | undefined {
  const shown = reports?.find((entry) => entry.id === pushed.id);
  if (!reports || !shown) return reports;
  const next = shown.defaultEnabled === undefined ? pushed : { ...pushed, defaultEnabled: shown.defaultEnabled };
  if (laterFetched(shown, next) === shown) return reports;
  return replaceReport(reports, pushed.id, next);
}

/**
 * Keep displayed reports in place: drop missing reports, append new ones, and keep newer fetched copies.
 */
export function settleReports(shown: readonly UsageEntry[] | undefined, finished: readonly UsageEntry[]): UsageEntry[] {
  const remaining = new Map(finished.map((report) => [report.id, report]));
  const settled: UsageEntry[] = [];
  for (const report of shown ?? []) {
    const arriving = remaining.get(report.id);
    if (!arriving) continue;
    settled.push(laterFetched(report, arriving));
    remaining.delete(report.id);
  }
  return [...settled, ...remaining.values()];
}

/**
 * How long until the next poll, respecting manual sources, failed-report backoff, and rate-limit retryAt.
 */
export function nextUsagePollDelayMs(input: {
  reports: readonly UsageEntry[] | undefined;
  updatedAt: number;
  now: number;
  intervalMs: number;
  errorIntervalMs: number;
}): number {
  let failed = false;
  let retryAt = Number.POSITIVE_INFINITY;
  for (const entry of input.reports ?? []) {
    if (entry.refresh === "manual") continue;
    if (entry.report.status === "error") {
      const waitsUntil = entry.report.retryAt ? Date.parse(entry.report.retryAt) : Number.NaN;
      if (waitsUntil > input.now) retryAt = Math.min(retryAt, waitsUntil);
      else failed = true;
    } else if (entry.report.status === "available" && entry.refreshDeferred) {
      const waitsUntil = Date.parse(entry.refreshDeferred.retryAt);
      if (waitsUntil > input.now) retryAt = Math.min(retryAt, waitsUntil);
    }
  }
  const interval = failed ? input.errorIntervalMs : input.intervalMs;
  const scheduled = input.updatedAt <= 0 ? interval : interval - (input.now - input.updatedAt);
  return Math.max(1_000, Math.min(scheduled, retryAt - input.now));
}

/** What a host's usage surface shows. */
export type UsageView =
  | { kind: "off"; message: string }
  | { kind: "unavailable"; message: string }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; reports: UsageEntry[]; isRefreshing: boolean; refreshFailed: boolean };

export function resolveUsageView(input: {
  enabled?: boolean;
  hostLabel: string;
  isConnected?: boolean;
  query: { data: UsageEntry[] | undefined; error: unknown; isFetching: boolean };
  refreshState?: UsageRefresh;
}): UsageView {
  const { query, refreshState } = input;
  if (input.isConnected === false) return { kind: "unavailable", message: `Connect to ${input.hostLabel} to see usage` };
  if (input.enabled === false) return { kind: "off", message: `Usage is off on ${input.hostLabel}.` };
  if (query.data) {
    return {
      kind: "ready",
      reports: query.data,
      isRefreshing: query.isFetching || refreshState === "pending",
      refreshFailed: refreshState === "failed",
    };
  }
  if (query.error) return { kind: "error", message: errorMessage(query.error) };
  return { kind: "loading" };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Whether the daemon could not reach a peer host through its CLI (not linked, offline, or a
 * connection failure there), so the app should read that host's usage over its own connection
 * instead.
 */
export function isHostRouteError(error: unknown): boolean {
  const message = errorMessage(error);
  return /\bHOST_[A-Z_]+\b/.test(message) || message.includes("invalid_connection");
}

/**
 * The host's `usage.enabled` setting as the queries use it. Derived from the data rather than the
 * query status, because a failed refetch keeps the last value but leaves react-query in `error`.
 * A setting that could not be read counts as on and settled, so reports still load.
 */
export function resolveUsageSetting(query: { data: boolean | undefined; isError: boolean }): { enabled: boolean; ready: boolean } {
  return { enabled: query.data !== false, ready: query.data !== undefined || query.isError };
}

export interface UsageHost {
  serverId: string;
  label: string;
  isConnected: boolean;
  isConnecting: boolean;
}

export interface UsageHostChoice {
  pickedServerId: string | null;
  activeServerId: string | null;
  hosts: readonly UsageHost[];
}

/** The host the sidebar Usage row reads: the picked host, else the active host, else the first online host. */
export function resolveUsageHostId(choice: UsageHostChoice): string | null {
  const online = choice.hosts.filter((host) => host.isConnected);
  const find = (serverId: string | null) => online.find((host) => host.serverId === serverId);
  return (find(choice.pickedServerId) ?? find(choice.activeServerId) ?? online[0])?.serverId ?? null;
}

export function isUsageHostPending(choice: UsageHostChoice): boolean {
  return resolveUsageHostId(choice) === null && choice.hosts.some((host) => host.isConnecting);
}

export function resolveUsageModalHostId(choice: UsageHostChoice): string | null {
  const connected = choice.hosts.filter((host) => host.isConnected);
  const picked = connected.find((host) => host.serverId === choice.pickedServerId);
  return picked?.serverId ?? resolveUsageHostId(choice) ?? connected[0]?.serverId ?? null;
}

export interface UsageSnapshot {
  report: AvailableUsageReport;
  successfulAt: string;
  retained: boolean;
}

/** The latest successful values and their freshness, independent of the latest attempt's outcome. */
export function resolveUsageSnapshot(entry: UsageEntry): UsageSnapshot | null {
  if (entry.report.status === "available") {
    return {
      report: entry.report,
      successfulAt: entry.successfulAt ?? entry.fetchedAt,
      retained: false,
    };
  }
  const retained = entry.lastSuccessful;
  if (!retained) return null;
  return { report: retained.report, successfulAt: retained.fetchedAt, retained: true };
}

/** Current outcome owns messages; only a successful poll owns values and freshness. */
export function resolveUsageReport(entry: UsageEntry, now = Date.now()) {
  const snapshot = resolveUsageSnapshot(entry);
  const messages = usageFailureMessages(entry, now);
  const deferredRetryAt = entry.report.status === "available" ? (entry.refreshDeferred?.retryAt ?? null) : null;
  const notice = usageNotice(entry, deferredRetryAt, now);
  if (!snapshot) {
    return {
      forecastAt: null,
      windows: [] as UsageWindow[],
      balances: [] as UsageBalance[],
      details: [] as NonNullable<AvailableUsageReport["details"]>,
      planLabel: null as string | null,
      successfulAt: null as string | null,
      retained: false,
      messages,
      deferredRetryAt,
      notice,
    };
  }
  const { report } = snapshot;
  return {
    forecastAt: !snapshot.retained && !entry.forecastStale ? (report.observedAt ?? snapshot.successfulAt) : null,
    windows: report.windows,
    balances: report.balances ?? [],
    details: report.details ?? [],
    planLabel: report.planLabel ?? null,
    successfulAt: snapshot.successfulAt,
    retained: snapshot.retained,
    messages,
    deferredRetryAt,
    notice,
  };
}

function usageNotice(entry: UsageEntry, deferredRetryAt: string | null, now: number): string | null {
  if (entry.report.status === "not_fetched") {
    return `Not checked yet. ${entry.sourceLabel} usage updates only when you refresh it.`;
  }
  if (deferredRetryAt && entry.deferredRefreshAcknowledged) {
    return formatDeferredRetryLabel(deferredRetryAt, now);
  }
  return null;
}

function usageFailureMessages(entry: UsageEntry, now: number): string[] {
  const { report } = entry;
  if (report.status !== "error" && report.status !== "unavailable") return [];
  if (entry.loginErrors) return entry.loginErrors.map((login) => `${login.harness}: ${usageProblemText(login.report, now)}`);
  return [usageProblemText(report, now)];
}

function usageProblemText(report: Exclude<UsageReport, { status: "not_fetched" }>, now: number): string {
  if (report.status === "error") {
    const retry = report.retryAt ? formatRetryLabel(report.retryAt, now) : null;
    return retry ? `${report.error} ${retry}` : report.error;
  }
  if (report.status === "unavailable") return problemText(report.problem, now);
  return "";
}

function problemText(problem: UsageProblem, now: number): string {
  if (problem.kind === "no_quota") return problem.detail;
  const remedy = problem.refreshedBy ? `Run ${problem.refreshedBy} to refresh it.` : "Sign in again.";
  if (problem.kind === "rejected") return `Login rejected (HTTP ${problem.status}). ${remedy}`;
  return `Login expired ${formatAgo(problem.expiresAt, now)}. ${remedy}`;
}

/** Fallback converter when reading another host via the legacy `providers.listUsage()` SDK call. */
export function legacyToUsageEntries(payload: PaseoProviderUsageResult): UsageEntry[] {
  const seen = new Map<string, number>();
  return payload.providers.map((provider) => {
    const count = (seen.get(provider.providerId) ?? 0) + 1;
    seen.set(provider.providerId, count);
    const match = /^(.*)\s+\((.+)\)$/.exec(provider.displayName);
    const sourceLabel = match ? match[1] : provider.displayName;
    const accountLabel = match ? match[2] : undefined;
    const fetchedAt = provider.fetchedAt ?? payload.fetchedAt;
    const id = count === 1 ? `${provider.providerId}:${accountLabel ?? "default"}` : `${provider.providerId}:${accountLabel ?? count}`;
    const report: UsageReport =
      provider.status === "available"
        ? {
            status: "available",
            planLabel: provider.planLabel ?? undefined,
            windows: provider.windows,
            balances: provider.balances,
            details: provider.details,
          }
        : provider.status === "unavailable"
          ? { status: "unavailable", problem: { kind: "no_quota", detail: provider.error ?? "Unavailable" } }
          : { status: "error", error: provider.error ?? "Error" };
    return {
      id,
      sourceId: provider.providerId,
      sourceLabel,
      account: accountLabel ? { label: accountLabel } : {},
      fetchedAt,
      successfulAt: provider.status === "available" ? fetchedAt : undefined,
      report,
    };
  });
}
