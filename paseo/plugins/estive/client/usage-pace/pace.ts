import type { UsageWindow } from "../../shared/usage-pace/usage.ts";
import { clampPct, formatRunsOutIn } from "./format.ts";
import { usedPercent } from "./model.ts";

export type PaceStage = "on_pace" | "reserve" | "deficit";
export type PaceTone = "success" | "warning" | "danger";

export interface Pace {
  expectedPct: number;
  deltaPct: number;
  stage: PaceStage;
  exhausted: boolean;
  canProject: boolean;
  runsOutInMs: number | null;
  mayHaveRunOut: boolean;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MAX_CLOCK_SKEW_MS = 5 * MINUTE;

/**
 * Computes window pace across the entire active window (0%–100% elapsed, 0%–100% used) so the
 * elapsed tick and pace tone never disappear early in a window, at high usage, or at 100%.
 * Linear run-out projection waits until a small initial sample has elapsed so early readings
 * don't extrapolate noisy run-out times.
 */
export function windowPace(window: UsageWindow, now: number, sampledAt?: string | null): Pace | null {
  if (sampledAt === null) return null;
  const used = usedPercent(window);
  if (used == null || !Number.isFinite(used) || used < 0 || !window.resetsAt) return null;
  const resetsAt = Date.parse(window.resetsAt);
  if (!Number.isFinite(resetsAt) || resetsAt <= now) return null;

  const duration = windowDurationMs(window, resetsAt);
  if (duration == null) return null;

  const parsedSample = sampledAt !== undefined ? Date.parse(sampledAt) : Number.NaN;
  const sampled = Number.isFinite(parsedSample) ? parsedSample : now;
  const rawUntilReset = resetsAt - sampled;
  if (rawUntilReset <= 0 || rawUntilReset > duration + MAX_CLOCK_SKEW_MS) return null;

  const untilReset = Math.min(rawUntilReset, duration);
  const elapsed = duration - untilReset;
  const expectedPct = clampPct((elapsed / duration) * 100);
  const actual = clampPct(used);
  const exhausted = actual >= 100;
  const deltaPct = actual - expectedPct;

  const minimumElapsed = Math.max(MINUTE, Math.min(duration * 0.01, HOUR));
  const canProject = !exhausted && elapsed >= minimumElapsed;
  const runsOutAt = canProject ? runsOutTimestamp(window, actual, elapsed, untilReset, sampled, resetsAt) : null;
  const runsOutInMs = runsOutAt == null ? null : Math.max(0, runsOutAt - now);

  return {
    expectedPct,
    deltaPct,
    stage: stageOf(deltaPct),
    exhausted,
    canProject,
    runsOutInMs,
    mayHaveRunOut: runsOutAt != null && runsOutAt <= now,
  };
}

export function windowDurationMs(window: string | Pick<UsageWindow, "id" | "durationSeconds">, resetsAt: number): number | null {
  if (typeof window !== "string") {
    const reported = window.durationSeconds;
    if (reported != null && Number.isFinite(reported) && reported > 0) return reported * 1000;
  }
  const id = typeof window === "string" ? window : window.id;
  const period = id.slice(id.lastIndexOf(":") + 1).toLowerCase();

  const seconds = /(?:^|[-_])(\d+)s$/.exec(period);
  if (seconds) return Number(seconds[1]) * 1000;
  const hours = /(?:^|[-_])(\d+)h$/.exec(period);
  if (hours) return Number(hours[1]) * HOUR;
  const days = /(?:^|[-_])(\d+)d$/.exec(period);
  if (days) return Number(days[1]) * DAY;

  if (period === "five_hour" || period === "five-hour" || /(?:^|[-_])five[-_]hour(?:$|[-_])/.test(period)) {
    return 5 * HOUR;
  }
  if (period.startsWith("weekly") || /(?:^|[-_])weekly(?:$|[-_])/.test(period)) return 7 * DAY;
  if (period.startsWith("daily") || /(?:^|[-_])daily(?:$|[-_])/.test(period)) return DAY;
  if (period.startsWith("monthly") || /(?:^|[-_])monthly(?:$|[-_])/.test(period)) {
    return resetsAt - oneMonthBefore(resetsAt);
  }
  return null;
}

function oneMonthBefore(at: number): number {
  const date = new Date(at);
  date.setUTCMonth(date.getUTCMonth() - 1);
  return date.getTime();
}

function stageOf(deltaPct: number): PaceStage {
  if (Math.abs(deltaPct) <= 2) return "on_pace";
  return deltaPct > 0 ? "deficit" : "reserve";
}

export function paceTone(pace: Pace): PaceTone {
  if (pace.exhausted) return "danger";
  if (pace.deltaPct <= 2) return "success";
  return pace.deltaPct <= 12 ? "warning" : "danger";
}

/** Tick position (%) and pixel offset so a 2px tick stays inside [0%, 100%] without clipping. */
export function paceTickLayout(expectedPct: number, displayAs: "used" | "remaining", widthPx = 2): { leftPct: number; marginLeft: number } {
  const leftPct = clampPct(displayAs === "used" ? expectedPct : 100 - expectedPct);
  return { leftPct, marginLeft: leftPct === 0 ? 0 : -(leftPct / 100) * widthPx };
}

function runsOutTimestamp(
  window: UsageWindow,
  actual: number,
  elapsed: number,
  untilReset: number,
  sampled: number,
  resetsAt: number,
): number | null {
  if (window.runsOutAt) {
    const supplied = Date.parse(window.runsOutAt);
    if (Number.isFinite(supplied) && supplied < resetsAt) return supplied;
  }
  if (actual === 0) return null;
  const left = ((100 - actual) / actual) * elapsed;
  return left >= untilReset ? null : sampled + left;
}

/** "Pace: 6% in reserve · Lasts until reset", "Pace: 9% in deficit · Runs out in 1h 20m", or "Pace: On pace". */
export function paceLine(pace: Pace): string {
  const outlook = outlookLabel(pace);
  return outlook ? `Pace: ${paceLabel(pace)} · ${outlook}` : `Pace: ${paceLabel(pace)}`;
}

export function paceLabel(pace: Pace): string {
  const delta = Math.round(Math.abs(pace.deltaPct));
  if (pace.stage === "on_pace" || delta === 0) return "On pace";
  return pace.stage === "deficit" ? `${delta}% in deficit` : `${delta}% in reserve`;
}

export function outlookLabel(pace: Pace): string | null {
  if (pace.exhausted) return "Limit reached";
  if (!pace.canProject) return null;
  if (pace.runsOutInMs == null) return "Lasts until reset";
  if (pace.mayHaveRunOut) return "May have run out";
  const runsOut = formatRunsOutIn(pace.runsOutInMs);
  return runsOut.charAt(0).toUpperCase() + runsOut.slice(1);
}
