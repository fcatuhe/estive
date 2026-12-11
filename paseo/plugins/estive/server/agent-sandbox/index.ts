import { homedir } from "node:os";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  type ResolvedSandboxRule,
  type ResolvedSandboxSettings,
  resolveSandboxSettings,
  sandboxSettings,
  sandboxSettingsSchema,
  sandboxStatusRpc,
} from "../../shared/agent-sandbox/settings.ts";
import { HttpAuthProxyManager, type HttpProxyRuntime } from "./http-proxy.ts";
import {
  SANDBOX_METADATA_KEY,
  buildBwrapWrap,
  canonicalizePath,
  isExecutable,
  matchSandboxRule,
  resolveSandboxRoot,
  resolveSandboxRuntimeDir,
  stripPaseoMcp,
} from "./sandbox.ts";
import { SecretProxyManager } from "./secret-proxy.ts";
import { SshAgentManager, type SshRuntimeMount } from "./ssh-agent.ts";

const SANDBOX_PROXY_IDLE_REAP_MS = 60_000;

export interface AgentSandboxServerHandle {
  start: () => () => void;
  dispose: () => void;
}

export function registerAgentSandboxServer(server: PluginServerContext, featuresReady: Promise<boolean>): AgentSandboxServerHandle {
  const settingsHandle = server.registerSettings(sandboxSettings);
  const secretProxies = new SecretProxyManager();
  const sshAgents = new SshAgentManager();
  const httpProxies = new HttpAuthProxyManager();
  let cachedSettings: ResolvedSandboxSettings = resolveSandboxSettings(sandboxSettingsSchema.parse({}));
  let settingsStatus: "loading" | "ready" | "invalid" | "error" = "loading";
  let settingsError: string | null = null;
  let settingsReady: Promise<void> | null = null;
  let featureEnabled = false;
  let generation = 0;

  // Track open sandboxed agents per rule so idle host proxies/agents can be reaped cleanly.
  const activeAgentsByRule = new Map<string, Set<string>>();
  const agentRuleById = new Map<string, string>();
  const reapTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const cancelReapTimer = (ruleId: string) => {
    const timer = reapTimers.get(ruleId);
    if (timer) {
      clearTimeout(timer);
      reapTimers.delete(ruleId);
    }
  };

  const clearAllReapTimers = () => {
    for (const timer of reapTimers.values()) clearTimeout(timer);
    reapTimers.clear();
  };

  const stopRuleResources = (ruleId: string) => {
    secretProxies.stopRule(ruleId);
    sshAgents.stopRule(ruleId);
    httpProxies.stopRule(ruleId);
  };

  const stopAllResources = () => {
    secretProxies.stopAll();
    sshAgents.stopAll();
    httpProxies.stopAll();
  };

  const trackAgentOpened = (agentId: string | undefined, ruleId: string) => {
    cancelReapTimer(ruleId);
    if (!agentId) return;
    const prevRule = agentRuleById.get(agentId);
    if (prevRule && prevRule !== ruleId) {
      activeAgentsByRule.get(prevRule)?.delete(agentId);
    }
    agentRuleById.set(agentId, ruleId);
    let set = activeAgentsByRule.get(ruleId);
    if (!set) {
      set = new Set();
      activeAgentsByRule.set(ruleId, set);
    }
    set.add(agentId);
  };

  const trackAgentClosed = (agentId: string) => {
    const ruleId = agentRuleById.get(agentId);
    if (!ruleId) return;
    agentRuleById.delete(agentId);
    const set = activeAgentsByRule.get(ruleId);
    if (set) {
      set.delete(agentId);
      if (set.size === 0) {
        activeAgentsByRule.delete(ruleId);
        cancelReapTimer(ruleId);
        const timer = setTimeout(() => {
          reapTimers.delete(ruleId);
          if ((activeAgentsByRule.get(ruleId)?.size ?? 0) === 0) {
            stopRuleResources(ruleId);
          }
        }, SANDBOX_PROXY_IDLE_REAP_MS);
        reapTimers.set(ruleId, timer);
      }
    }
  };

  const applySettingsState = (state: Awaited<ReturnType<typeof settingsHandle.read>>, expectedGen: number) => {
    if (expectedGen !== generation) return;
    if (state.status === "ready") {
      cachedSettings = resolveSandboxSettings(state.values);
      settingsStatus = "ready";
      settingsError = null;
      if (featureEnabled) {
        const activeRules = cachedSettings.enabled ? cachedSettings.rules : [];
        secretProxies.reconcile(activeRules);
        sshAgents.reconcile(activeRules);
        httpProxies.reconcile(activeRules);
      }
    } else {
      settingsStatus = "invalid";
      settingsError = state.error;
    }
  };

  const loadSettingsOnce = (expectedGen: number): Promise<void> => {
    const promise = settingsHandle
      .read()
      .then((state) => applySettingsState(state, expectedGen))
      .catch((error) => {
        if (expectedGen !== generation) return;
        settingsStatus = "error";
        settingsError = error instanceof Error ? error.message : String(error);
        console.error("[agent-sandbox] failed to read settings:", error);
      });
    settingsReady = promise;
    return promise;
  };

  const ensureReadySettings = async (): Promise<ResolvedSandboxSettings | null> => {
    const featuresOk = await featuresReady;
    if (!featuresOk) {
      throw new Error("agent-sandbox: refusing to launch unsandboxed because Estive feature settings could not be loaded");
    }
    if (!featureEnabled) return null;

    if (!settingsReady) {
      await loadSettingsOnce(generation);
    } else {
      await settingsReady;
    }
    if (!featureEnabled) return null;
    if (settingsStatus !== "ready") {
      throw new Error(
        `agent-sandbox: refusing to launch unsandboxed because sandbox settings are ${settingsStatus} (${settingsError ?? "unknown error"})`,
      );
    }
    return cachedSettings;
  };

  const resolvePastaPath = (current: ResolvedSandboxSettings, rule: ResolvedSandboxRule): string | null => {
    if (rule.unshareNet || !rule.isolateLoopback) return null;
    if (process.platform !== "linux" || !isExecutable(current.pastaPath)) {
      throw new Error(
        `agent-sandbox: rule "${rule.id}" has isolateLoopback=true which requires executable pasta at "${current.pastaPath}" (install passt or set isolateLoopback: false)`,
      );
    }
    return current.pastaPath;
  };

  const prepareRuleResources = async (
    rule: ResolvedSandboxRule,
    cwd: string,
  ): Promise<{
    secretProxySocketDir: string | null;
    sshRuntime: SshRuntimeMount;
    httpProxy: HttpProxyRuntime | null;
  }> => {
    cancelReapTimer(rule.id);
    const realHome = canonicalizePath(homedir());
    const resolvedCwd = canonicalizePath(cwd, realHome);
    const sandboxHome = resolveSandboxRoot(rule, resolvedCwd, realHome);
    const xdgRuntimeDir = process.env.XDG_RUNTIME_DIR ?? null;

    const sshMountDir = resolveSandboxRuntimeDir(xdgRuntimeDir, sandboxHome, "ssh");
    const httpCertDir = resolveSandboxRuntimeDir(xdgRuntimeDir, sandboxHome, "certs");

    const [secretProxySocketDir, sshRuntime, httpProxy] = await Promise.all([
      rule.secretServiceAllowlist.length > 0 ? secretProxies.ensureProxy(rule.id, rule.secretServiceAllowlist) : Promise.resolve(null),
      sshAgents.ensureMount(rule.id, rule.ssh, sandboxHome, sshMountDir),
      !rule.unshareNet && rule.http.length > 0 ? httpProxies.ensureProxy(rule.id, rule.http, httpCertDir) : Promise.resolve(null),
    ]);

    return { secretProxySocketDir, sshRuntime, httpProxy };
  };

  server.handle(sandboxStatusRpc, async () => {
    await featuresReady;
    const state = await settingsHandle.read();
    applySettingsState(state, generation);
    const current = state.status === "ready" ? resolveSandboxSettings(state.values) : cachedSettings;
    return {
      platform: process.platform,
      bwrapPath: current.bwrapPath,
      bwrapAvailable: process.platform === "linux" && isExecutable(current.bwrapPath),
      pastaPath: current.pastaPath,
      pastaAvailable: process.platform === "linux" && isExecutable(current.pastaPath),
      opensslAvailable: isExecutable("/usr/bin/openssl"),
      activeRuleCount: featureEnabled && state.status === "ready" && current.enabled ? current.rules.filter((r) => r.enabled).length : 0,
      sshAgentCount: sshAgents.activeCount(),
      httpProxyCount: httpProxies.activeCount(),
      secretProxyCount: secretProxies.activeCount(),
    };
  });

  // Register hooks synchronously at plugin load time and await `featuresReady` inside each hook,
  // so agents resumed during daemon startup cannot slip past before Estive settings finish loading.
  const stopAgentCreate = server.addHook("agent.create.before", async ({ request }) => {
    const current = await ensureReadySettings();
    if (!current) return;
    const rule = matchSandboxRule(current, {
      workspaceId: request.workspaceId,
      cwd: request.config.cwd,
      metadata: request.metadata,
    });
    if (!rule) return;

    return {
      ...request,
      metadata: {
        ...request.metadata,
        [SANDBOX_METADATA_KEY]: rule.id,
      },
    };
  });

  const stopAgentOpen = server.addHook("agent.open.before", async ({ request }) => {
    const current = await ensureReadySettings();
    if (!current) return;
    const rule = matchSandboxRule(current, {
      workspaceId: request.workspaceId,
      cwd: request.cwd,
      metadata: request.metadata,
      labels: request.labels,
    });
    if (!rule) return;

    if (process.platform !== "linux" || !isExecutable(current.bwrapPath)) {
      throw new Error(
        `agent-sandbox: rule "${rule.id}" requires executable bwrap at "${current.bwrapPath}" (platform=${process.platform})`,
      );
    }

    const pastaPath = resolvePastaPath(current, rule);
    const { secretProxySocketDir, sshRuntime, httpProxy } = await prepareRuleResources(rule, request.cwd);
    trackAgentOpened(request.agentId, rule.id);
    const wrap = buildBwrapWrap({
      bwrapPath: current.bwrapPath,
      pastaPath,
      rule,
      cwd: request.cwd,
      secretProxySocketDir,
      sshRuntime,
      httpProxy,
    });

    return {
      ...request,
      wrap,
      mcpServers: rule.allowPaseoMcp ? request.mcpServers : stripPaseoMcp(request.mcpServers),
    };
  });

  const stopAgentClose = server.addHook("agent.close.after", async ({ agent }) => {
    if (!featureEnabled) return;
    trackAgentClosed(agent.id);
  });

  const stopAgentArchive = server.addHook("agent.archive.after", async ({ agent }) => {
    if (!featureEnabled) return;
    trackAgentClosed(agent.id);
  });

  const stopTerminalCreate = server.addHook("terminal.create.before", async ({ request }) => {
    const current = await ensureReadySettings();
    if (!current) return;
    const rule = matchSandboxRule(current, {
      workspaceId: request.workspaceId,
      cwd: request.cwd,
    });
    if (!rule || !rule.wrapTerminals) return;

    if (process.platform !== "linux" || !isExecutable(current.bwrapPath)) {
      throw new Error(`agent-sandbox: cannot wrap terminal without executable bwrap at "${current.bwrapPath}"`);
    }

    const pastaPath = resolvePastaPath(current, rule);
    const { secretProxySocketDir, sshRuntime, httpProxy } = await prepareRuleResources(rule, request.cwd);
    return {
      ...request,
      wrap: buildBwrapWrap({
        bwrapPath: current.bwrapPath,
        pastaPath,
        rule,
        cwd: request.cwd,
        // Interactive PTYs already get their own session from the PTY spawner;
        // --new-session would detach the controlling TTY and break shell job control / Ctrl-C.
        newSession: false,
        secretProxySocketDir,
        sshRuntime,
        httpProxy,
      }),
    };
  });

  const stopCommandRun = server.addHook("command.run.before", async ({ request }) => {
    const current = await ensureReadySettings();
    if (!current) return;
    const rule = matchSandboxRule(current, {
      workspaceId: request.workspaceId,
      cwd: request.cwd,
    });
    if (!rule || !rule.wrapTerminals) return;

    if (process.platform !== "linux" || !isExecutable(current.bwrapPath)) {
      throw new Error(`agent-sandbox: cannot wrap command without executable bwrap at "${current.bwrapPath}"`);
    }

    const pastaPath = resolvePastaPath(current, rule);
    const { secretProxySocketDir, sshRuntime, httpProxy } = await prepareRuleResources(rule, request.cwd);
    return {
      ...request,
      wrap: buildBwrapWrap({
        bwrapPath: current.bwrapPath,
        pastaPath,
        rule,
        cwd: request.cwd,
        secretProxySocketDir,
        sshRuntime,
        httpProxy,
      }),
    };
  });

  return {
    start() {
      featureEnabled = true;
      const startGen = ++generation;
      settingsStatus = "loading";
      settingsError = null;
      void loadSettingsOnce(startGen);

      const stopSettings = settingsHandle.subscribe((state) => {
        if (!featureEnabled) return;
        applySettingsState(state, startGen);
      });

      return () => {
        featureEnabled = false;
        generation += 1;
        settingsReady = null;
        stopSettings();
        clearAllReapTimers();
        activeAgentsByRule.clear();
        agentRuleById.clear();
        stopAllResources();
      };
    },

    dispose() {
      featureEnabled = false;
      generation += 1;
      settingsReady = null;
      clearAllReapTimers();
      activeAgentsByRule.clear();
      agentRuleById.clear();
      stopAgentCreate();
      stopAgentOpen();
      stopAgentClose();
      stopAgentArchive();
      stopTerminalCreate();
      stopCommandRun();
      stopAllResources();
    },
  };
}
