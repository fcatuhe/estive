import { accessSync, constants, existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, posix, resolve } from "node:path";
import type { PluginLaunchWrap } from "@getpaseo/plugin/server";
import {
  type AirialRule,
  type AirialSettings,
  type ResolvedAirialRule,
  resolveAirialRule,
  resolveAirialSettings,
} from "../../shared/agent-airial/settings.ts";
import type { HttpProxyRuntime } from "./http-proxy.ts";
import type { SshRuntimeMount } from "./ssh-agent.ts";

export const AIRIAL_METADATA_KEY = "agent-airial.rule";
export const LEGACY_SANDBOX_METADATA_KEY = "agent-sandbox.rule";

const SYSTEM_RO_DIRS = ["/usr", "/lib", "/lib64", "/bin", "/sbin", "/etc", "/opt"] as const;

const SAFE_INHERITED_ENV_VARS = ["LANG", "LC_ALL", "LC_CTYPE", "TERM", "COLORTERM", "TZ", "USER", "LOGNAME", "SHELL"] as const;

const FORBIDDEN_SYSTEM_PREFIXES = ["/etc", "/proc", "/sys", "/dev", "/run"] as const;
const FORBIDDEN_HOME_SUBPATHS = [".ssh", ".gnupg", ".paseo", ".config", ".local/share/keyrings"] as const;

/**
 * Resolves an inside-airial read-only runtime mount path (e.g. for `ssh`, `certs`, or `secrets`).
 */
export function resolveAirialRuntimeDir(xdgRuntimeDir: string | null | undefined, airialHome: string, name: string): string {
  if (xdgRuntimeDir && isAbsolute(xdgRuntimeDir)) {
    return posix.join(xdgRuntimeDir, `airial-${name}`);
  }
  return posix.join(airialHome, `.airial-${name}`);
}

/**
 * Resolves the airial root directory that serves as both the writable workspace
 * and `$HOME` inside the airial. When `resolvedCwd` is inside one of the rule's
 * `cwdPrefixes`, anchors `$HOME` on the longest matching prefix so terminals or
 * commands started in a subdirectory share the same persistent home.
 */
export function resolveAirialRoot(
  rule: AirialRule | ResolvedAirialRule,
  resolvedCwd: string,
  realHome: string,
  resolveRealPath: (p: string) => string = realpathSync,
): string {
  const cwdPrefixes = rule.match.cwdPrefixes ?? [];
  let bestPrefix: string | null = null;
  for (const prefix of cwdPrefixes) {
    if (isPathWithin(resolvedCwd, prefix, realHome, resolveRealPath)) {
      const canonicalPrefix = canonicalizePath(prefix, realHome, resolveRealPath);
      if (!bestPrefix || canonicalPrefix.length > bestPrefix.length) {
        bestPrefix = canonicalPrefix;
      }
    }
  }
  const root = bestPrefix ?? resolvedCwd;
  assertSafeAirialCwd(root, realHome, resolveRealPath);
  return root;
}

export interface MatchContext {
  workspaceId?: string | null;
  cwd?: string | null;
  metadata?: Readonly<Record<string, unknown>> | null;
  labels?: Readonly<Record<string, string>> | null;
}

export function expandHome(inputPath: string, homeDir: string = homedir()): string {
  if (inputPath === "~") return homeDir;
  if (inputPath.startsWith("~/")) return resolve(homeDir, inputPath.slice(2));
  return resolve(inputPath);
}

export function canonicalizePath(
  inputPath: string,
  homeDir: string = homedir(),
  resolveRealPath: (p: string) => string = realpathSync,
): string {
  const expanded = expandHome(inputPath, homeDir);
  try {
    return resolveRealPath(expanded);
  } catch {
    return expanded;
  }
}

/**
 * Checks whether `candidate` equals `prefix` or is strictly inside it,
 * resolving symlinks when paths exist and respecting path-segment boundaries
 * (`/a/b-2` does NOT match `/a/b`).
 */
export function isPathWithin(
  candidate: string,
  prefix: string,
  homeDir: string = homedir(),
  resolveRealPath: (p: string) => string = realpathSync,
): boolean {
  const normCandidate = canonicalizePath(candidate, homeDir, resolveRealPath);
  const normPrefix = canonicalizePath(prefix, homeDir, resolveRealPath);
  if (normCandidate === normPrefix) return true;
  const withSlash = normPrefix.endsWith("/") ? normPrefix : `${normPrefix}/`;
  return normCandidate.startsWith(withSlash);
}

/**
 * Rejects dangerous working directories that would undo `--tmpfs $HOME` or expose host internals.
 */
export function assertSafeAirialCwd(
  resolvedCwd: string,
  homeDir: string = homedir(),
  resolveRealPath: (p: string) => string = realpathSync,
): void {
  const realCwd = canonicalizePath(resolvedCwd, homeDir, resolveRealPath);
  const realHome = canonicalizePath(homeDir, homeDir, resolveRealPath);

  if (realCwd === "/") {
    throw new Error(`agent-airial: refusing to bind-mount root directory "/" as airial cwd`);
  }
  if (realCwd === realHome || isPathWithin(realHome, realCwd, realHome, resolveRealPath)) {
    throw new Error(`agent-airial: refusing to bind-mount host home or ancestor "${realCwd}" as airial cwd`);
  }
  for (const sysPrefix of FORBIDDEN_SYSTEM_PREFIXES) {
    if (isPathWithin(realCwd, sysPrefix, realHome, resolveRealPath)) {
      throw new Error(`agent-airial: refusing to bind-mount sensitive system directory "${realCwd}" as airial cwd`);
    }
  }
  for (const rel of FORBIDDEN_HOME_SUBPATHS) {
    const forbidden = posix.join(realHome, rel);
    if (isPathWithin(realCwd, forbidden, realHome, resolveRealPath)) {
      throw new Error(`agent-airial: refusing to bind-mount sensitive host path "${realCwd}" as airial cwd`);
    }
  }
}

export function matchAirialRule(
  settings: AirialSettings,
  ctx: MatchContext,
  homeDir: string = homedir(),
  resolveRealPath: (p: string) => string = realpathSync,
): ResolvedAirialRule | null {
  const resolved = resolveAirialSettings(settings);
  if (!resolved.enabled) return null;

  // Match explicit host rules first so caller-controlled metadata cannot downgrade a stricter workspace/cwd rule.
  for (const rule of resolved.rules) {
    if (!rule.enabled) continue;
    const { workspaceIds, cwdPrefixes } = rule.match;

    if (ctx.workspaceId && workspaceIds.includes(ctx.workspaceId)) return rule;
    if (ctx.cwd && cwdPrefixes.some((prefix) => isPathWithin(ctx.cwd as string, prefix, homeDir, resolveRealPath))) return rule;
  }

  // Fallback to rule ID stamped at creation time (including legacy agent-sandbox.rule metadata).
  const forcedRuleId =
    typeof ctx.metadata?.[AIRIAL_METADATA_KEY] === "string"
      ? (ctx.metadata[AIRIAL_METADATA_KEY] as string)
      : typeof ctx.metadata?.[LEGACY_SANDBOX_METADATA_KEY] === "string"
        ? (ctx.metadata[LEGACY_SANDBOX_METADATA_KEY] as string)
        : null;
  if (forcedRuleId) {
    const forced = resolved.rules.find((rule) => rule.enabled && rule.id === forcedRuleId);
    if (forced) return forced;
  }

  return null;
}

export interface BuildWrapOptions {
  bwrapPath: string;
  pastaPath?: string | null;
  rule: AirialRule | ResolvedAirialRule;
  cwd: string;
  homeDir?: string;
  xdgRuntimeDir?: string | null;
  newSession?: boolean;
  secretProxySocketDir?: string | null;
  sshRuntime?: SshRuntimeMount | null;
  httpProxy?: HttpProxyRuntime | null;
  extraEnv?: Readonly<Record<string, string>>;
  extraLoopbackTcpPorts?: readonly number[];
  hostEnv?: Readonly<Record<string, string | undefined>>;
  hostUid?: number;
  hostGid?: number;
  pathExists?: (p: string) => boolean;
  resolveRealPath?: (p: string) => string;
}

export function buildBwrapWrap({
  bwrapPath,
  pastaPath = null,
  rule: rawRule,
  cwd,
  homeDir = homedir(),
  xdgRuntimeDir = process.env.XDG_RUNTIME_DIR ?? null,
  newSession = true,
  secretProxySocketDir = null,
  sshRuntime = null,
  httpProxy = null,
  extraEnv = {},
  extraLoopbackTcpPorts = [],
  hostEnv = process.env,
  hostUid,
  hostGid,
  pathExists = existsSync,
  resolveRealPath = realpathSync,
}: BuildWrapOptions): PluginLaunchWrap {
  const rule = resolveAirialRule(rawRule);
  if (!isAbsolute(bwrapPath)) {
    throw new Error(`agent-airial: bwrapPath must be absolute, got "${bwrapPath}"`);
  }
  const usePasta = !rule.unshareNet && rule.isolateLoopback && Boolean(pastaPath);
  if (usePasta && !isAbsolute(pastaPath as string)) {
    throw new Error(`agent-airial: pastaPath must be absolute, got "${pastaPath}"`);
  }

  const realHome = canonicalizePath(homeDir, homeDir, resolveRealPath);
  const resolvedCwd = canonicalizePath(cwd, realHome, resolveRealPath);
  assertSafeAirialCwd(resolvedCwd, realHome, resolveRealPath);
  const airialHome = resolveAirialRoot(rule, resolvedCwd, realHome, resolveRealPath);

  const args: string[] = ["--die-with-parent", "--unshare-pid"];

  // `pasta` enters a user namespace where the process appears as uid=0 (root). Re-map back to the
  // invoking non-root UID/GID inside bwrap so tools that refuse root (e.g. Claude Code bypass mode)
  // see the real user identity while keeping full access to bind mounts.
  const effectiveUid = hostUid ?? process.getuid?.();
  const effectiveGid = hostGid ?? process.getgid?.();
  if (usePasta && typeof effectiveUid === "number" && effectiveUid > 0 && typeof effectiveGid === "number") {
    args.push("--unshare-user", "--uid", String(effectiveUid), "--gid", String(effectiveGid));
  }

  if (newSession) {
    args.push("--new-session");
  }

  if (rule.unshareNet) {
    args.push("--unshare-net");
  }

  for (const dir of SYSTEM_RO_DIRS) {
    if (pathExists(dir)) {
      args.push("--ro-bind", dir, dir);
    }
  }

  // On systemd-resolved systems (Arch, Ubuntu, Debian), /etc/resolv.conf is a symlink into
  // /run/systemd/resolve/stub-resolv.conf (which points to 127.0.0.53).
  // - When isolateLoopback is active (pasta), 127.0.0.53 is unreachable inside the isolated netns,
  //   so bind the real upstream /run/systemd/resolve/resolv.conf over stub-resolv.conf.
  // - Otherwise, bind the resolved target file read-only so DNS lookups work without exposing /run.
  if (!rule.unshareNet && pathExists("/etc/resolv.conf")) {
    try {
      const resolvedResolv = resolveRealPath("/etc/resolv.conf");
      if (resolvedResolv !== "/etc/resolv.conf" && resolvedResolv.startsWith("/run/")) {
        const upstreamResolv = "/run/systemd/resolve/resolv.conf";
        if (usePasta && resolvedResolv === "/run/systemd/resolve/stub-resolv.conf" && pathExists(upstreamResolv)) {
          args.push("--ro-bind", upstreamResolv, resolvedResolv);
        } else if (pathExists(resolvedResolv)) {
          args.push("--ro-bind", resolvedResolv, resolvedResolv);
        }
      }
    } catch {
      // Ignore unresolvable /etc/resolv.conf in synthetic tests.
    }
  }

  // Mount fresh /proc, /dev, and private /tmp (never share host /tmp sockets like tmux/X11/ssh-agent).
  args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp");

  // Shadow host $HOME and $XDG_RUNTIME_DIR so host SSH keys, keyrings, browser profiles, and daemon files vanish.
  args.push("--tmpfs", realHome);
  if (xdgRuntimeDir && isAbsolute(xdgRuntimeDir)) {
    args.push("--tmpfs", xdgRuntimeDir);
  }

  // Keep mise shims/installs available read-only when present so node/tools work inside the airial.
  const miseDir = posix.join(realHome, ".local", "share", "mise");
  if (pathExists(miseDir)) {
    args.push("--ro-bind", miseDir, miseDir);
  }

  // Mount the validated airial root read-write; it serves as both the workspace and `$HOME`.
  args.push("--bind", airialHome, airialHome);

  // Mount explicitly configured read-only paths.
  for (const rawPath of rule.extraRoBinds) {
    const resolved = canonicalizePath(rawPath, realHome, resolveRealPath);
    if (pathExists(resolved)) {
      args.push("--ro-bind", resolved, resolved);
    }
  }

  // Mount explicitly configured read-write paths.
  for (const rawPath of rule.extraRwBinds) {
    const resolved = canonicalizePath(rawPath, realHome, resolveRealPath);
    if (pathExists(resolved)) {
      args.push("--bind", resolved, resolved);
    }
  }

  // Mount dedicated provider auth files/dirs: `host` resolves `~` against host `$HOME`,
  // while `target` resolves `~` against the airial `$HOME` (`airialHome`).
  for (const mount of rule.providerAuthBinds) {
    const hostPath = canonicalizePath(mount.host, realHome, resolveRealPath);
    const targetPath = expandHome(mount.target, airialHome);
    if (pathExists(hostPath)) {
      args.push(mount.readOnly ? "--ro-bind" : "--bind", hostPath, targetPath);
    }
  }

  // Mount read-only SSH runtime bundle (wrappers + public keys + generated ssh_config + isolated agent socket).
  if (sshRuntime && isAbsolute(sshRuntime.hostDir) && isAbsolute(sshRuntime.airialMountDir)) {
    args.push("--ro-bind", sshRuntime.hostDir, sshRuntime.airialMountDir);
  }

  // Mount read-only HTTP auth proxy public CA certificates (private CA key stays strictly on the host).
  if (httpProxy && isAbsolute(httpProxy.hostCertDir) && isAbsolute(httpProxy.airialCertDir)) {
    args.push("--ro-bind", httpProxy.hostCertDir, httpProxy.airialCertDir);
  }

  // Wipe inherited host environment completely so API keys, tokens, and session vars cannot leak,
  // then re-inject only a minimal safe allowlist with HOME/XDG anchored on `airialHome`.
  args.push("--clearenv");

  const basePath = rule.extraEnv.PATH ?? hostEnv.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  const effectivePath = sshRuntime?.airialBinDir ? `${sshRuntime.airialBinDir}:${basePath}` : basePath;
  if (effectivePath.length > 0) {
    args.push("--setenv", "PATH", effectivePath);
  }

  for (const envName of SAFE_INHERITED_ENV_VARS) {
    const val = hostEnv[envName];
    if (typeof val === "string" && val.length > 0) {
      args.push("--setenv", envName, val);
    }
  }
  args.push(
    "--setenv",
    "HOME",
    airialHome,
    "--setenv",
    "TMPDIR",
    "/tmp",
    "--setenv",
    "XDG_CONFIG_HOME",
    posix.join(airialHome, ".config"),
    "--setenv",
    "XDG_CACHE_HOME",
    posix.join(airialHome, ".cache"),
    "--setenv",
    "XDG_DATA_HOME",
    posix.join(airialHome, ".local", "share"),
    "--setenv",
    "XDG_STATE_HOME",
    posix.join(airialHome, ".local", "state"),
  );
  if (xdgRuntimeDir && isAbsolute(xdgRuntimeDir)) {
    args.push("--setenv", "XDG_RUNTIME_DIR", xdgRuntimeDir);
  }

  // Apply explicit per-rule environment variables (and any direct Bitwarden env vars) before proxy overrides.
  const mergedExtraEnv: Record<string, string> = { ...extraEnv, ...rule.extraEnv };
  for (const [key, value] of Object.entries(mergedExtraEnv)) {
    if (key === "PATH") continue;
    args.push("--setenv", key, value);
  }

  // Point OpenSSH at the isolated read-only host agent socket when SSH hosts are configured.
  if (sshRuntime?.airialAuthSock) {
    args.push("--setenv", "SSH_AUTH_SOCK", sshRuntime.airialAuthSock);
  }

  // Configure HTTP/HTTPS blind credential proxy + ephemeral CA bundle inside the airial.
  if (httpProxy) {
    for (const [key, value] of Object.entries(httpProxy.placeholderEnvVars)) {
      args.push("--setenv", key, value);
    }
    args.push(
      "--setenv",
      "HTTP_PROXY",
      httpProxy.proxyUrl,
      "--setenv",
      "http_proxy",
      httpProxy.proxyUrl,
      "--setenv",
      "HTTPS_PROXY",
      httpProxy.proxyUrl,
      "--setenv",
      "https_proxy",
      httpProxy.proxyUrl,
      "--setenv",
      "NO_PROXY",
      "localhost,127.0.0.1,::1",
      "--setenv",
      "no_proxy",
      "localhost,127.0.0.1,::1",
      "--setenv",
      "SSL_CERT_FILE",
      httpProxy.airialCaBundlePath,
      "--setenv",
      "CURL_CA_BUNDLE",
      httpProxy.airialCaBundlePath,
      "--setenv",
      "REQUESTS_CA_BUNDLE",
      httpProxy.airialCaBundlePath,
      "--setenv",
      "GIT_SSL_CAINFO",
      httpProxy.airialCaBundlePath,
      "--setenv",
      "NODE_EXTRA_CA_CERTS",
      httpProxy.airialCaCertPath,
    );
  }

  // Expose ONLY the filtered Secret Service proxy bus (read-only mount; connect() works on RO dir).
  if (secretProxySocketDir && isAbsolute(secretProxySocketDir)) {
    const airialSecretDir = resolveAirialRuntimeDir(xdgRuntimeDir, airialHome, "secrets");
    args.push("--ro-bind", secretProxySocketDir, airialSecretDir);
    args.push("--setenv", "DBUS_SESSION_BUS_ADDRESS", `unix:path=${posix.join(airialSecretDir, "bus")}`);
  }

  // Lock down `/` and the masked host `$HOME` skeleton read-only so the agent can only write
  // inside `airialHome`, explicit RW binds, and ephemeral `/tmp` / `$XDG_RUNTIME_DIR`.
  args.push("--remount-ro", realHome, "--remount-ro", "/");

  args.push("--chdir", resolvedCwd, "--");

  const bwrapWrap: PluginLaunchWrap = [bwrapPath, ...args];
  if (usePasta) {
    const forwardedTcpPorts = [
      ...(httpProxy ? [httpProxy.port] : []),
      ...extraLoopbackTcpPorts.filter((port) => Number.isInteger(port) && port > 0 && port <= 65535),
    ];
    const uniqueTcpPorts = [...new Set(forwardedTcpPorts)];
    return [
      pastaPath as string,
      "-q",
      "--config-net",
      "--no-map-gw",
      "--map-host-loopback",
      "none",
      "-D",
      "none",
      "-t",
      "none",
      "-u",
      "none",
      "-T",
      uniqueTcpPorts.length > 0 ? uniqueTcpPorts.join(",") : "none",
      "-U",
      "none",
      "--",
      ...bwrapWrap,
    ];
  }

  return bwrapWrap;
}

export function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function stripPaseoMcp<T extends Record<string, unknown>>(mcpServers: T): T {
  const filtered: Record<string, unknown> = {};
  for (const [name, config] of Object.entries(mcpServers)) {
    if (name === "paseo") continue;
    filtered[name] = config;
  }
  return filtered as T;
}

/**
 * Fail-closed MCP allowlist for airial agents: only explicitly checked server names
 * (`allowedMcpServers`) survive into the sandbox. The built-in `"paseo"` MCP server is
 * controlled separately by `allowPaseoMcp`.
 */
export function filterAirialMcpServers<T extends Record<string, unknown>>(
  mcpServers: T,
  options: { allowedMcpServers: readonly string[]; allowPaseoMcp?: boolean },
): T {
  const allowed = new Set(options.allowedMcpServers);
  const filtered: Record<string, unknown> = {};
  for (const [name, config] of Object.entries(mcpServers)) {
    if (name === "paseo") {
      if (options.allowPaseoMcp) filtered[name] = config;
      continue;
    }
    if (!allowed.has(name)) continue;
    filtered[name] = config;
  }
  return filtered as T;
}

/**
 * Checks whether any surviving MCP server points at `127.0.0.1:<port>` (or `localhost:<port>`)
 * so `pasta` only tunnels the host MCP auth proxy port when an allowed server actually needs it.
 */
export function mcpServersUseLoopbackPort(mcpServers: Readonly<Record<string, unknown>>, port: number | null | undefined): boolean {
  if (!port || !Number.isInteger(port) || port <= 0) return false;
  for (const entry of Object.values(mcpServers)) {
    if (!entry || typeof entry !== "object") continue;
    const rawUrl = (entry as { url?: unknown }).url;
    if (typeof rawUrl !== "string") continue;
    try {
      const parsed = new URL(rawUrl);
      if ((parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") && Number(parsed.port) === port) {
        return true;
      }
    } catch {
      // Ignore malformed URLs.
    }
  }
  return false;
}
