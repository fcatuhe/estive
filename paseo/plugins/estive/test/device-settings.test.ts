import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bindDeviceFeature,
  CHIME_DEVICE_STORAGE_KEY,
  CHIME_PINNED_ONLY_STORAGE_KEY,
  chimeDevice,
  chimePinnedOnlyDevice,
  createDeviceSwitch,
  createDeviceSwitchBus,
  OMARCHY_THEME_DEVICE_STORAGE_KEY,
  omarchyThemeDevice,
  PAGE_SCROLL_DEVICE_STORAGE_KEY,
  pageScrollDevice,
  SIDEBAR_SHORTCUTS_DEVICE_STORAGE_KEY,
  sidebarShortcutsDevice,
} from "../client/device-settings.ts";

test("device switches default on", () => {
  assert.equal(chimeDevice.enabled(), true);
  assert.equal(chimePinnedOnlyDevice.enabled(), true);
  assert.equal(pageScrollDevice.enabled(), true);
  assert.equal(omarchyThemeDevice.enabled(), true);
  assert.equal(sidebarShortcutsDevice.enabled(), true);
  assert.equal(CHIME_PINNED_ONLY_STORAGE_KEY, "estive.chime.device.pinnedWorkspacesOnly");
  assert.equal(SIDEBAR_SHORTCUTS_DEVICE_STORAGE_KEY, "estive.sidebarShortcuts.device.enabled");
});

test("device switches share notifications across host instances via the shared bus", () => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  const bus = createDeviceSwitchBus();

  const hostA = createDeviceSwitch({ key: OMARCHY_THEME_DEVICE_STORAGE_KEY, defaultValue: false, storage, bus });
  const hostB = createDeviceSwitch({ key: OMARCHY_THEME_DEVICE_STORAGE_KEY, defaultValue: false, storage, bus });
  const seenOnB: boolean[] = [];
  const stop = hostB.subscribe((value) => seenOnB.push(value));

  assert.equal(hostA.enabled(), false);
  assert.equal(hostB.enabled(), false);

  hostA.setEnabled(true);
  assert.equal(hostB.enabled(), true);
  assert.equal(store.get(OMARCHY_THEME_DEVICE_STORAGE_KEY), "true");
  assert.deepEqual(seenOnB, [true]);

  stop();
  hostA.setEnabled(false);
  assert.equal(hostB.enabled(), false);
  assert.deepEqual(seenOnB, [true]);
});

test("device switches fall back to defaultValue on corrupt storage values", () => {
  const storage = { getItem: () => "invalid", setItem: () => {} };
  const swTrue = createDeviceSwitch({ key: CHIME_DEVICE_STORAGE_KEY, defaultValue: true, storage, bus: createDeviceSwitchBus() });
  const swFalse = createDeviceSwitch({ key: PAGE_SCROLL_DEVICE_STORAGE_KEY, defaultValue: false, storage, bus: createDeviceSwitchBus() });
  assert.equal(swTrue.enabled(), true);
  assert.equal(swFalse.enabled(), false);
});

test("bindDeviceFeature starts and stops on toggle and cleans up on dispose", () => {
  const bus = createDeviceSwitchBus();
  const sw = createDeviceSwitch({ key: PAGE_SCROLL_DEVICE_STORAGE_KEY, defaultValue: false, storage: null, bus });
  const events: string[] = [];

  const dispose = bindDeviceFeature(sw, () => {
    events.push("start");
    return () => events.push("stop");
  });

  assert.deepEqual(events, []);
  sw.setEnabled(true);
  sw.setEnabled(true);
  assert.deepEqual(events, ["start"]);

  sw.setEnabled(false);
  sw.setEnabled(false);
  assert.deepEqual(events, ["start", "stop"]);

  sw.setEnabled(true);
  dispose();
  sw.setEnabled(false);
  assert.deepEqual(events, ["start", "stop", "start", "stop"]);
});
