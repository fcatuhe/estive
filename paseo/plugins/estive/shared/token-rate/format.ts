import type { TimelineRow, TurnRate } from "./rate.ts";

export const LIVE_STEP_MS = 500;

export function quantizeLiveMs(elapsedMs: number): number {
  return Math.floor(Math.max(0, elapsedMs) / LIVE_STEP_MS) * LIVE_STEP_MS;
}

export function liveToolMs(rate: Pick<TurnRate, "toolWaitMs" | "tooling">, receivedAt: number, now: number): number {
  return rate.toolWaitMs + (rate.tooling ? Math.max(0, now - receivedAt) : 0);
}

export function displayToolMs(rate: Pick<TurnRate, "toolWaitMs" | "tooling">, receivedAt: number, now: number, floorMs = 0): number {
  if (!rate.tooling) return rate.toolWaitMs;
  return Math.max(floorMs, quantizeLiveMs(liveToolMs(rate, receivedAt, now)));
}

export function formatRate(rate: number, estimated = false): string {
  const prefix = estimated ? "≈" : "";
  const formatted = rate >= 100 ? Math.round(rate).toString() : rate.toFixed(1);
  return `${prefix}${formatted} tok/s`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0.0s";
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const rem = Math.round(seconds - minutes * 60);
  return rem === 60 ? `${minutes + 1}m 0s` : `${minutes}m ${rem}s`;
}

export function formatTokens(count: number, estimated = false): string {
  const prefix = estimated ? "≈" : "";
  if (count < 1000) return `${prefix}${Math.round(count)}`;
  if (count < 100_000) return `${prefix}${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${prefix}${Math.round(count / 1000)}k`;
  return `${prefix}${(count / 1_000_000).toFixed(2)}M`;
}

export function formatPercent(ratio: number): string {
  return `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`;
}

export function formatLiveStatus(current: TurnRate, now?: number): string | null {
  if (current.phase !== "running") return null;

  const parts: string[] = [];
  if (current.ttftMs !== null) {
    parts.push(`TTFT ${formatDuration(current.ttftMs)}`);
  } else if (current.startedAt !== null && now !== undefined) {
    parts.push(`TTFT ${formatDuration(Math.max(0, now - current.startedAt))}`);
  }

  if (current.toolWaitMs > 0 || current.tooling) parts.push(`tool ${formatDuration(current.toolWaitMs)}`);

  if (current.waiting || current.tooling) {
    parts.push(formatRate(0, false));
  } else if (current.ttftMs !== null || current.toolWaitMs > 0 || current.userWaitMs > 0 || current.steps > 0) {
    const rate = current.liveTokPerSec ?? 0;
    parts.push(formatRate(rate, rate > 0 && current.estimated));
  }

  return parts.length > 0 ? parts.join(" · ") : null;
}

export function formatTimelineSummary(row: TimelineRow): string {
  const parts: string[] = [];
  if (row.ttftMs !== null) parts.push(`TTFT ${formatDuration(row.ttftMs)}`);
  if (row.tokPerSec !== null) parts.push(formatRate(row.tokPerSec, row.estimated));
  if (row.outputTokens > 0) parts.push(`${formatTokens(row.outputTokens, row.estimated)} out`);
  if (row.cacheHitRatio !== null && row.cacheHitRatio >= 0.01) {
    parts.push(`${formatPercent(row.cacheHitRatio)} cached`);
  }
  return parts.join(" · ");
}

export function formatTimelineDetails(row: TimelineRow): string {
  const parts: string[] = [];
  if (row.inputTokens !== null) parts.push(`in ${formatTokens(row.inputTokens)}`);
  if (row.ttftMs !== null) parts.push(`TTFT ${formatDuration(row.ttftMs)}`);
  if (row.decodeMs > 0) parts.push(`decode ${formatDuration(row.decodeMs)}`);
  if (row.toolWaitMs > 0) parts.push(`tool ${formatDuration(row.toolWaitMs)}`);
  if (row.durationMs > 0) parts.push(`total ${formatDuration(row.durationMs)}`);
  if (row.steps > 1) parts.push(`${row.steps} calls`);
  if (row.model) parts.push(row.thinking ? `${row.model} (${row.thinking})` : row.model);
  return parts.join(" · ");
}
