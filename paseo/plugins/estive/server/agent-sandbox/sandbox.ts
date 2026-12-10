import { accessSync, constants, existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, posix, resolve } from "node:path";
import type { PluginLaunchWrap } from "@getpaseo/plugin/server";
import {
  type ResolvedSandboxRule,
  type SandboxRule,
  type SandboxSettings,
  resolveSandboxRule,
  resolveSandboxSettings,
} from "../../shared/agent-sandbox/settings.ts";

export const SANDBOX_METADATA_KEY = "agent-sandbox.rule";

const SYSTEM_RO_DIRS = ["/usr", "/lib", "/lib64", "/bin", "/sbin", "/etc", "/opt"] as const;

const SAFE_INHERITED_ENV_VARS = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "COLORTERM", "TZ", "USER", "LOGNAME", "SHELL"] as const;

const FORBIDDEN_SYSTEM_PREFIXES = ["/etc", "/proc", "/sys", "/dev", "/run"] as const;
const FORBIDDEN_HOME_SUBPATHS = [".ssh", ".gnupg", ".paseo", ".config", ".local/share/keyrings"] as const;

/**
 * Resolves the sandbox root directory that serves as both the writable workspace
 * and `$HOME` inside the sandbox. When `resolvedCwd` is inside one of the rule's
 * `cwdPrefixes`, anchors `$HOME` on the longest matching prefix so terminals or
 * commands started in a subdirectory share the same persistent home.
 */
export function resolveSandboxRoot(
  rule: SandboxRule | ResolvedSandboxRule,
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
  assertSafeSandboxCwd(root, realHome, resolveRealPath);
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
export function assertSafeSandboxCwd(
  resolvedCwd: string,
  homeDir: string = homedir(),
  resolveRealPath: (p: string) => string = realpathSync,
): void {
  const realCwd = canonicalizePath(resolvedCwd, homeDir, resolveRealPath);
  const realHome = canonicalizePath(homeDir, homeDir, resolveRealPath);

  if (realCwd === "/") {
    throw new Error(`agent-sandbox: refusing to bind-mount root directory "/" as sandbox cwd`);
  }
  if (realCwd === realHome || isPathWithin(realHome, realCwd, realHome, resolveRealPath)) {
    throw new Error(`agent-sandbox: refusing to bind-mount host home or ancestor "${realCwd}" as sandbox cwd`);
  }
  for (const sysPrefix of FORBIDDEN_SYSTEM_PREFIXES) {
    if (isPathWithin(realCwd, sysPrefix, realHome, resolveRealPath)) {
      throw new Error(`agent-sandbox: refusing to bind-mount sensitive system directory "${realCwd}" as sandbox cwd`);
    }
  }
  for (const rel of FORBIDDEN_HOME_SUBPATHS) {
    const forbidden = posix.join(realHome, rel);
    if (isPathWithin(realCwd, forbidden, realHome, resolveRealPath)) {
      throw new Error(`agent-sandbox: refusing to bind-mount sensitive host path "${realCwd}" as sandbox cwd`);
    }
  }
}

export function matchSandboxRule(
  settings: SandboxSettings,
  ctx: MatchContext,
  homeDir: string = homedir(),
  resolveRealPath: (p: string) => string = realpathSync,
): ResolvedSandboxRule | null {
  const resolved = resolveSandboxSettings(settings);
  if (!resolved.enabled) return null;

  // Match explicit host rules first so caller-controlled metadata cannot downgrade a stricter workspace/cwd rule.
  for (const rule of resolved.rules) {
    if (!rule.enabled) continue;
    const { workspaceIds, cwdPrefixes } = rule.match;

    if (ctx.workspaceId && workspaceIds.includes(ctx.workspaceId)) return rule;
    if (ctx.cwd && cwdPrefixes.some((prefix) => isPathWithin(ctx.cwd as string, prefix, homeDir, resolveRealPath))) return rule;
  }

  // Fallback to rule ID stamped at creation time (e.g. if workspace metadata outlived a prefix rename).
  const forcedRuleId = typeof ctx.metadata?.[SANDBOX_METADATA_KEY] === "string" ? ctx.metadata[SANDBOX_METADATA_KEY] : null;
  if (forcedRuleId) {
    const forced = resolved.rules.find((rule) => rule.enabled && rule.id === forcedRuleId);
    if (forced) return forced;
  }

  return null;
}

export interface BuildWrapOptions {
  bwrapPath: string;
  pastaPath?: string | null;
  rule: SandboxRule | ResolvedSandboxRule;
  cwd: string;
  homeDir?: string;
  xdgRuntimeDir?: string | null;
  newSession?: boolean;
  secretProxySocketDir?: string | null;
  hostEnv?: Readonly<Record<string, string | undefined>>;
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
  hostEnv = process.env,
  pathExists = existsSync,
  resolveRealPath = realpathSync,
}: BuildWrapOptions): PluginLaunchWrap {
  const rule = resolveSandboxRule(rawRule);
  if (!isAbsolute(bwrapPath)) {
    throw new Error(`agent-sandbox: bwrapPath must be absolute, got "${bwrapPath}"`);
  }
  const usePasta = !rule.unshareNet && rule.isolateLoopback && Boolean(pastaPath);
  if (usePasta && !isAbsolute(pastaPath as string)) {
    throw new Error(`agent-sandbox: pastaPath must be absolute, got "${pastaPath}"`);
  }

  const realHome = canonicalizePath(homeDir, homeDir, resolveRealPath);
  const resolvedCwd = canonicalizePath(cwd, realHome, resolveRealPath);
  assertSafeSandboxCwd(resolvedCwd, realHome, resolveRealPath);
  const sandboxHome = resolveSandboxRoot(rule, resolvedCwd, realHome, resolveRealPath);

  const args: string[] = ["--die-with-parent", "--unshare-pid"];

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

  // Keep mise shims/installs available read-only when present so node/tools work inside the sandbox.
  const miseDir = posix.join(realHome, ".local", "share", "mise");
  if (pathExists(miseDir)) {
    args.push("--ro-bind", miseDir, miseDir);
  }

  // Mount the validated sandbox root read-write; it serves as both the workspace and `$HOME`.
  args.push("--bind", sandboxHome, sandboxHome);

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
  // while `sandbox` resolves `~` against the sandbox `$HOME` (`sandboxHome`).
  for (const mount of rule.providerAuthBinds) {
    const hostPath = canonicalizePath(mount.host, realHome, resolveRealPath);
    const sandboxPath = expandHome(mount.sandbox, sandboxHome);
    if (pathExists(hostPath)) {
      args.push(mount.readOnly ? "--ro-bind" : "--bind", hostPath, sandboxPath);
    }
  }

  // Wipe inherited host environment completely so API keys, tokens, and session vars cannot leak,
  // then re-inject only a minimal safe allowlist with HOME/XDG anchored on `sandboxHome`.
  args.push("--clearenv");
  for (const envName of SAFE_INHERITED_ENV_VARS) {
    const val = hostEnv[envName];
    if (typeof val === "string" && val.length > 0) {
      args.push("--setenv", envName, val);
    }
  }
  args.push(
    "--setenv",
    "HOME",
    sandboxHome,
    "--setenv",
    "TMPDIR",
    "/tmp",
    "--setenv",
    "XDG_CONFIG_HOME",
    posix.join(sandboxHome, ".config"),
    "--setenv",
    "XDG_CACHE_HOME",
    posix.join(sandboxHome, ".cache"),
    "--setenv",
    "XDG_DATA_HOME",
    posix.join(sandboxHome, ".local", "share"),
    "--setenv",
    "XDG_STATE_HOME",
    posix.join(sandboxHome, ".local", "state"),
  );
  if (xdgRuntimeDir && isAbsolute(xdgRuntimeDir)) {
    args.push("--setenv", "XDG_RUNTIME_DIR", xdgRuntimeDir);
  }

  // Apply explicit per-rule environment variables before the Secret Service proxy override.
  for (const [key, value] of Object.entries(rule.extraEnv)) {
    args.push("--setenv", key, value);
  }

  // Expose ONLY the filtered Secret Service proxy bus (read-only mount; connect() works on RO dir).
  if (secretProxySocketDir && isAbsolute(secretProxySocketDir)) {
    const sandboxSecretDir =
      xdgRuntimeDir && isAbsolute(xdgRuntimeDir)
        ? posix.join(xdgRuntimeDir, "paseo-sandbox-secrets")
        : posix.join(sandboxHome, ".paseo-sandbox-secrets");
    args.push("--ro-bind", secretProxySocketDir, sandboxSecretDir);
    args.push("--setenv", "DBUS_SESSION_BUS_ADDRESS", `unix:path=${posix.join(sandboxSecretDir, "bus")}`);
  }

  // Lock down `/` and the masked host `$HOME` skeleton read-only so the agent can only write
  // inside `sandboxHome`, explicit RW binds, and ephemeral `/tmp` / `$XDG_RUNTIME_DIR`.
  args.push("--remount-ro", realHome, "--remount-ro", "/");

  args.push("--chdir", resolvedCwd, "--");

  const bwrapWrap: PluginLaunchWrap = [bwrapPath, ...args];
  if (usePasta) {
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
      "none",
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
