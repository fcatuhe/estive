import type { PluginServerContext } from "@getpaseo/plugin/server";
import { type ChimeSettings, chimeSettings, chimeSettingsEvents, DEFAULT_CHIME_SETTINGS } from "../../shared/agent-chime/settings.ts";

export function registerAgentChimeServer(server: PluginServerContext): () => void {
  const settings = server.registerSettings(chimeSettings);
  const subscribers = new Set<(next: ChimeSettings) => void>();
  let current: ChimeSettings = DEFAULT_CHIME_SETTINGS;
  let stopped = false;

  const apply = (next: ChimeSettings) => {
    if (stopped) return;
    current = next;
    for (const send of subscribers) {
      send(next);
    }
  };

  const ready = settings
    .read()
    .then((state) => {
      apply(state.status === "ready" ? state.values : DEFAULT_CHIME_SETTINGS);
    })
    .catch(() => {
      apply(DEFAULT_CHIME_SETTINGS);
    });

  const stopSettings = settings.subscribe((state) => {
    if (state.status === "ready") {
      apply(state.values);
    }
  });

  server.handle(chimeSettingsEvents, (_input, { push, signal }) => {
    const send = (value: ChimeSettings) => {
      if (signal.aborted) return;
      void push(value).catch(() => {});
    };
    subscribers.add(send);
    void ready.then(() => send(current));
    signal.addEventListener(
      "abort",
      () => {
        subscribers.delete(send);
      },
      { once: true },
    );
  });

  return () => {
    stopped = true;
    stopSettings();
    subscribers.clear();
  };
}
