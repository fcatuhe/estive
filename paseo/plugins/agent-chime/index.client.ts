import type { PluginClientContext } from "@getpaseo/plugin/client";
import { createChimePlayer } from "./client/player.ts";
import { createAgentChimeTracker } from "./client/tracker.ts";

export default function contribute(client: PluginClientContext) {
  const play = createChimePlayer((source) => client.playAudio(source));
  const tracker = createAgentChimeTracker();
  let stopped = false;

  const unsubscribe = client.paseo.agents.subscribe((update) => {
    if (stopped) return;
    if (update.kind === "remove") {
      tracker.onRemove(update.agentId);
      return;
    }
    const kind = tracker.onUpsert(update.agent);
    if (kind) play(kind);
  });

  void client.paseo.agents
    .list()
    .then((result) => {
      if (!stopped) tracker.seed(result.entries.map((entry) => entry.agent));
    })
    .catch(() => {});

  return () => {
    stopped = true;
    unsubscribe();
  };
}
