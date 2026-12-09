import type { ChimeEvent, ChimeKind } from "../shared/chime.ts";

export type TurnAfterPayload = {
  agent: { id: string; background: boolean };
  outcome: { kind: "completed" | "failed" | "canceled" };
};

export type PermissionBeforePayload = {
  agent: { id: string; background: boolean };
};

export function chimeForTurnAfter(payload: TurnAfterPayload): ChimeKind | null {
  if (payload.agent.background) return null;
  if (payload.outcome.kind === "canceled") return null;
  return "done";
}

export function chimeForPermission(payload: PermissionBeforePayload): ChimeKind | null {
  if (payload.agent.background) return null;
  return "request";
}

export type Listener = (event: ChimeEvent) => void;

export function createChimeBus() {
  const listeners = new Set<Listener>();
  return {
    subscribe(listener: Listener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(event: ChimeEvent): void {
      for (const listener of listeners) {
        listener(event);
      }
    },
    get size(): number {
      return listeners.size;
    },
  };
}
