import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  type SandboxRule,
  type SandboxSettings,
  sandboxSettings,
  sandboxSettingsSchema,
  sandboxStatusRpc,
} from "../../shared/agent-sandbox/settings.ts";
import { SANDBOX_METADATA_KEY, buildBwrapWrap, isExecutable, matchSandboxRule, stripPaseoMcp } from "./sandbox.ts";
import { SecretProxyManager } from "./secret-proxy.ts";

export function registerAgentSandboxServer(server: PluginServerContext): () => () => void {
  const settingsHandle = server.registerSettings(sandboxSettings);
  const secretProxies = new SecretProxyManager();
  let cachedSettings: SandboxSettings = sandboxSettingsSchema.parse({});
  let featureEnabled = false;
  let generation = 0;

  const refreshSettings = async (): Promise<SandboxSettings> => {
    const gen = generation;
    const state = await settingsHandle.read();
    if (state.status === "ready") {
      cachedSettings = state.values;
      if (featureEnabled && gen === generation) {
        secretProxies.reconcile(cachedSettings.enabled ? cachedSettings.rules : []);
      }
    }
    return cachedSettings;
  };

  const resolveSecretProxyDir = async (rule: SandboxRule): Promise<string | null> => {
    if (rule.secretServiceAllowlist.length === 0) return null;
    return secretProxies.ensureProxy(rule.id, rule.secretServiceAllowlist);
  };

  const resolvePastaPath = (current: SandboxSettings, rule: SandboxRule): string | null => {
    if (rule.unshareNet || !rule.isolateLoopback) return null;
    if (process.platform !== "linux" || !isExecutable(current.pastaPath)) {
      throw new Error(
        `agent-sandbox: rule "${rule.id}" has isolateLoopback=true which requires executable pasta at "${current.pastaPath}" (install passt or set isolateLoopback: false)`,
      );
    }
    return current.pastaPath;
  };

  server.handle(sandboxStatusRpc, async () => {
    const current = await refreshSettings();
    return {
      platform: process.platform,
      bwrapPath: current.bwrapPath,
      bwrapAvailable: process.platform === "linux" && isExecutable(current.bwrapPath),
      pastaPath: current.pastaPath,
      pastaAvailable: process.platform === "linux" && isExecutable(current.pastaPath),
      activeRuleCount: featureEnabled && current.enabled ? current.rules.filter((rule) => rule.enabled).length : 0,
      secretProxyCount: secretProxies.activeCount(),
    };
  });

  return () => {
    featureEnabled = true;
    generation += 1;

    void refreshSettings().catch((error) => console.error("[agent-sandbox] failed to read settings:", error));

    const stopSettings = settingsHandle.subscribe((state) => {
      if (!featureEnabled) return;
      if (state.status === "ready") {
        cachedSettings = state.values;
        secretProxies.reconcile(cachedSettings.enabled ? cachedSettings.rules : []);
      }
    });

    const stopAgentCreate = server.addHook("agent.create.before", async ({ request }) => {
      const current = await refreshSettings();
      if (!featureEnabled) return;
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
      const current = await refreshSettings();
      if (!featureEnabled) return;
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
      const secretProxySocketDir = await resolveSecretProxyDir(rule);
      const wrap = buildBwrapWrap({
        bwrapPath: current.bwrapPath,
        pastaPath,
        rule,
        cwd: request.cwd,
        secretProxySocketDir,
      });

      const appendSystemPrompt =
        rule.appendSystemPrompt.trim().length > 0
          ? [...(request.appendSystemPrompt ?? []), rule.appendSystemPrompt.trim()]
          : request.appendSystemPrompt;

      return {
        ...request,
        wrap,
        appendSystemPrompt,
        mcpServers: rule.allowPaseoMcp ? request.mcpServers : stripPaseoMcp(request.mcpServers),
      };
    });

    const stopTerminalCreate = server.addHook("terminal.create.before", async ({ request }) => {
      const current = await refreshSettings();
      if (!featureEnabled) return;
      const rule = matchSandboxRule(current, {
        workspaceId: request.workspaceId,
        cwd: request.cwd,
      });
      if (!rule || !rule.wrapTerminals) return;

      if (process.platform !== "linux" || !isExecutable(current.bwrapPath)) {
        throw new Error(`agent-sandbox: cannot wrap terminal without executable bwrap at "${current.bwrapPath}"`);
      }

      const pastaPath = resolvePastaPath(current, rule);
      const secretProxySocketDir = await resolveSecretProxyDir(rule);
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
        }),
      };
    });

    const stopCommandRun = server.addHook("command.run.before", async ({ request }) => {
      const current = await refreshSettings();
      if (!featureEnabled) return;
      const rule = matchSandboxRule(current, {
        workspaceId: request.workspaceId,
        cwd: request.cwd,
      });
      if (!rule || !rule.wrapTerminals) return;

      if (process.platform !== "linux" || !isExecutable(current.bwrapPath)) {
        throw new Error(`agent-sandbox: cannot wrap command without executable bwrap at "${current.bwrapPath}"`);
      }

      const pastaPath = resolvePastaPath(current, rule);
      const secretProxySocketDir = await resolveSecretProxyDir(rule);
      return {
        ...request,
        wrap: buildBwrapWrap({
          bwrapPath: current.bwrapPath,
          pastaPath,
          rule,
          cwd: request.cwd,
          secretProxySocketDir,
        }),
      };
    });

    return () => {
      featureEnabled = false;
      generation += 1;
      stopSettings();
      stopAgentCreate();
      stopAgentOpen();
      stopTerminalCreate();
      stopCommandRun();
      secretProxies.stopAll();
    };
  };
}
