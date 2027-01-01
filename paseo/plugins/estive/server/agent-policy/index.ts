import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  type AgentPolicySettings,
  DEFAULT_AGENT_POLICY_SETTINGS,
  agentPolicySettings,
  validateBylineConfig,
} from "../../shared/agent-policy/settings.ts";
import { AUTO_TAB_NAME_HELPER_KEY } from "../../shared/auto-tab-name/index.ts";
import { isAntigravityProvider, resolveActivePolicies, wrapPoliciesForGemini } from "./policies.ts";

export interface AgentPolicyServerHandle {
  start: () => () => void;
  shutdown: () => Promise<void>;
}

export function registerAgentPolicyServer(server: PluginServerContext, featuresReady: Promise<boolean>): AgentPolicyServerHandle {
  const settingsHandle = server.registerSettings(agentPolicySettings);
  let cachedSettings: AgentPolicySettings = DEFAULT_AGENT_POLICY_SETTINGS;
  let settingsReady: Promise<void> | null = null;
  let featureEnabled = false;
  let generation = 0;
  let lastBylineWarning: string | null = null;

  function adoptSettings(values: AgentPolicySettings) {
    cachedSettings = values;
    const bylineError = values.byline ? validateBylineConfig(values.bylineConfig) : null;
    if (bylineError && bylineError !== lastBylineWarning) {
      console.warn(`[agent-policy] byline is on but skipped: ${bylineError}`);
    }
    lastBylineWarning = bylineError;
  }

  async function ensureReadySettings(): Promise<AgentPolicySettings | null> {
    await featuresReady;
    if (!featureEnabled) return null;
    if (settingsReady) {
      await settingsReady;
    }
    if (!featureEnabled) return null;
    return cachedSettings;
  }

  const stopAgentOpen = server.addHook("agent.open.before", async ({ request }) => {
    if (request.background) return;
    if (request.purpose === "history") return;
    if (request.metadata?.[AUTO_TAB_NAME_HELPER_KEY] === true) return;
    if (request.capabilities.appendSystemPrompt === false) return;
    const isAntigravity = isAntigravityProvider(request.provider);
    // agy persists the creation-time system prompt across session/load, so re-appending on resume stacks duplicates.
    if (isAntigravity && request.reason !== "create") return;

    const current = await ensureReadySettings();
    if (!current) return;

    const resolved = resolveActivePolicies(current, request.cwd);
    if (resolved.length === 0) return;
    const blocks = isAntigravity ? wrapPoliciesForGemini(resolved) : resolved;

    return {
      ...request,
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), ...blocks],
    };
  });

  return {
    start() {
      featureEnabled = true;
      const startGen = ++generation;

      settingsReady = settingsHandle
        .read()
        .then((state) => {
          if (!featureEnabled || startGen !== generation) return;
          if (state.status === "ready") {
            adoptSettings(state.values);
          }
        })
        .catch((error) => {
          console.error("[agent-policy] failed reading settings:", error);
        });

      const stopSettings = settingsHandle.subscribe((state) => {
        if (!featureEnabled || startGen !== generation) return;
        if (state.status === "ready") {
          adoptSettings(state.values);
        }
      });

      return () => {
        featureEnabled = false;
        generation += 1;
        stopSettings();
      };
    },

    async shutdown() {
      featureEnabled = false;
      generation += 1;
      stopAgentOpen();
    },
  };
}
