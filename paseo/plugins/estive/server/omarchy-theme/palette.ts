import type { ThemeColors } from "../../shared/omarchy-theme/theme.ts";

export type Rgb = { r: number; g: number; b: number };
export type ResolvedTheme = { appearance: "light" | "dark"; colors: ThemeColors };

const HEX_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export function parseColorsToml(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("[")) continue;
    const match = /^([A-Za-z0-9_]+)\s*=\s*(.+?)\s*$/.exec(line);
    if (!match) continue;
    const [, key, rawValue] = match;
    const quoted = /^"([^"]*)"\s*(?:#.*)?$/.exec(rawValue);
    if (quoted) {
      out[key] = quoted[1];
      continue;
    }
    const bare = /^(.+?)(?:\s+#.*)?$/.exec(rawValue);
    if (bare) out[key] = bare[1].trim();
  }
  return out;
}

export function parseHex(raw: string | undefined): Rgb | null {
  if (!raw) return null;
  const match = HEX_RE.exec(raw.trim());
  if (!match) return null;
  const digits = match[1];
  if (digits.length === 3) {
    return {
      r: Number.parseInt(digits[0] + digits[0], 16) / 255,
      g: Number.parseInt(digits[1] + digits[1], 16) / 255,
      b: Number.parseInt(digits[2] + digits[2], 16) / 255,
    };
  }
  return {
    r: Number.parseInt(digits.slice(0, 2), 16) / 255,
    g: Number.parseInt(digits.slice(2, 4), 16) / 255,
    b: Number.parseInt(digits.slice(4, 6), 16) / 255,
  };
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

export function toHex(rgb: Rgb): string {
  const byte = (v: number) =>
    Math.round(clamp01(v) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${byte(rgb.r)}${byte(rgb.g)}${byte(rgb.b)}`;
}

export function mix(a: Rgb, b: Rgb, weightB: number): Rgb {
  const t = clamp01(weightB);
  return {
    r: a.r + (b.r - a.r) * t,
    g: a.g + (b.g - a.g) * t,
    b: a.b + (b.b - a.b) * t,
  };
}

function linearize(channel: number): number {
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(rgb: Rgb): number {
  return 0.2126 * linearize(rgb.r) + 0.7152 * linearize(rgb.g) + 0.0722 * linearize(rgb.b);
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

function quantize(rgb: Rgb): Rgb {
  return {
    r: Math.round(clamp01(rgb.r) * 255) / 255,
    g: Math.round(clamp01(rgb.g) * 255) / 255,
    b: Math.round(clamp01(rgb.b) * 255) / 255,
  };
}

function ensureContrast(color: Rgb, surfaces: Rgb[], target: Rgb, minRatio: number): Rgb {
  const quantizedSurfaces = surfaces.map(quantize);
  const worst = (candidate: Rgb) => {
    const q = quantize(candidate);
    return Math.min(...quantizedSurfaces.map((surface) => contrastRatio(q, surface)));
  };
  if (worst(color) >= minRatio) return quantize(color);
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 16; i++) {
    const mid = (lo + hi) / 2;
    if (worst(mix(color, target, mid)) >= minRatio) hi = mid;
    else lo = mid;
  }
  return quantize(mix(color, target, hi));
}

const WHITE: Rgb = { r: 1, g: 1, b: 1 };
const BLACK: Rgb = { r: 0, g: 0, b: 0 };

export function resolvePalette(values: Record<string, string>): ResolvedTheme | null {
  const bg = parseHex(values.background);
  const fg = parseHex(values.foreground);
  if (!bg || !fg) return null;

  const appearance: "light" | "dark" =
    values.mode === "light" || values.mode === "dark" ? values.mode : relativeLuminance(bg) > relativeLuminance(fg) ? "light" : "dark";
  const isDark = appearance === "dark";
  const extreme = isDark ? WHITE : BLACK;
  const shadow = isDark ? BLACK : BLACK;

  const darkBg = parseHex(values.dark_background) ?? mix(bg, shadow, isDark ? 0.22 : 0.05);
  const lighterBg = parseHex(values.lighter_background) ?? mix(bg, isDark ? WHITE : BLACK, isDark ? 0.06 : 0.06);
  const selection = parseHex(values.selection) ?? mix(bg, isDark ? WHITE : BLACK, isDark ? 0.12 : 0.11);
  const muted = parseHex(values.muted) ?? mix(bg, fg, 0.22);
  const darkFg = parseHex(values.dark_foreground) ?? mix(fg, bg, 0.45);
  const accentRaw = parseHex(values.accent) ?? parseHex(values.blue) ?? fg;

  const sidebar = contrastRatio(darkBg, bg) >= 1.04 ? darkBg : mix(bg, shadow, isDark ? 0.18 : 0.045);
  const raisedSeed = isDark ? mix(bg, lighterBg, 0.65) : mix(bg, darkBg, 0.45);
  const raised = contrastRatio(raisedSeed, bg) >= 1.04 ? raisedSeed : mix(bg, isDark ? WHITE : BLACK, isDark ? 0.05 : 0.03);
  const controlSeed = isDark ? lighterBg : darkBg;
  const control = contrastRatio(controlSeed, bg) >= 1.08 ? controlSeed : mix(bg, isDark ? WHITE : BLACK, isDark ? 0.08 : 0.06);
  const surface3 = selection;
  const surface4 = mix(selection, extreme, 0.14);
  const sidebarHover = isDark ? mix(sidebar, lighterBg, 0.55) : mix(sidebar, selection, 0.5);
  const sidebarSelected = selection;

  const borderSeed = mix(bg, muted, isDark ? 0.72 : 0.6);
  const border = ensureContrast(borderSeed, [bg, raised], extreme, 1.25);

  const primarySurfaces = [bg, raised, control, sidebar];
  const foreground = ensureContrast(fg, primarySurfaces, extreme, 7.0);
  const mutedForeground = ensureContrast(darkFg, [bg, raised, sidebar], foreground, 4.5);
  const foregroundExtraMuted = ensureContrast(mix(mutedForeground, bg, 0.35), [bg, sidebar], foreground, 3.0);
  const accent = ensureContrast(accentRaw, [bg, raised, sidebar], extreme, 4.5);

  return {
    appearance,
    colors: {
      background: toHex(bg),
      foreground: toHex(foreground),
      raised: toHex(raised),
      control: toHex(control),
      border: toHex(border),
      accent: toHex(accent),
      mutedForeground: toHex(mutedForeground),
      ring: toHex(accent),
      sidebar: toHex(sidebar),
      sidebarHover: toHex(sidebarHover),
      sidebarSelected: toHex(sidebarSelected),
      surface3: toHex(surface3),
      surface4: toHex(surface4),
      foregroundExtraMuted: toHex(foregroundExtraMuted),
    },
  };
}
