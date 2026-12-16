import type { HostStats } from "../../shared/host-monitor/stats.ts";

export interface HostMonitorPeer {
  serverId: string;
  fetchStats: () => Promise<HostStats | null>;
}

export function resolveMonitorPeer(peers: readonly HostMonitorPeer[], activeServerId: string | null): HostMonitorPeer | null {
  if (!activeServerId) return null;
  return peers.find((peer) => peer.serverId === activeServerId) ?? null;
}

export interface HostMonitorRegistry {
  register(peer: HostMonitorPeer): () => void;
  snapshot(): readonly HostMonitorPeer[];
  subscribe(listener: () => void): () => void;
}

export function createHostMonitorRegistry(): HostMonitorRegistry {
  const peers = new Map<string, { peer: HostMonitorPeer; token: symbol }>();
  const listeners = new Set<() => void>();
  let cached: readonly HostMonitorPeer[] = [];

  const notify = () => {
    cached = [...peers.values()].map((entry) => entry.peer);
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
