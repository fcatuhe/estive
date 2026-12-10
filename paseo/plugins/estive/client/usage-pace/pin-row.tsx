import { Icon } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useMemo } from "react";
import { Pressable, View } from "react-native";
import { TooltipBubble, TooltipText, useHoverTooltip } from "./chrome.tsx";
import { usagePinRowLabel } from "./model.ts";
import { useSurface } from "./surface.tsx";

/** How a card row pins its window or balance to the sidebar Usage item. */
export interface UsagePinProps {
  pinnable: boolean;
  pinned: boolean;
  onTogglePin: () => void;
  /** What the row pins, naming the source and row: "Pin Claude Session". */
  pinLabel: string;
}

export function UsagePinRow({
  pin,
  value,
  trailing,
  children,
}: {
  pin: UsagePinProps;
  value: string;
  trailing: string | null;
  children: ReactNode;
}) {
  const accessibilityState = useMemo(() => ({ checked: pin.pinned }), [pin.pinned]);
  if (!pin.pinnable) return <View style={rowStyle}>{children}</View>;
  return (
    <Pressable
      onPress={pin.onTogglePin}
      accessibilityRole="checkbox"
      accessibilityLabel={usagePinRowLabel({ pinLabel: pin.pinLabel, value, trailing })}
      accessibilityState={accessibilityState}
      aria-checked={pin.pinned}
      style={rowStyle}
    >
      {children}
    </Pressable>
  );
}

/** Sits last in a pinnable row's label line. */
export function UsagePinGlyph({ pinned }: { pinned: boolean }) {
  const { colors } = useSurface();
  const hover = useHoverTooltip();
  return (
    <View style={{ width: 12, alignItems: "center" }} onPointerEnter={hover.show} onPointerLeave={hover.hide}>
      <Icon icon={{ svg: pinned ? PINNED_SVG : PIN_SVG }} size={12} color={pinned ? colors.foreground : colors.foregroundMuted} />
      {hover.shown ? (
        <TooltipBubble side="top">
          <TooltipText text={pinned ? "Unpin" : "Pin"} />
        </TooltipBubble>
      ) : null}
    </View>
  );
}

const rowStyle = { gap: 3, paddingVertical: 6 };

const PIN_PATHS =
  '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>';
const pinSvg = (fill: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="${fill}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${PIN_PATHS}</svg>`;
const PIN_SVG = pinSvg("none");
const PINNED_SVG = pinSvg("currentColor");
