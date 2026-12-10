import type { PluginClientContext, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import { type OmarchyThemeSnapshot, omarchyThemeEvents } from "../../shared/omarchy-theme/theme.ts";

const THEME_ID = "omarchy";
const THEME_NAME = "Omarchy";
const RECONNECT_MS = 2_000;

export default function contribute(client: PluginClientContext) {
  let stopped = false;
  let removeTheme: (() => void) | null = null;
  let lastKey: string | null = null;
  let handle: PluginSubscriptionHandle | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  function apply(snapshot: OmarchyThemeSnapshot) {
    if (stopped) return;
    if (!snapshot.available) {
      removeTheme?.();
      removeTheme = null;
      lastKey = null;
      return;
    }
    const key = JSON.stringify([snapshot.appearance, snapshot.colors]);
    if (key === lastKey && removeTheme) return;
    removeTheme?.();
    removeTheme = client.addTheme({
      id: THEME_ID,
      name: THEME_NAME,
      appearance: snapshot.appearance,
      colors: snapshot.colors,
    });
    lastKey = key;
  }

  function connect() {
    timer = null;
    if (stopped) return;
    handle = client.subscribe(omarchyThemeEvents, {}, apply, {
      onClosed() {
        handle = null;
        if (stopped) return;
        timer = setTimeout(connect, RECONNECT_MS);
      },
    });
  }

  connect();

  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    void handle?.release().catch(() => {});
    removeTheme?.();
    removeTheme = null;
    lastKey = null;
  };
}
