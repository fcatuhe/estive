import type { AgentSessionConfig, AgentTimelineItem, UploadedImage } from "@getpaseo/protocol/agent-types";
import type {
  ExhaustedTargetRecord,
  ResolvedFallbackRule,
  ResolvedFallbackSettings,
  ResolvedFallbackTarget,
} from "../../shared/model-fallback/settings.ts";

export function targetKey(provider: string, model?: string | null): string {
  return model ? `${provider}/${model}` : provider;
}

export function targetMatches(target: ResolvedFallbackTarget, provider: string, model: string | null): boolean {
  if (target.provider !== provider) return false;
  if (!target.model) return true;
  return target.model === model;
}

export function isTargetExcluded(target: ResolvedFallbackTarget, excludedKeys: ReadonlySet<string>): boolean {
  const full = targetKey(target.provider, target.model ?? null);
  if (excludedKeys.has(full)) return true;
  if (excludedKeys.has(target.provider)) return true;
  return false;
}

export function isQuotaOrCapacityError(error: { message: string; code?: string }, patterns: readonly string[]): boolean {
  const haystack = `${error.code ?? ""} ${error.message}`.trim();
  if (!haystack) return false;
  for (const pattern of patterns) {
    try {
      if (new RegExp(pattern, "i").test(haystack)) return true;
    } catch {
      // Skip invalid user regex without crashing the hook.
    }
  }
  return false;
}

export interface AgentMatchInput {
  provider: string;
  workspaceId: string | null;
  metadata: Readonly<Record<string, unknown>>;
  parentAgentId?: string | null;
}

export function matchFallbackRule(settings: ResolvedFallbackSettings, agent: AgentMatchInput): ResolvedFallbackRule | null {
  if (!settings.enabled) return null;
  for (const rule of settings.rules) {
    if (!rule.enabled) continue;
    if (!rule.includeSubagents && agent.parentAgentId) continue;
    const { providers, workspaceIds, metadataKey } = rule.match;
    if (providers.length > 0 && !providers.includes(agent.provider)) continue;
    if (workspaceIds.length > 0 && (!agent.workspaceId || !workspaceIds.includes(agent.workspaceId))) continue;
    if (metadataKey && agent.metadata[metadataKey] !== true) continue;
    return rule;
  }
  return null;
}

export function findChainEntry(
  rule: ResolvedFallbackRule,
  provider: string,
  model: string | null,
): { index: number; target: ResolvedFallbackTarget } | null {
  const exactIdx = rule.chain.findIndex((t) => Boolean(t.model) && t.provider === provider && t.model === model);
  if (exactIdx >= 0) return { index: exactIdx, target: rule.chain[exactIdx] };
  const providerIdx = rule.chain.findIndex((t) => !t.model && t.provider === provider);
  if (providerIdx >= 0) return { index: providerIdx, target: rule.chain[providerIdx] };
  return null;
}

export function pickNextTarget(
  rule: ResolvedFallbackRule,
  currentProvider: string,
  currentModel: string | null,
  excludedKeys: ReadonlySet<string>,
): ResolvedFallbackTarget | null {
  const matched = findChainEntry(rule, currentProvider, currentModel);
  const currentIdx = matched?.index ?? -1;

  // Prefer targets listed AFTER the current position first, then wrap around to untried earlier entries.
  const ordered = currentIdx >= 0 ? [...rule.chain.slice(currentIdx + 1), ...rule.chain.slice(0, currentIdx)] : [...rule.chain];

  for (const candidate of ordered) {
    if (targetMatches(candidate, currentProvider, currentModel)) continue;
    if (isTargetExcluded(candidate, excludedKeys)) continue;
    return candidate;
  }

  return null;
}

export function pickPreemptTarget(
  rule: ResolvedFallbackRule,
  requestedProvider: string,
  requestedModel: string | null,
  exhaustedKeys: ReadonlySet<string>,
): ResolvedFallbackTarget | null {
  if (!rule.preemptOnCreate) return null;
  const fullKey = targetKey(requestedProvider, requestedModel);
  const isRequestedExhausted = exhaustedKeys.has(fullKey) || exhaustedKeys.has(requestedProvider);
  if (!isRequestedExhausted) return null;
  return pickNextTarget(rule, requestedProvider, requestedModel, exhaustedKeys);
}

export interface AliasResolutionResult {
  requested: ResolvedFallbackTarget;
  selected: ResolvedFallbackTarget | null;
  fellBack: boolean;
  reason?: string;
}

export function resolveAliasOnChain(
  rule: ResolvedFallbackRule,
  alias: string,
  excludedKeys: ReadonlySet<string>,
  reasonsByKey?: ReadonlyMap<string, string>,
): AliasResolutionResult | null {
  const normalized = alias.trim().toLowerCase();
  if (!normalized) return null;
  const requested = rule.chain.find((entry) => entry.alias?.toLowerCase() === normalized);
  if (!requested) return null;

  const fullKey = targetKey(requested.provider, requested.model ?? null);
  const isUnavailable = excludedKeys.has(fullKey) || excludedKeys.has(requested.provider);
  if (!isUnavailable) {
    return { requested, selected: requested, fellBack: false };
  }

  const reason = reasonsByKey?.get(fullKey) ?? reasonsByKey?.get(requested.provider);
  const selected = pickNextTarget(rule, requested.provider, requested.model ?? null, excludedKeys);
  return {
    requested,
    selected,
    fellBack: true,
    ...(reason ? { reason } : {}),
  };
}

export function applyPreemptionToSessionConfig(config: AgentSessionConfig, next: ResolvedFallbackTarget): AgentSessionConfig {
  const providerChanged = next.provider !== config.provider;
  const updated: AgentSessionConfig = {
    ...config,
    provider: next.provider as AgentSessionConfig["provider"],
  };

  if (next.model !== undefined) {
    updated.model = next.model;
  } else if (providerChanged) {
    delete updated.model;
  }

  if (next.modeId !== undefined) {
    updated.modeId = next.modeId;
  } else if (providerChanged) {
    delete updated.modeId;
  }

  if (next.thinkingOptionId !== undefined) {
    updated.thinkingOptionId = next.thinkingOptionId;
  } else if (providerChanged) {
    delete updated.thinkingOptionId;
  }

  if (providerChanged) {
    delete updated.providerOptions;
  }

  return updated;
}

export interface TimelinePromptEntry {
  turnId?: string | null;
  item: AgentTimelineItem;
}

export interface ExtractedUserPrompt {
  text: string;
  images?: UploadedImage[];
}

export function extractTurnUserPrompt(entries: readonly TimelinePromptEntry[], turnId: string | null): ExtractedUserPrompt | null {
  const filtered = turnId ? entries.filter((entry) => entry.turnId === turnId) : entries;
  for (let i = filtered.length - 1; i >= 0; i--) {
    const item = filtered[i].item;
    if (item.type !== "user_message") continue;
    const hasText = item.text.trim().length > 0;
    const hasImages = Array.isArray(item.images) && item.images.length > 0;
    if (!hasText && !hasImages) continue;
    return {
      text: item.text,
      ...(hasImages ? { images: item.images } : {}),
    };
  }
  return null;
}

interface ExhaustedEntry {
  expiresAt: number;
  reason: string;
}

export class ExhaustedTargetTracker {
  private readonly targets = new Map<string, ExhaustedEntry>();

  prune(now: number = Date.now()): void {
    for (const [key, entry] of this.targets) {
      if (entry.expiresAt <= now) {
        this.targets.delete(key);
      }
    }
  }

  markExhausted(key: string, ttlSeconds: number, reason: string, now: number = Date.now()): void {
    if (ttlSeconds <= 0) return;
    const expiresAt = now + ttlSeconds * 1000;
    const existing = this.targets.get(key);
    if (!existing || expiresAt > existing.expiresAt) {
      this.targets.set(key, { expiresAt, reason });
    }
  }

  getExhaustedKeys(now: number = Date.now()): Set<string> {
    this.prune(now);
    return new Set(this.targets.keys());
  }

  getReasonsMap(now: number = Date.now()): Map<string, string> {
    this.prune(now);
    const out = new Map<string, string>();
    for (const [key, entry] of this.targets) {
      out.set(key, entry.reason);
    }
    return out;
  }

  listExhausted(now: number = Date.now()): ExhaustedTargetRecord[] {
    this.prune(now);
    return [...this.targets.entries()]
      .sort((a, b) => a[1].expiresAt - b[1].expiresAt)
      .map(([target, entry]) => ({
        target,
        expiresAt: new Date(entry.expiresAt).toISOString(),
        reason: entry.reason,
      }));
  }

  clear(): number {
    const count = this.targets.size;
    this.targets.clear();
    return count;
  }
}

interface AgentSwitchEntry {
  at: number;
  from: string;
  to: string;
}

export class SwitchGuard {
  private readonly history = new Map<string, AgentSwitchEntry[]>();

  private prune(agentId: string, now: number, windowMs: number): AgentSwitchEntry[] {
    const entries = (this.history.get(agentId) ?? []).filter((entry) => now - entry.at <= windowMs);
    if (entries.length === 0) {
      this.history.delete(agentId);
    } else {
      this.history.set(agentId, entries);
    }
    return entries;
  }

  canSwitch(
    agentId: string,
    rule: ResolvedFallbackRule,
    now: number = Date.now(),
  ): { allowed: boolean; triedKeys: Set<string>; reason?: string } {
    const entries = this.prune(agentId, now, rule.windowSeconds * 1000);
    const triedKeys = new Set<string>();
    for (const entry of entries) {
      triedKeys.add(entry.from);
      triedKeys.add(entry.to);
    }

    if (entries.length >= rule.maxSwitchesPerWindow) {
      return {
        allowed: false,
        triedKeys,
        reason: `Reached maxSwitchesPerWindow (${rule.maxSwitchesPerWindow} in ${rule.windowSeconds}s)`,
      };
    }

    if (rule.cooldownSeconds > 0) {
      const last = entries[entries.length - 1];
      if (last && now - last.at < rule.cooldownSeconds * 1000) {
        return {
          allowed: false,
          triedKeys,
          reason: `Cooldown active (${rule.cooldownSeconds}s)`,
        };
      }
    }

    return { allowed: true, triedKeys };
  }

  record(agentId: string, fromKey: string, toKey: string, now: number = Date.now()): void {
    const entries = this.history.get(agentId) ?? [];
    entries.push({ at: now, from: fromKey, to: toKey });
    this.history.set(agentId, entries);
  }

  clear(): void {
    this.history.clear();
  }
}
