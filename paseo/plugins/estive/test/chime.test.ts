import assert from "node:assert/strict";
import { test } from "node:test";
import { CHIME_MIME_TYPE, CHIMES } from "../client/agent-chime/chimes.ts";
import { chimeSource, createChimePlayer } from "../client/agent-chime/player.ts";
import {
  CHIME_MUTE_METADATA_KEY,
  createAgentChimeTracker,
  createWorkspacePinChecker,
  focusedAgentIdFromLayout,
  parseActiveRoute,
  shouldPlayChimeForWorkspace,
  shouldSuppressChime,
} from "../client/agent-chime/tracker.ts";
import { chimeSettingsSchema, DEFAULT_CHIME_SETTINGS } from "../shared/agent-chime/settings.ts";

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

test("suppresses done chimes only when the window is focused on that agent's tab, matching herdr", () => {
  assert.deepEqual(parseActiveRoute("/h/srv_local/workspace/wks_1"), {
    kind: "workspace",
    serverId: "srv_local",
    workspaceId: "wks_1",
  });
  assert.deepEqual(parseActiveRoute("/h/srv_local/agent/a1"), {
    kind: "agent",
    serverId: "srv_local",
    agentId: "a1",
  });
  assert.equal(parseActiveRoute("/settings"), null);

  const layout = {
    focusedTabId: "tab-1",
    tabs: [
      { id: "tab-1", panelId: "paseo/agent", params: { agentId: "a1" } },
      { id: "tab-2", panelId: "paseo/terminal", params: { terminalId: "t1" } },
    ],
  };
  assert.equal(focusedAgentIdFromLayout(layout), "a1");
  assert.equal(focusedAgentIdFromLayout({ ...layout, focusedTabId: "tab-2" }), null);

  const base = {
    agentId: "a1",
    workspaceId: "wks_1",
    selfServerId: "srv_local",
    focused: true,
    pathname: "/h/srv_local/workspace/wks_1",
    focusedAgentIdInWorkspace: "a1",
  };
  assert.equal(shouldSuppressChime({ ...base, kind: "done" }), true);
  assert.equal(shouldSuppressChime({ ...base, kind: "request" }), false);
  assert.equal(shouldSuppressChime({ ...base, kind: "done", focused: false }), false);
  assert.equal(shouldSuppressChime({ ...base, kind: "done", focusedAgentIdInWorkspace: "a2" }), false);
  assert.equal(shouldSuppressChime({ ...base, kind: "done", pathname: "/h/srv_local/workspace/wks_2" }), false);
  assert.equal(shouldSuppressChime({ ...base, kind: "done", pathname: "/h/srv_vps/workspace/wks_1" }), false);
});

test("workspace pin gate checks pinned status on demand and fails closed on missing id, error, or stop", async () => {
  let lookups = 0;
  const neverCalled = async () => {
    lookups += 1;
    return false;
  };

  assert.equal(
    await shouldPlayChimeForWorkspace({
      workspaceId: "wks_1",
      pinnedOnly: () => false,
      isStopped: () => false,
      isWorkspacePinned: neverCalled,
    }),
    true,
  );
  assert.equal(
    await shouldPlayChimeForWorkspace({
      workspaceId: undefined,
      pinnedOnly: () => true,
      isStopped: () => false,
      isWorkspacePinned: neverCalled,
    }),
    false,
  );
  assert.equal(lookups, 0);

  assert.equal(
    await shouldPlayChimeForWorkspace({
      workspaceId: "wks_pinned",
      pinnedOnly: () => true,
      isStopped: () => false,
      isWorkspacePinned: async (id) => id === "wks_pinned",
    }),
    true,
  );
  assert.equal(
    await shouldPlayChimeForWorkspace({
      workspaceId: "wks_unpinned",
      pinnedOnly: () => true,
      isStopped: () => false,
      isWorkspacePinned: async (id) => id === "wks_pinned",
    }),
    false,
  );
  assert.equal(
    await shouldPlayChimeForWorkspace({
      workspaceId: "wks_err",
      pinnedOnly: () => true,
      isStopped: () => false,
      isWorkspacePinned: async () => {
        throw new Error("disconnected");
      },
    }),
    false,
  );

  let stopped = false;
  let releaseStopped!: (value: boolean) => void;
  const stoppedCheck = shouldPlayChimeForWorkspace({
    workspaceId: "wks_1",
    pinnedOnly: () => true,
    isStopped: () => stopped,
    isWorkspacePinned: () =>
      new Promise<boolean>((resolve) => {
        releaseStopped = resolve;
      }),
  });
  stopped = true;
  releaseStopped(true);
  assert.equal(await stoppedCheck, false);

  let pinnedOnly = true;
  let releaseToggled!: (value: boolean) => void;
  const toggledCheck = shouldPlayChimeForWorkspace({
    workspaceId: "wks_1",
    pinnedOnly: () => pinnedOnly,
    isStopped: () => false,
    isWorkspacePinned: () =>
      new Promise<boolean>((resolve) => {
        releaseToggled = resolve;
      }),
  });
  pinnedOnly = false;
  releaseToggled(false);
  assert.equal(await toggledCheck, true);
});

test("workspace pin checker deduplicates concurrent lookups without caching settled results", async () => {
  let calls = 0;
  let pinned = true;
  let release!: (value: boolean) => void;

  const check = createWorkspacePinChecker((_workspaceId) => {
    calls += 1;
    if (calls === 1) {
      return new Promise<boolean>((resolve) => {
        release = resolve;
      });
    }
    if (calls === 2) return Promise.resolve(pinned);
    return Promise.reject(new Error("boom"));
  });

  const first = check("wks_1");
  const second = check("wks_1");
  assert.equal(calls, 1);
  release(true);
  assert.deepEqual(await Promise.all([first, second]), [true, true]);

  pinned = false;
  assert.equal(await check("wks_1"), false);
  assert.equal(calls, 2);

  assert.equal(await check("wks_1"), false);
  assert.equal(calls, 3);
});

test("chime settings default to chiming for all workspaces", () => {
  assert.deepEqual(chimeSettingsSchema.parse({}), { pinnedWorkspacesOnly: false });
  assert.deepEqual(DEFAULT_CHIME_SETTINGS, { pinnedWorkspacesOnly: false });
});
