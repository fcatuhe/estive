import { Text, View } from "react-native";
import type { UsageDisplayAs } from "../../shared/usage-pace/preferences.ts";
import type { UsageTone, UsageWindow } from "../../shared/usage-pace/usage.ts";
import { UsageDatapointLine } from "./datapoint-line.tsx";
import { formatDisplayPct, formatProviderUsageLabel, formatResetLabel, formatResetTime } from "./format.ts";
import { UsageMeter } from "./meter.tsx";
import { displayPercent, usedPercent } from "./model.ts";
import { type Pace, paceLine, windowPace } from "./pace.ts";
import { UsagePinGlyph, UsagePinRow, type UsagePinProps } from "./pin-row.tsx";
import { useRelativeTimeTick, useSurface } from "./surface.tsx";
import { windowTone } from "./tone.ts";

export function UsageWindowBar({
  window,
  displayAs,
  retained = false,
  forecastAt,
  ...pin
}: UsagePinProps & {
  retained?: boolean;
  forecastAt: string | null;
  window: UsageWindow;
  displayAs: UsageDisplayAs;
}) {
  const shownPct = displayPercent(window, displayAs);
  const used = usedPercent(window);
  const now = useRelativeTimeTick({ enabled: window.runsOutAt != null || window.resetsAt != null });
  const pace = windowPace(window, now, forecastAt);
  const limitReached = forecastAt !== null && used != null && used >= 100 && (!window.resetsAt || Date.parse(window.resetsAt) > now);
  const countdown = formatResetLabel(window.resetsAt, retained, now);
  const exactTime = formatResetTime(window.resetsAt, now);

  const value = shownPct != null ? formatDisplayPct(shownPct, displayAs) : "—";
  const datapoints = [countdown, exactTime, limitReached && !pace?.exhausted ? "Limit reached" : null];
  const tone: UsageTone = limitReached ? "danger" : windowTone(window);

  return (
    <UsagePinRow pin={pin} value={value} trailing={datapoints.filter(Boolean).join(" · ")}>
      <WindowRowContent
        label={formatProviderUsageLabel(window.id, window.label)}
        value={value}
        datapoints={datapoints}
        percent={shownPct ?? 0}
        tone={tone}
        pace={pace}
        displayAs={displayAs}
        pinnable={pin.pinnable}
        pinned={pin.pinned}
      />
    </UsagePinRow>
  );
}

function WindowRowContent({
  label,
  value,
  datapoints,
  percent,
  tone,
  pace,
  displayAs,
  pinnable,
  pinned,
}: {
  label: string;
  value: string;
  datapoints: readonly (string | null)[];
  percent: number;
  tone: UsageTone;
  pace: Pace | null;
  displayAs: UsageDisplayAs;
  pinnable: boolean;
  pinned: boolean;
}) {
  const { colors } = useSurface();
  return (
    <>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text style={{ flex: 1, color: colors.foreground, fontSize: 12, fontWeight: "500" }} numberOfLines={1}>
          {label}
        </Text>
        <Text style={{ flexShrink: 0, color: colors.foreground, fontSize: 12 }} numberOfLines={1}>
          {value}
        </Text>
        {pinnable ? <UsagePinGlyph pinned={pinned} /> : null}
      </View>
      <UsageMeter percent={percent} tone={tone} pace={pace} displayAs={displayAs} />
      <UsageDatapointLine datapoints={datapoints} />
      {pace ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }} numberOfLines={1}>
          {paceLine(pace)}
        </Text>
      ) : null}
    </>
  );
}
