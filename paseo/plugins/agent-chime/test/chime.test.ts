import assert from "node:assert/strict";
import { test } from "node:test";
import { CHIME_MIME_TYPE, CHIMES } from "../client/chimes.ts";
import { chimeSource, createChimePlayer } from "../client/player.ts";
import { chimeForPermission, chimeForTurnAfter, createChimeBus } from "../server/bus.ts";

test("plays done on completed and failed foreground turns, and skips canceled and background agents", () => {
  assert.equal(chimeForTurnAfter({ agent: { id: "a1", background: false }, outcome: { kind: "completed" } }), "done");
  assert.equal(chimeForTurnAfter({ agent: { id: "a1", background: false }, outcome: { kind: "failed" } }), "done");
  assert.equal(chimeForTurnAfter({ agent: { id: "a1", background: false }, outcome: { kind: "canceled" } }), null);
  assert.equal(chimeForTurnAfter({ agent: { id: "a2", background: true }, outcome: { kind: "completed" } }), null);
});

test("plays request on foreground permission requests and skips background agents", () => {
  assert.equal(chimeForPermission({ agent: { id: "a1", background: false } }), "request");
  assert.equal(chimeForPermission({ agent: { id: "a2", background: true } }), null);
});

test("chime bus fans out events to subscribers and removes them on unsubscribe", () => {
  const bus = createChimeBus();
  const seen: string[] = [];
  const offA = bus.subscribe((event) => seen.push(`a:${event.kind}:${event.agentId}`));
  const offB = bus.subscribe((event) => seen.push(`b:${event.kind}:${event.agentId}`));
  assert.equal(bus.size, 2);
  bus.emit({ kind: "done", agentId: "a1" });
  assert.deepEqual(seen, ["a:done:a1", "b:done:a1"]);
  offA();
  assert.equal(bus.size, 1);
  bus.emit({ kind: "request", agentId: "a2" });
  assert.deepEqual(seen, ["a:done:a1", "b:done:a1", "b:request:a2"]);
  offB();
  assert.equal(bus.size, 0);
});

test("embedded herdr chimes are valid base64 MP3 payloads", () => {
  const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/;
  for (const kind of ["done", "request"] as const) {
    const source = chimeSource(kind);
    assert.equal(source.mimeType, CHIME_MIME_TYPE);
    assert.ok(source.base64.length > 1000);
    assert.equal(source.base64.length % 4, 0);
    assert.match(source.base64, base64Pattern);
    assert.equal(source.base64, CHIMES[kind]);
  }
});

test("chime player debounces overlapping chimes and swallows playback rejections", () => {
  let clock = 1000;
  const played: string[] = [];
  const play = createChimePlayer(
    async (source) => {
      played.push(source.base64 === CHIMES.done ? "done" : "request");
      throw new Error("blocked");
    },
    { minGapMs: 200, now: () => clock },
  );
  play("done");
  clock += 50;
  play("request");
  clock += 200;
  play("request");
  assert.deepEqual(played, ["done", "request"]);
});
