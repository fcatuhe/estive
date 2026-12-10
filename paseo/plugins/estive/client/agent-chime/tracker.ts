export const CHIME_MUTE_METADATA_KEY = "agent-chime.mute";

export type ChimeKind = "done" | "request";

export type TrackedAgent = {
  id: string;
  status: string;
  background?: boolean;
  internal?: boolean;
  metadata?: Readonly<Record<string, unknown>> | null;
  requiresAttention?: boolean;
  attentionReason?: "finished" | "error" | "permission" | null;
  pendingPermissions?: readonly { id: string }[];
};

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
