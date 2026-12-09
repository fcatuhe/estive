import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createThemeWatcher } from "./server/watcher.ts";
import { omarchyThemeEvents } from "./shared/theme.ts";

export default function contribute(server: PluginServerContext) {
  const watcher = createThemeWatcher();
  watcher.start();

  server.handle(omarchyThemeEvents, (_input, { push, signal }) => {
    void push(watcher.current()).catch(() => {});
    const unsubscribe = watcher.subscribe((snapshot) => {
      void push(snapshot).catch(() => {});
    });
    signal.addEventListener("abort", unsubscribe, { once: true });
  });

  return () => {
    watcher.stop();
  };
}
