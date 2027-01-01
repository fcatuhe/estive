import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon, SidebarRow } from "@getpaseo/plugin/client/ui";
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { type LayoutChangeEvent, Pressable, type PressableStateCallbackType, Text, View } from "react-native";
import type { UsageDisplayAs, UsageSummaryLines } from "../../shared/usage-pace/preferences.ts";
import type { UsageEntry } from "../../shared/usage-pace/usage.ts";
import { UsageSourceIcon } from "./chrome.tsx";
import { useUsageDisplay } from "./display.ts";
import { formatPct } from "./format.ts";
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
const SOURCE_TAG_MAX_WIDTH = 72;
const SUFFIX_GAP = 3;
/** Reference width for two-digit percentages so 1-digit and 2-digit rows keep aligned bars. */
const PCT_TEMPLATE = formatPct(99);
/** The plain Usage row's height, so switching between it and one summary line does not jump. */
const MIN_TRIGGER_HEIGHT = 28;
const NO_SOURCES: readonly PinnedUsageSource[] = [];
const NO_REPORTS: readonly UsageEntry[] = [];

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
  const { preferences, display } = useUsageDisplay(NO_REPORTS);
  const host = useSidebarUsageHost(preferences.serverId);
  const { reports, settled } = useUsageHostReports({ serverId: host.serverId, shouldPoll: true });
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
  const summary = sources.map((source) => source.values.map((value) => value.label).join(", ")).join("; ");
  const error = sources.some((source) => source.hasError) ? "; Unable to refresh usage" : "";
  return `${label}: ${summary}${error}`;
}

interface MeasuredWidth {
  key: string;
  width: number;
}

function layoutWidth(event: LayoutChangeEvent): number {
  return event.nativeEvent.layout.width;
}

function linesHeight(lines: number): number {
  return lines * SUMMARY_LINE_HEIGHT + (lines - 1) * SUMMARY_ROW_GAP;
}

/**
 * The summary: one line per account, its icon then per window a meter and "31% 5h", and per
 * balance "$14/$50 extra". Each line picks its own richest layout that fits.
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
  const shown = sources.length;
  useEffect(() => {
    if (complete && shown > 0) rememberLines(shown);
  }, [complete, rememberLines, shown]);
  const lines = usageSummaryRowLines({ shown, reserved: reservedLines, complete });
  const hasValues = shown > 0;
  const [pctSlot, setPctSlot] = useState<number | null>(null);
  const handlePctTemplateLayout = useCallback((event: LayoutChangeEvent) => {
    const width = Math.ceil(layoutWidth(event));
    if (width > 0) setPctSlot(width);
  }, []);

  const triggerStyle = ({ hovered }: PressableStateCallbackType & { hovered?: boolean }) => [
    styles.trigger,
    { minHeight: Math.max(MIN_TRIGGER_HEIGHT, linesHeight(lines) + 8) },
    hovered ? { backgroundColor: colors.sidebarHover } : null,
  ];

  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={hasValues ? pinnedUsageLabel(label, sources) : label}
      aria-busy={!complete}
      style={triggerStyle}
    >
      {hasValues ? (
        <View style={styles.rows}>
          {sources.map((source) => (
            <PinnedUsageRow key={source.key} source={source} displayAs={displayAs} pctSlot={pctSlot} />
          ))}
        </View>
      ) : (
        <UsageSummarySkeleton lines={lines} />
      )}
      <View
        style={styles.measure}
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        aria-hidden
      >
        <Text style={styles.pctTemplate} onLayout={handlePctTemplateLayout}>
          {PCT_TEMPLATE}
        </Text>
      </View>
    </Pressable>
  );
}

/**
 * One account's line. Off-screen copies measure its full labels, bare period shorthands, and
 * values alone; the richest layout that fits is shown, under a skeleton until measured.
 */
function PinnedUsageRow({
  source,
  displayAs,
  pctSlot,
}: {
  source: PinnedUsageSource;
  displayAs: UsageDisplayAs;
  pctSlot: number | null;
}) {
  const baseMeasureKey = pinnedUsageMeasureKey([source]);
  const measureKey = pctSlot === null ? null : `${baseMeasureKey}\u0002${pctSlot}`;
  const [available, setAvailable] = useState<number | null>(null);
  const [labelsWidth, setLabelsWidth] = useState<MeasuredWidth | null>(null);
  const [compactWidth, setCompactWidth] = useState<MeasuredWidth | null>(null);
  const [valuesWidth, setValuesWidth] = useState<MeasuredWidth | null>(null);
  const handleAvailableLayout = useCallback((event: LayoutChangeEvent) => setAvailable(layoutWidth(event)), []);
  const handleLabelsLayout = useCallback(
    (event: LayoutChangeEvent) => {
      if (measureKey !== null) setLabelsWidth({ key: measureKey, width: layoutWidth(event) });
    },
    [measureKey],
  );
  const handleCompactLayout = useCallback(
    (event: LayoutChangeEvent) => {
      if (measureKey !== null) setCompactWidth({ key: measureKey, width: layoutWidth(event) });
    },
    [measureKey],
  );
  const handleValuesLayout = useCallback(
    (event: LayoutChangeEvent) => {
      if (measureKey !== null) setValuesWidth({ key: measureKey, width: layoutWidth(event) });
    },
    [measureKey],
  );
  const current = (width: MeasuredWidth | null) => (measureKey !== null && width?.key === measureKey ? width.width : null);
  const layout = choosePinnedUsageLayout({
    available,
    labelsWidth: current(labelsWidth),
    compactWidth: current(compactWidth),
    valuesWidth: current(valuesWidth),
    meterCount: source.values.filter((value) => value.meter).length,
  });

  return (
    <View style={styles.row}>
      <View style={[styles.line, layout ? null : styles.unmeasured]} onLayout={handleAvailableLayout}>
        <PinnedUsageLine source={source} layout={layout ?? "labels"} displayAs={displayAs} pctSlot={pctSlot} />
      </View>
      {layout ? null : (
        <View style={styles.rowSkeleton} pointerEvents="none" aria-hidden>
          <UsageSummarySkeletonLine />
        </View>
      )}
      {measureKey === null ? null : (
        <View
          key={measureKey}
          style={styles.measure}
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          aria-hidden
        >
          <View style={styles.measured} onLayout={handleLabelsLayout}>
            <PinnedUsageLine source={source} layout="labels" displayAs={displayAs} pctSlot={pctSlot} />
          </View>
          <View style={styles.measured} onLayout={handleCompactLayout}>
            <PinnedUsageLine source={source} layout="compact" displayAs={displayAs} pctSlot={pctSlot} />
          </View>
          <View style={styles.measured} onLayout={handleValuesLayout}>
            <PinnedUsageLine source={source} layout="values" displayAs={displayAs} pctSlot={pctSlot} />
          </View>
        </View>
      )}
    </View>
  );
}

function UsageSummarySkeleton({ lines }: { lines: UsageSummaryLines }) {
  return (
    <View style={styles.rows} pointerEvents="none" aria-hidden>
      {Array.from({ length: lines }, (_, index) => (
        <UsageSummarySkeletonLine key={index} />
      ))}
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
    </View>
  );
}

function valueSuffix(value: PinnedUsageValue, layout: PinnedUsageLayout): string {
  if (layout === "labels" || layout === "meters") return value.shortLabel;
  if (layout === "compact") return value.compactLabel;
  return "";
}

/** The items are direct children of the line, so every meter shares the leftover width equally. */
function PinnedUsageLine({
  source,
  layout,
  displayAs,
  pctSlot,
}: {
  source: PinnedUsageSource;
  layout: PinnedUsageLayout;
  displayAs: UsageDisplayAs;
  pctSlot: number | null;
}) {
  const { colors } = useSurface();
  const pctSlotStyle = pctSlot === null ? null : { minWidth: pctSlot, textAlign: "right" as const };
  return (
    <>
      <View style={styles.source}>
        <UsageSourceIcon svg={source.icon} size={SOURCE_ICON_SIZE} />
        {source.tag ? (
          <Text style={[styles.sourceTag, { color: colors.foregroundMuted }]} numberOfLines={1}>
            {source.tag}
          </Text>
        ) : null}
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
            {value.meter ? (
              <>
                <Text
                  style={[styles.value, { color: colors.foreground }, meter ? null : leadStyle, pctSlotStyle]}
                  numberOfLines={1}
                >
                  {value.valueText}
                </Text>
                {suffix === "" ? null : (
                  <Text style={[styles.value, styles.suffix, { color: colors.foregroundMuted }]} numberOfLines={1}>
                    {suffix}
                  </Text>
                )}
              </>
            ) : (
              <Text style={[styles.value, { color: colors.foreground }, leadStyle]} numberOfLines={1}>
                {value.valueText}
                {suffix === "" ? null : <Text style={{ color: colors.foregroundMuted }}>{` ${suffix}`}</Text>}
              </Text>
            )}
          </Fragment>
        );
      })}
    </>
  );
}

const styles = {
  trigger: {
    width: "100%" as const,
    flexDirection: "row" as const,
    alignItems: "center" as const,
    overflow: "hidden" as const,
    paddingVertical: 4,
    paddingHorizontal: 8,
    borderRadius: 8,
  },
  rows: { flex: 1, minWidth: 0, rowGap: SUMMARY_ROW_GAP },
  row: { height: SUMMARY_LINE_HEIGHT, overflow: "hidden" as const },
  line: { flex: 1, minWidth: 0, flexDirection: "row" as const, alignItems: "center" as const, overflow: "hidden" as const },
  rowSkeleton: { position: "absolute" as const, top: 0, bottom: 0, left: 0, right: 0, justifyContent: "center" as const },
  group: { height: SUMMARY_LINE_HEIGHT, flexDirection: "row" as const, alignItems: "center" as const },
  unmeasured: { opacity: 0 },
  skeletonIcon: { width: SOURCE_ICON_SIZE, height: SOURCE_ICON_SIZE, borderRadius: 4 },
  skeletonValue: { width: 24, height: 10, borderRadius: 4 },
  measure: { position: "absolute" as const, top: 0, left: 0, width: 10_000, opacity: 0 },
  measured: { alignSelf: "flex-start" as const, flexDirection: "row" as const, alignItems: "center" as const },
  pctTemplate: {
    alignSelf: "flex-start" as const,
    fontSize: 12,
    lineHeight: SUMMARY_LINE_HEIGHT,
    fontVariant: ["tabular-nums" as const],
  },
  source: { flexDirection: "row" as const, alignItems: "center" as const, gap: 4 },
  sourceTag: { maxWidth: SOURCE_TAG_MAX_WIDTH, fontSize: 12, lineHeight: SUMMARY_LINE_HEIGHT },
  iconGap: { marginLeft: 6 },
  valueGap: { marginLeft: 8 },
  suffix: { marginLeft: SUFFIX_GAP },
  meterSlot: { flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: MIN_METER_WIDTH, marginRight: METER_GAP },
  value: { flexShrink: 0, fontSize: 12, lineHeight: SUMMARY_LINE_HEIGHT, fontVariant: ["tabular-nums" as const] },
};
