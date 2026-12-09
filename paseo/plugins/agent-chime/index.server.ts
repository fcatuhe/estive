import type { PluginServerContext } from "@getpaseo/plugin/server";
import { chimeForPermission, chimeForTurnAfter, createChimeBus } from "./server/bus.ts";
import { chimeEvents } from "./shared/chime.ts";

export default function contribute(server: PluginServerContext) {
  const bus = createChimeBus();

  server.handle(chimeEvents, (_input, { push, signal }) => {
    const unsubscribe = bus.subscribe((event) => {
      void push(event).catch(() => {});
    });
    signal.addEventListener("abort", unsubscribe, { once: true });
  });

  const stopTurn = server.addHook("agent.turn.after", async (payload) => {
    const kind = chimeForTurnAfter(payload);
    if (kind) bus.emit({ kind, agentId: payload.agent.id });
  });

  const stopPermission = server.addHook("agent.permission.before", async (payload) => {
    const kind = chimeForPermission(payload);
    if (kind) bus.emit({ kind, agentId: payload.agent.id });
  });

  return () => {
    stopTurn();
    stopPermission();
  };
}
