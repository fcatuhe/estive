import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginPopoverProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useCallback, useState } from "react";
import { type LayoutChangeEvent, Pressable, type PressableStateCallbackType, Text, View, type ViewStyle } from "react-native";
import {
  diskPercent,
  formatAge,
  formatBytes,
  formatPercent,
  formatRtt,
  formatUptime,
  type HostStats,
  memoryPercent,
  memorySeverity,
  percentSeverity,
  rttSeverity,
  type Severity,
  scaleToCeiling,
  sumDisks,
} from "../../shared/host-monitor/stats.ts";
import { type HostMonitorPeerOption, useHostMonitorStats } from "./use-host-stats.ts";

const ICON_SIZE = 14;
const FONT_SIZE = 12;
const ICON_GAP = 6;
const METRIC_GAP = 10;
const MIN_METER_WIDTH = 16;
const METER_GAP = 4;
const METER_HEIGHT = 6;
const MIN_FILL_WIDTH = 2;
const TEXT_GAP = 4;
const SLOT_TEMPLATES = ["100%", "999ms"];
const ESTIMATED_SLOT_WIDTH = FONT_SIZE * 2.8;

type MetricKey = "cpu" | "memory" | "disk" | "rtt";

interface Metric {
  key: MetricKey;
  icon: string;
  text: string;
  percent?: number;
  severity?: Severity;
}

interface LineLayout {
  shown: readonly Metric[];
  meters: boolean;
}

// On a narrow sidebar, drop slow-moving disk first, then RTT; CPU and RAM always stay.
const DROP_ORDER: readonly MetricKey[] = ["disk", "rtt"];

function severityColor(theme: PluginTheme, severity: Severity): string {
  if (severity === "critical") return theme.colors.statusDanger;
  if (severity === "warning") return theme.colors.statusWarning;
  return theme.colors.foregroundMuted;
}

function Meter({
  theme,
  percent,
  severity,
  height,
  style,
}: {
  theme: PluginTheme;
  percent: number;
  severity?: Severity;
  height: number;
  style?: ViewStyle;
}) {
  return (
    <View
      style={[
        {
          height,
          borderRadius: height / 2,
          borderWidth: 1,
          borderColor: theme.colors.border,
          overflow: "hidden",
          backgroundColor: theme.colors.surface2,
        },
        style,
      ]}
    >
      <View
        style={{
          height: "100%",
          width: `${Math.min(Math.max(percent, 0), 100)}%`,
          minWidth: percent > 0 ? MIN_FILL_WIDTH : 0,
          backgroundColor: severityColor(theme, severity ?? percentSeverity(percent)),
        }}
      />
    </View>
  );
}

function Sparkline({ values, color, height }: { values: readonly number[]; color: string; height: number }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-end", height, gap: 1 }}>
      {values.map((value, index) => (
        <View
          key={index}
          style={{
            flex: 1,
            height: Math.max(1, (Math.min(value, 100) / 100) * height),
            backgroundColor: color,
            opacity: 0.6,
          }}
        />
      ))}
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
    {
      key: "memory",
      icon: "MemoryStick",
      text: formatPercent(ram),
      percent: ram,
      severity: memorySeverity(memory),
    },
  ];
  if (disks.length > 0) {
    const { percent } = sumDisks(disks);
    metrics.push({
      key: "disk",
      icon: "HardDrive",
      text: formatPercent(percent),
      percent,
      severity: percentSeverity(percent),
    });
  }
  metrics.push({
    key: "rtt",
    icon: "Wifi",
    text: formatRtt(rttMs),
    severity: rttSeverity(rttMs),
  });
  return metrics;
}

function lineWidth(metrics: readonly Metric[], slotWidth: number): number {
  let width = Math.max(metrics.length - 1, 0) * METRIC_GAP;
  for (const _ of metrics) {
    width += ICON_SIZE + TEXT_GAP + slotWidth;
  }
  return width;
}

function chooseLayout(available: number | null, metrics: readonly Metric[], slotWidth: number): LineLayout {
  let shown = metrics;
  if (available === null) return { shown, meters: false };
  for (const drop of [...DROP_ORDER, null]) {
    const plain = lineWidth(shown, slotWidth);
    const meterCount = shown.filter((m) => m.percent !== undefined).length;
    if (plain + meterCount * (ICON_GAP + MIN_METER_WIDTH + METER_GAP - TEXT_GAP) <= available) {
      return { shown, meters: true };
    }
    if (plain <= available || drop === null) return { shown, meters: false };
    shown = shown.filter((m) => m.key !== drop);
  }
  return { shown, meters: false };
}

function triggerStyle(theme: PluginTheme) {
  return ({ hovered }: PressableStateCallbackType & { hovered?: boolean }) => ({
    width: "100%" as const,
    flexDirection: "row" as const,
    alignItems: "center" as const,
    overflow: "hidden" as const,
    minHeight: 28,
    paddingVertical: 4,
    paddingHorizontal: 8,
    borderRadius: 8,
    backgroundColor: hovered ? theme.colors.surface2 : undefined,
  });
}

function describe(stats: HostStats, rttMs: number): string {
  const { current, memory, disks } = stats;
  const parts = [`CPU ${formatPercent(current.cpuPercent)}`, `memory ${formatPercent(memoryPercent(memory))}`];
  if (memory.pressure) parts.push(`memory pressure ${memory.pressure}`);
  if (disks.length > 0) parts.push(`disk ${formatPercent(sumDisks(disks).percent)}`);
  parts.push(`latency ${formatRtt(rttMs)}`);
  return `Host status: ${parts.join(", ")}`;
}

function layoutWidth(event: LayoutChangeEvent): number {
  return event.nativeEvent.layout.width;
}

function MetricLine({ theme, layout, slotWidth }: { theme: PluginTheme; layout: LineLayout; slotWidth: number }) {
  return layout.shown.map((metric, index) => {
    const metered = layout.meters && metric.percent !== undefined;
    const valueColor =
      metric.severity !== undefined && metric.severity !== "normal"
        ? severityColor(theme, metric.severity)
        : theme.colors.foreground;
    const iconColor =
      metric.key === "rtt" && metric.severity && metric.severity !== "normal"
        ? severityColor(theme, metric.severity)
        : theme.colors.foregroundMuted;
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
        <Icon name={metric.icon} size={ICON_SIZE} color={iconColor} />
        {metered ? (
          <Meter
            theme={theme}
            percent={metric.percent ?? 0}
            severity={metric.severity}
            height={METER_HEIGHT}
            style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: MIN_METER_WIDTH, marginLeft: ICON_GAP }}
          />
        ) : null}
        <Text
          numberOfLines={1}
          style={{
            color: valueColor,
            fontSize: FONT_SIZE,
            fontVariant: ["tabular-nums"],
            width: slotWidth,
            marginLeft: metered ? METER_GAP : TEXT_GAP,
            textAlign: "right",
          }}
        >
          {metric.text}
        </Text>
      </View>
    );
  });
}

export function HostMonitorItem({ theme, openPopover }: PluginSidebarItemProps) {
  const { data, isError } = useHostMonitorStats();
  const [available, setAvailable] = useState<number | null>(null);
  const [measuredSlot, setMeasuredSlot] = useState<number | null>(null);
  const onAvailable = useCallback((e: LayoutChangeEvent) => setAvailable(layoutWidth(e)), []);
  const onTemplate = useCallback((e: LayoutChangeEvent) => {
    const width = Math.ceil(layoutWidth(e));
    setMeasuredSlot((current) => Math.max(current ?? 0, width));
  }, []);

  if (isError) {
    const ageLabel = data ? ` · ${formatAge(Date.now() - data.measuredAt)}` : "";
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Host status: offline${ageLabel}`}
        onPress={() => openPopover(HostMonitorPopover)}
        style={triggerStyle(theme)}
      >
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: ICON_GAP }}>
          <Icon name="WifiOff" size={ICON_SIZE} color={theme.colors.statusDanger} />
          <Text numberOfLines={1} style={{ color: theme.colors.statusDanger, fontSize: FONT_SIZE }}>
            Offline{ageLabel}
          </Text>
        </View>
      </Pressable>
    );
  }

  if (!data?.stats) return null;

  const metrics = metricsOf(data.stats, data.rttMs);
  const slotWidth = measuredSlot ?? ESTIMATED_SLOT_WIDTH;
  const layout = chooseLayout(available, metrics, slotWidth);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={describe(data.stats, data.rttMs)}
      onPress={() => openPopover(HostMonitorPopover)}
      style={triggerStyle(theme)}
    >
      <View
        style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", overflow: "hidden" }}
        onLayout={onAvailable}
      >
        <MetricLine theme={theme} layout={layout} slotWidth={slotWidth} />
      </View>
      <View
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{ position: "absolute", top: 0, left: 0, width: 10_000, opacity: 0 }}
      >
        {SLOT_TEMPLATES.map((template) => (
          <Text
            key={template}
            onLayout={onTemplate}
            style={{ alignSelf: "flex-start", fontSize: FONT_SIZE, fontVariant: ["tabular-nums"] }}
          >
            {template}
          </Text>
        ))}
      </View>
    </Pressable>
  );
}

function Caption({ theme, text }: { theme: PluginTheme; text: string }) {
  return (
    <Text style={{ paddingLeft: ICON_SIZE + ICON_GAP, color: theme.colors.foregroundMuted, fontSize: FONT_SIZE - 1 }}>
      {text}
    </Text>
  );
}

function PreviewRow({
  theme,
  icon,
  label,
  value,
  valueColor,
  color,
  values,
  detail,
}: {
  theme: PluginTheme;
  icon: string;
  label: string;
  value: string;
  valueColor?: string;
  color: string;
  values: readonly number[];
  detail?: string;
}) {
  return (
    <View style={{ gap: 4 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: ICON_GAP }}>
        <Icon name={icon} size={ICON_SIZE} color={theme.colors.foregroundMuted} />
        <Text style={{ flex: 1, color: theme.colors.foregroundMuted, fontSize: FONT_SIZE }}>{label}</Text>
        <Text style={{ color: valueColor ?? theme.colors.foreground, fontSize: FONT_SIZE, fontVariant: ["tabular-nums"] }}>
          {value}
        </Text>
      </View>
      {detail ? <Caption theme={theme} text={detail} /> : null}
      <Sparkline values={values} color={color} height={18} />
    </View>
  );
}

function memoryDetail(memory: HostStats["memory"]): string | undefined {
  const parts: string[] = [];
  if (memory.cachedBytes !== null) parts.push(`Cached files ${formatBytes(memory.cachedBytes)}`);
  if (memory.pressure !== null) parts.push(`pressure ${memory.pressure}`);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function DiskSection({ theme, disks }: { theme: PluginTheme; disks: HostStats["disks"] }) {
  const total = sumDisks(disks);
  return (
    <View style={{ gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: ICON_GAP }}>
        <Icon name="HardDrive" size={ICON_SIZE} color={theme.colors.foregroundMuted} />
        <Text style={{ flex: 1, color: theme.colors.foregroundMuted, fontSize: FONT_SIZE }}>
          Disk · {formatBytes(total.usedBytes)} / {formatBytes(total.totalBytes)}
        </Text>
        <Text style={{ color: theme.colors.foreground, fontSize: FONT_SIZE, fontVariant: ["tabular-nums"] }}>
          {formatPercent(total.percent)}
        </Text>
      </View>
      {disks.some((disk) => disk.fsType === "apfs") ? (
        <Caption theme={theme} text="APFS container: all volumes sharing it" />
      ) : null}
      {disks.length === 1 ? <Meter theme={theme} percent={total.percent} height={METER_HEIGHT - 2} /> : null}
      {disks.length > 1
        ? disks.map((disk) => {
            const percent = diskPercent(disk);
            return (
              <View key={disk.mount} style={{ gap: 3, paddingLeft: ICON_SIZE + ICON_GAP }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: ICON_GAP }}>
                  <Text
                    numberOfLines={1}
                    ellipsizeMode="middle"
                    style={{ flex: 1, color: theme.colors.foreground, fontSize: FONT_SIZE - 1 }}
                  >
                    {disk.mount}
                  </Text>
                  <Text
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: FONT_SIZE - 1,
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {formatBytes(disk.usedBytes)} / {formatBytes(disk.totalBytes)} ·{" "}
                    <Text
                      style={{
                        color:
                          percent >= 70 ? severityColor(theme, percentSeverity(percent)) : theme.colors.foreground,
                      }}
                    >
                      {formatPercent(percent)}
                    </Text>
                  </Text>
                </View>
                <Meter theme={theme} percent={percent} height={METER_HEIGHT - 2} />
              </View>
            );
          })
        : null}
    </View>
  );
}

function HostSwitcher({
  theme,
  peers,
  activeServerId,
  onSelect,
}: {
  theme: PluginTheme;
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
        backgroundColor: theme.colors.surface2,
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
              backgroundColor: active ? theme.colors.surface1 : "transparent",
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                fontSize: FONT_SIZE - 1,
                fontWeight: active ? "600" : "400",
                color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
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
  const { data, isError, peers, activeServerId, selectServerId } = useHostMonitorStats();
  const rootStyle = {
    gap: 10,
    padding: layout.compact ? 16 : 12,
    minWidth: 240,
    backgroundColor: theme.colors.surface1,
  };

  if (!data?.stats) {
    return (
      <View style={rootStyle}>
        <HostSwitcher theme={theme} peers={peers} activeServerId={activeServerId} onSelect={selectServerId} />
        <Text style={{ color: isError ? theme.colors.statusDanger : theme.colors.foregroundMuted, fontSize: FONT_SIZE }}>
          {isError ? "Host unreachable" : "Loading..."}
        </Text>
      </View>
    );
  }

  const { stats, rttMs, measuredAt, rttHistory } = data;
  const { current, history, memory, disks } = stats;
  const latencySeverity = isError ? "critical" : rttSeverity(rttMs);

  return (
    <View style={rootStyle}>
      <HostSwitcher theme={theme} peers={peers} activeServerId={activeServerId} onSelect={selectServerId} />
      <View style={{ gap: 2 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: FONT_SIZE + 1 }}>{stats.hostname}</Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: FONT_SIZE - 1 }}>
          up {formatUptime(stats.uptimeSeconds)} · load {stats.loadAverage.map((n) => n.toFixed(2)).join(" ")}
        </Text>
        {isError ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: FONT_SIZE - 1 }}>
            Offline · last sample {formatAge(Date.now() - measuredAt)} ago
          </Text>
        ) : null}
      </View>
      <PreviewRow
        theme={theme}
        icon="Cpu"
        label={`CPU · ${stats.cpuCount} cores`}
        value={formatPercent(current.cpuPercent)}
        color={severityColor(theme, percentSeverity(current.cpuPercent))}
        values={history.map((s) => s.cpuPercent)}
      />
      <PreviewRow
        theme={theme}
        icon="MemoryStick"
        label={`RAM · ${formatBytes(memory.usedBytes)} / ${formatBytes(memory.totalBytes)}`}
        value={formatPercent(memoryPercent(memory))}
        color={severityColor(theme, memorySeverity(memory))}
        values={history.map((s) => s.memoryPercent)}
        detail={memoryDetail(memory)}
      />
      <PreviewRow
        theme={theme}
        icon={isError ? "WifiOff" : "Wifi"}
        label="Latency"
        value={isError ? "Offline" : formatRtt(rttMs)}
        valueColor={latencySeverity === "normal" ? theme.colors.foreground : severityColor(theme, latencySeverity)}
        color={latencySeverity === "normal" ? theme.colors.accent : severityColor(theme, latencySeverity)}
        values={scaleToCeiling(rttHistory, 100)}
      />
      {disks.length > 0 ? <DiskSection theme={theme} disks={disks} /> : null}
    </View>
  );
}
