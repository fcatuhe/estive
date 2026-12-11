export const CHIME_MUTE_METADATA_KEY = "agent-chime.mute";

export type ChimeKind = "done" | "request";

export type TrackedAgent = {
  id: string;
  workspaceId?: string;
  status: string;
  background?: boolean;
  internal?: boolean;
  metadata?: Readonly<Record<string, unknown>> | null;
  requiresAttention?: boolean;
  attentionReason?: "finished" | "error" | "permission" | null;
  pendingPermissions?: readonly { id: string }[];
};

export type ActiveRoute =
  | { kind: "workspace"; serverId: string; workspaceId: string }
  | { kind: "agent"; serverId: string; agentId: string };

export interface LayoutTabLike {
  readonly id: string;
  readonly panelId: string;
  readonly params: Readonly<Record<string, string | number | undefined>>;
}

export interface WorkspaceLayoutLike {
  readonly focusedTabId: string | null;
  readonly tabs: readonly LayoutTabLike[];
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function parseActiveRoute(pathname: string): ActiveRoute | null {
  const pathOnly = pathname.split(/[?#]/, 1)[0] ?? "";
  const workspaceMatch = pathOnly.match(/^\/h\/([^/]+)\/workspace\/([^/]+)\/?$/);
  if (workspaceMatch) {
    return {
      kind: "workspace",
      serverId: decodeSegment(workspaceMatch[1]),
      workspaceId: decodeSegment(workspaceMatch[2]),
    };
  }
  const agentMatch = pathOnly.match(/^\/h\/([^/]+)\/agent\/([^/]+)\/?$/);
  if (agentMatch) {
    return {
      kind: "agent",
      serverId: decodeSegment(agentMatch[1]),
      agentId: decodeSegment(agentMatch[2]),
    };
  }
  return null;
}

export function focusedAgentIdFromLayout(layout: WorkspaceLayoutLike | null | undefined): string | null {
  if (!layout?.focusedTabId) return null;
  const tab = layout.tabs.find((candidate) => candidate.id === layout.focusedTabId);
  if (!tab || tab.panelId !== "paseo/agent") return null;
  return typeof tab.params.agentId === "string" && tab.params.agentId.length > 0 ? tab.params.agentId : null;
}

export function shouldSuppressChime(input: {
  kind: ChimeKind;
  agentId: string;
  workspaceId?: string;
  selfServerId: string | null;
  focused: boolean;
  pathname: string;
  focusedAgentIdInWorkspace: string | null;
}): boolean {
  if (input.kind !== "done" || !input.focused) return false;
  const route = parseActiveRoute(input.pathname);
  if (!route) return false;
  if (input.selfServerId && route.serverId !== input.selfServerId) return false;
  if (route.kind === "agent") return route.agentId === input.agentId;
  return Boolean(input.workspaceId && route.workspaceId === input.workspaceId && input.focusedAgentIdInWorkspace === input.agentId);
}

export type WorkspacePinLookup = (workspaceId: string) => Promise<boolean>;

export function createWorkspacePinChecker(lookup: WorkspacePinLookup): WorkspacePinLookup {
  const inflight = new Map<string, Promise<boolean>>();

  return (workspaceId: string): Promise<boolean> => {
    const existing = inflight.get(workspaceId);
    if (existing) return existing;

    const pending = (async () => {
      try {
        return Boolean(await lookup(workspaceId));
      } catch {
        return false;
      }
    })().finally(() => {
      if (inflight.get(workspaceId) === pending) {
        inflight.delete(workspaceId);
      }
    });

    inflight.set(workspaceId, pending);
    return pending;
  };
}

export async function shouldPlayChimeForWorkspace(input: {
  workspaceId?: string;
  pinnedOnly: () => boolean;
  isStopped: () => boolean;
  isWorkspacePinned: WorkspacePinLookup;
}): Promise<boolean> {
  if (input.isStopped()) return false;
  if (!input.pinnedOnly()) return true;
  if (!input.workspaceId) return false;

  let pinned = false;
  try {
    pinned = await input.isWorkspacePinned(input.workspaceId);
  } catch {
    pinned = false;
  }

  if (input.isStopped()) return false;
  if (!input.pinnedOnly()) return true;
  return pinned;
}

type Snapshot = {
  status: string;
  permissionIds: Set<string>;
};

function isSilentAgent(agent: TrackedAgent): boolean {
  return Boolean(agent.background || agent.internal || agent.metadata?.[CHIME_MUTE_METADATA_KEY] === true);
}

function toSnapshot(agent: TrackedAgent): Snapshot {
  return {
    status: agent.status,
    permissionIds: new Set((agent.pendingPermissions ?? []).map((permission) => permission.id)),
  };
}

export function createAgentChimeTracker() {
  const states = new Map<string, Snapshot>();

  return {
    seed(agents: readonly TrackedAgent[]): void {
      for (const agent of agents) {
        if (isSilentAgent(agent) || states.has(agent.id)) continue;
        states.set(agent.id, toSnapshot(agent));
      }
    },

    onUpsert(agent: TrackedAgent): ChimeKind | null {
      if (isSilentAgent(agent)) {
        states.delete(agent.id);
        return null;
      }

      const next = toSnapshot(agent);
      const prev = states.get(agent.id);
      states.set(agent.id, next);
      if (!prev) return null;

      for (const id of next.permissionIds) {
        if (!prev.permissionIds.has(id)) return "request";
      }

      if (
        prev.status === "running" &&
        (agent.status === "idle" || agent.status === "error") &&
        agent.requiresAttention === true &&
        (agent.attentionReason === "finished" || agent.attentionReason === "error")
      ) {
        return "done";
      }

      return null;
    },

    onRemove(agentId: string): void {
      states.delete(agentId);
    },
  };
}
