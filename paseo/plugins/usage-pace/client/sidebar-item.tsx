import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon, SidebarRow } from "@getpaseo/plugin/client/ui";
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { type LayoutChangeEvent, Pressable, type PressableStateCallbackType, Text, View } from "react-native";
import type { UsageDisplayAs, UsageSummaryLines } from "../shared/preferences.ts";
import { UsageSourceIcon } from "./chrome.tsx";
import { useUsageDisplay } from "./display.ts";
import { useSidebarUsageHost } from "./hosts.ts";
import { UsageMeter } from "./meter.tsx";
import {
  choosePinnedUsageLayout,
  METER_GAP,
  MIN_METER_WIDTH,
  type PinnedUsageLayout,
  type PinnedUsageSource,
  type PinnedUsageValue,
  pinnedUsageMeasureKey,
  resolvePinnedUsage,
  resolveUsageSidebarItem,
  type UsageSidebarItemState,
  usageSummaryRowLines,
} from "./pinned.ts";
import { useUsageHostReports } from "./queries.ts";
import { UsageSurfaceProvider, useHostSurface, useRelativeTimeTick, useSurface } from "./surface.tsx";
import { UsageModal } from "./usage-modal.tsx";

const SUMMARY_LINE_HEIGHT = 16;
const SUMMARY_ROW_GAP = 4;
const SOURCE_ICON_SIZE = 14;
const NO_SOURCES: readonly PinnedUsageSource[] = [];

/**
 * The sidebar footer's usage entry: a placeholder until its host and reports settle, then each
 * pinned window's meter and percent (with pace tick/color) and pinned balance's amount, or a
 * plain Usage row when none has data. Pressing it opens the Usage modal.
 */
export function UsageSidebarItem(props: PluginSidebarItemProps) {
  const surface = useHostSurface(props);
  return (
    <UsageSurfaceProvider value={surface}>
      <UsageSidebarEntry />
    </UsageSurfaceProvider>
  );
}

function UsageSidebarEntry() {
  const { preferences: initialPreferences } = useUsageDisplay([]);
  const host = useSidebarUsageHost(initialPreferences.serverId);
  const { reports, settled } = useUsageHostReports({ serverId: host.serverId, shouldPoll: true });
  const { preferences, display } = useUsageDisplay(reports);
  const now = useRelativeTimeTick({ enabled: true });
  const sources = useMemo(() => resolvePinnedUsage(reports, preferences, now), [now, preferences, reports]);
  const state = useMemo(
    () => resolveUsageSidebarItem({ hostPending: host.pending, reportsSettled: settled, sources }),
    [host.pending, settled, sources],
  );
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const openUsage = useCallback(() => {
    setMounted(true);
    setOpen(true);
  }, []);
  const closeUsage = useCallback(() => setOpen(false), []);
  return (
    <>
      {state.kind === "entry" ? (
        <SidebarRow icon="Gauge" label="Usage" onPress={openUsage} />
      ) : (
        <UsageSummaryButton
          label="Usage"
          state={state}
          displayAs={preferences.displayAs}
          reservedLines={display.summaryLines}
          rememberLines={display.rememberSummaryLines}
          onPress={openUsage}
        />
      )}
      {mounted ? <UsageModal open={open} onClose={closeUsage} /> : null}
    </>
  );
}

function pinnedUsageLabel(label: string, sources: readonly PinnedUsageSource[]): string {
  const values = sources.flatMap((source) => source.values);
  const summary = values.map((value) => value.label).join(", ");
  const error = sources.some((source) => source.hasError) ? ", Unable to refresh usage" : "";
  return `${label}: ${summary}${error}`;
}

interface MeasuredWidth {
  key: string;
  width: number;
}

function linesOf(layout: PinnedUsageLayout): UsageSummaryLines {
  return layout === "wrapped" ? 2 : 1;
}

function layoutWidth(event: LayoutChangeEvent): number {
  return event.nativeEvent.layout.width;
}

/**
 * The summary line: each account's icon, then per window a meter and "31% 5h", and per balance
 * "$14/$50 extra". Off-screen copies measure full labels, bare period shorthands, and values alone;
 * the richest layout that fits is shown, wrapping onto two lines if even bare values overflow.
 */
function UsageSummaryButton({
  label,
  state,
  displayAs,
  reservedLines,
  rememberLines,
  onPress,
}: {
  label: string;
  state: Extract<UsageSidebarItemState, { kind: "loading" | "summary" }>;
  displayAs: UsageDisplayAs;
  reservedLines: UsageSummaryLines;
  rememberLines: (lines: UsageSummaryLines) => void;
  onPress: () => void;
}) {
  const { colors } = useSurface();
  const sources = state.kind === "summary" ? state.sources : NO_SOURCES;
  const complete = state.kind === "summary" && state.complete;
  const measureKey = pinnedUsageMeasureKey(sources);
  const [available, setAvailable] = useState<number | null>(null);
  const [labelsWidth, setLabelsWidth] = useState<MeasuredWidth | null>(null);
  const [compactWidth, setCompactWidth] = useState<MeasuredWidth | null>(null);
  const [valuesWidth, setValuesWidth] = useState<MeasuredWidth | null>(null);
  const handleAvailableLayout = useCallback((event: LayoutChangeEvent) => setAvailable(layoutWidth(event)), []);
  const handleLabelsLayout = useCallback(
    (event: LayoutChangeEvent) => setLabelsWidth({ key: measureKey, width: layoutWidth(event) }),
    [measureKey],
  );
  const handleCompactLayout = useCallback(
    (event: LayoutChangeEvent) => setCompactWidth({ key: measureKey, width: layoutWidth(event) }),
    [measureKey],
  );
  const handleValuesLayout = useCallback(
    (event: LayoutChangeEvent) => setValuesWidth({ key: measureKey, width: layoutWidth(event) }),
    [measureKey],
  );
  const measured = [labelsWidth, compactWidth, valuesWidth].every((width) => width?.key === measureKey);
  const hasValues = sources.length > 0;
  const layout = hasValues
    ? choosePinnedUsageLayout({
        available,
        labelsWidth: labelsWidth?.width ?? null,
        compactWidth: compactWidth?.width ?? null,
        valuesWidth: valuesWidth?.width ?? null,
        meterCount: sources.reduce((count, source) => count + source.values.filter((value) => value.meter).length, 0),
      })
    : null;
  const measuredLines = layout === null ? null : linesOf(layout);
  const settled = complete && measured;
  const settledLines = settled ? measuredLines : null;
  useEffect(() => {
    if (settledLines !== null) rememberLines(settledLines);
  }, [rememberLines, settledLines]);
  const lines = usageSummaryRowLines({ measured: measuredLines, reserved: reservedLines, complete: settled });

  const triggerStyle = ({ hovered }: PressableStateCallbackType & { hovered?: boolean }) => [
    styles.trigger,
    lines === 2 ? styles.triggerTwoLines : null,
    hovered ? { backgroundColor: colors.sidebarHover } : null,
  ];

  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={hasValues ? pinnedUsageLabel(label, sources) : label}
      aria-busy={layout === null}
      style={triggerStyle}
    >
      {hasValues ? (
        <View style={[layout === "wrapped" ? styles.wrappedLine : styles.line, !layout ? styles.unmeasured : null]} onLayout={handleAvailableLayout}>
          <PinnedUsageLine sources={sources} layout={layout ?? "labels"} displayAs={displayAs} />
        </View>
      ) : null}
      {layout ? null : <UsageSummarySkeleton lines={reservedLines} />}
      {hasValues ? (
        <View
          key={measureKey}
          style={styles.measure}
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          aria-hidden
        >
          <View style={styles.measured} onLayout={handleLabelsLayout}>
            <PinnedUsageLine sources={sources} layout="labels" displayAs={displayAs} />
          </View>
          <View style={styles.measured} onLayout={handleCompactLayout}>
            <PinnedUsageLine sources={sources} layout="compact" displayAs={displayAs} />
          </View>
          <View style={styles.measured} onLayout={handleValuesLayout}>
            <PinnedUsageLine sources={sources} layout="values" displayAs={displayAs} />
          </View>
        </View>
      ) : null}
    </Pressable>
  );
}

function UsageSummarySkeleton({ lines }: { lines: UsageSummaryLines }) {
  return (
    <View style={styles.skeleton} pointerEvents="none" aria-hidden>
      <UsageSummarySkeletonLine />
      {lines === 2 ? <UsageSummarySkeletonLine /> : null}
    </View>
  );
}

function UsageSummarySkeletonLine() {
  const { colors } = useSurface();
  const block = { backgroundColor: colors.surface3, opacity: 0.6 };
  return (
    <View style={styles.group}>
      <View style={[styles.skeletonIcon, block]} />
      <View style={[styles.skeletonValue, styles.iconGap, block]} />
      <View style={[styles.skeletonValue, styles.valueGap, block]} />
      <View style={[styles.skeletonIcon, styles.sourceGap, block]} />
      <View style={[styles.skeletonValue, styles.iconGap, block]} />
    </View>
  );
}

function valueSuffix(value: PinnedUsageValue, layout: PinnedUsageLayout): string {
  if (layout === "labels" || layout === "meters") return value.shortLabel;
  if (layout === "compact") return value.compactLabel;
  return "";
}

/**
 * On one line the items are direct children of the row, so every meter shares the leftover width
 * equally. Wrapped, each account is one group, so its icon never ends a line apart from its values.
 */
function PinnedUsageLine({
  sources,
  layout,
  displayAs,
}: {
  sources: readonly PinnedUsageSource[];
  layout: PinnedUsageLayout;
  displayAs: UsageDisplayAs;
}) {
  const { colors } = useSurface();
  const wrapped = layout === "wrapped";
  return sources.map((source, sourceIndex) => {
    const items = (
      <>
        <View style={[styles.source, sourceIndex === 0 || wrapped ? null : styles.sourceGap]}>
          <UsageSourceIcon svg={source.icon} size={SOURCE_ICON_SIZE} />
          {source.hasError ? <Icon name="TriangleAlert" size={12} color={colors.statusDanger} /> : null}
        </View>
        {source.values.map((value, valueIndex) => {
          const leadStyle = valueIndex === 0 ? styles.iconGap : styles.valueGap;
          const suffix = valueSuffix(value, layout);
          const meter = layout === "meters" ? value.meter : null;
          return (
            <Fragment key={value.key}>
              {meter ? (
                <View style={[styles.meterSlot, leadStyle]}>
                  <UsageMeter percent={meter.percent} tone={meter.tone} pace={meter.pace} displayAs={displayAs} quiet />
                </View>
              ) : null}
              <Text style={[styles.value, { color: colors.foreground }, meter ? null : leadStyle]} numberOfLines={1}>
                {value.valueText}
                {suffix === "" ? null : <Text style={{ color: colors.foregroundMuted }}>{` ${suffix}`}</Text>}
              </Text>
            </Fragment>
          );
        })}
      </>
    );
    return wrapped ? (
      <View key={source.key} style={styles.group}>
        {items}
      </View>
    ) : (
      <Fragment key={source.key}>{items}</Fragment>
    );
  });
}

const styles = {
  trigger: {
    width: "100%" as const,
    flexDirection: "row" as const,
    alignItems: "center" as const,
    overflow: "hidden" as const,
    minHeight: 28,
    paddingVertical: 4,
    paddingHorizontal: 8,
    borderRadius: 8,
  },
  triggerTwoLines: {
    minHeight: 2 * SUMMARY_LINE_HEIGHT + SUMMARY_ROW_GAP + 8,
  },
  line: { flex: 1, minWidth: 0, flexDirection: "row" as const, alignItems: "center" as const, overflow: "hidden" as const },
  wrappedLine: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row" as const,
    flexWrap: "wrap" as const,
    alignItems: "center" as const,
    columnGap: 12,
    rowGap: SUMMARY_ROW_GAP,
    maxHeight: 2 * SUMMARY_LINE_HEIGHT + SUMMARY_ROW_GAP,
    overflow: "hidden" as const,
  },
  group: { height: SUMMARY_LINE_HEIGHT, flexDirection: "row" as const, alignItems: "center" as const },
  unmeasured: { opacity: 0 },
  skeleton: {
    position: "absolute" as const,
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    justifyContent: "center" as const,
    rowGap: SUMMARY_ROW_GAP,
    paddingHorizontal: 8,
  },
  skeletonIcon: { width: SOURCE_ICON_SIZE, height: SOURCE_ICON_SIZE, borderRadius: 4 },
  skeletonValue: { width: 24, height: 10, borderRadius: 4 },
  measure: { position: "absolute" as const, top: 0, left: 0, width: 10_000, opacity: 0 },
  measured: { alignSelf: "flex-start" as const, flexDirection: "row" as const, alignItems: "center" as const },
  source: { flexDirection: "row" as const, alignItems: "center" as const, gap: 4 },
  sourceGap: { marginLeft: 12 },
  iconGap: { marginLeft: 6 },
  valueGap: { marginLeft: 8 },
  meterSlot: { flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: MIN_METER_WIDTH, marginRight: METER_GAP },
  value: { flexShrink: 0, fontSize: 12, lineHeight: SUMMARY_LINE_HEIGHT, fontVariant: ["tabular-nums" as const] },
};
