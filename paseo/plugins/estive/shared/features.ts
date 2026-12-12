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
    hint: "Short chimes when a foreground agent on this host finishes a turn or requests permission (configured under Settings → Chime)",
  },
  {
    key: "modelFallback",
    group: "general",
    label: "Model lineup",
    hint: "Ordered model lineup with shared aliases (/neon, /opus, /sol) and automatic quota fallback (configured under Settings → Model Lineup)",
  },
  {
    key: "mcpServers",
    group: "general",
    label: "MCP servers",
    hint: "Inject MCP servers across Antigravity, Claude, Codex, and Pi (codemode) with one CIMD OAuth login and blind token refresh proxy (configured under Settings → MCP)",
  },
  {
    key: "sidebarShortcuts",
    group: "general",
    label: "Sidebar settings shortcut",
    hint: "Shows an Estive footer row in the sidebar with one-click shortcuts to Estive, Airial, MCP, Telegram, Model Lineup, and Chime settings",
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
