import type { TimelineRow, TurnPhase, TurnRate } from "../shared/rate.ts";

export const DEFAULT_CHARS_PER_TOKEN = 3.6;
export const LIVE_STALE_MS = 1000;
export const MIN_WINDOW_MS = 100;
export const MIN_LIVE_CHARS = 4;
export const MAX_PLAUSIBLE_TOK_PER_SEC = 600;

export interface UsageLike {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
}

interface TextState {
  accumulated: string;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function isCumulativeProvider(provider: string | null): boolean {
  return provider === "codex";
}

function sameUsageTuple(a: UsageLike | null, b: UsageLike): boolean {
  if (!a) return false;
  return (
    (a.outputTokens ?? null) === (b.outputTokens ?? null) &&
    (a.inputTokens ?? null) === (b.inputTokens ?? null) &&
    (a.cachedInputTokens ?? null) === (b.cachedInputTokens ?? null)
  );
}

function usageDelta(next: number | undefined, prev: number): { delta: number; nextPrev: number } {
  if (typeof next !== "number" || !Number.isFinite(next) || next < 0) {
    return { delta: 0, nextPrev: prev };
  }
  return next >= prev ? { delta: next - prev, nextPrev: next } : { delta: next, nextPrev: next };
}

function textGrowth(prev: TextState | undefined, incoming: string): { delta: number; next: TextState } {
  if (!incoming) return { delta: 0, next: prev ?? { accumulated: "" } };
  if (!prev) return { delta: incoming.length, next: { accumulated: incoming } };
  if (prev.accumulated.length >= 4 && incoming.startsWith(prev.accumulated)) {
    const delta = incoming.length - prev.accumulated.length;
    return { delta, next: { accumulated: incoming } };
  }
  if (prev.accumulated.length >= 16 && incoming === prev.accumulated) {
    return { delta: 0, next: prev };
  }
  return { delta: incoming.length, next: { accumulated: prev.accumulated + incoming } };
}

export interface AgentMeter {
  seedUsage(usage: UsageLike | null | undefined): void;
  setProvider(provider: string | null | undefined): void;
  setModel(model: string | null | undefined): void;
  setThinking(thinking: string | null | undefined): void;
  turnStarted(at: number, turnId: string | null): boolean;
  textChunk(at: number, key: string, text: string): void;
  toolStarted(at: number, callId: string): void;
  toolEnded(at: number, callId: string): void;
  permissionStarted(at: number, id: string): void;
  permissionEnded(at: number, id: string): void;
  clearOpenWaits(at: number): void;
  usageUpdated(at: number, usage: UsageLike): void;
  turnEnded(at: number, phase: "completed" | "failed" | "canceled", usage?: UsageLike | null): TimelineRow | null;
  reconcileUsage(usage: UsageLike | null | undefined): TimelineRow | null;
  snapshot(at: number): TurnRate;
  isRunning(): boolean;
  hasFirstToken(): boolean;
  currentTurnId(): string | null;
}

export function createAgentMeter(calibration: Map<string, number> = new Map()): AgentMeter {
  let phase: TurnPhase = "idle";
  let turnId: string | null = null;
  let provider: string | null = null;
  let model: string | null = null;
  let thinking: string | null = null;

  let startedAt: number | null = null;
  let endedAt: number | null = null;
  let firstTokenAt: number | null = null;
  let lastTextAt: number | null = null;
  let waitMsAtLastText = 0;

  let totalChars = 0;
  let stepChars = 0;
  let unreportedChars = 0;
  let exactOutputTokens = 0;
  let turnInputTokens = 0;
  let turnCachedTokens = 0;
  let sawInputUsage = false;
  let steps = 0;

  let prevUsageOut = 0;
  let prevUsageIn = 0;
  let prevUsageCached = 0;
  let lastAcceptedUsage: UsageLike | null = null;
  let turnUsageSnapshot: UsageLike | null = null;
  let baselineReady = false;

  const activeTools = new Set<string>();
  let toolWaitStart: number | null = null;
  let toolWaitMs = 0;

  const activePermissions = new Set<string>();
  let userWaitStart: number | null = null;
  let userWaitMs = 0;

  const textStates = new Map<string, TextState>();

  function charsPerToken(): number {
    return (model ? calibration.get(model) : undefined) ?? DEFAULT_CHARS_PER_TOKEN;
  }

  function recordCalibration(chars: number, tokens: number): void {
    if (!model || chars < 40 || tokens < 10) return;
    if (chars / charsPerToken() < tokens * 0.5) return;
    const ratio = clamp(chars / tokens, 1.5, 8.0);
    const existing = calibration.get(model);
    calibration.set(model, existing === undefined ? ratio : existing * 0.75 + ratio * 0.25);
  }

  function currentWaitMs(at: number): number {
    const openTool = toolWaitStart !== null ? Math.max(0, at - toolWaitStart) : 0;
    const openUser = userWaitStart !== null ? Math.max(0, at - userWaitStart) : 0;
    return toolWaitMs + userWaitMs + openTool + openUser;
  }

  function currentEstimatedTokens(): number {
    const cpt = charsPerToken();
    return exactOutputTokens > 0 ? exactOutputTokens + Math.round(unreportedChars / cpt) : Math.round(totalChars / cpt);
  }

  function computeLiveTokPerSec(at: number): number | null {
    if (phase !== "running" || toolWaitStart !== null || userWaitStart !== null || firstTokenAt === null || startedAt === null) {
      return null;
    }
    if (lastTextAt === null || at - lastTextAt > LIVE_STALE_MS) return 0;
    if (exactOutputTokens === 0 && totalChars < MIN_LIVE_CHARS) return 0;
    const netModelMs = Math.max(0, lastTextAt - startedAt - waitMsAtLastText);
    if (netModelMs < MIN_WINDOW_MS) return 0;
    const tokens = currentEstimatedTokens();
    if (tokens <= 0) return 0;
    const rate = tokens / (netModelMs / 1000);
    return rate <= MAX_PLAUSIBLE_TOK_PER_SEC ? rate : 0;
  }

  function applyUsage(at: number, usage: UsageLike, allowClosedReconcile = false): boolean {
    const hasCoreNumbers = usage.outputTokens !== undefined || usage.inputTokens !== undefined || usage.cachedInputTokens !== undefined;
    if (!hasCoreNumbers) return false;

    const cumulative = isCumulativeProvider(provider);

    if (!baselineReady) {
      prevUsageOut = usage.outputTokens ?? 0;
      prevUsageIn = usage.inputTokens ?? 0;
      prevUsageCached = usage.cachedInputTokens ?? 0;
      lastAcceptedUsage = {
        inputTokens: usage.inputTokens,
        cachedInputTokens: usage.cachedInputTokens,
        outputTokens: usage.outputTokens,
      };
      baselineReady = true;
      if (phase !== "running") return false;
      if (cumulative) return false;
    }

    if (phase !== "running" && !allowClosedReconcile) return false;

    if (sameUsageTuple(lastAcceptedUsage, usage) || sameUsageTuple(turnUsageSnapshot, usage)) {
      return false;
    }

    let deltaOut = 0;
    let deltaIn = 0;
    let deltaCached = 0;

    if (cumulative) {
      const out = usageDelta(usage.outputTokens, prevUsageOut);
      const inp = usageDelta(usage.inputTokens, prevUsageIn);
      const cached = usageDelta(usage.cachedInputTokens, prevUsageCached);
      prevUsageOut = out.nextPrev;
      prevUsageIn = inp.nextPrev;
      prevUsageCached = cached.nextPrev;
      deltaOut = out.delta;
      deltaIn = inp.delta;
      deltaCached = cached.delta;
    } else if (turnUsageSnapshot === null) {
      deltaOut =
        typeof usage.outputTokens === "number" && Number.isFinite(usage.outputTokens) && usage.outputTokens >= 0 ? usage.outputTokens : 0;
      deltaIn =
        typeof usage.inputTokens === "number" && Number.isFinite(usage.inputTokens) && usage.inputTokens >= 0 ? usage.inputTokens : 0;
      deltaCached =
        typeof usage.cachedInputTokens === "number" && Number.isFinite(usage.cachedInputTokens) && usage.cachedInputTokens >= 0
          ? usage.cachedInputTokens
          : 0;
    } else {
      const out = usageDelta(usage.outputTokens, turnUsageSnapshot.outputTokens ?? 0);
      const inp = usageDelta(usage.inputTokens, turnUsageSnapshot.inputTokens ?? 0);
      const cached = usageDelta(usage.cachedInputTokens, turnUsageSnapshot.cachedInputTokens ?? 0);
      deltaOut = out.delta;
      deltaIn = inp.delta;
      deltaCached = cached.delta;
    }

    lastAcceptedUsage = {
      inputTokens: usage.inputTokens,
      cachedInputTokens: usage.cachedInputTokens,
      outputTokens: usage.outputTokens,
    };
    turnUsageSnapshot = lastAcceptedUsage;

    if (usage.inputTokens !== undefined || usage.cachedInputTokens !== undefined) {
      sawInputUsage = true;
      turnInputTokens += deltaIn;
      turnCachedTokens += deltaCached;
    }

    if (deltaOut > 0) {
      if (firstTokenAt === null) firstTokenAt = at;
      exactOutputTokens += deltaOut;
      steps += 1;
      recordCalibration(stepChars, deltaOut);
      stepChars = 0;
      unreportedChars = 0;
    }

    return deltaOut > 0 || deltaIn > 0 || deltaCached > 0;
  }

  function closeOpenWaits(at: number): void {
    if (toolWaitStart !== null) {
      toolWaitMs += Math.max(0, at - toolWaitStart);
      toolWaitStart = null;
    }
    activeTools.clear();

    if (userWaitStart !== null) {
      userWaitMs += Math.max(0, at - userWaitStart);
      userWaitStart = null;
    }
    activePermissions.clear();
  }

  function buildRow(at: number): TimelineRow {
    const end = endedAt ?? at;
    const durationMs = startedAt !== null ? Math.max(0, end - startedAt) : 0;
    const totalToolWait = toolWaitMs + (toolWaitStart !== null ? Math.max(0, at - toolWaitStart) : 0);
    const totalUserWait = userWaitMs + (userWaitStart !== null ? Math.max(0, at - userWaitStart) : 0);

    const ttftMs = startedAt !== null && firstTokenAt !== null ? Math.max(0, firstTokenAt - startedAt) : null;
    const netModelMs = Math.max(0, durationMs - totalToolWait - totalUserWait);
    const decodeMs = ttftMs !== null ? Math.max(0, netModelMs - ttftMs) : netModelMs;

    const estimated = exactOutputTokens === 0;
    const outputTokens = estimated ? Math.round(totalChars / charsPerToken()) : exactOutputTokens;

    let tokPerSec: number | null = null;
    if (netModelMs >= MIN_WINDOW_MS && outputTokens > 0) {
      const rate = outputTokens / (netModelMs / 1000);
      if (rate <= MAX_PLAUSIBLE_TOK_PER_SEC) tokPerSec = rate;
    }

    const totalInput = turnInputTokens + turnCachedTokens;
    const cacheHitRatio = sawInputUsage && totalInput > 0 ? turnCachedTokens / totalInput : null;

    return {
      tokPerSec,
      ttftMs,
      decodeMs,
      toolWaitMs: totalToolWait,
      userWaitMs: totalUserWait,
      durationMs,
      outputTokens,
      inputTokens: sawInputUsage ? totalInput : null,
      cachedTokens: sawInputUsage && turnCachedTokens > 0 ? turnCachedTokens : null,
      cacheHitRatio,
      steps: steps > 0 ? steps : outputTokens > 0 ? 1 : 0,
      estimated,
      model,
      thinking,
    };
  }

  return {
    seedUsage(usage) {
      if (usage) {
        prevUsageOut = usage.outputTokens ?? 0;
        prevUsageIn = usage.inputTokens ?? 0;
        prevUsageCached = usage.cachedInputTokens ?? 0;
        lastAcceptedUsage = {
          inputTokens: usage.inputTokens,
          cachedInputTokens: usage.cachedInputTokens,
          outputTokens: usage.outputTokens,
        };
      }
      baselineReady = true;
    },

    setProvider(next) {
      if (next) provider = next;
    },

    setModel(next) {
      if (next) model = next;
    },

    setThinking(next) {
      if (next !== undefined) thinking = next;
    },

    turnStarted(at, nextTurnId) {
      if (phase === "running") {
        if (turnId === null && nextTurnId !== null) turnId = nextTurnId;
        return false;
      }
      phase = "running";
      turnId = nextTurnId;
      startedAt = at;
      endedAt = null;
      firstTokenAt = null;
      lastTextAt = null;
      waitMsAtLastText = 0;

      totalChars = 0;
      stepChars = 0;
      unreportedChars = 0;
      exactOutputTokens = 0;
      turnInputTokens = 0;
      turnCachedTokens = 0;
      sawInputUsage = false;
      steps = 0;
      turnUsageSnapshot = null;

      activeTools.clear();
      toolWaitStart = null;
      toolWaitMs = 0;

      activePermissions.clear();
      userWaitStart = null;
      userWaitMs = 0;

      textStates.clear();
      return true;
    },

    textChunk(at, key, text) {
      if (phase !== "running") return;
      const { delta, next } = textGrowth(textStates.get(key), text);
      textStates.set(key, next);
      if (delta <= 0) return;

      if (firstTokenAt === null) firstTokenAt = at;
      lastTextAt = at;
      waitMsAtLastText = currentWaitMs(at);

      totalChars += delta;
      stepChars += delta;
      unreportedChars += delta;
    },

    toolStarted(at, callId) {
      if (phase !== "running" || activeTools.has(callId)) return;
      if (firstTokenAt === null) firstTokenAt = at;
      activeTools.add(callId);
      if (toolWaitStart === null) toolWaitStart = at;
    },

    toolEnded(at, callId) {
      if (phase !== "running" || !activeTools.delete(callId)) return;
      if (activeTools.size === 0 && toolWaitStart !== null) {
        toolWaitMs += Math.max(0, at - toolWaitStart);
        toolWaitStart = null;
      }
    },

    permissionStarted(at, id) {
      if (phase !== "running" || activePermissions.has(id)) return;
      activePermissions.add(id);
      if (userWaitStart === null) userWaitStart = at;
    },

    permissionEnded(at, id) {
      if (phase !== "running" || !activePermissions.delete(id)) return;
      if (activePermissions.size === 0 && userWaitStart !== null) {
        userWaitMs += Math.max(0, at - userWaitStart);
        userWaitStart = null;
      }
    },

    clearOpenWaits(at) {
      if (phase !== "running") return;
      closeOpenWaits(at);
    },

    usageUpdated(at, usage) {
      const changed = applyUsage(at, usage);
      if (changed && phase === "running" && firstTokenAt !== null) {
        lastTextAt = at;
        waitMsAtLastText = currentWaitMs(at);
      }
    },

    turnEnded(at, outcome, usage) {
      if (phase !== "running") return null;
      if (usage) applyUsage(at, usage);
      closeOpenWaits(at);
      endedAt = at;
      phase = outcome;

      const row = buildRow(at);
      return outcome === "completed" && row.outputTokens > 0 ? row : null;
    },

    reconcileUsage(usage) {
      if (phase !== "completed" || endedAt === null || !usage) return null;
      if (!applyUsage(endedAt, usage, true)) return null;
      const row = buildRow(endedAt);
      return row.outputTokens > 0 ? row : null;
    },

    snapshot(at) {
      const row = buildRow(at);
      return {
        ...row,
        turnId,
        phase,
        startedAt,
        liveTokPerSec: computeLiveTokPerSec(at),
        tooling: toolWaitStart !== null,
        waiting: userWaitStart !== null,
      };
    },

    isRunning() {
      return phase === "running";
    },

    hasFirstToken() {
      return firstTokenAt !== null;
    },

    currentTurnId() {
      return turnId;
    },
  };
}
