import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { createRateTracker } from "../server/token-rate/tracker.ts";
import type { TurnRate } from "../shared/token-rate/rate.ts";

type Emit = (event: Record<string, unknown>) => void;

function fakePaseo(): { paseo: PaseoApi; emit: Emit } {
  let listener: ((payload: { event: Record<string, unknown> }) => void) | null = null;
  const ref = {
    current: () => ({ provider: "claude", model: "fable", thinkingOptionId: null, status: "idle", lastUsage: null }),
    refresh: async () => {},
    timeline: {
      subscribe(callback: (payload: { event: Record<string, unknown> }) => void) {
        listener = callback;
        const unsubscribe = () => {
          listener = null;
        };
        return Object.assign(unsubscribe, { ready: Promise.resolve() });
      },
      append: async () => {},
    },
  };
  const paseo = { agents: { ref: () => ref, list: async () => ({ entries: [] }) } } as unknown as PaseoApi;
  return { paseo, emit: (event) => listener?.({ event }) };
}

function text(turnId: string | undefined, chunk: string) {
  return { type: "timeline", provider: "claude", turnId, item: { type: "assistant_message", text: chunk } };
}

describe("token-rate tracker", () => {
  it("does not let a late chunk or an out-of-turn event start a phantom turn", () => {
    const { paseo, emit } = fakePaseo();
    const tracker = createRateTracker(paseo);
    let latest: TurnRate | null = null;
    const stop = tracker.subscribe("agent-1", (snapshot) => {
      latest = snapshot;
    });
    const current = () => latest as unknown as TurnRate;

    emit({ type: "turn_started", provider: "claude", turnId: "t1" });
    emit(text("t1", "Partial answer"));
    emit({ type: "turn_canceled", provider: "claude", turnId: "t1", reason: "user" });
    assert.equal(current().phase, "canceled");

    // A chunk flushed after the cancel still carries the ended turn's id.
    emit(text("t1", "Partial answer, flushed late"));
    assert.equal(current().phase, "canceled");
    // Work outside any turn carries no id.
    emit(text(undefined, "Background note"));
    assert.equal(current().phase, "canceled");

    emit({ type: "turn_started", provider: "claude", turnId: "t2" });
    assert.equal(current().phase, "running");
    assert.equal(current().turnId, "t2");

    stop();
    tracker.dispose();
  });

  it("ignores a late end event for a turn that already ended", () => {
    const { paseo, emit } = fakePaseo();
    const tracker = createRateTracker(paseo);
    let latest: TurnRate | null = null;
    const stop = tracker.subscribe("agent-3", (snapshot) => {
      latest = snapshot;
    });
    const current = () => latest as unknown as TurnRate;

    emit({ type: "turn_started", provider: "claude", turnId: "a" });
    emit({ type: "turn_canceled", provider: "claude", turnId: "a", reason: "user" });
    emit({ type: "turn_started", provider: "claude", turnId: "b" });
    emit(text("b", "Answer to the resent prompt"));
    // The same cancel delivered again, late, through the other channel.
    emit({ type: "turn_canceled", provider: "claude", turnId: "a", reason: "user" });
    assert.equal(current().phase, "running");
    assert.equal(current().turnId, "b");

    stop();
    tracker.dispose();
  });

  it("replaces a guessed turn when Paseo announces a different one", () => {
    const { paseo, emit } = fakePaseo();
    const tracker = createRateTracker(paseo);
    let latest: TurnRate | null = null;
    const stop = tracker.subscribe("agent-2", (snapshot) => {
      latest = snapshot;
    });
    const current = () => latest as unknown as TurnRate;

    // Attached mid-turn: the first chunk is all there is to go on.
    emit(text("t3", "Already streaming"));
    assert.equal(current().phase, "running");
    assert.equal(current().turnId, "t3");

    emit({ type: "turn_started", provider: "claude", turnId: "t4" });
    assert.equal(current().turnId, "t4");
    assert.equal(current().ttftMs, null);

    // Once Paseo has announced the turn, a differing id is a step of it, not a new turn.
    emit(text("t4", "Real answer"));
    emit({ type: "turn_started", provider: "claude", turnId: "t4:step-2" });
    assert.equal(current().turnId, "t4");

    stop();
    tracker.dispose();
  });
});
