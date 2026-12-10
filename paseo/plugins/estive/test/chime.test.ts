import assert from "node:assert/strict";
import { test } from "node:test";
import { CHIME_MIME_TYPE, CHIMES } from "../client/agent-chime/chimes.ts";
import { chimeSource, createChimePlayer } from "../client/agent-chime/player.ts";
import { CHIME_MUTE_METADATA_KEY, createAgentChimeTracker } from "../client/agent-chime/tracker.ts";

test("plays done when a foreground agent finishes or fails, and ignores initial state, mark-unread, background, and internal agents", () => {
  const tracker = createAgentChimeTracker();

  assert.equal(tracker.onUpsert({ id: "a1", status: "idle", requiresAttention: true, attentionReason: "finished" }), null);
  assert.equal(tracker.onUpsert({ id: "a1", status: "running", requiresAttention: false, attentionReason: null }), null);
  assert.equal(tracker.onUpsert({ id: "a1", status: "idle", requiresAttention: true, attentionReason: "finished" }), "done");
  assert.equal(tracker.onUpsert({ id: "a1", status: "idle", requiresAttention: true, attentionReason: "finished" }), null);

  assert.equal(tracker.onUpsert({ id: "a1", status: "running", requiresAttention: false, attentionReason: null }), null);
  assert.equal(tracker.onUpsert({ id: "a1", status: "error", requiresAttention: true, attentionReason: "error" }), "done");

  assert.equal(tracker.onUpsert({ id: "a1", status: "running", requiresAttention: false, attentionReason: null }), null);
  assert.equal(tracker.onUpsert({ id: "a1", status: "idle", requiresAttention: false, attentionReason: null }), null);

  assert.equal(tracker.onUpsert({ id: "bg", status: "running", background: true }), null);
  assert.equal(
    tracker.onUpsert({ id: "bg", status: "idle", background: true, requiresAttention: true, attentionReason: "finished" }),
    null,
  );
  assert.equal(tracker.onUpsert({ id: "int", status: "running", internal: true }), null);
  assert.equal(tracker.onUpsert({ id: "int", status: "idle", internal: true, requiresAttention: true, attentionReason: "finished" }), null);

  assert.equal(tracker.onUpsert({ id: "tg", status: "running", metadata: { [CHIME_MUTE_METADATA_KEY]: true } }), null);
  assert.equal(
    tracker.onUpsert({
      id: "tg",
      status: "idle",
      metadata: { [CHIME_MUTE_METADATA_KEY]: true },
      requiresAttention: true,
      attentionReason: "finished",
    }),
    null,
  );
  assert.equal(
    tracker.onUpsert({
      id: "tg",
      status: "running",
      metadata: { [CHIME_MUTE_METADATA_KEY]: true },
      pendingPermissions: [{ id: "p-tg" }],
    }),
    null,
  );
});

test("plays request when a foreground agent gets a new pending permission and seeds already-running agents", () => {
  const tracker = createAgentChimeTracker();
  tracker.seed([{ id: "a1", status: "running", pendingPermissions: [{ id: "p0" }] }]);

  assert.equal(tracker.onUpsert({ id: "a1", status: "running", pendingPermissions: [{ id: "p0" }] }), null);
  assert.equal(tracker.onUpsert({ id: "a1", status: "running", pendingPermissions: [{ id: "p0" }, { id: "p1" }] }), "request");
  assert.equal(
    tracker.onUpsert({ id: "a1", status: "idle", requiresAttention: true, attentionReason: "finished", pendingPermissions: [] }),
    "done",
  );

  tracker.onRemove("a1");
  assert.equal(tracker.onUpsert({ id: "a1", status: "idle", requiresAttention: true, attentionReason: "finished" }), null);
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
