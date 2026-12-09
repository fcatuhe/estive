import type { PluginClientContext, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import { createChimePlayer } from "./client/player.ts";
import { chimeEvents } from "./shared/chime.ts";

const RECONNECT_MS = 2_000;

export default function contribute(client: PluginClientContext) {
  const play = createChimePlayer((source) => client.playAudio(source));
  let stopped = false;
  let handle: PluginSubscriptionHandle | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  function connect() {
    if (stopped) return;
    handle = client.subscribe(
      chimeEvents,
      {},
      (event) => {
        play(event.kind);
      },
      {
        onClosed() {
          handle = null;
          if (stopped) return;
          timer = setTimeout(connect, RECONNECT_MS);
        },
      },
    );
  }

  connect();

  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    handle?.release();
  };
}
