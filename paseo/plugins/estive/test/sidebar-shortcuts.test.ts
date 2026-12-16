import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createSidebarShortcutRegistry,
  parseActiveServerId,
  resolveShortcutPeer,
  type SidebarShortcutPeer,
} from "../client/sidebar-shortcuts/registry.ts";
import { DEFAULT_ESTIVE_FEATURES } from "../shared/features.ts";

function makePeer(serverId: string, label: string): SidebarShortcutPeer {
  return {
    serverId,
    label,
    features: { ...DEFAULT_ESTIVE_FEATURES },
    openSettings: () => {},
  };
}

test("parseActiveServerId extracts decoded serverId from Paseo host routes", () => {
  assert.equal(parseActiveServerId("/h/srv_vps/workspace/wks_1"), "srv_vps");
  assert.equal(parseActiveServerId("/h/srv_tp/agent/agt_2?tab=chat"), "srv_tp");
  assert.equal(parseActiveServerId("/h/srv%20one/settings/estive"), "srv one");
  assert.equal(parseActiveServerId("/h/srv_only"), "srv_only");
  assert.equal(parseActiveServerId("/"), null);
  assert.equal(parseActiveServerId("/settings"), null);
});

test("resolveShortcutPeer prioritizes picked host, then active workspace host, then fallback", () => {
  const thinkpad = makePeer("srv_tp", "fc-thinkpad");
  const vps = makePeer("srv_vps", "fc-vps");
  const peers = [thinkpad, vps];

  assert.equal(resolveShortcutPeer({ peers, pickedServerId: "srv_tp", activeServerId: "srv_vps", fallbackServerId: "srv_vps" }), thinkpad);
  assert.equal(resolveShortcutPeer({ peers, pickedServerId: null, activeServerId: "srv_vps", fallbackServerId: "srv_tp" }), vps);
  assert.equal(resolveShortcutPeer({ peers, pickedServerId: null, activeServerId: "srv_unknown", fallbackServerId: "srv_tp" }), thinkpad);
  assert.equal(resolveShortcutPeer({ peers, pickedServerId: null, activeServerId: null, fallbackServerId: null }), thinkpad);
  assert.equal(resolveShortcutPeer({ peers: [], pickedServerId: null, activeServerId: "srv_vps", fallbackServerId: "srv_tp" }), null);
});

test("sidebar shortcut registry sorts peers, updates features live, and guards stale unregisters", () => {
  const registry = createSidebarShortcutRegistry();
  let notifications = 0;
  const stop = registry.subscribe(() => {
    notifications += 1;
  });

  const unregisterVps = registry.register(makePeer("srv_vps", "fc-vps"));
  const unregisterTp = registry.register(makePeer("srv_tp", "fc-thinkpad"));
  assert.deepEqual(
    registry.snapshot().map((peer) => peer.label),
    ["fc-thinkpad", "fc-vps"],
  );

  registry.updateFeatures("srv_vps", { ...DEFAULT_ESTIVE_FEATURES, telegramBridge: true });
  assert.equal(registry.snapshot().find((peer) => peer.serverId === "srv_vps")?.features.telegramBridge, true);

  // Re-registering the same serverId invalidates the older cleanup handle.
  const unregisterVps2 = registry.register(makePeer("srv_vps", "fc-vps"));
  unregisterVps();
  assert.equal(registry.snapshot().length, 2);

  unregisterVps2();
  unregisterTp();
  assert.deepEqual(registry.snapshot(), []);
  assert.ok(notifications >= 4);
  stop();
});
