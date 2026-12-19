import type { PluginServerContext } from "@getpaseo/plugin/server";
import { AUTO_TAB_NAME_HELPER_KEY } from "../../shared/auto-tab-name/index.ts";
import {
  decodeSessionBytes,
  DEFAULT_REMOTE_DISPLAY,
  remoteScreenActionRpc,
  remoteScreenSendRpc,
  remoteScreenStatusRpc,
  remoteScreenStream,
} from "../../shared/remote-screen/contracts.ts";
import { createRemoteScreenManager, type RemoteScreenDeps, type RemoteScreenManager } from "./manager.ts";

export function buildRemoteBrowserPrompt(display = DEFAULT_REMOTE_DISPLAY): string {
  return [
    "<remote_browser>",
    `This host runs a headed Brave Origin browser on virtual X11 display ${display} with local CDP on http://127.0.0.1:9222.`,
    "When browsing sites that block Electron webviews or require logged-in sessions, use the `agent-browser` skill instead of Paseo's built-in `browser_*` tools:",
    "- Resolve CDP: `CDP=$(~/.agents/skills/agent-browser/cdp.sh)`",
    '- Open your own pinned tab with a unique session name: `agent-browser --session <task> --cdp "$CDP" --pin-tab open <url>`',
    '- Inspect and interact: `agent-browser --session <task> --cdp "$CDP" snapshot -i`',
    "- Close your tab when done: `~/.agents/skills/agent-browser/leave.sh <task>`",
    "If a login or human verification is needed, ask the user to take over live in Paseo's **Screen** panel (**Open remote screen**). Never ask for credentials or solve CAPTCHAs.",
    "</remote_browser>",
  ].join("\n");
}

export function registerRemoteScreenServer(
  server: PluginServerContext,
  featuresReady: Promise<boolean> = Promise.resolve(true),
  deps?: RemoteScreenDeps,
) {
  let manager: RemoteScreenManager | null = null;
  let featureEnabled = false;

  server.handle(remoteScreenStatusRpc, async ({ display }) => {
    if (!manager) {
      return {
        supported: (deps?.platform ?? process.platform) === "linux",
        display: display ?? DEFAULT_REMOTE_DISPLAY,
        displayRunning: false,
        x11vncAvailable: false,
        xvfbAvailable: false,
        browserBinary: null,
        browserRunning: false,
        activeViewers: 0,
      };
    }
    return manager.getStatus(display);
  });

  server.handle(remoteScreenActionRpc, async ({ action, display }) => {
    if (!manager) {
      return { ok: false, message: "Remote screen is disabled in Settings → Estive." };
    }
    if (action === "ensure-display") return manager.ensureDisplay(display);
    if (action === "launch-browser") return manager.launchBrowser(display);
    return manager.restartVnc(display);
  });

  server.handle(remoteScreenSendRpc, async (frame) => {
    if (!manager) return { ok: false };
    const decoded = decodeSessionBytes(frame);
    if (!decoded) return { ok: false };
    return { ok: manager.sendBytes(decoded.sessionId, decoded.payload) };
  });

  server.handle(remoteScreenStream, (input, { push, signal }) => {
    if (!manager) {
      throw new Error("Remote screen is disabled on this host.");
    }
    const activeManager = manager;
    let cleanup: (() => void) | null = null;
    signal.addEventListener(
      "abort",
      () => {
        cleanup?.();
        cleanup = null;
      },
      { once: true },
    );
    void activeManager
      .attachSession(input, push, signal)
      .then((stop) => {
        if (signal.aborted) {
          stop();
          return;
        }
        cleanup = stop;
      })
      .catch((error) => {
        if (signal.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        void push({ type: "error", message }).catch(() => {});
      });
  });

  const stopAgentOpen = server.addHook("agent.open.before", async ({ request }) => {
    if (request.background) return;
    if (request.purpose === "history") return;
    if (request.metadata?.[AUTO_TAB_NAME_HELPER_KEY] === true) return;
    const capabilities = (request as { capabilities?: { appendSystemPrompt?: boolean } }).capabilities;
    if (capabilities?.appendSystemPrompt === false) return;

    await featuresReady;
    if (!featureEnabled || !manager) return;
    if ((deps?.platform ?? process.platform) !== "linux") return;

    const status = await manager.getStatus(DEFAULT_REMOTE_DISPLAY);
    if (!status.displayRunning && !status.browserRunning) return;

    return {
      ...request,
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), buildRemoteBrowserPrompt(status.display)],
    };
  });

  const start = () => {
    featureEnabled = true;
    manager ??= createRemoteScreenManager(deps);
    return () => {
      featureEnabled = false;
      manager?.dispose();
      manager = null;
    };
  };

  const shutdown = () => {
    featureEnabled = false;
    stopAgentOpen();
    manager?.dispose();
    manager = null;
  };

  return { start, shutdown };
}
