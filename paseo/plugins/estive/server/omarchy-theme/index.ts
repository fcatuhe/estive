import type { PluginServerContext } from "@getpaseo/plugin/server";
import { type OmarchyThemeSnapshot, omarchyThemeEvents } from "../../shared/omarchy-theme/theme.ts";
import { createThemeWatcher } from "./watcher.ts";

const UNAVAILABLE_SNAPSHOT: OmarchyThemeSnapshot = {
  available: false,
  themeName: null,
  generation: null,
  appearance: null,
  colors: null,
};

export function registerOmarchyThemeServer(server: PluginServerContext, ready: Promise<void>): () => () => void {
  const watcher = createThemeWatcher();
  const subscribers = new Set<(snapshot: OmarchyThemeSnapshot) => void>();
  let enabled = false;
  let unwatch: (() => void) | null = null;

  const pushAll = (snapshot: OmarchyThemeSnapshot) => {
    for (const send of subscribers) {
      send(snapshot);
    }
  };

  server.handle(omarchyThemeEvents, (_input, { push, signal }) => {
    const send = (snapshot: OmarchyThemeSnapshot) => {
      if (signal.aborted) return;
      void push(snapshot).catch(() => {});
    };
    subscribers.add(send);
    void ready.then(() => send(enabled ? watcher.current() : UNAVAILABLE_SNAPSHOT));
    signal.addEventListener(
      "abort",
      () => {
        subscribers.delete(send);
      },
      { once: true },
    );
  });

  return () => {
    enabled = true;
    watcher.start();
    unwatch = watcher.subscribe(pushAll);
    pushAll(watcher.current());

    return () => {
      enabled = false;
      unwatch?.();
      unwatch = null;
      watcher.stop();
      pushAll(UNAVAILABLE_SNAPSHOT);
    };
  };
}
