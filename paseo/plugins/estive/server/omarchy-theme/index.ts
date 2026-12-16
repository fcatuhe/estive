import type { PluginServerContext } from "@getpaseo/plugin/server";
import { type OmarchyThemeSnapshot, omarchyThemeEvents } from "../../shared/omarchy-theme/theme.ts";
import { createThemeWatcher } from "./watcher.ts";

export interface ThemeWatcherLike {
  current(): OmarchyThemeSnapshot;
  subscribe(listener: (snapshot: OmarchyThemeSnapshot) => void): () => void;
  start(): void;
  stop(): void;
}

export function registerOmarchyThemeServer(server: PluginServerContext, watcher: ThemeWatcherLike = createThemeWatcher()): () => void {
  const subscribers = new Set<(snapshot: OmarchyThemeSnapshot) => void>();
  let unwatch: (() => void) | null = null;
  let stopped = false;

  const pushAll = (snapshot: OmarchyThemeSnapshot) => {
    if (stopped) return;
    for (const send of subscribers) {
      send(snapshot);
    }
  };

  const startWatching = () => {
    if (unwatch || stopped) return;
    watcher.start();
    unwatch = watcher.subscribe(pushAll);
  };

  const stopWatching = () => {
    unwatch?.();
    unwatch = null;
    watcher.stop();
  };

  server.handle(omarchyThemeEvents, (_input, { push, signal }) => {
    if (stopped || signal.aborted) return;
    const send = (snapshot: OmarchyThemeSnapshot) => {
      if (stopped || signal.aborted) return;
      void push(snapshot).catch(() => {});
    };
    const wasEmpty = subscribers.size === 0;
    subscribers.add(send);
    if (wasEmpty) startWatching();
    send(watcher.current());
    signal.addEventListener(
      "abort",
      () => {
        subscribers.delete(send);
        if (subscribers.size === 0) stopWatching();
      },
      { once: true },
    );
  });

  return () => {
    stopped = true;
    stopWatching();
    subscribers.clear();
  };
}
