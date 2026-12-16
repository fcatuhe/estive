import { defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const estiveFeaturesSchema = z.object({
  omarchyTheme: z.boolean().default(false),
  tokenRate: z.boolean().default(true),
  usagePace: z.boolean().default(true),
  agentChime: z.boolean().default(true),
  modelFallback: z.boolean().default(false),
  mcpServers: z.boolean().default(false),
  pageScroll: z.boolean().default(false),
  hostMonitor: z.boolean().default(false),
  agentAirial: z.boolean().default(false),
  telegramBridge: z.boolean().default(false),
  sidebarShortcuts: z.boolean().default(false),
  autoTabName: z.boolean().default(false),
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

export type EstiveFeatureGroup = "platform" | "interface" | "workstation";

export const ESTIVE_FEATURE_GROUPS: readonly {
  id: EstiveFeatureGroup;
  title: string;
}[] = [
  { id: "platform", title: "Agents & Platform" },
  { id: "interface", title: "Interface & Telemetry" },
  { id: "workstation", title: "Workstation" },
];

export interface EstiveSettingsScreenMeta {
  id: string;
  title: string;
  icon: string;
  feature?: EstiveFeatureKey;
}

export const ESTIVE_FEATURE_ITEMS: readonly {
  key: EstiveFeatureKey;
  group: EstiveFeatureGroup;
  label: string;
  hint: string;
  settingsScreen?: Omit<EstiveSettingsScreenMeta, "feature">;
}[] = [
  {
    key: "modelFallback",
    group: "platform",
    label: "Lineup",
    hint: "Ordered model lineup with shared aliases (/neon, /opus, /sol) and automatic quota fallback (Settings → Lineup)",
    settingsScreen: { id: "fallback", title: "Lineup", icon: "ListOrdered" },
  },
  {
    key: "mcpServers",
    group: "platform",
    label: "MCP",
    hint: "Shared MCP servers across Antigravity, Claude, Codex, and Pi with one OAuth login and blind token refresh proxy (Settings → MCP)",
    settingsScreen: { id: "mcp", title: "MCP", icon: "Plug" },
  },
  {
    key: "agentAirial",
    group: "platform",
    label: "Airial",
    hint: "Isolate Linux agents and terminals with bubblewrap, pasta loopback isolation, Bitwarden SSH keys, and blind secret proxies (Settings → Airial)",
    settingsScreen: { id: "airial", title: "Airial", icon: "Shield" },
  },
  {
    key: "telegramBridge",
    group: "platform",
    label: "Telegram",
    hint: "Bridge Telegram DMs, groups, and Forum topics to persistent Paseo agents on this host (Settings → Telegram)",
    settingsScreen: { id: "telegram", title: "Telegram", icon: "Send" },
  },
  {
    key: "agentChime",
    group: "interface",
    label: "Chime",
    hint: "Short chimes when a foreground agent on this host finishes a turn or requests permission",
  },
  {
    key: "usagePace",
    group: "interface",
    label: "Usage pace",
    hint: "Sidebar usage panel with pace markers and a host picker when multiple hosts are connected",
  },
  {
    key: "tokenRate",
    group: "interface",
    label: "Token rate",
    hint: "Live TTFT and decoding speed beside Paseo's turn timer, plus per-response summaries on this host",
  },
  {
    key: "hostMonitor",
    group: "interface",
    label: "Host monitor",
    hint: "Sidebar CPU, RAM, disk, and latency monitor for this host (VPS shows before local when both are enabled)",
  },
  {
    key: "sidebarShortcuts",
    group: "interface",
    label: "Sidebar shortcut",
    hint: "Shows an Estive footer menu in the sidebar with one-click shortcuts to active Estive settings screens",
  },
  {
    key: "autoTabName",
    group: "interface",
    label: "Auto tab name",
    hint: "Auto-names untitled agent tabs to a compact 2–3 word sentence-case title using Paseo's metadata generation model",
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
];

/** Canonical ordered list of Estive settings screens, derived from ESTIVE_FEATURE_ITEMS. */
export const ESTIVE_SETTINGS_SCREENS: readonly EstiveSettingsScreenMeta[] = [
  { id: "estive", title: "Estive", icon: "SlidersHorizontal" },
  ...ESTIVE_FEATURE_ITEMS.flatMap((item) => (item.settingsScreen ? [{ ...item.settingsScreen, feature: item.key }] : [])),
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
