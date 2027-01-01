import type { UsagePin, UsagePreferences, UsageWindowPin } from "../../shared/usage-pace/preferences.ts";
import type { UsageEntry } from "../../shared/usage-pace/usage.ts";
import { formatUsageSourceName } from "./format.ts";
import { displayPercent, resolveUsageSnapshot } from "./model.ts";

function isWindowPin(pin: UsagePin): pin is UsageWindowPin {
  return "windowId" in pin;
}

export function sameUsagePin(a: UsagePin, b: UsagePin): boolean {
  if (a.sourceId !== b.sourceId) return false;
  if (isWindowPin(a)) return isWindowPin(b) && a.windowId === b.windowId;
  return !isWindowPin(b) && a.balanceId === b.balanceId;
}

/** The only owner of default and customized pin selection, shared by every usage surface. */
export function effectiveUsagePins(preferences: UsagePreferences, reports: readonly UsageEntry[]): UsagePin[] {
  if (preferences.pins !== null) return preferences.pins;
  const pins: UsagePin[] = [];
  for (const entry of reports) {
    const snapshot = resolveUsageSnapshot(entry);
    if (!snapshot) continue;
    const withPercent = snapshot.report.windows.filter((window) => displayPercent(window, preferences.displayAs) !== null);
    const marked = withPercent.filter((window) => window.summary);
    for (const window of marked.length > 0 ? marked : withPercent.slice(0, 1)) {
      const pin: UsagePin = { sourceId: entry.sourceId, windowId: window.id };
      if (!pins.some((existing) => sameUsagePin(existing, pin))) pins.push(pin);
    }
  }
  return pins;
}

export function isUsagePinned(preferences: UsagePreferences, pin: UsagePin, reports: readonly UsageEntry[]): boolean {
  return effectiveUsagePins(preferences, reports).some((pinned) => sameUsagePin(pinned, pin));
}

/** The first edit snapshots the displayed defaults before toggling one window or balance. */
export function toggleUsagePin({
  preferences,
  pin,
  reports,
}: {
  preferences: UsagePreferences;
  pin: UsagePin;
  reports: readonly UsageEntry[];
}): UsagePreferences {
  const selected = effectiveUsagePins(preferences, reports);
  const pins = selected.some((existing) => sameUsagePin(existing, pin))
    ? selected.filter((existing) => !sameUsagePin(existing, pin))
    : [...selected, pin];
  return { ...preferences, pins };
}

/** Reports the user has not arranged: by provider, then account, then ID. */
function compareByDefaultOrder(a: UsageEntry, b: UsageEntry): number {
  return (
    formatUsageSourceName(a).localeCompare(formatUsageSourceName(b)) ||
    (a.account.label ?? "").localeCompare(b.account.label ?? "") ||
    a.id.localeCompare(b.id)
  );
}

/**
 * Reports in the order their cards show: the ones the user arranged first, in their order, then
 * the rest in the default order.
 */
export function arrangeUsageReports(reports: readonly UsageEntry[], preferences: UsagePreferences): UsageEntry[] {
  const rank = new Map(preferences.cardOrder.map((id, index) => [id, index]));
  return [...reports].sort((a, b) => {
    const rankA = rank.get(a.id);
    const rankB = rank.get(b.id);
    if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
    if (rankA !== undefined) return -1;
    if (rankB !== undefined) return 1;
    return compareByDefaultOrder(a, b);
  });
}

/** Reports whose cards are on, in card order: what the sidebar summary reads. */
export function usageReportsOn(reports: readonly UsageEntry[], preferences: UsagePreferences): UsageEntry[] {
  return arrangeUsageReports(reports, preferences).filter((entry) => isUsageCardOn(preferences, entry));
}

/** Moves one report card up (-1) or down (+1) within the currently shown list, preserving other hosts' order. */
export function moveUsageCard(
  preferences: UsagePreferences,
  shownIds: readonly string[],
  reportId: string,
  direction: -1 | 1,
): UsagePreferences {
  const from = shownIds.indexOf(reportId);
  const to = from + direction;
  if (from < 0 || to < 0 || to >= shownIds.length) return preferences;
  const after = [...shownIds];
  after.splice(from, 1);
  after.splice(to, 0, reportId);
  const arranged = new Set([...preferences.cardOrder, reportId]);
  const rest = [...preferences.cardOrder.filter((id) => id !== reportId), ...after.filter((id) => !arranged.has(id))];
  const successor = after[to + 1];
  const at = successor === undefined ? rest.indexOf(after[to - 1]) + 1 : rest.indexOf(successor);
  rest.splice(at, 0, reportId);
  return { ...preferences, cardOrder: rest };
}

/** Whether a report card is shown, honoring an explicit user override before the host's default hint. */
export function isUsageCardOn(preferences: UsagePreferences, entry: Pick<UsageEntry, "id" | "defaultEnabled">): boolean {
  const explicit = preferences.cardVisibility[entry.id];
  if (explicit !== undefined) return explicit;
  return entry.defaultEnabled !== false;
}

export function setUsageCardOn(preferences: UsagePreferences, reportId: string, on: boolean): UsagePreferences {
  return { ...preferences, cardVisibility: { ...preferences.cardVisibility, [reportId]: on } };
}
