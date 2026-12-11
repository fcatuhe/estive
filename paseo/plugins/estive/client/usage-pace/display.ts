import { useSettings } from "@getpaseo/plugin/client";
import { useCallback, useMemo, useRef } from "react";
import {
  DEFAULT_USAGE_PREFERENCES,
  type UsageDisplayAs,
  type UsagePin,
  type UsagePreferences,
  type UsageSummaryLines,
  usagePreferences,
} from "../../shared/usage-pace/preferences.ts";
import type { UsageEntry } from "../../shared/usage-pace/usage.ts";
import { arrangeUsageReports, isUsageCardOn, isUsagePinned, moveUsageCard, setUsageCardOn, toggleUsagePin } from "./preferences.ts";

/** What usage views need from the preferences: how to read percents, pins, cards, and picked host. */
export interface UsageDisplay {
  displayAs: UsageDisplayAs;
  setDisplayAs: (displayAs: UsageDisplayAs) => void;
  isPinned: (pin: UsagePin) => boolean;
  togglePin: (pin: UsagePin) => void;
  arrange: (reports: readonly UsageEntry[]) => UsageEntry[];
  moveCard: (shownIds: readonly string[], reportId: string, direction: -1 | 1) => void;
  isCardOn: (entry: Pick<UsageEntry, "id" | "defaultEnabled">) => boolean;
  setCardOn: (reportId: string, on: boolean) => void;
  serverId: string | null;
  setServerId: (serverId: string) => void;
  summaryLines: UsageSummaryLines;
  rememberSummaryLines: (lines: UsageSummaryLines) => void;
  /** Why the preferences cannot be read or saved, else null. */
  error: string | null;
}

/** The device's usage preferences, shared across hosts, with pins resolved against the given reports. */
export function useUsageDisplay(reports: readonly UsageEntry[]): { preferences: UsagePreferences; display: UsageDisplay } {
  const settings = useSettings(usagePreferences);
  const preferences = settings.status === "ready" ? settings.values : DEFAULT_USAGE_PREFERENCES;
  const revision = settings.status === "ready" ? settings.revision : null;
  // Paseo's useSettings recreates `save` on every render; keep it in a ref so callbacks passed to
  // effects keep a stable identity within a revision and cannot re-trigger passive effects while
  // an async save is pending.
  const saveRef = useRef(settings.save);
  saveRef.current = settings.save;
  const preferencesRef = useRef(preferences);
  preferencesRef.current = preferences;

  const update = useCallback(
    (next: UsagePreferences) => {
      if (revision !== null) void saveRef.current(next, revision);
    },
    [revision],
  );
  const setDisplayAs = useCallback((displayAs: UsageDisplayAs) => update({ ...preferences, displayAs }), [preferences, update]);
  const togglePin = useCallback((pin: UsagePin) => update(toggleUsagePin({ preferences, pin, reports })), [preferences, reports, update]);
  const moveCard = useCallback(
    (shownIds: readonly string[], reportId: string, direction: -1 | 1) => update(moveUsageCard(preferences, shownIds, reportId, direction)),
    [preferences, update],
  );
  const setCardOn = useCallback(
    (reportId: string, on: boolean) => update(setUsageCardOn(preferences, reportId, on)),
    [preferences, update],
  );
  const setServerId = useCallback((serverId: string) => update({ ...preferences, serverId }), [preferences, update]);
  const rememberSummaryLines = useCallback(
    (summaryLines: UsageSummaryLines) => {
      const current = preferencesRef.current;
      if (current.summaryLines !== summaryLines) update({ ...current, summaryLines });
    },
    [update],
  );
  const error = settings.status === "error" || settings.status === "invalid" ? settings.error : settings.saveError;
  const display = useMemo<UsageDisplay>(
    () => ({
      displayAs: preferences.displayAs,
      setDisplayAs,
      isPinned: (pin) => isUsagePinned(preferences, pin, reports),
      togglePin,
      arrange: (shown) => arrangeUsageReports(shown, preferences),
      moveCard,
      isCardOn: (entry) => isUsageCardOn(preferences, entry),
      setCardOn,
      serverId: preferences.serverId,
      setServerId,
      summaryLines: preferences.summaryLines,
      rememberSummaryLines,
      error,
    }),
    [error, moveCard, preferences, rememberSummaryLines, reports, setCardOn, setDisplayAs, setServerId, togglePin],
  );
  return { preferences, display };
}
