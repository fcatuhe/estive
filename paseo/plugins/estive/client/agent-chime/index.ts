import type { PluginClientContext, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import { type ChimeSettings, chimeSettingsEvents, DEFAULT_CHIME_SETTINGS } from "../../shared/agent-chime/settings.ts";
import { createChimePlayer } from "./player.ts";
import { ChimeSettingsScreen } from "./settings.tsx";
import {
  createAgentChimeTracker,
  createWorkspacePinChecker,
  focusedAgentIdFromLayout,
  shouldPlayChimeForWorkspace,
  shouldSuppressChime,
} from "./tracker.ts";
import { readWebFocusContext } from "./web.ts";

const RECONNECT_MS = 2_000;

export default function contribute(client: PluginClientContext) {
  const stopSettingsScreen = client.addSettingsScreen({
    id: "chime",
    title: "Chime",
    icon: "Bell",
    Component: ChimeSettingsScreen,
  });

  const play = createChimePlayer((source) => client.playAudio(source));
  const tracker = createAgentChimeTracker();
  let latestSettings: ChimeSettings = DEFAULT_CHIME_SETTINGS;
  const pinnedOnly = () => latestSettings.pinnedWorkspacesOnly;
  const isWorkspacePinned = createWorkspacePinChecker(async (workspaceId) => {
    const workspace = await client.paseo.workspaces.ref(workspaceId).refresh();
    return workspace?.pinnedAt != null;
  });
  let stopped = false;
  let selfServerId: string | null = null;
  let releaseSubscription: (() => Promise<void>) | null = null;
  let settingsHandle: PluginSubscriptionHandle | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  function connectSettings() {
    reconnectTimer = null;
    if (stopped) return;
    settingsHandle = client.subscribe(
      chimeSettingsEvents,
      {},
      (next) => {
        if (!stopped) latestSettings = next;
      },
      {
        onClosed() {
          settingsHandle = null;
          if (stopped) return;
          reconnectTimer = setTimeout(connectSettings, RECONNECT_MS);
        },
      },
    );
  }

  connectSettings();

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
      if (allowed && !stopped) play(kind);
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
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    void settingsHandle?.release().catch(() => {});
    unsubscribe();
    void releaseSubscription?.().catch(() => {});
    stopSettingsScreen();
  };
}
