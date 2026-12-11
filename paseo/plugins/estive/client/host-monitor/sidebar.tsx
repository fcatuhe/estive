import type { PluginPopoverProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { type LayoutChangeEvent, Pressable, type PressableStateCallbackType, Text, View, type ViewStyle } from "react-native";
import {
  diskPercent,
  formatAge,
  formatBytes,
  formatBytesPair,
  formatLoadPercent,
  formatPercent,
  formatPlatformShort,
  formatRtt,
  formatUptime,
  type HostStats,
  loadSeverity,
  memoryPercent,
  memorySeverity,
  percentSeverity,
  rttSeverity,
  type Severity,
  scaleToCeiling,
  seriesStats,
  sumDisks,
  swapPercent,
} from "../../shared/host-monitor/stats.ts";
import { type UsagePalette, usagePalette } from "../usage-pace/palette.ts";
import { type HostMonitorPeerOption, useHostMonitorStats } from "./use-host-stats.ts";

const ICON_SIZE = 14;
const FONT_SIZE = 12;
const SMALL_FONT = FONT_SIZE - 1;
const TINY_FONT = FONT_SIZE - 2;
const ICON_GAP = 6;
const DETAIL_INDENT = ICON_SIZE + ICON_GAP;
const METRIC_GAP = 8;
const MIN_METER_WIDTH = 16;
const VALUE_GAP = 4;
const COMPACT_GAP = 2;
const METER_HEIGHT = 6;
const MIN_FILL_WIDTH = 2;
const SPARKLINE_HEIGHT = 22;
const PCT_TEMPLATE = "100%";
const DISK_TEMPLATE = "99%";
const RTT_TEMPLATE = "99ms";
const ESTIMATED_PCT_SLOT = FONT_SIZE * 2.4;
const ESTIMATED_DISK_SLOT = FONT_SIZE * 1.9;
const ESTIMATED_RTT_SLOT = FONT_SIZE * 2.5;
const STEAL_WARN_PCT = 5;
const IOWAIT_WARN_PCT = 10;

const ROW_BASE_STYLE = {
  width: "100%" as const,
  flexDirection: "row" as const,
  alignItems: "center" as const,
  minHeight: 28,
  paddingVertical: 4,
  paddingHorizontal: 8,
};

const TEMPLATE_STYLE = {
  alignSelf: "flex-start" as const,
  fontSize: FONT_SIZE,
  fontVariant: ["tabular-nums" as const],
};

type MetricKey = "cpu" | "memory" | "disk" | "rtt";

interface Metric {
  key: MetricKey;
  icon: string;
  text: string;
  percent?: number;
  severity: Severity;
}

interface SlotWidths {
  pct: number;
  disk: number;
  rtt: number;
}

interface LineLayout {
  shown: readonly Metric[];
  meters: boolean;
}

// On a narrow sidebar, drop slow-moving disk first, then RTT; CPU and RAM always stay.
const DROP_ORDER: readonly MetricKey[] = ["disk", "rtt"];

function severityColor(palette: UsagePalette, severity: Severity, fallback = palette.foregroundMuted): string {
  if (severity === "critical") return palette.statusDanger;
  if (severity === "warning") return palette.statusWarning;
  return fallback;
}

function Meter({
  palette,
  percent,
  severity,
  quiet = false,
  height = METER_HEIGHT,
  style,
}: {
  palette: UsagePalette;
  percent: number;
  severity: Severity;
  quiet?: boolean;
  height?: number;
  style?: ViewStyle;
}) {
  const clamped = Math.min(Math.max(percent, 0), 100);
  const fill = severityColor(palette, severity, quiet ? palette.surface4 : palette.accent);
  return (
    <View style={[{ height, borderRadius: height / 2, overflow: "hidden", backgroundColor: palette.surface3 }, style]}>
      <View
        style={{
          height: "100%",
          width: `${clamped}%`,
          minWidth: clamped > 0 ? MIN_FILL_WIDTH : 0,
          borderRadius: 9999,
          backgroundColor: fill,
        }}
      />
    </View>
  );
}

function metricsOf(stats: HostStats, rttMs: number): Metric[] {
  const { current, memory, disks } = stats;
  const ram = memoryPercent(memory);
  const metrics: Metric[] = [
    {
      key: "cpu",
      icon: "Cpu",
      text: formatPercent(current.cpuPercent),
      percent: current.cpuPercent,
      severity: percentSeverity(current.cpuPercent),
    },
    { key: "memory", icon: "MemoryStick", text: formatPercent(ram), percent: ram, severity: memorySeverity(memory) },
  ];
  if (disks.length > 0) {
    const { percent } = sumDisks(disks);
    metrics.push({ key: "disk", icon: "HardDrive", text: formatPercent(percent), severity: percentSeverity(percent) });
  }
  metrics.push({ key: "rtt", icon: "Wifi", text: formatRtt(rttMs), severity: rttSeverity(rttMs) });
  return metrics;
}

function slotWidthOf(metric: Metric, slots: SlotWidths, metered: boolean): number {
  if (metric.key === "rtt") return slots.rtt;
  if (metric.key === "disk") return slots.disk;
  return metered ? slots.pct : slots.disk;
}

function lineWidth(metrics: readonly Metric[], slots: SlotWidths, meters: boolean): number {
  let width = Math.max(metrics.length - 1, 0) * METRIC_GAP;
  for (const metric of metrics) {
    const metered = meters && metric.percent !== undefined;
    const slot = slotWidthOf(metric, slots, metered);
    width += ICON_SIZE + slot + (metered ? ICON_GAP + MIN_METER_WIDTH + VALUE_GAP : COMPACT_GAP);
  }
  return width;
}

function chooseLayout(available: number | null, metrics: readonly Metric[], slots: SlotWidths): LineLayout {
  let shown = metrics;
  if (available !== null) {
    for (const drop of [...DROP_ORDER, null]) {
      for (const meters of [true, false]) {
        if (lineWidth(shown, slots, meters) <= available) return { shown, meters };
      }
      if (drop) shown = shown.filter((m) => m.key !== drop);
    }
  }
  return { shown, meters: false };
}

function triggerStyle(palette: UsagePalette) {
  return ({ hovered }: PressableStateCallbackType & { hovered?: boolean }) => ({
    ...ROW_BASE_STYLE,
    overflow: "hidden" as const,
    borderRadius: 8,
    backgroundColor: hovered ? palette.sidebarHover : undefined,
  });
}

function describe(stats: HostStats, rttMs: number): string {
  const { current, memory, disks } = stats;
  const parts = [`CPU ${formatPercent(current.cpuPercent)}`, `memory ${formatPercent(memoryPercent(memory))}`];
  if (memory.pressure) parts.push(`memory pressure ${memory.pressure}`);
  if (disks.length > 0) parts.push(`disk ${formatPercent(sumDisks(disks).percent)}`);
  parts.push(`latency ${formatRtt(rttMs)}`);
  return `Host status (${stats.hostname}): ${parts.join(", ")}`;
}

function layoutWidth(event: LayoutChangeEvent): number {
  return event.nativeEvent.layout.width;
}

function MetricLine({ palette, layout, slots }: { palette: UsagePalette; layout: LineLayout; slots: SlotWidths }) {
  return layout.shown.map((metric, index) => {
    const meteredPercent = layout.meters ? metric.percent : undefined;
    const metered = meteredPercent !== undefined;
    return (
      <View
        key={metric.key}
        style={{
          flexDirection: "row",
          alignItems: "center",
          marginLeft: index === 0 ? 0 : METRIC_GAP,
          flexGrow: metered ? 1 : 0,
          flexShrink: metered ? 1 : 0,
        }}
      >
        <Icon
          name={metric.icon}
          size={ICON_SIZE}
          color={metric.key === "rtt" ? severityColor(palette, metric.severity) : palette.foregroundMuted}
        />
        {meteredPercent !== undefined ? (
          <Meter
            palette={palette}
            percent={meteredPercent}
            severity={metric.severity}
            quiet
            style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: MIN_METER_WIDTH, marginLeft: ICON_GAP }}
          />
        ) : null}
        <Text
          numberOfLines={1}
          style={{
            color: severityColor(palette, metric.severity, palette.foreground),
            fontSize: FONT_SIZE,
            fontVariant: ["tabular-nums"],
            ...(metered
              ? { width: slots.pct, marginLeft: VALUE_GAP, textAlign: "right" as const }
              : { flexShrink: 0, marginLeft: COMPACT_GAP }),
          }}
        >
          {metric.text}
        </Text>
      </View>
    );
  });
}

function HostMonitorSkeleton({ palette }: { palette: UsagePalette }) {
  const block = { backgroundColor: palette.surface3, opacity: 0.6, borderRadius: 4 };
  return (
    <View pointerEvents="none" aria-hidden style={[ROW_BASE_STYLE, { gap: METRIC_GAP }]}>
      <View style={[block, { width: ICON_SIZE, height: ICON_SIZE }]} />
      <View style={[block, { flex: 1, height: 10 }]} />
      <View style={[block, { width: ICON_SIZE, height: ICON_SIZE }]} />
      <View style={[block, { flex: 1, height: 10 }]} />
    </View>
  );
}

export function HostMonitorItem({ theme, openPopover }: PluginSidebarItemProps) {
  const palette = useMemo(() => usagePalette(theme), [theme]);
  const { data, isError } = useHostMonitorStats();
  const [available, setAvailable] = useState<number | null>(null);
  const [pctSlot, setPctSlot] = useState<number | null>(null);
  const [diskSlot, setDiskSlot] = useState<number | null>(null);
  const [rttSlot, setRttSlot] = useState<number | null>(null);
  const onAvailable = useCallback((e: LayoutChangeEvent) => setAvailable(layoutWidth(e)), []);
  const onPctTemplate = useCallback((e: LayoutChangeEvent) => setPctSlot(Math.ceil(layoutWidth(e))), []);
  const onDiskTemplate = useCallback((e: LayoutChangeEvent) => setDiskSlot(Math.ceil(layoutWidth(e))), []);
  const onRttTemplate = useCallback((e: LayoutChangeEvent) => setRttSlot(Math.ceil(layoutWidth(e))), []);

  if (isError) {
    const ageLabel = data ? ` · ${formatAge(Date.now() - data.measuredAt)}` : "";
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Host status: offline${ageLabel}`}
        onPress={() => openPopover(HostMonitorPopover)}
        style={triggerStyle(palette)}
      >
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: ICON_GAP }}>
          <Icon name="WifiOff" size={ICON_SIZE} color={palette.statusDanger} />
          <Text numberOfLines={1} style={{ color: palette.statusDanger, fontSize: FONT_SIZE }}>
            Offline{ageLabel}
          </Text>
        </View>
      </Pressable>
    );
  }

  if (!data?.stats) return <HostMonitorSkeleton palette={palette} />;

  const metrics = metricsOf(data.stats, data.rttMs);
  const slots: SlotWidths = {
    pct: pctSlot ?? ESTIMATED_PCT_SLOT,
    disk: diskSlot ?? ESTIMATED_DISK_SLOT,
    rtt: rttSlot ?? ESTIMATED_RTT_SLOT,
  };
  const layout = chooseLayout(available, metrics, slots);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={describe(data.stats, data.rttMs)}
      onPress={() => openPopover(HostMonitorPopover)}
      style={triggerStyle(palette)}
    >
      <View
        style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", overflow: "hidden" }}
        onLayout={onAvailable}
      >
        <MetricLine palette={palette} layout={layout} slots={slots} />
      </View>
      <View
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{ position: "absolute", top: 0, left: 0, width: 10_000, opacity: 0 }}
      >
        <Text onLayout={onPctTemplate} style={TEMPLATE_STYLE}>
          {PCT_TEMPLATE}
        </Text>
        <Text onLayout={onDiskTemplate} style={TEMPLATE_STYLE}>
          {DISK_TEMPLATE}
        </Text>
        <Text onLayout={onRttTemplate} style={TEMPLATE_STYLE}>
          {RTT_TEMPLATE}
        </Text>
      </View>
    </Pressable>
  );
}

function Divider({ palette }: { palette: UsagePalette }) {
  return <View style={{ height: 1, backgroundColor: palette.border }} />;
}

function SectionHeader({
  palette,
  icon,
  label,
  value,
  valueColor,
}: {
  palette: UsagePalette;
  icon: string;
  label: string;
  value: string;
  valueColor?: string;
}) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: ICON_GAP }}>
      <Icon name={icon} size={ICON_SIZE} color={palette.foregroundMuted} />
      <Text numberOfLines={1} style={{ flex: 1, color: palette.foregroundMuted, fontSize: FONT_SIZE }}>
        {label}
      </Text>
      <Text
        style={{
          color: valueColor ?? palette.foreground,
          fontSize: FONT_SIZE,
          fontWeight: "500",
          fontVariant: ["tabular-nums"],
        }}
      >
        {value}
      </Text>
    </View>
  );
}

function PreviewRow({
  palette,
  icon,
  label,
  value,
  valueColor,
  values,
  barColor,
  detail,
  windowLabel,
  summaryLabel,
}: {
  palette: UsagePalette;
  icon: string;
  label: string;
  value: string;
  valueColor?: string;
  values: readonly number[];
  barColor: string | ((value: number) => string);
  detail?: ReactNode;
  windowLabel?: string;
  summaryLabel?: string;
}) {
  return (
    <View style={{ gap: 4 }}>
      <SectionHeader palette={palette} icon={icon} label={label} value={value} valueColor={valueColor} />
      {detail}
      <View style={{ gap: 3 }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "flex-end",
            height: SPARKLINE_HEIGHT + 6,
            padding: 3,
            gap: 1,
            borderRadius: 5,
            backgroundColor: palette.surface2,
          }}
        >
          {values.map((v, index) => (
            <View
              key={index}
              style={{
                flex: 1,
                height: Math.max(2, (Math.min(Math.max(v, 0), 100) / 100) * SPARKLINE_HEIGHT),
                borderRadius: 1,
                backgroundColor: typeof barColor === "function" ? barColor(v) : barColor,
                opacity: 0.85,
              }}
            />
          ))}
        </View>
        {windowLabel || summaryLabel ? (
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <Text style={{ color: palette.foregroundMuted, fontSize: TINY_FONT, fontVariant: ["tabular-nums"] }}>
              {windowLabel ?? ""}
            </Text>
            <Text style={{ color: palette.foregroundMuted, fontSize: TINY_FONT, fontVariant: ["tabular-nums"] }}>
              {summaryLabel ?? ""}
            </Text>
          </View>
        ) : null}
      </View>
    </View>
  );
}

function cpuDetailNode(
  palette: UsagePalette,
  sample: HostStats["current"],
  loadAverage: HostStats["loadAverage"],
  cpuCount: number,
): ReactNode {
  const [one, five, fifteen] = loadAverage;
  const pct = (load: number) => formatLoadPercent(load, cpuCount);
  const loadText = `avg 1m ${pct(one)} · 5m ${pct(five)} · 15m ${pct(fifteen)}`;
  const warnings: string[] = [];
  if (sample.stealPercent && sample.stealPercent >= STEAL_WARN_PCT) warnings.push(`steal ${formatPercent(sample.stealPercent)}`);
  if (sample.iowaitPercent && sample.iowaitPercent >= IOWAIT_WARN_PCT) warnings.push(`iowait ${formatPercent(sample.iowaitPercent)}`);
  return (
    <Text style={{ paddingLeft: DETAIL_INDENT, color: palette.foregroundMuted, fontSize: SMALL_FONT, fontVariant: ["tabular-nums"] }}>
      <Text style={{ color: severityColor(palette, loadSeverity(one, cpuCount)) }}>{loadText}</Text>
      {warnings.length > 0 ? <Text style={{ color: palette.statusWarning }}>{` · ${warnings.join(" · ")}`}</Text> : null}
    </Text>
  );
}

function memoryDetailNode(palette: UsagePalette, memory: HostStats["memory"]): ReactNode {
  const lead: string[] = [];
  if (memory.cachedBytes && memory.cachedBytes > 0) lead.push(`Cached ${formatBytes(memory.cachedBytes)}`);
  if (memory.pressure) lead.push(`pressure ${memory.pressure}`);
  const swapPct = swapPercent(memory);
  if (lead.length === 0 && swapPct === null) return null;
  return (
    <Text
      numberOfLines={1}
      style={{ paddingLeft: DETAIL_INDENT, color: palette.foregroundMuted, fontSize: SMALL_FONT, fontVariant: ["tabular-nums"] }}
    >
      {lead.join(" · ")}
      {lead.length > 0 && swapPct !== null ? " · " : ""}
      {swapPct !== null ? (
        <Text style={{ color: severityColor(palette, percentSeverity(swapPct)) }}>
          Swap {formatBytesPair(memory.swapUsedBytes ?? 0, memory.swapTotalBytes ?? 0)}
        </Text>
      ) : null}
    </Text>
  );
}

function DiskSection({ palette, disks }: { palette: UsagePalette; disks: HostStats["disks"] }) {
  const isApfs = disks.some((disk) => disk.fsType === "apfs");

  if (disks.length === 1) {
    const [disk] = disks;
    if (!disk) return null;
    const percent = diskPercent(disk);
    const sev = percentSeverity(percent);
    return (
      <View style={{ gap: 5 }}>
        <SectionHeader
          palette={palette}
          icon="HardDrive"
          label={`Disk ${disk.mount} · ${formatBytes(disk.availableBytes)} free`}
          value={formatPercent(percent)}
          valueColor={severityColor(palette, sev, palette.foreground)}
        />
        <Text style={{ paddingLeft: DETAIL_INDENT, color: palette.foregroundMuted, fontSize: SMALL_FONT, fontVariant: ["tabular-nums"] }}>
          {formatBytesPair(disk.usedBytes, disk.totalBytes)}
          {isApfs ? " · APFS container" : ""}
        </Text>
        <Meter palette={palette} percent={percent} severity={sev} height={5} />
      </View>
    );
  }

  const total = sumDisks(disks);
  return (
    <View style={{ gap: 6 }}>
      <SectionHeader
        palette={palette}
        icon="HardDrive"
        label={`Disks · ${formatBytes(total.availableBytes)} free`}
        value={formatPercent(total.percent)}
      />
      {isApfs ? (
        <Text style={{ paddingLeft: DETAIL_INDENT, color: palette.foregroundMuted, fontSize: SMALL_FONT }}>
          APFS container: all volumes sharing it
        </Text>
      ) : null}
      {disks.map((disk) => {
        const percent = diskPercent(disk);
        const sev = percentSeverity(percent);
        return (
          <View key={disk.mount} style={{ gap: 3, paddingLeft: DETAIL_INDENT }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: ICON_GAP }}>
              <Text numberOfLines={1} ellipsizeMode="middle" style={{ flex: 1, color: palette.foreground, fontSize: SMALL_FONT }}>
                {disk.mount}
              </Text>
              <Text style={{ color: palette.foregroundMuted, fontSize: SMALL_FONT, fontVariant: ["tabular-nums"] }}>
                {formatBytesPair(disk.usedBytes, disk.totalBytes)} ·{" "}
                <Text style={{ color: severityColor(palette, sev, palette.foreground) }}>{formatPercent(percent)}</Text>
              </Text>
            </View>
            <Meter palette={palette} percent={percent} severity={sev} height={4} />
          </View>
        );
      })}
    </View>
  );
}

function HostSwitcher({
  palette,
  peers,
  activeServerId,
  onSelect,
}: {
  palette: UsagePalette;
  peers: readonly HostMonitorPeerOption[];
  activeServerId: string | null;
  onSelect: (serverId: string) => void;
}) {
  if (peers.length <= 1) return null;
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        gap: 4,
        padding: 3,
        borderRadius: 6,
        backgroundColor: palette.surface2,
      }}
    >
      {peers.map((peer) => {
        const active = peer.serverId === activeServerId;
        return (
          <Pressable
            key={peer.serverId}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            onPress={() => onSelect(peer.serverId)}
            style={{
              flexGrow: 1,
              paddingHorizontal: 8,
              paddingVertical: 4,
              borderRadius: 4,
              alignItems: "center",
              backgroundColor: active ? palette.surface1 : "transparent",
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                fontSize: SMALL_FONT,
                fontWeight: active ? "600" : "400",
                color: active ? palette.foreground : palette.foregroundMuted,
              }}
            >
              {peer.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function HostMonitorPopover({ theme, layout }: PluginPopoverProps) {
  const palette = useMemo(() => usagePalette(theme), [theme]);
  const { data, isError, peers, activeServerId, selectServerId } = useHostMonitorStats();
  const rootStyle = {
    gap: 10,
    padding: layout.compact ? 16 : 14,
    minWidth: 288,
    backgroundColor: palette.surface1,
  };

  if (!data?.stats) {
    return (
      <View style={rootStyle}>
        <HostSwitcher palette={palette} peers={peers} activeServerId={activeServerId} onSelect={selectServerId} />
        <Text style={{ color: isError ? palette.statusDanger : palette.foregroundMuted, fontSize: FONT_SIZE }}>
          {isError ? "Host unreachable" : "Loading..."}
        </Text>
      </View>
    );
  }

  const { stats, rttMs, measuredAt, rttHistory } = data;
  const { current, history, memory, disks } = stats;
  const cpuValues = history.map((s) => s.cpuPercent);
  const ramValues = history.map((s) => s.memoryPercent);
  const cpuStats = seriesStats(cpuValues);
  const ramStats = seriesStats(ramValues);
  const rttStats = seriesStats(rttHistory);
  const windowLabel = history.length > 0 ? formatAge(history.length * stats.sampleIntervalMs) : undefined;
  const rttWindowLabel = rttHistory.length > 0 ? formatAge(rttHistory.length * stats.sampleIntervalMs) : undefined;

  const ramSev = memorySeverity(memory);
  const latencySev = isError ? "critical" : rttSeverity(rttMs);
  const roleLabel = stats.role === "vps" ? "VPS" : stats.role === "workstation" ? "Local" : null;
  const roleBadge = [roleLabel, formatPlatformShort(stats.platform)].filter(Boolean).join(" · ");
  const percentBarColor = (value: number) => severityColor(palette, percentSeverity(value), palette.accent);

  return (
    <View style={rootStyle}>
      <HostSwitcher palette={palette} peers={peers} activeServerId={activeServerId} onSelect={selectServerId} />
      <View style={{ gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Text numberOfLines={1} style={{ flex: 1, color: palette.foreground, fontSize: FONT_SIZE + 1, fontWeight: "600" }}>
            {stats.hostname}
          </Text>
          {roleBadge ? (
            <Text numberOfLines={1} style={{ color: palette.foregroundMuted, fontSize: SMALL_FONT }}>
              {roleBadge}
            </Text>
          ) : null}
        </View>
        <Text style={{ color: palette.foregroundMuted, fontSize: SMALL_FONT, fontVariant: ["tabular-nums"] }}>
          up {formatUptime(stats.uptimeSeconds)}
        </Text>
        {isError ? (
          <Text style={{ color: palette.statusDanger, fontSize: SMALL_FONT }}>
            Offline · last sample {formatAge(Date.now() - measuredAt)} ago
          </Text>
        ) : null}
      </View>
      <Divider palette={palette} />
      <PreviewRow
        palette={palette}
        icon="Cpu"
        label={`CPU · ${stats.cpuCount} ${stats.cpuCount === 1 ? "core" : "cores"}`}
        value={formatPercent(current.cpuPercent)}
        valueColor={severityColor(palette, percentSeverity(current.cpuPercent), palette.foreground)}
        barColor={percentBarColor}
        values={cpuValues}
        detail={cpuDetailNode(palette, current, stats.loadAverage, stats.cpuCount)}
        windowLabel={windowLabel}
        summaryLabel={cpuStats ? `peak ${formatPercent(cpuStats.max)}` : undefined}
      />
      <PreviewRow
        palette={palette}
        icon="MemoryStick"
        label={`RAM · ${formatBytesPair(memory.usedBytes, memory.totalBytes)}`}
        value={formatPercent(memoryPercent(memory))}
        valueColor={severityColor(palette, ramSev, palette.foreground)}
        barColor={memory.pressure ? severityColor(palette, ramSev, palette.accent) : percentBarColor}
        values={ramValues}
        detail={memoryDetailNode(palette, memory)}
        windowLabel={windowLabel}
        summaryLabel={ramStats ? `peak ${formatPercent(ramStats.max)}` : undefined}
      />
      <PreviewRow
        palette={palette}
        icon={isError ? "WifiOff" : "Wifi"}
        label="Latency"
        value={isError ? "Offline" : formatRtt(rttMs)}
        valueColor={severityColor(palette, latencySev, palette.foreground)}
        barColor={severityColor(palette, latencySev, palette.accent)}
        values={scaleToCeiling(rttHistory, 100)}
        windowLabel={rttWindowLabel}
        summaryLabel={rttStats ? `avg ${formatRtt(rttStats.avg)} · max ${formatRtt(rttStats.max)}` : undefined}
      />
      {disks.length > 0 ? (
        <>
          <Divider palette={palette} />
          <DiskSection palette={palette} disks={disks} />
        </>
      ) : null}
    </View>
  );
}
