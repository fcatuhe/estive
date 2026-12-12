import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import { basename, join, posix } from "node:path";
import type { ResolvedAirialRule, ResolvedSshHost } from "../../shared/agent-airial/settings.ts";
import { canonicalizePath } from "./airial.ts";

const SSH_AGENTC_REQUEST_IDENTITIES = 11;
const SSH_AGENTC_SIGN_REQUEST = 13;
const SSH_AGENT_FAILURE_FRAME = Buffer.from([0, 0, 0, 1, 5]);
const MAX_AGENT_FRAME_BYTES = 256 * 1024;
const ALLOWED_AGENT_TYPES = new Set([SSH_AGENTC_REQUEST_IDENTITIES, SSH_AGENTC_SIGN_REQUEST]);

export interface SshRuntimeMount {
  /** Host directory mounted read-only into the airial at `airialMountDir`. */
  hostDir: string;
  /** Inside-airial mount point for `hostDir` (contains `bin/`, `pub/`, `ssh_config`, `known_hosts`, `sock/`). */
  airialMountDir: string;
  /** Inside-airial path to `bin/` directory containing `ssh` and `scp` wrappers. */
  airialBinDir: string;
  /** Inside-airial `SSH_AUTH_SOCK` path when an isolated agent is running, else null. */
  airialAuthSock: string | null;
}

interface RunningSshAgent {
  signature: string;
  hostsSignature: string;
  rootDir: string;
  mountDir: string;
  agentProc: ChildProcess;
  proxyServer: Server;
  clients: Set<Socket>;
}

interface PendingSshAgentStart {
  ruleId: string;
  signature: string;
  cancelled: boolean;
  promise: Promise<string>;
}

function defaultBaseDir(): string {
  const xdg = process.env.XDG_RUNTIME_DIR;
  if (xdg && existsSync(xdg)) {
    return join(xdg, "agent-airial", "ssh");
  }
  return join(homedir(), ".cache", "agent-airial", "ssh");
}

function killQuietly(proc: ChildProcess | undefined): void {
  if (!proc || proc.killed || proc.exitCode !== null) return;
  try {
    proc.kill("SIGTERM");
  } catch {
    // Ignore already exited processes.
  }
}

function assertSafeSshToken(label: string, value: string): void {
  if (/[\r\n\t\s#"'`\\]/.test(value) || value.length === 0) {
    throw new Error(`agent-airial: invalid SSH ${label} "${value}"`);
  }
}

function derivePubFilename(keyPath: string, usedNames: Map<string, string>): string {
  const rawBase = basename(keyPath).replace(/\.pub$/, "");
  const safeBase = rawBase.replace(/[^a-zA-Z0-9._-]/g, "_") || "key";
  let candidate = `${safeBase}.pub`;
  let suffix = 2;
  while (usedNames.has(candidate) && usedNames.get(candidate) !== keyPath) {
    candidate = `${safeBase}-${suffix}.pub`;
    suffix += 1;
  }
  usedNames.set(candidate, keyPath);
  return candidate;
}

function extractPublicKey(privateKeyPath: string): string {
  const pubCandidate = `${privateKeyPath}.pub`;
  if (existsSync(pubCandidate)) {
    const content = readFileSync(pubCandidate, "utf8").trim();
    if (content.length > 0) return `${content}\n`;
  }
  const derived = execFileSync("ssh-keygen", ["-y", "-f", privateKeyPath], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, SSH_ASKPASS_REQUIRE: "force", DISPLAY: "" },
  }).trim();
  if (!derived) {
    throw new Error(`agent-airial: failed to extract public key from "${privateKeyPath}"`);
  }
  return `${derived}\n`;
}

function collectHostKnownHosts(hosts: readonly ResolvedSshHost[], hostKnownHostsPath: string): string {
  if (!existsSync(hostKnownHostsPath)) return "";
  const seen = new Set<string>();
  const lines: string[] = [];

  const targets = new Set<string>();
  for (const h of hosts) {
    const target = h.hostName ?? h.host;
    if (target.includes("*") || target.includes("?")) continue;
    if (h.port && h.port !== 22) {
      targets.add(`[${target}]:${h.port}`);
    } else {
      targets.add(target);
    }
  }

  for (const target of targets) {
    try {
      const out = execFileSync("ssh-keygen", ["-F", target, "-f", hostKnownHostsPath], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      for (const rawLine of out.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#") || seen.has(line)) continue;
        seen.add(line);
        lines.push(line);
      }
    } catch {
      // Host not present in host known_hosts; skip silently.
    }
  }

  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function buildSshWrapperScript(sshConfigPath: string, fallbackSandboxHome?: string): string {
  if (fallbackSandboxHome) {
    const userCfg = shellQuote(posix.join(fallbackSandboxHome, ".ssh", "config"));
    return `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    -F|-F*) exec /usr/bin/ssh "$@" ;;
  esac
done
if [ -r ${userCfg} ]; then
  exec /usr/bin/ssh -F ${userCfg} "$@"
fi
exec /usr/bin/ssh -F /dev/null "$@"
`;
  }
  const cfg = shellQuote(sshConfigPath);
  return `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    -F|-F*) exec /usr/bin/ssh "$@" ;;
  esac
done
exec /usr/bin/ssh -F ${cfg} "$@"
`;
}

export function buildScpWrapperScript(sshWrapperPath: string): string {
  const sshBin = shellQuote(sshWrapperPath);
  return `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    -S|-S*) exec /usr/bin/scp "$@" ;;
  esac
done
exec /usr/bin/scp -S ${sshBin} "$@"
`;
}

export function buildSshConfigContent(
  hosts: readonly ResolvedSshHost[],
  airialMountDir: string,
  airialHome: string,
  pubFilenames: readonly string[],
): string {
  const lines: string[] = [
    "# Managed by Estive agent-airial (read-only). Private keys live only in the host ssh-agent.",
    "Host *",
    `  UserKnownHostsFile ${posix.join(airialHome, ".ssh", "known_hosts")} ${posix.join(airialMountDir, "known_hosts")}`,
    "",
  ];

  hosts.forEach((entry, idx) => {
    assertSafeSshToken("host", entry.host);
    if (entry.hostName) assertSafeSshToken("hostName", entry.hostName);
    if (entry.user) assertSafeSshToken("user", entry.user);

    lines.push(`Host ${entry.host}`);
    if (entry.hostName) lines.push(`  HostName ${entry.hostName}`);
    if (entry.user) lines.push(`  User ${entry.user}`);
    if (entry.port) lines.push(`  Port ${entry.port}`);
    lines.push(`  IdentityFile ${posix.join(airialMountDir, "pub", pubFilenames[idx])}`);
    if (entry.host !== "*") {
      lines.push("  IdentitiesOnly yes");
    }
    lines.push("");
  });

  // Allow user non-secret SSH options inside the airial without overriding managed Host blocks above.
  lines.push(`Include ${posix.join(airialHome, ".ssh", "config")}`);
  lines.push("");
  return lines.join("\n");
}

function waitForSocketFile(socketPath: string, proc: ChildProcess, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      proc.off("exit", onExit);
      proc.off("error", onError);
      fn();
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      finish(() => reject(new Error(`agent-airial: ssh-agent exited early (code=${code}, signal=${signal})`)));
    };
    const onError = (err: Error) => {
      finish(() => reject(new Error(`agent-airial: failed to spawn ssh-agent: ${err.message}`)));
    };

    proc.once("exit", onExit);
    proc.once("error", onError);

    const timer = setInterval(() => {
      if (existsSync(socketPath)) {
        finish(() => resolve());
      } else if (Date.now() - start > timeoutMs) {
        finish(() => reject(new Error("agent-airial: timed out waiting for ssh-agent socket")));
      }
    }, 25);
  });
}

/**
 * Starts a read-only SSH agent proxy that forwards ONLY `REQUEST_IDENTITIES` (11)
 * and `SIGN_REQUEST` (13) to the host `ssh-agent`, rejecting all mutating operations
 * (add/remove/lock/extensions) with `SSH_AGENT_FAILURE`.
 */
function startReadOnlyAgentProxy(upstreamSockPath: string, listenSockPath: string, clients: Set<Socket>): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer((client) => {
      clients.add(client);
      let clientBuf = Buffer.alloc(0);
      let upstreamBuf = Buffer.alloc(0);
      let upstream: Socket | null = null;
      let pendingUpstreamReplies = 0;
      const writeQueue: Buffer[] = [];
      let closed = false;

      const teardown = () => {
        if (closed) return;
        closed = true;
        clients.delete(client);
        client.destroy();
        upstream?.destroy();
      };

      const ensureUpstream = (): Socket => {
        if (upstream) return upstream;
        const sock = createConnection(upstreamSockPath);
        upstream = sock;

        sock.on("connect", () => {
          while (writeQueue.length > 0 && !closed) {
            const frame = writeQueue.shift() as Buffer;
            sock.write(frame);
          }
        });

        sock.on("data", (chunk: Buffer) => {
          upstreamBuf = Buffer.concat([upstreamBuf, chunk]);
          while (upstreamBuf.length >= 4) {
            const len = upstreamBuf.readUInt32BE(0);
            if (len === 0 || len > MAX_AGENT_FRAME_BYTES) {
              teardown();
              return;
            }
            if (upstreamBuf.length < 4 + len) break;
            const frame = upstreamBuf.subarray(0, 4 + len);
            upstreamBuf = upstreamBuf.subarray(4 + len);
            if (pendingUpstreamReplies > 0) {
              pendingUpstreamReplies -= 1;
              if (!closed) client.write(frame);
            }
          }
        });

        sock.on("error", teardown);
        sock.on("close", teardown);
        return sock;
      };

      client.on("data", (chunk: Buffer) => {
        clientBuf = Buffer.concat([clientBuf, chunk]);
        while (clientBuf.length >= 4) {
          const len = clientBuf.readUInt32BE(0);
          if (len === 0 || len > MAX_AGENT_FRAME_BYTES) {
            teardown();
            return;
          }
          if (clientBuf.length < 4 + len) break;
          const frame = clientBuf.subarray(0, 4 + len);
          clientBuf = clientBuf.subarray(4 + len);
          const msgType = frame[4];
          if (!ALLOWED_AGENT_TYPES.has(msgType)) {
            if (!closed) client.write(SSH_AGENT_FAILURE_FRAME);
            continue;
          }
          const sock = ensureUpstream();
          pendingUpstreamReplies += 1;
          if (sock.connecting) {
            writeQueue.push(frame);
          } else {
            sock.write(frame);
          }
        }
      });

      client.on("error", teardown);
      client.on("close", teardown);
    });

    server.once("error", reject);
    server.listen(listenSockPath, () => {
      try {
        chmodSync(listenSockPath, 0o600);
        resolve(server);
      } catch (err) {
        server.close();
        reject(err);
      }
    });
  });
}

function computeHostsSignature(hosts: readonly ResolvedSshHost[]): string {
  return createHash("sha256").update(JSON.stringify(hosts)).digest("hex").slice(0, 16);
}

function computeSignature(ruleId: string, hosts: readonly ResolvedSshHost[], sandboxHome: string, sandboxMountDir: string): string {
  return createHash("sha256").update(JSON.stringify({ ruleId, hosts, sandboxHome, sandboxMountDir })).digest("hex").slice(0, 16);
}

export class SshAgentManager {
  private readonly baseDir: string;
  private readonly homeDir: string;
  private readonly agents = new Map<string, RunningSshAgent>();
  private readonly starting = new Map<string, PendingSshAgentStart>();

  constructor(baseDir: string = defaultBaseDir(), homeDir: string = homedir()) {
    this.baseDir = baseDir;
    this.homeDir = homeDir;
  }

  activeCount(): number {
    return this.agents.size;
  }

  /**
   * Ensures a read-only SSH runtime bundle (wrappers + optional isolated read-only ssh-agent)
   * for a sandbox rule. When `hosts` is empty, no `ssh-agent` is spawned; only lightweight
   * `ssh`/`scp` wrappers are materialized so OpenSSH works cleanly inside bwrap user namespaces.
   */
  async ensureMount(
    ruleId: string,
    hosts: readonly ResolvedSshHost[],
    airialHome: string,
    airialMountDir: string,
  ): Promise<SshRuntimeMount> {
    if (hosts.length === 0) {
      const sig = computeSignature(ruleId, [], airialHome, airialMountDir);
      const mountDir = join(this.baseDir, `base-${sig}`);
      const binDir = join(mountDir, "bin");
      mkdirSync(binDir, { recursive: true, mode: 0o700 });
      const airialBinDir = posix.join(airialMountDir, "bin");
      writeFileSync(join(binDir, "ssh"), buildSshWrapperScript("", airialHome), { mode: 0o755 });
      writeFileSync(join(binDir, "scp"), buildScpWrapperScript(posix.join(airialBinDir, "ssh")), { mode: 0o755 });
      return {
        hostDir: mountDir,
        airialMountDir,
        airialBinDir,
        airialAuthSock: null,
      };
    }

    const mountDir = await this.ensureAgent(ruleId, hosts, airialHome, airialMountDir);
    return {
      hostDir: mountDir,
      airialMountDir,
      airialBinDir: posix.join(airialMountDir, "bin"),
      airialAuthSock: posix.join(airialMountDir, "sock", "agent.sock"),
    };
  }

  private async ensureAgent(
    ruleId: string,
    hosts: readonly ResolvedSshHost[],
    sandboxHome: string,
    sandboxMountDir: string,
  ): Promise<string> {
    const signature = computeSignature(ruleId, hosts, sandboxHome, sandboxMountDir);
    const startKey = `${ruleId}:${signature}`;

    const existing = this.agents.get(ruleId);
    if (
      existing &&
      existing.signature === signature &&
      existing.agentProc.exitCode === null &&
      existsSync(join(existing.mountDir, "sock", "agent.sock"))
    ) {
      return existing.mountDir;
    }

    if (existing) {
      this.stopRule(ruleId);
    }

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

    const entry: PendingSshAgentStart = {
      ruleId,
      signature,
      cancelled: false,
      promise: Promise.resolve(""),
    };
    entry.promise = this.startAgent(ruleId, signature, hosts, sandboxHome, sandboxMountDir, entry).finally(() => {
      if (this.starting.get(startKey) === entry) {
        this.starting.delete(startKey);
      }
    });
    this.starting.set(startKey, entry);
    return entry.promise;
  }

  private async startAgent(
    ruleId: string,
    signature: string,
    hosts: readonly ResolvedSshHost[],
    sandboxHome: string,
    sandboxMountDir: string,
    entry: PendingSshAgentStart,
  ): Promise<string> {
    const rootDir = join(this.baseDir, `rule-${signature}`);
    const metaDir = join(rootDir, "meta");
    const mountDir = join(rootDir, "mount");
    const sockDir = join(mountDir, "sock");
    const pubDir = join(mountDir, "pub");
    const binDir = join(mountDir, "bin");

    rmSync(rootDir, { recursive: true, force: true });
    mkdirSync(metaDir, { recursive: true, mode: 0o700 });
    mkdirSync(sockDir, { recursive: true, mode: 0o700 });
    mkdirSync(pubDir, { recursive: true, mode: 0o700 });
    mkdirSync(binDir, { recursive: true, mode: 0o700 });

    const upstreamSock = join(metaDir, "upstream.sock");
    const proxySock = join(sockDir, "agent.sock");

    const agentProc = spawn("ssh-agent", ["-D", "-a", upstreamSock], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let agentStderr = "";
    agentProc.stderr?.on("data", (chunk: Buffer | string) => {
      agentStderr += chunk.toString();
    });

    const clients = new Set<Socket>();
    let proxyServer: Server | undefined;

    try {
      await waitForSocketFile(upstreamSock, agentProc);
      if (entry.cancelled) {
        throw new Error(`agent-airial: SSH agent start cancelled for rule "${ruleId}"`);
      }

      const addedKeys = new Set<string>();
      const usedPubNames = new Map<string, string>();
      const pubFilenames: string[] = [];

      const listAgentPubKeys = (): string[] => {
        try {
          return execFileSync("ssh-add", ["-L"], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
            env: { ...process.env, SSH_AUTH_SOCK: upstreamSock },
          })
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
        } catch {
          return [];
        }
      };

      hosts.forEach((h) => {
        if (h.privateKeyPem) {
          const pemHash = createHash("sha256").update(h.privateKeyPem).digest("hex").slice(0, 16);
          const dedupeKey = `pem:${pemHash}`;
          const pubFile = derivePubFilename(h.keyLabel || `bw-${pemHash}`, usedPubNames);
          pubFilenames.push(pubFile);

          if (!addedKeys.has(dedupeKey)) {
            addedKeys.add(dedupeKey);
            const beforeKeys = h.publicKey ? null : new Set(listAgentPubKeys());
            try {
              execFileSync("ssh-add", ["-"], {
                input: h.privateKeyPem.endsWith("\n") ? h.privateKeyPem : `${h.privateKeyPem}\n`,
                stdio: ["pipe", "ignore", "pipe"],
                env: {
                  ...process.env,
                  SSH_AUTH_SOCK: upstreamSock,
                  SSH_ASKPASS_REQUIRE: "force",
                  DISPLAY: "",
                },
              });
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              throw new Error(`agent-airial: failed to load in-memory SSH key "${h.keyLabel ?? h.host}" into isolated agent: ${msg}`);
            }

            let pubText = h.publicKey?.trim() ? `${h.publicKey.trim()}\n` : "";
            if (!pubText && beforeKeys) {
              const afterKeys = listAgentPubKeys();
              const added = afterKeys.find((line) => !beforeKeys.has(line)) ?? afterKeys[afterKeys.length - 1];
              if (!added) {
                throw new Error(`agent-airial: failed to derive public key from in-memory SSH key "${h.keyLabel ?? h.host}"`);
              }
              pubText = `${added}\n`;
            }
            writeFileSync(join(pubDir, pubFile), pubText, { mode: 0o644 });
          }
          return;
        }

        const keyPath = canonicalizePath(h.key, this.homeDir);
        if (!existsSync(keyPath)) {
          throw new Error(`agent-airial: SSH key "${h.key}" (resolved "${keyPath}") not found for rule "${ruleId}"`);
        }

        const pubFile = derivePubFilename(keyPath, usedPubNames);
        if (!addedKeys.has(keyPath)) {
          const pubText = extractPublicKey(keyPath);
          writeFileSync(join(pubDir, pubFile), pubText, { mode: 0o644 });
        }
        pubFilenames.push(pubFile);

        if (!addedKeys.has(keyPath)) {
          addedKeys.add(keyPath);
          try {
            execFileSync("ssh-add", [keyPath], {
              stdio: ["ignore", "ignore", "pipe"],
              env: {
                ...process.env,
                SSH_AUTH_SOCK: upstreamSock,
                SSH_ASKPASS_REQUIRE: "force",
                DISPLAY: "",
              },
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            throw new Error(`agent-airial: failed to load SSH key "${h.key}" into isolated agent: ${msg}`);
          }
        }
      });

      const knownHosts = collectHostKnownHosts(hosts, join(this.homeDir, ".ssh", "known_hosts"));
      writeFileSync(join(mountDir, "known_hosts"), knownHosts, { mode: 0o644 });

      const sshConfigText = buildSshConfigContent(hosts, sandboxMountDir, sandboxHome, pubFilenames);
      writeFileSync(join(mountDir, "ssh_config"), sshConfigText, { mode: 0o644 });

      const sandboxSshConfig = posix.join(sandboxMountDir, "ssh_config");
      const sandboxSshBin = posix.join(sandboxMountDir, "bin", "ssh");
      writeFileSync(join(binDir, "ssh"), buildSshWrapperScript(sandboxSshConfig), { mode: 0o755 });
      writeFileSync(join(binDir, "scp"), buildScpWrapperScript(sandboxSshBin), { mode: 0o755 });

      proxyServer = await startReadOnlyAgentProxy(upstreamSock, proxySock, clients);

      if (entry.cancelled) {
        throw new Error(`agent-airial: SSH agent start cancelled for rule "${ruleId}"`);
      }

      const running: RunningSshAgent = {
        signature,
        hostsSignature: computeHostsSignature(hosts),
        rootDir,
        mountDir,
        agentProc,
        proxyServer,
        clients,
      };
      this.agents.set(ruleId, running);

      agentProc.once("exit", () => {
        if (this.agents.get(ruleId) === running) {
          this.stopRule(ruleId);
        }
      });

      return mountDir;
    } catch (error) {
      proxyServer?.close();
      for (const c of clients) c.destroy();
      killQuietly(agentProc);
      rmSync(rootDir, { recursive: true, force: true });
      const detail = agentStderr.trim();
      if (detail && error instanceof Error && !error.message.includes(detail)) {
        throw new Error(`${error.message} (ssh-agent: ${detail})`);
      }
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
    const running = this.agents.get(ruleId);
    if (!running) return;
    this.agents.delete(ruleId);
    for (const client of running.clients) client.destroy();
    running.clients.clear();
    try {
      running.proxyServer.close();
    } catch {
      // Ignore already closed server.
    }
    killQuietly(running.agentProc);
    rmSync(running.rootDir, { recursive: true, force: true });
  }

  reconcile(rules: readonly ResolvedAirialRule[]): void {
    const activeRuleIds = new Set<string>();
    const staticHostSigs = new Map<string, string>();
    for (const rule of rules) {
      if (!rule.enabled) continue;
      const hasBitwarden = rule.bitwarden.folderIds.length > 0 || rule.bitwarden.itemIds.length > 0;
      if (rule.ssh.length > 0 || hasBitwarden) {
        activeRuleIds.add(rule.id);
        if (!hasBitwarden) {
          staticHostSigs.set(rule.id, computeHostsSignature(rule.ssh));
        }
      }
    }
    for (const [key, pending] of this.starting.entries()) {
      if (!activeRuleIds.has(pending.ruleId)) {
        pending.cancelled = true;
        this.starting.delete(key);
      }
    }
    for (const [ruleId, running] of [...this.agents.entries()]) {
      if (!activeRuleIds.has(ruleId)) {
        this.stopRule(ruleId);
        continue;
      }
      const staticSig = staticHostSigs.get(ruleId);
      if (staticSig !== undefined && staticSig !== running.hostsSignature) {
        this.stopRule(ruleId);
      }
    }
  }

  stopAll(): void {
    for (const pending of this.starting.values()) {
      pending.cancelled = true;
    }
    this.starting.clear();
    for (const ruleId of [...this.agents.keys()]) {
      this.stopRule(ruleId);
    }
  }
}
