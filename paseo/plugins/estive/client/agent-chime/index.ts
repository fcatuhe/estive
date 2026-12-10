import type { PluginClientContext } from "@getpaseo/plugin/client";
import { createChimePlayer } from "./player.ts";
import { createAgentChimeTracker, focusedAgentIdFromLayout, shouldSuppressChime } from "./tracker.ts";
import { readWebFocusContext } from "./web.ts";

export default function contribute(client: PluginClientContext) {
  const play = createChimePlayer((source) => client.playAudio(source));
  const tracker = createAgentChimeTracker();
  let stopped = false;
  let selfServerId: string | null = null;
  let releaseSubscription: (() => Promise<void>) | null = null;

  void client.paseo.hosts
    .list()
    .then((directory) => {
      if (!stopped) selfServerId = directory.self.serverId;
    })
    .catch(() => {});

  const unsubscribe = client.paseo.agents.subscribe((update) => {
    if (stopped) return;
    if (update.kind === "remove") {
      tracker.onRemove(update.agentId);
      return;
    }
    const kind = tracker.onUpsert(update.agent);
    if (!kind) return;

    const web = readWebFocusContext();
    if (web && kind === "done" && web.focused) {
      let focusedAgentIdInWorkspace: string | null = null;
      if (update.agent.workspaceId) {
        try {
          focusedAgentIdInWorkspace = focusedAgentIdFromLayout(client.workspaceLayout(update.agent.workspaceId).get());
        } catch {
          focusedAgentIdInWorkspace = null;
        }
      }
      if (
        shouldSuppressChime({
          kind,
          agentId: update.agent.id,
          workspaceId: update.agent.workspaceId,
          selfServerId,
          focused: web.focused,
          pathname: web.pathname,
          focusedAgentIdInWorkspace,
        })
      ) {
        return;
      }
    }

    play(kind);
  });

  void client.paseo.agents
    .list({ subscribe: {} })
    .then((result) => {
      if (stopped) {
        void result.subscription.release().catch(() => {});
        return;
      }
      releaseSubscription = () => result.subscription.release();
      tracker.seed(result.entries.map((entry) => entry.agent));
    })
    .catch(() => {});

  return () => {
    stopped = true;
    unsubscribe();
    void releaseSubscription?.().catch(() => {});
  };
}
