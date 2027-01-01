import type { PluginServerContext } from "@getpaseo/plugin/server";
import { AUTO_TAB_NAME_HELPER_KEY } from "../../shared/auto-tab-name/index.ts";
import {
  type ResolvedFallbackSettings,
  type ResolvedFallbackTarget,
  type SwitchRecord,
  extractFallbackChainAliases,
  fallbackClearExhaustedRpc,
  fallbackSettings,
  fallbackSettingsSchema,
  fallbackStatusRpc,
  getPrimaryFallbackRule,
  resolveFallbackSettings,
} from "../../shared/model-fallback/settings.ts";
import { type FallbackExecutor, SdkFallbackExecutor, loadReplayImages } from "./daemon.ts";
import {
  type AliasResolutionResult,
  ExhaustedTargetTracker,
  SwitchGuard,
  applyPreemptionToSessionConfig,
  extractTurnUserPrompt,
  findChainEntry,
  isQuotaOrCapacityError,
  matchFallbackRule,
  pickNextTarget,
  pickPreemptTarget,
  resolveAliasOnChain,
  targetKey,
} from "./fallback.ts";

const MAX_RECENT_SWITCHES = 20;
const DEFAULT_PROVIDER_SWITCH_PROMPT = "Continue from the previous turn after automatic provider fallback.";

export interface FallbackChainAliasShortcut {
  name: string;
  provider: string;
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
  description?: string;
}

export interface FallbackChainBridge {
  ensureLoaded(): Promise<void>;
  getShortcuts(): FallbackChainAliasShortcut[];
  resolveAlias(alias: string, extraExcluded?: ReadonlySet<string>): AliasResolutionResult | null;
  markTargetUnavailable(target: ResolvedFallbackTarget, reason: string): void;
  onChange(listener: () => void): () => void;
}

export interface ModelFallbackServerHandle {
  start: () => () => void;
  shutdown: () => Promise<void>;
  bridge: FallbackChainBridge;
}

export interface ModelFallbackDeps {
  executor?: FallbackExecutor;
  now?: () => number;
}

export function registerModelFallbackServer(
  server: PluginServerContext,
  featuresReady: Promise<boolean>,
  deps: ModelFallbackDeps = {},
): ModelFallbackServerHandle {
  const settingsHandle = server.registerSettings(fallbackSettings);
  const executor = deps.executor ?? new SdkFallbackExecutor(server.paseo);
  const now = deps.now ?? (() => Date.now());
  const guard = new SwitchGuard();
  const exhausted = new ExhaustedTargetTracker();
  const recentSwitches: SwitchRecord[] = [];
  const inFlight = new Set<string>();
  const chainListeners = new Set<() => void>();

  let cachedSettings: ResolvedFallbackSettings = resolveFallbackSettings(fallbackSettingsSchema.parse({}));
  let settingsStatus: "loading" | "ready" | "invalid" | "error" = "loading";
  let settingsReady: Promise<void> | null = null;
  let featureEnabled = false;
  let generation = 0;

  const notifyChainListeners = () => {
    for (const listener of chainListeners) {
      try {
        listener();
      } catch {
        // Ignore listener errors so settings updates never crash fallback.
      }
    }
  };

  const pushSwitchRecord = (record: SwitchRecord) => {
    recentSwitches.unshift(record);
    if (recentSwitches.length > MAX_RECENT_SWITCHES) recentSwitches.pop();
  };

  const applySettingsState = (state: Awaited<ReturnType<typeof settingsHandle.read>>, expectedGen: number) => {
    if (expectedGen !== generation) return;
    if (state.status === "ready") {
      cachedSettings = resolveFallbackSettings(state.values);
      settingsStatus = "ready";
      notifyChainListeners();
    } else {
      settingsStatus = "invalid";
    }
  };

  const loadSettingsOnce = (expectedGen: number): Promise<void> => {
    const promise = settingsHandle
      .read()
      .then((state) => applySettingsState(state, expectedGen))
      .catch((error) => {
        if (expectedGen !== generation) return;
        settingsStatus = "error";
        console.error("[model-fallback] failed to read settings:", error);
      });
    settingsReady = promise;
    return promise;
  };

  // Subscribe persistently to fallback settings changes so shared chain aliases stay synced with Telegram even if fallback hooks are toggled.
  const stopGlobalSettingsWatch = settingsHandle.subscribe((state) => {
    applySettingsState(state, generation);
  });

  const bridge: FallbackChainBridge = {
    async ensureLoaded(): Promise<void> {
      if (settingsStatus === "ready") return;
      if (!settingsReady) {
        await loadSettingsOnce(generation);
      } else {
        await settingsReady;
      }
    },
    getShortcuts(): FallbackChainAliasShortcut[] {
      return extractFallbackChainAliases(cachedSettings).map((entry) => ({
        name: entry.alias,
        provider: entry.provider,
        ...(entry.model ? { model: entry.model } : {}),
        ...(entry.modeId ? { modeId: entry.modeId } : {}),
        ...(entry.thinkingOptionId ? { thinkingOptionId: entry.thinkingOptionId } : {}),
        ...(entry.description ? { description: entry.description } : {}),
      }));
    },
    resolveAlias(alias: string, extraExcluded?: ReadonlySet<string>): AliasResolutionResult | null {
      const rule = getPrimaryFallbackRule(cachedSettings);
      if (!rule) return null;
      const ts = now();
      const excluded = exhausted.getExhaustedKeys(ts);
      if (extraExcluded) {
        for (const key of extraExcluded) excluded.add(key);
      }
      const reasons = exhausted.getReasonsMap(ts);
      return resolveAliasOnChain(rule, alias, excluded, reasons);
    },
    markTargetUnavailable(target: ResolvedFallbackTarget, reason: string): void {
      const rule = getPrimaryFallbackRule(cachedSettings);
      const ttl = rule?.exhaustedTtlSeconds ?? 300;
      const ts = now();
      const key = targetKey(target.provider, target.model ?? null);
      exhausted.markExhausted(key, ttl, reason.slice(0, 160), ts);
      if (!target.model) {
        exhausted.markExhausted(target.provider, ttl, reason.slice(0, 160), ts);
      }
    },
    onChange(listener: () => void): () => void {
      chainListeners.add(listener);
      return () => {
        chainListeners.delete(listener);
      };
    },
  };

  // Fail-open: never block agent creation or crash hooks if settings fail to load.
  const getActiveSettings = async (): Promise<ResolvedFallbackSettings | null> => {
    const featuresOk = await featuresReady.catch(() => false);
    if (!featuresOk || !featureEnabled) return null;
    if (!settingsReady) {
      await loadSettingsOnce(generation);
    } else {
      await settingsReady;
    }
    if (!featureEnabled || settingsStatus !== "ready") return null;
    return cachedSettings;
  };

  server.handle(fallbackStatusRpc, async () => {
    await featuresReady.catch(() => false);
    const state = await settingsHandle.read();
    applySettingsState(state, generation);
    const current = state.status === "ready" ? resolveFallbackSettings(state.values) : cachedSettings;
    const active = featureEnabled && state.status === "ready" && current.enabled;
    return {
      enabled: active,
      activeRuleCount: active ? current.rules.filter((r) => r.enabled).length : 0,
      exhaustedTargets: exhausted.listExhausted(now()),
      recentSwitches: [...recentSwitches],
    };
  });

  server.handle(fallbackClearExhaustedRpc, async () => {
    return { cleared: exhausted.clear() };
  });

  const stopAgentCreate = server.addHook("agent.create.before", async ({ request }) => {
    if (request.metadata?.[AUTO_TAB_NAME_HELPER_KEY] === true) return;
    const current = await getActiveSettings();
    if (!current) return;

    const rule = matchFallbackRule(current, {
      provider: request.config.provider,
      workspaceId: request.workspaceId,
      metadata: request.metadata ?? {},
    });
    if (!rule || !rule.preemptOnCreate) return;

    const requestedProvider = request.config.provider;
    const requestedModel = request.config.model ?? null;
    const exhaustedKeys = exhausted.getExhaustedKeys(now());
    const next = pickPreemptTarget(rule, requestedProvider, requestedModel, exhaustedKeys);
    if (!next) return;

    const fromLabel = targetKey(requestedProvider, requestedModel);
    const toLabel = targetKey(next.provider, next.model ?? null);

    pushSwitchRecord({
      timestamp: new Date(now()).toISOString(),
      agentId: "new-agent",
      ruleId: rule.id,
      from: fromLabel,
      to: toLabel,
      kind: "preempt",
      reason: `Preempted exhausted target ${fromLabel} on creation`,
    });

    return {
      ...request,
      config: applyPreemptionToSessionConfig(request.config, next),
    };
  });

  const stopTurnAfter = server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
    if (agent.metadata?.[AUTO_TAB_NAME_HELPER_KEY] === true) return;
    if (outcome.kind !== "failed") return;
    if (inFlight.has(agent.id)) return;

    const current = await getActiveSettings();
    if (!current) return;

    const rule = matchFallbackRule(current, {
      provider: agent.provider,
      workspaceId: agent.workspaceId,
      metadata: agent.metadata,
      parentAgentId: agent.parentAgentId,
    });
    if (!rule) return;
    if (!isQuotaOrCapacityError(outcome.error, rule.errorPatterns)) return;

    const timestamp = now();
    const check = guard.canSwitch(agent.id, rule, timestamp);
    if (!check.allowed) {
      console.warn(`[model-fallback] skipping switch for ${agent.id}: ${check.reason}`);
      return;
    }

    inFlight.add(agent.id);
    try {
      const handle = paseo.agents.ref(agent.id);
      const snapshot = await handle.refresh().catch(() => null);
      const currentProvider = snapshot?.agent.runtimeInfo?.provider ?? agent.provider;
      const currentModel = snapshot?.agent.runtimeInfo?.model ?? null;
      const fromLabel = targetKey(currentProvider, currentModel);
      const reason = outcome.error.message.slice(0, 160);

      // Mark the failing target exhausted on this host so new agents/subagents preempt it.
      exhausted.markExhausted(fromLabel, rule.exhaustedTtlSeconds, reason, timestamp);
      const matchedChain = findChainEntry(rule, currentProvider, currentModel);
      if (matchedChain && !matchedChain.target.model) {
        exhausted.markExhausted(currentProvider, rule.exhaustedTtlSeconds, reason, timestamp);
      }

      const excluded = new Set<string>([...check.triedKeys, ...exhausted.getExhaustedKeys(timestamp), fromLabel]);

      let promptText: string | null = null;
      let replayImages: Awaited<ReturnType<typeof loadReplayImages>>;
      if (rule.replayLastPrompt) {
        const page = await handle.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true }).catch(() => null);
        if (page) {
          const extracted = extractTurnUserPrompt(page.entries, turnId);
          if (extracted) {
            promptText = extracted.text;
            replayImages = await loadReplayImages(extracted.images);
          }
        }
      }

      while (true) {
        const next = pickNextTarget(rule, currentProvider, currentModel, excluded);
        if (!next) {
          console.warn(`[model-fallback] chain exhausted for ${agent.id} (rule ${rule.id})`);
          return;
        }

        const toLabel = targetKey(next.provider, next.model ?? null);
        const isSameProvider = next.provider === currentProvider;

        try {
          if (isSameProvider) {
            await executor.switchModelSameProvider(agent.id, next);
            if (promptText !== null || (replayImages && replayImages.length > 0)) {
              await handle.send(promptText ?? "", {
                activeTurnBehavior: "queue",
                ...(replayImages && replayImages.length > 0 ? { images: replayImages } : {}),
              });
            }
          } else {
            const text =
              promptText && promptText.trim().length > 0
                ? promptText
                : replayImages && replayImages.length > 0
                  ? ""
                  : DEFAULT_PROVIDER_SWITCH_PROMPT;
            await executor.switchProviderInSession(agent.id, next, text, replayImages);
          }

          guard.record(agent.id, fromLabel, toLabel, now());
          pushSwitchRecord({
            timestamp: new Date(now()).toISOString(),
            agentId: agent.id,
            ruleId: rule.id,
            from: fromLabel,
            to: toLabel,
            kind: isSameProvider ? "model" : "provider",
            reason,
          });

          if (current.notifyOnSwitch && !agent.background && !agent.parentAgentId) {
            await server.notifications
              .send({
                title: `Fallback: ${fromLabel} → ${toLabel}`,
                body: outcome.error.message.slice(0, 140),
              })
              .catch(() => {});
          }
          return;
        } catch (error) {
          const errMsg = error instanceof Error ? error.message : String(error);
          console.warn(`[model-fallback] target ${toLabel} failed for ${agent.id}, trying next in chain: ${errMsg}`);
          excluded.add(toLabel);
          exhausted.markExhausted(toLabel, rule.exhaustedTtlSeconds, errMsg.slice(0, 160), now());
          if (!next.model) {
            excluded.add(next.provider);
            exhausted.markExhausted(next.provider, rule.exhaustedTtlSeconds, errMsg.slice(0, 160), now());
          }
        }
      }
    } catch (error) {
      console.error(`[model-fallback] failed to switch ${agent.id}:`, error);
    } finally {
      inFlight.delete(agent.id);
    }
  });

  return {
    bridge,
    start() {
      featureEnabled = true;
      const startGen = ++generation;
      settingsStatus = "loading";
      void loadSettingsOnce(startGen);

      return () => {
        featureEnabled = false;
        generation += 1;
        settingsReady = null;
        guard.clear();
        exhausted.clear();
        void executor.close().catch(() => {});
      };
    },

    async shutdown() {
      featureEnabled = false;
      generation += 1;
      settingsReady = null;
      stopGlobalSettingsWatch();
      chainListeners.clear();
      stopAgentCreate();
      stopTurnAfter();
      guard.clear();
      exhausted.clear();
      await executor.close().catch(() => {});
    },
  };
}
