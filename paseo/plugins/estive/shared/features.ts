import { defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const estiveFeatureFlagsSchema = z.object({
  omarchyTheme: z.boolean().default(false),
  tokenRate: z.boolean().default(true),
  usagePace: z.boolean().default(true),
  agentChime: z.boolean().default(true),
  modelFallback: z.boolean().default(false),
  pageScroll: z.boolean().default(false),
  hostMonitor: z.boolean().default(false),
  agentAirial: z.boolean().default(false),
  telegramBridge: z.boolean().default(false),
});

export const estiveFeaturesSchema = estiveFeatureFlagsSchema.extend({
  agentChimePinnedOnly: z.boolean().default(false),
});

export type EstiveFeatureFlags = z.infer<typeof estiveFeatureFlagsSchema>;
export type EstiveFeatureKey = keyof EstiveFeatureFlags;
export type EstiveFeatures = z.infer<typeof estiveFeaturesSchema>;
export type EstiveSettingsKey = keyof EstiveFeatures;
export type EstiveFeatureOptionKey = Exclude<EstiveSettingsKey, EstiveFeatureKey>;

export const DEFAULT_ESTIVE_FEATURES: EstiveFeatures = estiveFeaturesSchema.parse({});

export const estiveSettings = defineSettings({
  id: "features",
  scope: "host",
  version: 1,
  schema: estiveFeaturesSchema,
});

export const estiveFeatureEvents = defineSubscription({
  name: "estive.features",
  input: z.object({}),
  event: estiveFeaturesSchema,
});

export type EstiveFeatureGroup = "general" | "workstation" | "vps";

export const ESTIVE_FEATURE_GROUPS: readonly {
  id: EstiveFeatureGroup;
  title: string;
}[] = [
  { id: "general", title: "General" },
  { id: "workstation", title: "Workstation" },
  { id: "vps", title: "VPS" },
];

export const ESTIVE_FEATURE_ITEMS: readonly {
  key: EstiveFeatureKey;
  group: EstiveFeatureGroup;
  label: string;
  hint: string;
}[] = [
  {
    key: "tokenRate",
    group: "general",
    label: "Token rate",
    hint: "Live TTFT and decoding speed beside Paseo's turn timer, plus per-response summaries on this host",
  },
  {
    key: "usagePace",
    group: "general",
    label: "Usage pace",
    hint: "Sidebar usage panel with pace markers and a host picker when multiple hosts are connected",
  },
  {
    key: "agentChime",
    group: "general",
    label: "Agent chime",
    hint: "Short chimes when a foreground agent on this host finishes a turn or requests permission",
  },
  {
    key: "modelFallback",
    group: "general",
    label: "Model fallback",
    hint: "Switch model or provider on quota failures and skip exhausted targets on new agents",
  },
  {
    key: "pageScroll",
    group: "workstation",
    label: "Page scroll",
    hint: "Page Up and Page Down scroll the agent chat even while the message box has focus (shared across connected hosts)",
  },
  {
    key: "omarchyTheme",
    group: "workstation",
    label: "Omarchy theme",
    hint: "Follows the active Omarchy desktop theme live on this workstation with readable contrast",
  },
  {
    key: "hostMonitor",
    group: "vps",
    label: "Host monitor",
    hint: "Sidebar CPU, RAM, disk, and latency monitor for this host (works on VPS or workstation; VPS shows before local when both are enabled)",
  },
  {
    key: "agentAirial",
    group: "vps",
    label: "Agent airial",
    hint: "Isolate matching Linux agents and terminals on this host with bubblewrap, pasta loopback isolation, blind SSH agent, blind HTTP/GitHub auth proxy, and filtered Secret Service proxy",
  },
  {
    key: "telegramBridge",
    group: "vps",
    label: "Telegram bridge",
    hint: "Bridge Telegram DMs, groups, and Forum topics to persistent Paseo agents on this host (enable on one always-on host per bot)",
  },
];

export const ESTIVE_FEATURE_OPTIONS: readonly {
  key: EstiveFeatureOptionKey;
  feature: EstiveFeatureKey;
  label: string;
  hint: string;
}[] = [
  {
    key: "agentChimePinnedOnly",
    feature: "agentChime",
    label: "Pinned workspaces only",
    hint: "Only chime for agents in pinned workspaces on this host",
  },
];

export type FeatureLifecycle = Record<EstiveFeatureKey, () => () => void>;

export function createFeatureController(starters: Partial<FeatureLifecycle>) {
  const cleanups = new Map<EstiveFeatureKey, () => void>();
  let disposed = false;

  return {
    apply(features: EstiveFeatureFlags): void {
      if (disposed) return;
      for (const [key, start] of Object.entries(starters) as [EstiveFeatureKey, (() => () => void) | undefined][]) {
        if (!start) continue;
        const enabled = features[key];
        const active = cleanups.get(key);
        if (enabled && !active) {
          cleanups.set(key, start());
        } else if (!enabled && active) {
          cleanups.delete(key);
          active();
        }
      }
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const stop of cleanups.values()) {
        stop();
      }
      cleanups.clear();
    },

    get activeKeys(): EstiveFeatureKey[] {
      return [...cleanups.keys()];
    },
  };
}
