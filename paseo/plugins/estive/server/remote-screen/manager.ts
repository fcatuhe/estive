import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_REMOTE_DISPLAY,
  displayNumber,
  normalizeDisplay,
  type RemoteScreenControlEvent,
  type RemoteScreenStatus,
} from "../../shared/remote-screen/contracts.ts";

const execFileAsync = promisify(execFile);

const VNC_IDLE_STOP_MS = 5_000;
const SOCKET_WAIT_MS = 4_000;
const DISPLAY_WAIT_MS = 4_000;
const DEFAULT_GEOMETRY = "1440x900x24";
const BROWSER_CANDIDATES = ["brave-origin", "brave", "brave-browser", "chromium", "google-chrome-stable", "google-chrome"];

interface VncProcessHandle {
  display: string;
  sockPath: string;
  child: ChildProcess;
  ready: Promise<void>;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

interface ActiveSession {
  sessionId: string;
  display: string;
  socket: net.Socket;
  close: () => void;
}

export interface RemoteScreenDeps {
  platform?: NodeJS.Platform;
  homeDir?: string;
  runtimeDir?: string;
  x11SocketDir?: string;
  idleStopMs?: number;
  findBinary?: (name: string) => string | null;
  isBrowserRunning?: () => Promise<boolean>;
  spawnProcess?: typeof spawn;
  runCommand?: (file: string, args: string[], env: NodeJS.ProcessEnv) => Promise<void>;
  connectSocket?: (sockPath: string) => net.Socket;
}

function defaultFindBinary(name: string): string | null {
  const searchDirs = [...(process.env.PATH ? process.env.PATH.split(path.delimiter) : []), "/usr/local/bin", "/usr/bin", "/bin"];
  for (const dir of searchDirs) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

async function defaultIsBrowserRunning(): Promise<boolean> {
  try {
    await execFileAsync("pgrep", ["-f", "brave-origin|brave-browser|user-data-dir=.*/\\.agent-browser/profiles/agent-browser"]);
    return true;
  } catch {
    return false;
  }
}

async function defaultRunCommand(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  await execFileAsync(file, args, { env, timeout: 30_000 });
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function probeUnixSocket(sockPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createConnection(sockPath);
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      probe.destroy();
      resolve(ok);
    };
    probe.once("connect", () => finish(true));
    probe.once("error", () => finish(false));
    probe.setTimeout(250, () => finish(false));
  });
}

function stopChild(child: ChildProcess): void {
  if (child.killed || child.exitCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    if (child.exitCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Process already exited.
      }
    }
  }, 2_000);
  timer.unref();
}

export interface RemoteScreenManager {
  getStatus(display?: string): Promise<RemoteScreenStatus>;
  ensureDisplay(display?: string): Promise<{ ok: boolean; message: string }>;
  launchBrowser(display?: string): Promise<{ ok: boolean; message: string }>;
  restartVnc(display?: string): Promise<{ ok: boolean; message: string }>;
  attachSession(
    input: { sessionId: string; display?: string },
    push: (event: Uint8Array | RemoteScreenControlEvent) => Promise<void>,
    signal: AbortSignal,
  ): Promise<() => void>;
  sendBytes(sessionId: string, payload: Uint8Array): boolean;
  dispose(): void;
}

export function createRemoteScreenManager(deps: RemoteScreenDeps = {}): RemoteScreenManager {
  const platform = deps.platform ?? process.platform;
  const homeDir = deps.homeDir ?? os.homedir();
  const runtimeBase = deps.runtimeDir ?? process.env.XDG_RUNTIME_DIR ?? os.tmpdir();
  const uidTag = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  const socketDir = path.join(runtimeBase, `estive-remote-screen-${uidTag}`);
  const x11SocketDir = deps.x11SocketDir ?? "/tmp/.X11-unix";
  const idleStopMs = deps.idleStopMs ?? VNC_IDLE_STOP_MS;
  const findBinary = deps.findBinary ?? defaultFindBinary;
  const isBrowserRunning = deps.isBrowserRunning ?? defaultIsBrowserRunning;
  const spawnProc = deps.spawnProcess ?? spawn;
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const connectSocket = deps.connectSocket ?? ((sockPath: string) => net.createConnection(sockPath));

  const vncByDisplay = new Map<string, VncProcessHandle>();
  const ownedDisplays = new Map<string, ChildProcess[]>();
  const sessions = new Map<string, ActiveSession>();
  let disposed = false;

  function x11SocketPath(display: string): string {
    return path.join(x11SocketDir, `X${displayNumber(display)}`);
  }

  function isDisplayRunning(display: string): boolean {
    return existsSync(x11SocketPath(display));
  }

  function findBrowserBinary(): string | null {
    for (const name of BROWSER_CANDIDATES) {
      const found = findBinary(name);
      if (found) return found;
    }
    return null;
  }

  function sessionsForDisplay(display: string): ActiveSession[] {
    const list: ActiveSession[] = [];
    for (const session of sessions.values()) {
      if (session.display === display) list.push(session);
    }
    return list;
  }

  function stopVnc(display: string): void {
    const handle = vncByDisplay.get(display);
    if (!handle) return;
    vncByDisplay.delete(display);
    if (handle.idleTimer) {
      clearTimeout(handle.idleTimer);
      handle.idleTimer = null;
    }
    stopChild(handle.child);
    try {
      unlinkSync(handle.sockPath);
    } catch {
      // Socket file already removed.
    }
  }

  function scheduleIdleStop(display: string): void {
    const handle = vncByDisplay.get(display);
    if (!handle) return;
    if (sessionsForDisplay(display).length > 0) return;
    if (handle.idleTimer) clearTimeout(handle.idleTimer);
    handle.idleTimer = setTimeout(() => {
      if (sessionsForDisplay(display).length === 0) {
        stopVnc(display);
      }
    }, idleStopMs);
    handle.idleTimer.unref();
  }

  async function ensureDisplay(rawDisplay?: string): Promise<{ ok: boolean; message: string }> {
    const display = normalizeDisplay(rawDisplay ?? DEFAULT_REMOTE_DISPLAY);
    if (platform !== "linux") {
      return { ok: false, message: "Virtual X11 display is only supported on Linux hosts." };
    }
    if (isDisplayRunning(display)) {
      return { ok: true, message: `Display ${display} is already running.` };
    }
    const xvfbBin = findBinary("Xvfb");
    if (!xvfbBin) {
      return { ok: false, message: "Xvfb is not installed on this host." };
    }

    const children: ChildProcess[] = [];
    const xvfb = spawnProc(xvfbBin, [display, "-screen", "0", DEFAULT_GEOMETRY, "-nolisten", "tcp", "-ac"], {
      stdio: "ignore",
      detached: false,
    });
    children.push(xvfb);
    ownedDisplays.set(display, children);

    const deadline = Date.now() + DISPLAY_WAIT_MS;
    while (Date.now() < deadline) {
      if (xvfb.exitCode !== null) {
        ownedDisplays.delete(display);
        return { ok: false, message: `Xvfb failed to start on ${display} (exit ${xvfb.exitCode}).` };
      }
      if (isDisplayRunning(display)) break;
      await wait(50);
    }
    if (!isDisplayRunning(display)) {
      stopChild(xvfb);
      ownedDisplays.delete(display);
      return { ok: false, message: `Timed out waiting for Xvfb socket on ${display}.` };
    }

    const openboxBin = findBinary("openbox");
    if (openboxBin) {
      const wm = spawnProc(openboxBin, [], {
        env: { ...process.env, DISPLAY: display },
        stdio: "ignore",
        detached: false,
      });
      children.push(wm);
    }

    return { ok: true, message: `Started Xvfb on ${display} (${DEFAULT_GEOMETRY}).` };
  }

  async function ensureVnc(display: string): Promise<string> {
    const existing = vncByDisplay.get(display);
    if (existing) {
      if (existing.idleTimer) {
        clearTimeout(existing.idleTimer);
        existing.idleTimer = null;
      }
      await existing.ready;
      return existing.sockPath;
    }

    if (platform !== "linux") {
      throw new Error("Remote screen streaming requires a Linux host.");
    }
    const x11vncBin = findBinary("x11vnc");
    if (!x11vncBin) {
      throw new Error("x11vnc is not installed on this host (install apt:x11vnc).");
    }
    if (!isDisplayRunning(display)) {
      const started = await ensureDisplay(display);
      if (!started.ok) throw new Error(started.message);
    }

    mkdirSync(socketDir, { recursive: true, mode: 0o700 });
    const sockPath = path.join(socketDir, `vnc-${displayNumber(display)}.sock`);
    try {
      unlinkSync(sockPath);
    } catch {
      // No stale socket.
    }

    const child = spawnProc(
      x11vncBin,
      [
        "-display",
        display,
        "-unixsock",
        sockPath,
        "-rfbport",
        "0",
        "-shared",
        "-forever",
        "-nopw",
        "-noxdamage",
        "-cursor",
        "most",
        "-wait",
        "10",
        "-defer",
        "10",
        "-q",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );

    let stderrTail = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-600);
    });

    const ready = (async () => {
      const deadline = Date.now() + SOCKET_WAIT_MS;
      while (Date.now() < deadline) {
        if (child.exitCode !== null) {
          throw new Error(`x11vnc exited early (${child.exitCode}): ${stderrTail.trim() || "check display"}`);
        }
        if (existsSync(sockPath) && (await probeUnixSocket(sockPath))) {
          return;
        }
        await wait(50);
      }
      stopChild(child);
      throw new Error(`Timed out waiting for x11vnc socket on ${display}`);
    })();

    const handle: VncProcessHandle = { display, sockPath, child, ready, idleTimer: null };
    vncByDisplay.set(display, handle);

    child.once("exit", () => {
      if (vncByDisplay.get(display) === handle) {
        vncByDisplay.delete(display);
      }
      if (handle.idleTimer) clearTimeout(handle.idleTimer);
      try {
        unlinkSync(sockPath);
      } catch {
        // Already removed.
      }
      for (const session of sessionsForDisplay(display)) {
        session.close();
      }
    });

    try {
      await ready;
    } catch (error) {
      stopVnc(display);
      throw error;
    }

    return sockPath;
  }

  async function launchBrowser(rawDisplay?: string): Promise<{ ok: boolean; message: string }> {
    const display = normalizeDisplay(rawDisplay ?? DEFAULT_REMOTE_DISPLAY);
    const displayResult = await ensureDisplay(display);
    if (!displayResult.ok) return displayResult;

    const env: NodeJS.ProcessEnv = { ...process.env, DISPLAY: display };
    const skillDir = path.join(homeDir, ".agents", "skills", "agent-browser");
    const cdpScript = path.join(skillDir, "cdp.sh");
    const setupScript = path.join(skillDir, "setup.sh");
    const agentBrowserConfig = path.join(homeDir, ".agent-browser", "config.json");

    if (existsSync(cdpScript) && findBinary("agent-browser")) {
      try {
        if (!existsSync(agentBrowserConfig) && existsSync(setupScript)) {
          await runCommand("bash", [setupScript], env);
        }
        await runCommand("bash", [cdpScript], env);
        return { ok: true, message: `Brave session ready on ${display}.` };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return { ok: false, message: `Failed to launch via agent-browser: ${msg}` };
      }
    }

    const browserBin = findBrowserBinary();
    if (!browserBin) {
      return { ok: false, message: "No Brave or Chromium browser found on this host." };
    }
    const proc = spawnProc(browserBin, ["--start-maximized", "--window-position=0,0", "--window-size=1440,900", "--no-first-run"], {
      env,
      stdio: "ignore",
      detached: true,
    });
    proc.unref();
    return { ok: true, message: `Launched ${path.basename(browserBin)} on ${display}.` };
  }

  async function getStatus(rawDisplay?: string): Promise<RemoteScreenStatus> {
    const display = normalizeDisplay(rawDisplay ?? DEFAULT_REMOTE_DISPLAY);
    const supported = platform === "linux";
    return {
      supported,
      display,
      displayRunning: supported && isDisplayRunning(display),
      x11vncAvailable: supported && findBinary("x11vnc") !== null,
      xvfbAvailable: supported && findBinary("Xvfb") !== null,
      browserBinary: supported ? findBrowserBinary() : null,
      browserRunning: supported ? await isBrowserRunning() : false,
      activeViewers: sessions.size,
    };
  }

  async function restartVnc(rawDisplay?: string): Promise<{ ok: boolean; message: string }> {
    const display = normalizeDisplay(rawDisplay ?? DEFAULT_REMOTE_DISPLAY);
    for (const session of sessionsForDisplay(display)) {
      session.close();
    }
    stopVnc(display);
    try {
      await ensureVnc(display);
      scheduleIdleStop(display);
      return { ok: true, message: `Restarted x11vnc on ${display}.` };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  async function attachSession(
    input: { sessionId: string; display?: string },
    push: (event: Uint8Array | RemoteScreenControlEvent) => Promise<void>,
    signal: AbortSignal,
  ): Promise<() => void> {
    if (disposed) throw new Error("Remote screen is disabled.");
    const display = normalizeDisplay(input.display ?? DEFAULT_REMOTE_DISPLAY);

    const existing = sessions.get(input.sessionId);
    if (existing) existing.close();

    await push({ type: "status", message: `Starting VNC on ${display}…` });
    const sockPath = await ensureVnc(display);
    if (signal.aborted || disposed) {
      scheduleIdleStop(display);
      return () => {};
    }

    const socket = connectSocket(sockPath);
    let closed = false;
    let rxChain: Promise<void> = Promise.resolve();

    const close = () => {
      if (closed) return;
      closed = true;
      if (sessions.get(input.sessionId)?.socket === socket) {
        sessions.delete(input.sessionId);
      }
      socket.removeAllListeners();
      socket.destroy();
      scheduleIdleStop(display);
    };

    const session: ActiveSession = {
      sessionId: input.sessionId,
      display,
      socket,
      close,
    };
    sessions.set(input.sessionId, session);

    await new Promise<void>((resolve, reject) => {
      const onConnect = () => {
        socket.off("error", onError);
        resolve();
      };
      const onError = (error: Error) => {
        socket.off("connect", onConnect);
        reject(error);
      };
      socket.once("connect", onConnect);
      socket.once("error", onError);
    }).catch((error) => {
      close();
      throw error;
    });

    if (signal.aborted || disposed) {
      close();
      return () => {};
    }

    await push({ type: "connected", display });

    socket.on("data", (chunk: Buffer) => {
      if (closed || signal.aborted) return;
      socket.pause();
      const bytes = new Uint8Array(chunk);
      rxChain = rxChain
        .then(() => {
          if (closed || signal.aborted) return;
          return push(bytes);
        })
        .then(() => {
          if (!closed && !signal.aborted) {
            socket.resume();
          }
        })
        .catch(() => {
          close();
        });
    });

    socket.on("error", (error: Error) => {
      if (closed || signal.aborted) return;
      void push({ type: "error", message: error.message }).catch(() => {});
      close();
    });

    socket.on("close", () => {
      close();
    });

    return close;
  }

  function sendBytes(sessionId: string, payload: Uint8Array): boolean {
    const session = sessions.get(sessionId);
    if (!session || session.socket.destroyed) return false;
    if (payload.byteLength === 0) return true;
    session.socket.write(Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength));
    return true;
  }

  function dispose(): void {
    disposed = true;
    for (const session of [...sessions.values()]) {
      session.close();
    }
    sessions.clear();
    for (const display of [...vncByDisplay.keys()]) {
      stopVnc(display);
    }
    for (const children of ownedDisplays.values()) {
      for (const child of children) stopChild(child);
    }
    ownedDisplays.clear();
  }

  return {
    getStatus,
    ensureDisplay,
    launchBrowser,
    restartVnc,
    attachSession,
    sendBytes,
    dispose,
  };
}
