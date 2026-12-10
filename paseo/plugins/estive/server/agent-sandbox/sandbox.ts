import { accessSync, constants, existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, posix, resolve } from "node:path";
import type { PluginLaunchWrap } from "@getpaseo/plugin/server";
import type { SandboxRule, SandboxSettings } from "../../shared/agent-sandbox/settings.ts";

export const SANDBOX_METADATA_KEY = "agent-sandbox.rule";

const SYSTEM_RO_DIRS = ["/usr", "/lib", "/lib64", "/bin", "/sbin", "/etc", "/opt"] as const;

const UNSET_ENV_VARS = [
  "DBUS_SESSION_BUS_ADDRESS",
  "WAYLAND_DISPLAY",
  "DISPLAY",
  "SSH_AUTH_SOCK",
  "BW_SESSION",
  "GNOME_KEYRING_CONTROL",
] as const;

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

/**
 * Checks whether `candidate` equals `prefix` or is strictly inside it,
 * respecting path-segment boundaries (`/a/b-2` does NOT match `/a/b`).
 */
export function isPathWithin(candidate: string, prefix: string, homeDir: string = homedir()): boolean {
  const normCandidate = resolve(expandHome(candidate, homeDir));
  const normPrefix = resolve(expandHome(prefix, homeDir));
  if (normCandidate === normPrefix) return true;
  const withSlash = normPrefix.endsWith("/") ? normPrefix : `${normPrefix}/`;
  return normCandidate.startsWith(withSlash);
}

export function matchSandboxRule(settings: SandboxSettings, ctx: MatchContext, homeDir: string = homedir()): SandboxRule | null {
  if (!settings.enabled) return null;

  // Explicit rule propagated by agent.create.before always wins first.
  const forcedRuleId = typeof ctx.metadata?.[SANDBOX_METADATA_KEY] === "string" ? ctx.metadata[SANDBOX_METADATA_KEY] : null;
  if (forcedRuleId) {
    const forced = settings.rules.find((rule) => rule.enabled && rule.id === forcedRuleId);
    if (forced) return forced;
  }

  for (const rule of settings.rules) {
    if (!rule.enabled) continue;
    const { workspaceIds, cwdPrefixes, metadataKey, labelKey } = rule.match;

    if (ctx.workspaceId && workspaceIds.includes(ctx.workspaceId)) return rule;
    if (ctx.cwd && cwdPrefixes.some((prefix) => isPathWithin(ctx.cwd as string, prefix, homeDir))) return rule;
    if (metadataKey && ctx.metadata && ctx.metadata[metadataKey] === true) return rule;
    if (labelKey && ctx.labels && Object.prototype.hasOwnProperty.call(ctx.labels, labelKey)) return rule;
  }

  return null;
}

export interface BuildWrapOptions {
  bwrapPath: string;
  pastaPath?: string | null;
  rule: SandboxRule;
  cwd: string;
  homeDir?: string;
  xdgRuntimeDir?: string | null;
  newSession?: boolean;
  secretProxySocketDir?: string | null;
  pathExists?: (p: string) => boolean;
  resolveRealPath?: (p: string) => string;
}

export function buildBwrapWrap({
  bwrapPath,
  pastaPath = null,
  rule,
  cwd,
  homeDir = homedir(),
  xdgRuntimeDir = process.env.XDG_RUNTIME_DIR ?? null,
  newSession = true,
  secretProxySocketDir = null,
  pathExists = existsSync,
  resolveRealPath = realpathSync,
}: BuildWrapOptions): PluginLaunchWrap {
  if (!isAbsolute(bwrapPath)) {
    throw new Error(`agent-sandbox: bwrapPath must be absolute, got "${bwrapPath}"`);
  }
  const usePasta = !rule.unshareNet && rule.isolateLoopback && Boolean(pastaPath);
  if (usePasta && !isAbsolute(pastaPath as string)) {
    throw new Error(`agent-sandbox: pastaPath must be absolute, got "${pastaPath}"`);
  }
  const resolvedCwd = expandHome(cwd, homeDir);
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

  // Keep /proc, /dev, and shared /tmp (Paseo writes Pi extensions and tool outputs under /tmp).
  args.push("--proc", "/proc", "--dev", "/dev", "--bind", "/tmp", "/tmp");

  // Shadow host $HOME and $XDG_RUNTIME_DIR so Azade's keys, keyrings, browser, and daemon files vanish.
  args.push("--tmpfs", homeDir);
  if (xdgRuntimeDir && isAbsolute(xdgRuntimeDir)) {
    args.push("--tmpfs", xdgRuntimeDir);
  }

  // Keep mise shims/installs available read-only when present so node/tools work inside the sandbox.
  const miseDir = posix.join(homeDir, ".local", "share", "mise");
  if (pathExists(miseDir)) {
    args.push("--ro-bind", miseDir, miseDir);
  }

  // Mount the target workspace read-write.
  args.push("--bind", resolvedCwd, resolvedCwd);

  // Mount explicitly configured read-only paths.
  for (const rawPath of rule.extraRoBinds) {
    const resolved = expandHome(rawPath, homeDir);
    if (pathExists(resolved)) {
      args.push("--ro-bind", resolved, resolved);
    }
  }

  // Mount explicitly configured read-write paths.
  for (const rawPath of rule.extraRwBinds) {
    const resolved = expandHome(rawPath, homeDir);
    if (pathExists(resolved)) {
      args.push("--bind", resolved, resolved);
    }
  }

  // Mount dedicated provider auth/config dirs (mapped to expected sandbox paths).
  for (const mount of rule.providerAuthBinds) {
    const hostPath = expandHome(mount.host, homeDir);
    const sandboxPath = expandHome(mount.sandbox, homeDir);
    if (pathExists(hostPath)) {
      args.push(mount.readOnly ? "--ro-bind" : "--bind", hostPath, sandboxPath);
    }
  }

  for (const envName of UNSET_ENV_VARS) {
    args.push("--unsetenv", envName);
  }

  // Expose ONLY the filtered Secret Service proxy bus when configured for this rule.
  if (secretProxySocketDir && isAbsolute(secretProxySocketDir)) {
    const sandboxSecretDir =
      xdgRuntimeDir && isAbsolute(xdgRuntimeDir)
        ? posix.join(xdgRuntimeDir, "paseo-sandbox-secrets")
        : posix.join(homeDir, ".paseo-sandbox-secrets");
    args.push("--bind", secretProxySocketDir, sandboxSecretDir);
    args.push("--setenv", "DBUS_SESSION_BUS_ADDRESS", `unix:path=${posix.join(sandboxSecretDir, "bus")}`);
  }

  // Apply explicit per-rule environment variables (e.g., GEMINI_API_KEY, HTTP_PROXY).
  for (const [key, value] of Object.entries(rule.extraEnv)) {
    args.push("--setenv", key, value);
  }

  args.push("--chdir", resolvedCwd, "--");

  const bwrapWrap: PluginLaunchWrap = [bwrapPath, ...args];
  if (usePasta) {
    return [
      pastaPath as string,
      "-q",
      "--config-net",
      "--no-pidns",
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
