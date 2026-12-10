import { defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const estiveFeaturesSchema = z.object({
  omarchyTheme: z.boolean().default(false),
  tokenRate: z.boolean().default(true),
  usagePace: z.boolean().default(true),
  agentChime: z.boolean().default(true),
  pageScroll: z.boolean().default(true),
  hostMonitor: z.boolean().default(false),
  agentSandbox: z.boolean().default(false),
  telegramBridge: z.boolean().default(false),
});

export type EstiveFeatures = z.infer<typeof estiveFeaturesSchema>;
export type EstiveFeatureKey = keyof EstiveFeatures;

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
    hint: "Live TTFT and decoding speed beside Paseo's turn timer, plus per-response summaries",
  },
  {
    key: "usagePace",
    group: "general",
    label: "Usage pace",
    hint: "Sidebar usage panel with pace markers showing whether each limit lasts until reset",
  },
  {
    key: "agentChime",
    group: "general",
    label: "Agent chime",
    hint: "Short chimes when a foreground agent finishes a turn or requests permission",
  },
  {
    key: "pageScroll",
    group: "general",
    label: "Page scroll",
    hint: "Page Up and Page Down scroll the agent chat even while the message box has focus",
  },
  {
    key: "omarchyTheme",
    group: "workstation",
    label: "Omarchy theme",
    hint: "Follows the active Omarchy desktop theme live with readable contrast",
  },
  {
    key: "hostMonitor",
    group: "vps",
    label: "Host monitor",
    hint: "Sidebar CPU, RAM, disk, and daemon latency monitor with live popover history",
  },
  {
    key: "agentSandbox",
    group: "vps",
    label: "Agent sandbox",
    hint: "Isolate matching Linux agents and terminals with bubblewrap, pasta loopback isolation, and a filtered Secret Service proxy",
  },
  {
    key: "telegramBridge",
    group: "vps",
    label: "Telegram bridge",
    hint: "Bridge Telegram DMs, groups, and Forum topics to persistent Paseo agents over long polling with voice STT",
  },
];

export type FeatureLifecycle = Record<EstiveFeatureKey, () => () => void>;

export function createFeatureController(starters: Partial<FeatureLifecycle>) {
  const cleanups = new Map<EstiveFeatureKey, () => void>();
  let disposed = false;

  return {
    apply(features: EstiveFeatures): void {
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
