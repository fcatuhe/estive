import type { UsagePin, UsagePreferences, UsageSummaryLines } from "../../shared/usage-pace/preferences.ts";
import type { UsageBalance, UsageEntry, UsageTone, UsageWindow } from "../../shared/usage-pace/usage.ts";
import { formatDisplayPct, formatPct, formatProviderUsageLabel, formatShortAmount, formatUsageAccountName } from "./format.ts";
import { displayPercent, resolveBalance, resolveBalanceAmount, resolveUsageReport, resolveUsageSnapshot } from "./model.ts";
import { type Pace, windowDurationMs, windowPace } from "./pace.ts";
import { effectiveUsagePins, sameUsagePin, usageReportsOn } from "./preferences.ts";
import { usageSourceTags } from "./source-tags.ts";
import { windowTone } from "./tone.ts";

/** One pinned window or balance of one account, as the sidebar Usage item shows it. */
export interface PinnedUsageValue {
  key: string;
  /** Accessible description, including the source, account, name and value. */
  label: string;
  /** What the line shows: a window's percent ("31%") or a balance's amount ("$14/$50"). */
  valueText: string;
  /** The short name ("5h"), empty for none, or the full label when the source sends none. */
  shortLabel: string;
  /** Bare period token ("5h", "wk", "mo") used when full short labels overflow the sidebar row. */
  compactLabel: string;
  /** A window's share and pace. Balances have no meter. */
  meter: { percent: number; tone: UsageTone; pace: Pace | null } | null;
}

/** One account's pinned values, under its source's icon: its windows, then its balances. */
export interface PinnedUsageSource {
  key: string;
  icon: string | null;
  /** Tells this account from its source's others; null when the source's icon is enough. */
  tag: string | null;
  /** The displayed values are retained from before a failed refresh. */
  hasError: boolean;
  values: PinnedUsageValue[];
}

/**
 * What the sidebar Usage item shows: a placeholder until its host and first report list settle,
 * then the pinned values, or a plain Usage entry when none has data.
 */
export type UsageSidebarItemState =
  | { kind: "loading" }
  | { kind: "summary"; sources: readonly PinnedUsageSource[]; complete: boolean }
  | { kind: "entry" };

export function resolveUsageSidebarItem(input: {
  hostPending: boolean;
  reportsSettled: boolean;
  sources: readonly PinnedUsageSource[];
}): UsageSidebarItemState {
  if (input.sources.length > 0) {
    return { kind: "summary", sources: input.sources, complete: input.reportsSettled };
  }
  if (input.hostPending || !input.reportsSettled) return { kind: "loading" };
  return { kind: "entry" };
}

/** Changes whenever the summary's text could take a different width. */
export function pinnedUsageMeasureKey(sources: readonly PinnedUsageSource[]): string {
  return sources
    .map((source) =>
      [
        source.key,
        source.tag ?? "",
        source.hasError ? "error" : "",
        ...source.values.map((value) => [value.valueText, value.shortLabel, value.compactLabel].join(" ")),
      ].join("\u0000"),
    )
    .join("\u0001");
}

/**
 * How many lines the summary holds: one per account. Until the list is complete it never drops
 * below the remembered count, preventing footer jump while loading.
 */
export function usageSummaryRowLines(input: { shown: number; reserved: UsageSummaryLines; complete: boolean }): UsageSummaryLines {
  if (input.complete && input.shown > 0) return input.shown;
  return Math.max(input.shown, input.reserved, 1);
}

/**
 * How much of each value an account's line has room for, richest first. When even the values
 * alone overflow, they stay on the line and clip.
 */
export type PinnedUsageLayout = "meters" | "labels" | "compact" | "values";

/** A meter narrower than this is a sliver that reads as noise rather than a share. */
export const MIN_METER_WIDTH = 16;
/** The space between a meter and its text. */
export const METER_GAP = 4;

const DURATION_TOKEN_PATTERN = /^\d+[smhd]$/i;

function normalizePeriodToken(token: string): string | null {
  const lower = token.toLowerCase();
  if (lower === "wk" || lower === "weekly") return "wk";
  if (lower === "mo" || lower === "monthly") return "mo";
  if (DURATION_TOKEN_PATTERN.test(token)) return lower;
  return null;
}

/** Extracts a bare period token ("5h", "wk", "mo") from a window's short label for tight rows. */
export function compactShortLabel(shortLabel: string): string {
  const trimmed = shortLabel.trim();
  if (trimmed === "") return "";
  const exact = normalizePeriodToken(trimmed);
  if (exact !== null) return exact;
  const parts = trimmed.split(/\s+/);
  if (parts.length > 1) {
    const first = normalizePeriodToken(parts[0]);
    if (first !== null) return first;
    const last = normalizePeriodToken(parts[parts.length - 1]);
    if (last !== null) return last;
  }
  return "";
}

/**
 * The richest layout that fits an account's line: every window's meter, else its short label, else
 * its bare period shorthand, else the values alone. Null until every width is measured.
 */
export function choosePinnedUsageLayout(input: {
  available: number | null;
  labelsWidth: number | null;
  compactWidth: number | null;
  valuesWidth: number | null;
  meterCount: number;
}): PinnedUsageLayout | null {
  const { available, labelsWidth, compactWidth, valuesWidth, meterCount } = input;
  if (available === null || labelsWidth === null || compactWidth === null || valuesWidth === null) return null;
  if (meterCount > 0 && labelsWidth + meterCount * (MIN_METER_WIDTH + METER_GAP) <= available) return "meters";
  if (labelsWidth <= available) return "labels";
  if (compactWidth <= available && compactWidth > valuesWidth) return "compact";
  return "values";
}

function describe(entry: UsageEntry, itemLabel: string): string {
  return `${formatUsageAccountName(entry)} ${itemLabel}`;
}

function pinnedWindow(
  entry: UsageEntry,
  window: UsageWindow,
  preferences: UsagePreferences,
  forecastAt: string | null,
  now: number,
): PinnedUsageValue | null {
  const percent = displayPercent(window, preferences.displayAs);
  if (percent === null) return null;
  const name = formatProviderUsageLabel(window.id, window.label);
  const shortLabel = window.shortLabel ?? name;
  return {
    key: `${entry.id}/${window.id}`,
    label: `${describe(entry, name)} ${formatDisplayPct(percent, preferences.displayAs)}`,
    valueText: formatPct(percent),
    shortLabel,
    compactLabel: compactShortLabel(shortLabel),
    meter: {
      percent,
      tone: windowTone(window),
      pace: windowPace(window, now, forecastAt),
    },
  };
}

function shortBalanceText(balance: UsageBalance): string | null {
  const amount = resolveBalanceAmount(balance);
  const format = (value: number) => formatShortAmount(value, balance.unit);
  switch (amount?.kind) {
    case "ofLimit":
      return amount.used != null ? `${format(amount.used)}/${format(amount.limit)}` : null;
    case "remaining":
      return format(amount.remaining);
    case "used":
      return format(amount.used);
    case undefined:
      return null;
  }
}

/** Whether pinning the balance shows anything in the sidebar, so its card row offers the pin. */
export function canPinBalance(balance: UsageBalance): boolean {
  return shortBalanceText(balance) !== null;
}

function pinnedBalance(entry: UsageEntry, balance: UsageBalance): PinnedUsageValue | null {
  const valueText = shortBalanceText(balance);
  if (valueText === null) return null;
  const name = formatProviderUsageLabel(balance.id, balance.label);
  const shortLabel = balance.shortLabel ?? name;
  return {
    key: `${entry.id}/balance/${balance.id}`,
    label: `${describe(entry, name)} ${resolveBalance(balance).amountText}`,
    valueText,
    shortLabel,
    compactLabel: compactShortLabel(shortLabel),
    meter: null,
  };
}

/** Shortest window first, so every line reads "5h" before "wk"; windows of unknown length go last. */
function byDuration(now: number): (a: UsageWindow, b: UsageWindow) => number {
  const length = (window: UsageWindow) => {
    const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
    return windowDurationMs(window, Number.isFinite(resetsAt) ? resetsAt : now) ?? Number.POSITIVE_INFINITY;
  };
  return (a, b) => {
    const diff = length(a) - length(b);
    return Number.isNaN(diff) ? 0 : diff;
  };
}

/** The period a label names on its own ("wk" for "wk" or "Weekly"), else empty. */
function barePeriod(label: string): string {
  const trimmed = label.trim();
  return /\s/.test(trimmed) ? "" : compactShortLabel(trimmed);
}

/**
 * Drops a scope the line does not need, so Gemini's "Gemini wk" reads "wk" like Claude's: a value
 * takes its bare period when no other value on the line has that period and no window of the
 * report is named just that (Claude's "wk Fable" stays, since "wk" is its own window).
 */
function shortenLabels(values: PinnedUsageValue[], reportLabels: ReadonlySet<string>): PinnedUsageValue[] {
  return values.map((value) => {
    const period = value.compactLabel;
    if (period === "" || period === value.shortLabel) return value;
    const shared = values.some((other) => other !== value && other.compactLabel === period);
    if (shared || reportLabels.has(period)) return value;
    return { ...value, shortLabel: period };
  });
}

/**
 * The sidebar Usage item's summary: one group per account in card order, each with its pinned
 * windows, shortest first, and then its pinned balances in its report's order. Accounts turned off
 * or with nothing to show are left out.
 */
export function resolvePinnedUsage(reports: readonly UsageEntry[], preferences: UsagePreferences, now: number): PinnedUsageSource[] {
  const pins = effectiveUsagePins(preferences, reports);
  const shown = usageReportsOn(reports, preferences);
  const tags = usageSourceTags(shown);
  return shown.flatMap((entry) => {
    const snapshot = resolveUsageSnapshot(entry);
    if (!snapshot) return [];
    const { forecastAt } = resolveUsageReport(entry, now);
    const { sourceId } = entry;
    const pinned = (pin: UsagePin) => pins.some((existing) => sameUsagePin(existing, pin));
    const reportWindows = snapshot.report.windows;
    const reportBalances = snapshot.report.balances ?? [];
    const windows = reportWindows
      .filter((window) => pinned({ sourceId, windowId: window.id }))
      .sort(byDuration(now))
      .map((window) => pinnedWindow(entry, window, preferences, forecastAt, now));
    const balances = reportBalances
      .filter((balance) => pinned({ sourceId, balanceId: balance.id }))
      .map((balance) => pinnedBalance(entry, balance));
    const values = [...windows, ...balances].filter((value): value is PinnedUsageValue => value !== null);
    if (values.length === 0) return [];
    const reportLabels = new Set(
      [...reportWindows, ...reportBalances].map((item) => barePeriod(item.shortLabel ?? formatProviderUsageLabel(item.id, item.label))),
    );
    return [
      {
        key: entry.id,
        icon: entry.icon ?? null,
        tag: tags.get(entry.id) ?? null,
        hasError: entry.report.status === "error",
        values: shortenLabels(values, reportLabels),
      },
    ];
  });
}
