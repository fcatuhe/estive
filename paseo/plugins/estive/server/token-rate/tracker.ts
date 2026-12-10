import type { PaseoApi } from "@getpaseo/client";
import type { AgentStreamEvent } from "@getpaseo/protocol/agent-types";
import { TOKEN_RATE_TIMELINE_KIND, TOKEN_RATE_TIMELINE_VERSION, type TimelineRow, type TurnRate } from "../../shared/token-rate/rate.ts";
import { type AgentMeter, type UsageLike, createAgentMeter } from "./meter.ts";

const STREAM_THROTTLE_MS = 150;
const STALE_TICK_MS = 400;
const RECONCILE_RETRY_MS = 350;

interface TrackedAgent {
  meter: AgentMeter;
  unsubscribe: (() => void) | null;
  ready: Promise<void> | null;
  subscribers: Set<(snapshot: TurnRate) => void>;
  tickTimer: ReturnType<typeof setInterval> | null;
  lastPushedAt: number;
  lastCompletedTurnKey: string | null;
  reasoningBlockId: number;
  assistantBlockId: number;
  lastTimelineType: string | null;
  /** The running turn was started by a stray stream event, not by Paseo saying a turn began. */
  inferredTurn: boolean;
  /** The last turn that ended, so its late chunks do not start another. */
  endedTurnId: string | null;
  /** Recently ended turns, so a late end event for one does not end the turn running now. */
  endedTurnIds: Set<string>;
}

interface InitialAgentInfo {
  provider?: string | null;
  model?: string | null;
  thinking?: string | null;
  status?: string | null;
  lastUsage?: UsageLike | null;
  /** Just created, so no usage means none yet; otherwise it means unknown (a restored agent). */
  fresh?: boolean;
}

function isUnknownAgentError(error: unknown): boolean {
  return error instanceof Error && /Unknown agent|not found/i.test(error.message);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createRateTracker(paseo: PaseoApi) {
  const calibration = new Map<string, number>();
  const agents = new Map<string, TrackedAgent>();
  let disposed = false;

  function ensureAgent(agentId: string): TrackedAgent {
    let entry = agents.get(agentId);
    if (entry) return entry;
    entry = {
      meter: createAgentMeter(calibration),
      unsubscribe: null,
      ready: null,
      subscribers: new Set(),
      tickTimer: null,
      lastPushedAt: 0,
      lastCompletedTurnKey: null,
      reasoningBlockId: 0,
      assistantBlockId: 0,
      lastTimelineType: null,
      inferredTurn: false,
      endedTurnId: null,
      endedTurnIds: new Set(),
    };
    agents.set(agentId, entry);
    return entry;
  }

  function broadcast(entry: TrackedAgent, force = false): void {
    if (entry.subscribers.size === 0) return;
    const now = Date.now();
    if (!force && now - entry.lastPushedAt < STREAM_THROTTLE_MS) return;
    entry.lastPushedAt = now;
    const snap = entry.meter.snapshot(now);
    for (const listener of entry.subscribers) {
      listener(snap);
    }
  }

  function syncTicker(entry: TrackedAgent): void {
    const shouldTick = entry.meter.isRunning() && entry.meter.hasFirstToken() && entry.subscribers.size > 0;
    if (shouldTick && entry.tickTimer === null) {
      entry.tickTimer = setInterval(() => {
        if (!entry.meter.isRunning() || !entry.meter.hasFirstToken() || entry.subscribers.size === 0) {
          if (entry.tickTimer !== null) {
            clearInterval(entry.tickTimer);
            entry.tickTimer = null;
          }
          return;
        }
        broadcast(entry, true);
      }, STALE_TICK_MS);
    } else if (!shouldTick && entry.tickTimer !== null) {
      clearInterval(entry.tickTimer);
      entry.tickTimer = null;
    }
  }

  function startTurnIfNeeded(entry: TrackedAgent, at: number, turnId: string | null, inferred = false): boolean {
    if (entry.meter.isRunning() && !inferred && entry.inferredTurn) {
      // Paseo says a turn began while a guessed one runs: a new id means the guess was a stray
      // event, so drop it and measure the real turn; the same id confirms the guess.
      if (turnId !== null && turnId !== entry.meter.currentTurnId()) {
        markTurnEnded(entry, null);
        entry.meter.turnEnded(at, "canceled");
      } else {
        entry.inferredTurn = false;
      }
    }
    const started = entry.meter.turnStarted(at, turnId);
    if (!started) return false;
    entry.inferredTurn = inferred;
    entry.reasoningBlockId = 0;
    entry.assistantBlockId = 0;
    entry.lastTimelineType = null;
    syncTicker(entry);
    broadcast(entry, true);
    return true;
  }

  /** A stream event seen with no turn running starts one, unless it belongs to the turn that just ended. */
  function inferTurn(entry: TrackedAgent, at: number, turnId: string | null): void {
    if (entry.meter.isRunning()) return;
    if (turnId === null || turnId === entry.endedTurnId) return;
    startTurnIfNeeded(entry, at, turnId, true);
  }

  function markTurnEnded(entry: TrackedAgent, turnId: string | null): void {
    entry.endedTurnId = turnId ?? entry.meter.currentTurnId();
    entry.inferredTurn = false;
    for (const id of [turnId, entry.meter.currentTurnId()]) {
      if (id !== null) entry.endedTurnIds.add(id);
    }
    while (entry.endedTurnIds.size > 32) {
      const [oldest] = entry.endedTurnIds;
      entry.endedTurnIds.delete(oldest);
    }
  }

  /** An end event for a turn already ended arrived late, after the next turn began. */
  function isStaleEnd(entry: TrackedAgent, turnId: string | null | undefined): boolean {
    return turnId != null && entry.endedTurnIds.has(turnId) && entry.meter.currentTurnId() !== turnId;
  }

  async function appendTimelineRow(agentId: string, turnKey: string, row: TimelineRow): Promise<void> {
    if (disposed) return;
    try {
      await paseo.agents.ref(agentId).timeline.append({
        type: "plugin",
        id: `turn-${turnKey}`,
        kind: TOKEN_RATE_TIMELINE_KIND,
        version: TOKEN_RATE_TIMELINE_VERSION,
        data: row,
      });
    } catch (error) {
      if (!isUnknownAgentError(error)) {
        console.error("token-rate: timeline.append failed:", error);
      }
    }
  }

  async function reconcileFromAgent(agentId: string, entry: TrackedAgent, turnKey: string): Promise<void> {
    for (const delay of [0, RECONCILE_RETRY_MS]) {
      if (disposed || entry.meter.isRunning() || entry.lastCompletedTurnKey !== turnKey) return;
      if (delay > 0) await sleep(delay);
      if (disposed || entry.meter.isRunning() || entry.lastCompletedTurnKey !== turnKey) return;
      try {
        const ref = paseo.agents.ref(agentId);
        await ref.refresh();
        const fresh = ref.current();
        if (!fresh) return;
        entry.meter.setProvider(fresh.provider);
        entry.meter.setModel(fresh.model);
        entry.meter.setThinking(fresh.thinkingOptionId);
        const reconciled = entry.meter.reconcileUsage(fresh.lastUsage);
        if (reconciled) {
          broadcast(entry, true);
          await appendTimelineRow(agentId, turnKey, reconciled);
          return;
        }
      } catch {
        return;
      }
    }
  }

  function handleStreamEvent(agentId: string, entry: TrackedAgent, event: AgentStreamEvent): void {
    const now = Date.now();
    if ("provider" in event && event.provider) {
      entry.meter.setProvider(event.provider);
    }

    if (event.type === "model_changed") {
      entry.meter.setModel(event.runtimeInfo.model);
      if (event.runtimeInfo.thinkingOptionId !== undefined) {
        entry.meter.setThinking(event.runtimeInfo.thinkingOptionId);
      }
      return;
    }

    if (event.type === "thinking_option_changed") {
      entry.meter.setThinking(event.thinkingOptionId);
      return;
    }

    if (event.type === "turn_started") {
      startTurnIfNeeded(entry, now, event.turnId ?? null);
      return;
    }

    if (event.type === "timeline") {
      const item = event.item;
      if (item.type === "assistant_message" || item.type === "reasoning") {
        inferTurn(entry, now, event.turnId ?? null);
        const isAssistant = item.type === "assistant_message";
        if (entry.lastTimelineType !== item.type) {
          if (isAssistant) entry.assistantBlockId += 1;
          else entry.reasoningBlockId += 1;
        }
        entry.lastTimelineType = item.type;
        const key = isAssistant ? (item.messageId ? `a:${item.messageId}` : `a:${entry.assistantBlockId}`) : `r:${entry.reasoningBlockId}`;
        const beforeRate = entry.meter.snapshot(now).liveTokPerSec;
        const hadFirst = entry.meter.hasFirstToken();
        entry.meter.textChunk(now, key, item.text);
        const afterRate = entry.meter.snapshot(now).liveTokPerSec;
        const becameActive =
          (!hadFirst && entry.meter.hasFirstToken()) || (!(beforeRate && beforeRate > 0) && Boolean(afterRate && afterRate > 0));
        if (becameActive) {
          syncTicker(entry);
          broadcast(entry, true);
        } else {
          broadcast(entry, false);
        }
        return;
      }
      if (item.type === "tool_call") {
        if (item.status === "running") inferTurn(entry, now, event.turnId ?? null);
        entry.lastTimelineType = "tool_call";
        if (item.status === "running") {
          entry.meter.toolStarted(now, item.callId);
        } else {
          entry.meter.toolEnded(now, item.callId);
        }
        syncTicker(entry);
        broadcast(entry, true);
        return;
      }
      entry.lastTimelineType = item.type;
      return;
    }

    if (event.type === "permission_requested") {
      entry.meter.permissionStarted(now, event.request.id);
      broadcast(entry, true);
      return;
    }

    if (event.type === "permission_resolved") {
      entry.meter.permissionEnded(now, event.requestId);
      broadcast(entry, true);
      return;
    }

    if (event.type === "usage_updated") {
      if (entry.meter.isRunning()) {
        entry.meter.usageUpdated(now, event.usage);
        broadcast(entry, false);
      } else if (entry.lastCompletedTurnKey) {
        const reconciled = entry.meter.reconcileUsage(event.usage);
        if (reconciled) {
          broadcast(entry, true);
          void appendTimelineRow(agentId, entry.lastCompletedTurnKey, reconciled);
        }
      }
      return;
    }

    if (event.type === "turn_completed") {
      if (isStaleEnd(entry, event.turnId)) return;
      const turnKey = event.turnId ?? entry.meter.currentTurnId() ?? String(now);
      markTurnEnded(entry, event.turnId ?? null);
      const row = entry.meter.turnEnded(now, "completed", event.usage);
      entry.lastCompletedTurnKey = turnKey;
      syncTicker(entry);
      broadcast(entry, true);
      if (row) void appendTimelineRow(agentId, turnKey, row);
      if (!row || row.estimated) void reconcileFromAgent(agentId, entry, turnKey);
      return;
    }

    if (event.type === "turn_failed") {
      if (isStaleEnd(entry, event.turnId)) return;
      markTurnEnded(entry, event.turnId ?? null);
      entry.meter.turnEnded(now, "failed");
      syncTicker(entry);
      broadcast(entry, true);
      return;
    }

    if (event.type === "turn_canceled") {
      if (isStaleEnd(entry, event.turnId)) return;
      markTurnEnded(entry, event.turnId ?? null);
      entry.meter.turnEnded(now, "canceled");
      syncTicker(entry);
      broadcast(entry, true);
    }
  }

  function seedFromInfo(entry: TrackedAgent, info: InitialAgentInfo): void {
    if (info.provider) entry.meter.setProvider(info.provider);
    if (info.model) entry.meter.setModel(info.model);
    if (info.thinking !== undefined) entry.meter.setThinking(info.thinking);
    // A restored agent starts with no usage until its next turn: that is unknown, not zero.
    if ("lastUsage" in info && (info.lastUsage || info.fresh) && !entry.meter.isRunning()) {
      entry.meter.seedUsage(info.lastUsage);
    }
    if (info.status === "running" && !entry.meter.isRunning()) {
      startTurnIfNeeded(entry, Date.now(), null);
    }
  }

  function attach(agentId: string, initial?: InitialAgentInfo): TrackedAgent {
    const entry = ensureAgent(agentId);
    if (entry.unsubscribe !== null || disposed) {
      if (initial) seedFromInfo(entry, initial);
      return entry;
    }

    const ref = paseo.agents.ref(agentId);
    const snapshot = ref.current();
    if (initial) {
      seedFromInfo(entry, initial);
    } else if (snapshot) {
      seedFromInfo(entry, {
        provider: snapshot.provider,
        model: snapshot.model,
        thinking: snapshot.thinkingOptionId,
        status: snapshot.status,
        lastUsage: snapshot.lastUsage ?? null,
      });
    }

    const sub = ref.timeline.subscribe((payload) => {
      if (disposed) return;
      const ev = payload.event;
      if (ev.type === "subscription_restored") {
        entry.meter.clearOpenWaits(Date.now());
        broadcast(entry, true);
        return;
      }
      if (ev.type === "replacement" || ev.type === "rewind" || ev.type === "error") {
        return;
      }
      handleStreamEvent(agentId, entry, ev);
    });
    entry.unsubscribe = () => {
      sub();
    };
    entry.ready = sub.ready.catch((error) => {
      if (!disposed && !isUnknownAgentError(error)) {
        console.error("token-rate: timeline.subscribe failed:", error);
      }
    });

    if (!snapshot && !(initial && "lastUsage" in initial)) {
      void ref
        .refresh()
        .then(() => {
          if (disposed) return;
          const fresh = ref.current();
          if (!fresh) return;
          seedFromInfo(entry, {
            provider: fresh.provider,
            model: fresh.model,
            thinking: fresh.thinkingOptionId,
            status: fresh.status,
            lastUsage: fresh.lastUsage ?? null,
          });
        })
        .catch(() => {});
    }

    return entry;
  }

  return {
    attach,

    async onTurnBefore(agentId: string, provider: string, turnId: string | null) {
      const entry = attach(agentId, { provider });
      startTurnIfNeeded(entry, Date.now(), turnId);
      if (entry.ready) await entry.ready;
    },

    async onTurnAfter(agentId: string, turnId: string | null, outcome: "completed" | "failed" | "canceled") {
      const entry = agents.get(agentId);
      if (!entry) return;
      if (!entry.meter.isRunning()) {
        if (outcome === "completed" && entry.lastCompletedTurnKey) {
          const current = entry.meter.snapshot(Date.now());
          if (current.estimated) {
            await reconcileFromAgent(agentId, entry, entry.lastCompletedTurnKey);
          }
        }
        return;
      }

      let latestUsage: UsageLike | null = null;
      if (outcome === "completed") {
        try {
          const ref = paseo.agents.ref(agentId);
          await ref.refresh();
          const fresh = ref.current();
          if (fresh) {
            entry.meter.setProvider(fresh.provider);
            entry.meter.setModel(fresh.model);
            entry.meter.setThinking(fresh.thinkingOptionId);
            latestUsage = fresh.lastUsage ?? null;
          }
        } catch {
          latestUsage = null;
        }
      }
      if (!entry.meter.isRunning() || isStaleEnd(entry, turnId)) return;
      const now = Date.now();
      const turnKey = turnId ?? entry.meter.currentTurnId() ?? String(now);
      markTurnEnded(entry, turnId);
      const row = entry.meter.turnEnded(now, outcome, latestUsage);
      if (outcome === "completed") entry.lastCompletedTurnKey = turnKey;
      syncTicker(entry);
      broadcast(entry, true);
      if (row) await appendTimelineRow(agentId, turnKey, row);
    },

    onPermissionBefore(agentId: string, requestId: string) {
      const entry = agents.get(agentId);
      if (!entry) return;
      entry.meter.permissionStarted(Date.now(), requestId);
      broadcast(entry, true);
    },

    onPermissionAfter(agentId: string, requestId: string) {
      const entry = agents.get(agentId);
      if (!entry) return;
      entry.meter.permissionEnded(Date.now(), requestId);
      broadcast(entry, true);
    },

    detach(agentId: string) {
      const entry = agents.get(agentId);
      if (!entry) return;
      if (entry.tickTimer !== null) clearInterval(entry.tickTimer);
      entry.unsubscribe?.();
      agents.delete(agentId);
    },

    subscribe(agentId: string, listener: (snapshot: TurnRate) => void): () => void {
      const entry = attach(agentId);
      entry.subscribers.add(listener);
      listener(entry.meter.snapshot(Date.now()));
      syncTicker(entry);
      return () => {
        entry.subscribers.delete(listener);
        syncTicker(entry);
      };
    },

    async attachOpenAgents() {
      try {
        const result = await paseo.agents.list({ scope: "active" });
        for (const item of result.entries) {
          const agent = item.agent;
          if (agent.background || agent.status === "closed") continue;
          attach(agent.id, {
            provider: agent.provider,
            model: agent.model,
            thinking: agent.thinkingOptionId ?? null,
            status: agent.status,
            lastUsage: agent.lastUsage ?? null,
          });
        }
      } catch (error) {
        if (!disposed) console.error("token-rate: failed to list agents:", error);
      }
    },

    dispose() {
      disposed = true;
      for (const entry of agents.values()) {
        if (entry.tickTimer !== null) clearInterval(entry.tickTimer);
        entry.unsubscribe?.();
      }
      agents.clear();
    },
  };
}
