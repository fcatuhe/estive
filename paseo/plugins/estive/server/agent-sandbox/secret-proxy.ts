import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ResolvedSandboxRule, SecretServiceMatcher } from "../../shared/agent-sandbox/settings.ts";
import { SECRET_PROXY_PY } from "./secret-proxy-source.ts";

interface RunningProxy {
  signature: string;
  rootDir: string;
  sockDir: string;
  dbusProc: ChildProcess;
  proxyProc: ChildProcess;
}

interface PendingProxyStart {
  ruleId: string;
  signature: string;
  cancelled: boolean;
  promise: Promise<string>;
}

function defaultBaseDir(): string {
  const xdg = process.env.XDG_RUNTIME_DIR;
  if (xdg && existsSync(xdg)) {
    return join(xdg, "paseo-agent-sandbox");
  }
  return join(homedir(), ".cache", "paseo-agent-sandbox");
}

function resolveUpstreamDbusAddress(): string {
  const envAddr = process.env.DBUS_SESSION_BUS_ADDRESS?.trim();
  if (envAddr) return envAddr;
  const xdg = process.env.XDG_RUNTIME_DIR;
  if (xdg && existsSync(join(xdg, "bus"))) {
    return `unix:path=${join(xdg, "bus")}`;
  }
  return "";
}

function computeSignature(ruleId: string, allowlist: readonly SecretServiceMatcher[]): string {
  return createHash("sha256").update(JSON.stringify({ ruleId, allowlist })).digest("hex").slice(0, 16);
}

function buildDbusConfigXml(busPath: string): string {
  const escaped = busPath.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:path=${escaped}</listen>
  <policy context="default">
    <allow send_destination="*"/>
    <allow receive_sender="*"/>
    <allow own="org.freedesktop.secrets"/>
  </policy>
</busconfig>
`;
}

function waitForLine(proc: ChildProcess, match: (line: string) => boolean, label: string, timeoutMs = 5000): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdoutBuf = "";
    let stderrBuf = "";
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      proc.stdout?.off("data", onStdout);
      proc.stderr?.off("data", onStderr);
      proc.off("exit", onExit);
      proc.off("error", onError);
      fn();
    };

    const onStdout = (chunk: Buffer | string) => {
      stdoutBuf += chunk.toString();
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        if (match(line)) {
          finish(() => resolve(line));
          return;
        }
      }
    };

    const onStderr = (chunk: Buffer | string) => {
      stderrBuf += chunk.toString();
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      finish(() =>
        reject(
          new Error(`agent-sandbox: ${label} exited early (code=${code}, signal=${signal})${stderrBuf ? `: ${stderrBuf.trim()}` : ""}`),
        ),
      );
    };

    const onError = (error: Error) => {
      finish(() => reject(new Error(`agent-sandbox: failed to spawn ${label}: ${error.message}`)));
    };

    const timer = setTimeout(() => {
      finish(() => reject(new Error(`agent-sandbox: timed out waiting for ${label}${stderrBuf ? `: ${stderrBuf.trim()}` : ""}`)));
    }, timeoutMs);

    proc.stdout?.on("data", onStdout);
    proc.stderr?.on("data", onStderr);
    proc.once("exit", onExit);
    proc.once("error", onError);
  });
}

function drainStdio(proc: ChildProcess | undefined): void {
  proc?.stdout?.resume();
  proc?.stderr?.resume();
}

function killQuietly(proc: ChildProcess | undefined): void {
  if (!proc || proc.killed || proc.exitCode !== null) return;
  try {
    proc.kill("SIGTERM");
  } catch {
    // Ignore already exited processes.
  }
}

export class SecretProxyManager {
  private readonly baseDir: string;
  private readonly proxies = new Map<string, RunningProxy>();
  private readonly starting = new Map<string, PendingProxyStart>();

  constructor(baseDir: string = defaultBaseDir()) {
    this.baseDir = baseDir;
  }

  activeCount(): number {
    return this.proxies.size;
  }

  async ensureProxy(ruleId: string, allowlist: readonly SecretServiceMatcher[]): Promise<string> {
    if (allowlist.length === 0) {
      throw new Error(`agent-sandbox: ensureProxy called with empty allowlist for rule "${ruleId}"`);
    }

    const signature = computeSignature(ruleId, allowlist);
    const startKey = `${ruleId}:${signature}`;

    const existing = this.proxies.get(ruleId);
    if (
      existing &&
      existing.signature === signature &&
      existing.dbusProc.exitCode === null &&
      existing.proxyProc.exitCode === null &&
      existsSync(join(existing.sockDir, "bus"))
    ) {
      return existing.sockDir;
    }

    if (existing) {
      this.stopRule(ruleId);
    }

    // Cancel any in-flight start for this rule that had a stale allowlist signature.
    for (const [key, pending] of this.starting.entries()) {
      if (pending.ruleId === ruleId && pending.signature !== signature) {
        pending.cancelled = true;
        this.starting.delete(key);
      }
    }

    const inflight = this.starting.get(startKey);
    if (inflight && !inflight.cancelled) {
      return inflight.promise;
    }

    const entry: PendingProxyStart = {
      ruleId,
      signature,
      cancelled: false,
      promise: Promise.resolve(""),
    };
    entry.promise = this.startProxy(ruleId, signature, allowlist, entry).finally(() => {
      if (this.starting.get(startKey) === entry) {
        this.starting.delete(startKey);
      }
    });
    this.starting.set(startKey, entry);
    return entry.promise;
  }

  private async startProxy(
    ruleId: string,
    signature: string,
    allowlist: readonly SecretServiceMatcher[],
    entry: PendingProxyStart,
  ): Promise<string> {
    const upstreamAddr = resolveUpstreamDbusAddress();
    if (!upstreamAddr) {
      throw new Error(
        "agent-sandbox: cannot start filtered Secret Service proxy without host DBUS_SESSION_BUS_ADDRESS or $XDG_RUNTIME_DIR/bus",
      );
    }

    const rootDir = join(this.baseDir, `rule-${signature}`);
    const metaDir = join(rootDir, "meta");
    const sockDir = join(rootDir, "sock");
    rmSync(rootDir, { recursive: true, force: true });
    mkdirSync(metaDir, { recursive: true, mode: 0o700 });
    mkdirSync(sockDir, { recursive: true, mode: 0o700 });

    const busPath = join(sockDir, "bus");
    const dbusConfPath = join(metaDir, "dbus.conf");
    const proxyPyPath = join(metaDir, "secret-proxy.py");
    writeFileSync(dbusConfPath, buildDbusConfigXml(busPath), { mode: 0o600 });
    writeFileSync(proxyPyPath, SECRET_PROXY_PY, { mode: 0o600 });

    const dbusProc = spawn("dbus-daemon", ["--config-file", dbusConfPath, "--nofork", "--print-address=1"], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let proxyProc: ChildProcess | undefined;
    try {
      const listenAddr = await waitForLine(dbusProc, (line) => line.startsWith("unix:"), "dbus-daemon");
      drainStdio(dbusProc);

      if (entry.cancelled) {
        throw new Error(`agent-sandbox: Secret Service proxy start cancelled for rule "${ruleId}"`);
      }

      proxyProc = spawn("python3", [proxyPyPath], {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          UPSTREAM_DBUS_ADDRESS: upstreamAddr,
          PROXY_DBUS_ADDRESS: listenAddr.trim(),
          SECRET_ALLOWLIST_JSON: JSON.stringify(allowlist),
          PYTHONUNBUFFERED: "1",
        },
      });

      await waitForLine(proxyProc, (line) => line.trim() === "READY", "secret-proxy.py");
      drainStdio(proxyProc);

      if (entry.cancelled) {
        throw new Error(`agent-sandbox: Secret Service proxy start cancelled for rule "${ruleId}"`);
      }

      const running: RunningProxy = {
        signature,
        rootDir,
        sockDir,
        dbusProc,
        proxyProc,
      };
      this.proxies.set(ruleId, running);

      const cleanupIfCurrent = () => {
        if (this.proxies.get(ruleId) === running) {
          this.stopRule(ruleId);
        }
      };
      dbusProc.once("exit", cleanupIfCurrent);
      proxyProc.once("exit", cleanupIfCurrent);

      return sockDir;
    } catch (error) {
      killQuietly(proxyProc);
      killQuietly(dbusProc);
      rmSync(rootDir, { recursive: true, force: true });
      throw error;
    }
  }

  stopRule(ruleId: string): void {
    for (const [key, pending] of this.starting.entries()) {
      if (pending.ruleId === ruleId) {
        pending.cancelled = true;
        this.starting.delete(key);
      }
    }
    const running = this.proxies.get(ruleId);
    if (!running) return;
    this.proxies.delete(ruleId);
    killQuietly(running.proxyProc);
    killQuietly(running.dbusProc);
    rmSync(running.rootDir, { recursive: true, force: true });
  }

  reconcile(rules: readonly ResolvedSandboxRule[]): void {
    const activeSignatures = new Map<string, string>();
    for (const rule of rules) {
      if (rule.enabled && rule.secretServiceAllowlist.length > 0) {
        activeSignatures.set(rule.id, computeSignature(rule.id, rule.secretServiceAllowlist));
      }
    }

    for (const [key, pending] of this.starting.entries()) {
      if (activeSignatures.get(pending.ruleId) !== pending.signature) {
        pending.cancelled = true;
        this.starting.delete(key);
      }
    }

    for (const [ruleId, running] of [...this.proxies.entries()]) {
      if (activeSignatures.get(ruleId) !== running.signature) {
        this.stopRule(ruleId);
      }
    }
  }

  stopAll(): void {
    for (const pending of this.starting.values()) {
      pending.cancelled = true;
    }
    this.starting.clear();
    for (const ruleId of [...this.proxies.keys()]) {
      this.stopRule(ruleId);
    }
  }
}
