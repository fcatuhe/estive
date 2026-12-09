import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createRateTracker } from "./server/tracker.ts";
import { tokenRateSubscription } from "./shared/rate.ts";

export default function contribute(server: PluginServerContext) {
  let tracker: ReturnType<typeof createRateTracker> | null = null;
  let booted = false;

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

  server.handle(tokenRateSubscription, ({ agentId }, { paseo, push, signal }) => {
    const active = ensureTracker(paseo);
    const unsub = active.subscribe(agentId, (snapshot) => {
      if (signal.aborted) return;
      void push(snapshot).catch(() => {});
    });
    signal.addEventListener("abort", unsub, { once: true });
  });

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
    for (const stop of cleanups) stop();
    tracker?.dispose();
    tracker = null;
  };
}
