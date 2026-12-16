import type { PluginClientContext } from "@getpaseo/plugin/client";
import { chimeDevice, chimePinnedOnlyDevice } from "../device-settings.ts";
import { createChimePlayer } from "./player.ts";
import {
  createAgentChimeTracker,
  createWorkspacePinChecker,
  focusedAgentIdFromLayout,
  shouldPlayChimeForWorkspace,
  shouldSuppressChime,
} from "./tracker.ts";
import { readWebFocusContext } from "./web.ts";

export default function contribute(client: PluginClientContext) {
  const play = createChimePlayer((source) => client.playAudio(source));
  const tracker = createAgentChimeTracker();
  const pinnedOnly = () => chimePinnedOnlyDevice.enabled();
  const isWorkspacePinned = createWorkspacePinChecker(async (workspaceId) => {
    const workspace = await client.paseo.workspaces.ref(workspaceId).refresh();
    return workspace?.pinnedAt != null;
  });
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
    if (!kind || !chimeDevice.enabled()) return;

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

    if (!pinnedOnly()) {
      play(kind);
      return;
    }

    void shouldPlayChimeForWorkspace({
      workspaceId: update.agent.workspaceId,
      pinnedOnly,
      isStopped: () => stopped,
      isWorkspacePinned,
    }).then((allowed) => {
      if (allowed && !stopped && chimeDevice.enabled()) play(kind);
    });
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
