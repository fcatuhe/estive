import type { HostRole, HostStats } from "../../shared/host-monitor/stats.ts";

export interface HostMonitorPeer {
  serverId: string;
  label: string;
  role: HostRole | null;
  fetchStats: () => Promise<HostStats | null>;
}

const ROLE_ORDER: Record<HostRole, number> = {
  vps: 0,
  workstation: 2,
};

function roleRank(role: HostRole | null): number {
  return role === null ? 1 : ROLE_ORDER[role];
}

export function sortMonitorPeers(peers: readonly HostMonitorPeer[]): HostMonitorPeer[] {
  return [...peers].sort((left, right) => {
    const rankDiff = roleRank(left.role) - roleRank(right.role);
    if (rankDiff !== 0) return rankDiff;
    const labelDiff = left.label.localeCompare(right.label);
    if (labelDiff !== 0) return labelDiff;
    return left.serverId.localeCompare(right.serverId);
  });
}

export function resolveMonitorPeer(peers: readonly HostMonitorPeer[], pickedServerId: string | null): HostMonitorPeer | null {
  const sorted = sortMonitorPeers(peers);
  if (sorted.length === 0) return null;
  if (pickedServerId) {
    const picked = sorted.find((peer) => peer.serverId === pickedServerId);
    if (picked) return picked;
  }
  return sorted[0] ?? null;
}

export interface HostMonitorRegistry {
  register(peer: HostMonitorPeer): () => void;
  setRole(serverId: string, role: HostRole): void;
  snapshot(): readonly HostMonitorPeer[];
  subscribe(listener: () => void): () => void;
}

export function createHostMonitorRegistry(): HostMonitorRegistry {
  const peers = new Map<string, { peer: HostMonitorPeer; token: symbol }>();
  const listeners = new Set<() => void>();
  let cached: readonly HostMonitorPeer[] = [];

  const notify = () => {
    cached = sortMonitorPeers([...peers.values()].map((entry) => entry.peer));
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    register(peer) {
      const token = Symbol();
      peers.set(peer.serverId, { peer, token });
      notify();
      return () => {
        if (peers.get(peer.serverId)?.token === token) {
          peers.delete(peer.serverId);
          notify();
        }
      };
    },

    setRole(serverId, role) {
      const current = peers.get(serverId);
      if (!current || current.peer.role === role) return;
      peers.set(serverId, { peer: { ...current.peer, role }, token: current.token });
      notify();
    },

    snapshot() {
      return cached;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const REGISTRY_SLOT = Symbol.for("estive.hostMonitorRegistry");

export function getSharedHostMonitorRegistry(): HostMonitorRegistry {
  const store = globalThis as unknown as Record<PropertyKey, unknown>;
  let registry = store[REGISTRY_SLOT] as HostMonitorRegistry | undefined;
  if (!registry) {
    registry = createHostMonitorRegistry();
    store[REGISTRY_SLOT] = registry;
  }
  return registry;
}
