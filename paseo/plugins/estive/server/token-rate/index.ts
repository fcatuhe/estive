import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createRateTracker } from "./tracker.ts";
import { type TurnRate, tokenRateSubscription } from "../../shared/token-rate/rate.ts";

type RateSubscriber = {
  agentId: string;
  paseo: Parameters<typeof createRateTracker>[0];
  push: (snapshot: TurnRate) => Promise<void>;
  signal: AbortSignal;
  unsub: (() => void) | null;
};

export function registerTokenRateServer(server: PluginServerContext): () => () => void {
  const subscribers = new Set<RateSubscriber>();
  let tracker: ReturnType<typeof createRateTracker> | null = null;
  let booted = false;
  let enabled = false;

  function ensureTracker(paseo: Parameters<typeof createRateTracker>[0]) {
    if (!tracker) {
      tracker = createRateTracker(paseo);
    }
    if (!booted) {
      booted = true;
      void tracker.attachOpenAgents();
    }
    return tracker;
  }

  function bindSubscriber(sub: RateSubscriber) {
    if (!enabled || sub.signal.aborted || sub.unsub) return;
    const active = ensureTracker(sub.paseo);
    sub.unsub = active.subscribe(sub.agentId, (snapshot) => {
      if (sub.signal.aborted) return;
      void sub.push(snapshot).catch(() => {});
    });
  }

  server.handle(tokenRateSubscription, ({ agentId }, { paseo, push, signal }) => {
    const sub: RateSubscriber = { agentId, paseo, push, signal, unsub: null };
    subscribers.add(sub);
    bindSubscriber(sub);
    signal.addEventListener(
      "abort",
      () => {
        sub.unsub?.();
        sub.unsub = null;
        subscribers.delete(sub);
      },
      { once: true },
    );
  });

  return () => {
    enabled = true;
    for (const sub of subscribers) {
      bindSubscriber(sub);
    }
    const cleanups = [
      server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
        if (agent.background) return;
        ensureTracker(paseo).attach(agent.id, { provider: agent.provider, lastUsage: null, fresh: true });
      }),
      server.addHook("agent.turn.before", async ({ agent, turnId }, { paseo }) => {
        if (agent.background) return;
        await ensureTracker(paseo).onTurnBefore(agent.id, agent.provider, turnId);
      }),
      server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
        if (agent.background) return;
        await ensureTracker(paseo).onTurnAfter(agent.id, turnId, outcome.kind);
      }),
      server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
        if (agent.background) return;
        ensureTracker(paseo).onPermissionBefore(agent.id, request.id);
      }),
      server.addHook("agent.permission.after", async ({ agent, requestId }, { paseo }) => {
        if (agent.background) return;
        ensureTracker(paseo).onPermissionAfter(agent.id, requestId);
      }),
      server.addHook("agent.close.after", async ({ agent }) => {
        tracker?.detach(agent.id);
      }),
      server.addHook("agent.archive.after", async ({ agent }) => {
        tracker?.detach(agent.id);
      }),
    ];

    return () => {
      enabled = false;
      for (const stop of cleanups) stop();
      for (const sub of subscribers) {
        sub.unsub?.();
        sub.unsub = null;
      }
      tracker?.dispose();
      tracker = null;
      booted = false;
    };
  };
}
