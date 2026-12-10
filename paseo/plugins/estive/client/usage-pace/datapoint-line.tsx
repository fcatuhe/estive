import { Fragment } from "react";
import { Text } from "react-native";
import { useSurface } from "./surface.tsx";

/**
 * The secondary datapoints under a usage meter, separated by " · ": reset countdown, exact reset
 * time, limit status. One line of equal text that wraps at the separators when narrow.
 */
export function UsageDatapointLine({ datapoints }: { datapoints: readonly (string | null)[] }) {
  const { colors } = useSurface();
  const shown = datapoints.filter((datapoint): datapoint is string => Boolean(datapoint));
  if (shown.length === 0) return null;
  return (
    <Text style={{ color: colors.foregroundMuted, fontSize: 12, fontWeight: "normal" }}>
      {shown.map((datapoint, index) => (
        <Fragment key={`${index}:${datapoint}`}>
          {index > 0 ? "\u00a0· " : null}
          <Text>{datapoint}</Text>
        </Fragment>
      ))}
    </Text>
  );
}
