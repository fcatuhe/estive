import type { EstiveFeatures } from "../../shared/features.ts";

export interface SidebarShortcutPeer {
  serverId: string;
  label: string;
  features: EstiveFeatures;
  openSettings: (id: string) => void;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function parseActiveServerId(pathname: string): string | null {
  const pathOnly = pathname.split(/[?#]/, 1)[0] ?? "";
  const match = pathOnly.match(/^\/h\/([^/]+)(?:\/|$)/);
  if (!match) return null;
  const serverId = decodeSegment(match[1]);
  return serverId.length > 0 ? serverId : null;
}

export function sortShortcutPeers(peers: readonly SidebarShortcutPeer[]): SidebarShortcutPeer[] {
  return [...peers].sort((left, right) => {
    const labelDiff = left.label.localeCompare(right.label);
    if (labelDiff !== 0) return labelDiff;
    return left.serverId.localeCompare(right.serverId);
  });
}

export function resolveShortcutPeer(input: {
  peers: readonly SidebarShortcutPeer[];
  pickedServerId: string | null;
  activeServerId: string | null;
  fallbackServerId: string | null;
}): SidebarShortcutPeer | null {
  const { peers, pickedServerId, activeServerId, fallbackServerId } = input;
  if (peers.length === 0) return null;
  for (const candidate of [pickedServerId, activeServerId, fallbackServerId]) {
    if (!candidate) continue;
    const match = peers.find((peer) => peer.serverId === candidate);
    if (match) return match;
  }
  return peers[0] ?? null;
}

export interface SidebarShortcutRegistry {
  register(peer: SidebarShortcutPeer): () => void;
  updateFeatures(serverId: string, features: EstiveFeatures): void;
  snapshot(): readonly SidebarShortcutPeer[];
  subscribe(listener: () => void): () => void;
}

export function createSidebarShortcutRegistry(): SidebarShortcutRegistry {
  const peers = new Map<string, { peer: SidebarShortcutPeer; token: symbol }>();
  const listeners = new Set<() => void>();
  let cached: readonly SidebarShortcutPeer[] = [];

  const notify = () => {
    cached = sortShortcutPeers([...peers.values()].map((entry) => entry.peer));
    for (const listener of listeners) listener();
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

    updateFeatures(serverId, features) {
      const current = peers.get(serverId);
      if (!current) return;
      peers.set(serverId, { peer: { ...current.peer, features }, token: current.token });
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

const REGISTRY_SLOT = Symbol.for("estive.sidebarShortcutRegistry.v1");

export function getSharedSidebarShortcutRegistry(): SidebarShortcutRegistry {
  const store = globalThis as unknown as Record<PropertyKey, unknown>;
  let registry = store[REGISTRY_SLOT] as SidebarShortcutRegistry | undefined;
  if (!registry) {
    registry = createSidebarShortcutRegistry();
    store[REGISTRY_SLOT] = registry;
  }
  return registry;
}
