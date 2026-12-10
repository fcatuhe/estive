import { Text, View } from "react-native";
import type { UsageBalance } from "../../shared/usage-pace/usage.ts";
import { UsageDatapointLine } from "./datapoint-line.tsx";
import { formatProviderUsageLabel, formatResetLabel, formatResetTime } from "./format.ts";
import { UsageMeter } from "./meter.tsx";
import { resolveBalance } from "./model.ts";
import { UsagePinGlyph, UsagePinRow, type UsagePinProps } from "./pin-row.tsx";
import { useRelativeTimeTick, useSurface } from "./surface.tsx";

export function UsageBalanceBar({
  balance,
  retained = false,
  ...pin
}: UsagePinProps & {
  balance: UsageBalance;
  retained?: boolean;
}) {
  const { colors } = useSurface();
  const now = useRelativeTimeTick({ enabled: balance.resetsAt != null });
  const { amountText, usedPct } = resolveBalance(balance);
  const tone = balance.tone ?? "default";
  const resetLabel = formatResetLabel(balance.resetsAt, retained, now);
  const resetTime = formatResetTime(balance.resetsAt, now);
  const datapoints = [resetLabel, resetTime];

  return (
    <UsagePinRow pin={pin} value={amountText} trailing={datapoints.filter(Boolean).join(" · ")}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text style={{ flex: 1, color: colors.foreground, fontSize: 12, fontWeight: "500" }} numberOfLines={1}>
          {formatProviderUsageLabel(balance.id, balance.label)}
        </Text>
        <Text style={{ flexShrink: 1, color: colors.foreground, fontSize: 12 }} numberOfLines={1} ellipsizeMode="tail">
          {amountText}
        </Text>
        {pin.pinnable ? <UsagePinGlyph pinned={pin.pinned} /> : null}
      </View>
      {usedPct != null ? <UsageMeter percent={usedPct} tone={tone} /> : null}
      <UsageDatapointLine datapoints={datapoints} />
    </UsagePinRow>
  );
}
